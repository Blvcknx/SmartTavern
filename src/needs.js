// SmartTavern — life sim (needs), ST-bound half; the pure logic is needs-core.js.
//
// After every finalized character reply one small background call (the "classifier") reports
// what happened and how long it took; fixed rules in needs-core.js turn that into new need
// values. The resulting snapshot is stored WITH the reply (message.extra and the active
// swipe's extra), so swipes, regenerations, edits and deletions need no special handling:
// the current state is always "the snapshot on the latest message that has one".
import { getContext } from '../../../../extensions.js';
import { getSettings, saveSettings, getChatStore, saveChatStore, captureChatScope, getGroupMembers, isPlainObject, log, warn } from './state.js';
import { generateWithRetry, withInternalGeneration, createGenerationControl, isAbortError } from './gen.js';
import { activityStart, activityEntry, activityFail, activityEnd } from './progress.js';
import {
    NEEDS_SYSTEM, DEFAULT_ELAPSED, DEFAULT_THRESHOLD, DEFAULT_MAX_TURN_MINUTES, NEEDS_ACTORS_MODES,
    resolveNeedsState, attachNeedsSnapshot, appendManual, resolveCast, castNames, applyTurn, describeNeeds, needsSection, clockText, parseStartTime,
    buildNeedsPrompt, parseNeedsOutput, formatMinutes,
} from './needs-core.js';

// --------------------------------------------------------------------------------------------
// Settings-derived helpers
// --------------------------------------------------------------------------------------------

/** True when the life sim runs (SmartTavern enabled AND the life sim switched on). */
export function needsActive(settings = getSettings()) {
    return Boolean(settings.enabled && settings.needsEnabled);
}

function startMinutes(settings) {
    return parseStartTime(settings.needsStartTime);
}

// --------------------------------------------------------------------------------------------
// Cast (per-card setup)
// --------------------------------------------------------------------------------------------

/** The current card's avatar file name (the key of settings.needsCast); '' in group chats and without a card. */
export function currentAvatar() {
    const context = getContext();
    if (context.groupId) return '';
    return String(context.characters?.[context.characterId]?.avatar ?? '');
}

/** The raw saved cast of this chat: the chat's own override, else the card's. */
export function getSavedCast() {
    const chatCast = getChatStore().needsCast;
    if (isPlainObject(chatCast)) return { raw: chatCast, scope: 'chat' };
    const avatar = currentAvatar();
    const cardCast = avatar ? getSettings().needsCast?.[avatar] : null;
    return isPlainObject(cardCast) ? { raw: cardCast, scope: 'card' } : { raw: null, scope: '' };
}

/** The sanitized cast in effect (user's actor renamed to the current persona), or null when none was saved. */
export function getCast() {
    return resolveCast(getSavedCast().raw, { user: String(getContext().name1 ?? '').trim() });
}

/** Stores a cast for the card (default) or only for this chat. */
export function saveCast(cast, { chatOnly = false } = {}) {
    if (chatOnly || !currentAvatar()) {
        getChatStore().needsCast = cast;
        saveChatStore();
    } else {
        const settings = getSettings();
        if (!isPlainObject(settings.needsCast)) settings.needsCast = {};
        settings.needsCast[currentAvatar()] = cast;
        delete getChatStore().needsCast;
        saveChatStore();
        saveSettings();
    }
    notifyNeedsChanged();
}

export function notifyNeedsChanged() {
    document.dispatchEvent(new CustomEvent('smarttavern:needs-updated', { detail: {} }));
}

/**
 * Who is tracked: with a cast its actors (the user's actor and/or the others per `needsActors`),
 * otherwise the user and/or the character(s); group chats without a cast track every member.
 * @returns {{ names: string[], user: string, char: string }}
 */
export function needsActorNames(settings = getSettings(), speaker = '') {
    const context = getContext();
    const mode = NEEDS_ACTORS_MODES.includes(settings.needsActors) ? settings.needsActors : 'both';
    const user = String(context.name1 ?? 'User').trim() || 'User';
    const cast = getCast();
    if (cast) {
        const names = castNames(cast, mode);
        const others = castNames(cast, 'char');
        return { names, user, char: others.includes(speaker) ? speaker : (others[0] ?? '') };
    }
    const members = context.groupId ? getGroupMembers().map(member => String(member?.name ?? '').trim()) : [];
    const chars = (members.length ? members : [String(context.name2 ?? '').trim()]).filter(Boolean);
    const names = [];
    if (mode !== 'char') names.push(user);
    if (mode !== 'user') names.push(...chars);
    return { names: [...new Set(names)], user, char: chars.includes(speaker) ? speaker : (chars[0] ?? '') };
}

/** Options every core call shares: definitions, cast and (when a cast exists) its start. */
export function coreOptions(settings = getSettings()) {
    return { definitions: settings.needsDefinitions, cast: getCast() };
}

/** The tracked state as of just before chat[before] (default: after the whole chat). */
export function getNeedsState(chat = getContext().chat, { before = null } = {}) {
    const settings = getSettings();
    return resolveNeedsState(chat, {
        before, actors: needsActorNames(settings).names, startMinutes: startMinutes(settings), ...coreOptions(settings),
    });
}

function describeOptions(settings) {
    const { names, user } = needsActorNames(settings);
    return {
        threshold: settings.needsThreshold ?? DEFAULT_THRESHOLD, ...coreOptions(settings),
        actors: names, userName: user, secondPerson: settings.replyPerspective === 'second',
    };
}

/** {{needs}}: the needs line for the reply model ('' when off or nothing is noticeable). */
export function getNeedsText(chat = getContext().chat) {
    const settings = getSettings();
    if (!needsActive(settings)) return '';
    return describeNeeds(getNeedsState(chat), describeOptions(settings));
}

/** {{clock}}: "Day 2, 23:40 (night)" ('' when off). */
export function getClockText(chat = getContext().chat) {
    if (!needsActive()) return '';
    return clockText(getNeedsState(chat).clock);
}

/** The prompt section: "Time: ..." plus the needs line when anything is noticeable ('' when off). */
export function getNeedsSection(chat = getContext().chat) {
    const settings = getSettings();
    if (!needsActive(settings)) return '';
    return needsSection(getNeedsState(chat), describeOptions(settings));
}

/** Everything the brief distiller gets as context (never restated by it). */
export function getNeedsDistillContext(chat = getContext().chat) {
    return getNeedsSection(chat);
}

/** Sound hooks: one DOM event per level crossing. */
export function emitNeedLevelEvents(changes) {
    for (const change of changes ?? []) {
        document.dispatchEvent(new CustomEvent('smarttavern:needlevel', { detail: { actor: change.actor, need: change.need, from: change.fromLevel, to: change.toLevel } }));
    }
}

async function saveChat() {
    const context = getContext();
    const save = typeof context.saveChatConditional === 'function' ? context.saveChatConditional : context.saveChat;
    if (typeof save === 'function') await save();
}

// --------------------------------------------------------------------------------------------
// Classifier (background call)
// --------------------------------------------------------------------------------------------

/** Replies the classifier may read: a character's, never user / system / narration / ephemeral. */
function isTrackable(message) {
    return Boolean(message) && !message.is_user && !message.is_system && !message.smarttavern_ephemeral
        && !message.extra?.smarttavernNarration && typeof message.mes === 'string' && message.mes.trim() !== '';
}

// Per chat: classifier runs queue up, so each one reads the snapshot of the previous reply.
const chains = new Map();
let lastToast = 0;

function reportFailure(reason) {
    warn(`needs classifier failed (${reason}); applying ${DEFAULT_ELAPSED} minutes only`);
    activityEntry({ title: `Needs classifier failed — only ${DEFAULT_ELAPSED} minutes applied`, text: String(reason), tone: 'error' });
    const now = Date.now();
    if (now - lastToast < 60000) return;
    lastToast = now;
    toastr.warning(`Life sim: the needs classifier failed (${String(reason).slice(0, 140)}). Only ${DEFAULT_ELAPSED} minutes were applied.`, 'SmartTavern');
}

/** One preset-free call on the needs connection (classifier and card analysis share it). */
export async function callNeedsModel({ system, prompt, signal, settings = getSettings(), maxTokens = 600, validate = null }) {
    const options = {
        signal,
        // Same connection as the scene tracker unless a profile is pinned. Passing `sampling`
        // sends the connection's routing only — never its preset or instruct settings.
        profileId: settings.needsProfileId || settings.sceneTrackerProfileId || '',
        systemPrompt: system,
        prompt,
        maxTokens,
        sampling: { temperature: Math.min(1, Math.max(0, Number.isFinite(Number(settings.needsTemperature)) ? Number(settings.needsTemperature) : 0.1)) },
        checkOutput: false,
        validate: validate ?? (result => /<\s*(act|elapsed|skip)\b/i.test(String(result?.content ?? ''))),
    };
    const send = reasoning => withInternalGeneration(() => generateWithRetry({ ...options, reasoning }));
    try {
        return await send(false);
    } catch (error) {
        // Some models cannot switch thinking off through ST; use them as they are rather than fail.
        if (error?.reasoningControl) return send(null);
        throw error;
    }
}

/**
 * Hook after a finalized character reply (same place as maybeTrackScene). Fire-and-forget:
 * the returned promise never rejects and nothing awaits it in the chat flow.
 */
export function maybeTrackNeeds(message) {
    try {
        if (!needsActive(getSettings()) || !isTrackable(message)) return Promise.resolve();
        const key = String(getContext().chatId ?? '');
        const next = (chains.get(key) ?? Promise.resolve())
            .then(() => runNeedsClassifier(message))
            .then(() => {}, error => warn('background needs tracking failed', error));
        chains.set(key, next);
        next.then(() => { if (chains.get(key) === next) chains.delete(key); });
        return next;
    } catch (error) {
        warn('needs tracker check failed', error);
        return Promise.resolve();
    }
}

/**
 * One classifier run for `message`: its snapshot is computed from the state BEFORE the message
 * (never stacked on an older swipe's result) and stored on it. The result is discarded when the
 * chat changed or the reply was edited / swiped while the model was thinking.
 */
export async function runNeedsClassifier(message) {
    const context = getContext();
    const chat = context.chat ?? [];
    const index = chat.lastIndexOf(message);
    if (index < 0 || !isTrackable(message)) return null;
    const settings = getSettings();
    if (!needsActive(settings)) return null;
    const { names, user, char } = needsActorNames(settings, message.name);
    if (!names.length) return null;
    const sourceText = message.mes;
    const swipeId = message.swipe_id;
    const isCurrentChat = captureChatScope();
    const control = createGenerationControl();
    const maxMinutes = Number(settings.needsMaxTurnMinutes) > 0 ? Number(settings.needsMaxTurnMinutes) : DEFAULT_MAX_TURN_MINUTES;
    try {
        activityStart({ status: 'Tracking needs' });
        const prior = getNeedsState(chat, { before: index });
        const lastUser = [...chat.slice(0, index)].reverse().find(item => item?.is_user && !item.is_system)?.mes ?? '';
        const { system, prompt } = buildNeedsPrompt({
            user, char: message.name || char, actors: names, clockText: clockText(prior.clock), lastUser, reply: sourceText, maxMinutes,
        });
        let parsed = null;
        let failure = '';
        try {
            const result = await callNeedsModel({ system: system || NEEDS_SYSTEM, prompt, signal: control.signal, settings });
            const raw = String(result?.content ?? '');
            activityEntry({ title: `Needs payload · ${raw.length} chars`, tone: 'info', text: raw });
            parsed = parseNeedsOutput(raw, { actors: names, maxMinutes, user, char });
            if (!parsed.ok) failure = 'the model returned no tags';
        } catch (error) {
            if (isAbortError(error)) {
                activityEnd({ ok: true, summary: 'Needs tracking cancelled' });
                return null;
            }
            failure = String(error?.message ?? error);
        }
        if (!isCurrentChat() || context.chat?.[index] !== message || message.mes !== sourceText || message.swipe_id !== swipeId) {
            activityEnd({ ok: true, summary: 'Needs result discarded — chat or reply changed' });
            return null;
        }
        if (failure) {
            reportFailure(failure);
            parsed = { actions: [], elapsedMinutes: DEFAULT_ELAPSED };
        }
        // Re-read the prior state now: an earlier queued run may have stored its snapshot meanwhile.
        const base = getNeedsState(context.chat, { before: index });
        const { state, changes, elapsed } = applyTurn(base, {
            actions: parsed.actions, elapsedMinutes: parsed.elapsedMinutes, actors: names, ...coreOptions(settings),
        });
        attachNeedsSnapshot(message, state);
        await saveChat();
        emitNeedLevelEvents(changes);
        notifyNeedsChanged();
        const summary = `Needs: ${formatMinutes(elapsed)} → ${clockText(state.clock)}${parsed.actions.length ? ` · ${parsed.actions.map(action => `${action.who} ${action.do}`).join(', ')}` : ''}`;
        activityEntry({ title: summary, tone: failure ? 'error' : 'info', text: changes.map(change => `${change.actor} ${change.need}: L${change.fromLevel} → L${change.toLevel}`).join('\n') || undefined });
        log(`needs: ${summary}`);
        activityEnd({ ok: !failure, summary });
        return { state, changes, elapsed };
    } catch (error) {
        activityFail(`Needs tracking failed — ${error?.message ?? error}`);
        activityEnd({ ok: false, summary: 'Needs tracking failed' });
        throw error;
    } finally {
        control.dispose();
    }
}

// --------------------------------------------------------------------------------------------
// Manual actions (slash commands)
// --------------------------------------------------------------------------------------------

/**
 * Records player-issued actions as a manual adjustment on the latest chat message
 * (extra.smarttavern_needs_manual, kept apart from the classifier's snapshot and re-applied
 * over it, so an in-flight or later classifier run never erases it). The adjustment belongs
 * to that message's active swipe: deleting the message drops it, and swiping or regenerating
 * it recomputes from the state before the message without the adjustment.
 * @returns {Promise<{ ok: boolean, error?: string, state?: object, changes?: object[], elapsed?: number }>}
 */
export async function applyManualNeeds({ actions = [], minutes = 0 } = {}) {
    const settings = getSettings();
    if (!needsActive(settings)) return { ok: false, error: 'The life sim is off. Enable it under Settings → Life sim.' };
    const context = getContext();
    const chat = context.chat ?? [];
    let target = -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i] && !chat[i].is_system && !chat[i].smarttavern_ephemeral && typeof chat[i].mes === 'string') { target = i; break; }
    }
    if (target < 0) return { ok: false, error: 'There is no message to attach the change to yet.' };
    const { names } = needsActorNames(settings);
    const { changes, elapsed } = applyTurn(getNeedsState(chat), { actions, elapsedMinutes: minutes, actors: names, ...coreOptions(settings) });
    appendManual(chat[target], { actions, minutes, at: Date.now() });
    await saveChat();
    emitNeedLevelEvents(changes);
    notifyNeedsChanged();
    return { ok: true, state: getNeedsState(chat), changes, elapsed };
}
