// SmartTavern — refinement pipeline and the manifest-registered generation interceptor.
//
// SillyTavern drafts the reply first; the enabled refinement passes then run strictly
// sequentially against that fresh reply, each one editing the previous draft (surgical
// patches or full rewrites). The interceptor only marks real generations so refinement
// (and the veil) never touches a message that is merely re-rendered.
import { getContext } from '../../../../extensions.js';
import {
    warn, getSettings,
    cardText, chatExcerpt, charKey, getChatStore, getStoredProfile,
    resolveTargetChar, resolveMemberByMessageName, getMainCharacter, isPlainObject,
    substituteParamsSafe, captureChatScope,
} from './state.js';
import { generateWithRetry, withInternalGeneration, isInternalGeneration, createGenerationControl, isAbortError, throwIfAborted } from './gen.js';
import { bootstrapProfile, serializeProfile } from './profiles.js';
import { activityStart, activityStatus, activityEntry, activityFail, activityEnd, activitySteps, activityStepState, activityRefinementControls } from './progress.js';
import { refinementPhase, refinementIssues, hasRefinedPayload, parseDraftEdits, editIssues, applyDraftEdits, numberedDraft, paragraphBlocks, stripThinkBlocks } from './refinement-checks.js';
import { applyVeil, setVeilStep, setVeilStatus, revealVeil, dismissVeil, armPreVeil } from './veil.js';
import { TRIAGE_NAME, TRIAGE_SYSTEM, passLabel, passTrigger, triagePassList, parseTriage, formatFindings, selectTriagedSteps } from './triage-core.js';

const MACRO_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;

const REFINEMENT_SYSTEM = 'You are a surgical prose editor and continuity auditor for an interactive fiction platform. Make only the targeted adjustments requested by the user prompt while preserving the original scene events, pacing, and structure. Output only the final revised reply (or the requested XML tags) with no meta-commentary or preamble.';

// Surgical passes ('editMode: surgical'): the draft arrives as numbered paragraphs
// (<p id="1">…) and the model returns exact text replacements, paragraph edits,
// deletions or insertions. Unchanged text stays in the locally held draft.
// Unchanged paragraphs are never re-emitted, so a pass that touches 10% of the
// reply costs a fraction of a full rewrite's output tokens — this is the whole
// point of the mode: drastically faster passes. <audit>PASS</audit> keeps the
// draft. Tag-based (never JSON) so reasoning models cannot corrupt a payload.
const SURGICAL_SYSTEM = 'You are a surgical prose editor for an interactive fiction platform. The draft reply is provided as numbered paragraphs (<p id="1">, <p id="2">, …). Make only the targeted adjustments requested by the user prompt. Prefer <replace id="N"><find>exact original text</find><with>replacement text</with></replace> to change a phrase or sentence within paragraph N. Copy <find> exactly, including whitespace and markup; it must match exactly once in that paragraph. Include more context if ambiguous. Multiple replacements in one paragraph must not overlap and must refer to the original draft. An empty <with></with> deletes the matched chunk. Use <edit id="N">…</edit> for a complete paragraph replacement only when most of it needs rewriting; never mix it or <delete> with replacements for the same paragraph. Output <delete id="N"/> to remove a paragraph, and <insert after="N">…</insert> (or <insert after="end">) to add a new one. Ids must match the draft exactly. Never quote or re-output paragraphs you are not changing: unchanged paragraphs must not appear in your output at all. Do not output audit explanations. If nothing needs changing, output <audit>PASS</audit> only. Output only the requested tags with no meta-commentary or preamble.';

// Characters whose bootstrap already failed this session — no retry spam per generation.
const failedBootstraps = new Set();

// Most recent refinement run (generation or dry run), shown in the panel's Results tab.
let lastRefinementRun = null;


// Refinement runs detached from the render event, so in group chats the next member's
// reply can render while the previous member is still being refined. Runs are chained
// instead of dropped; `refinementPending` counts active + queued runs.
let refinementChain = Promise.resolve();
let refinementPending = 0;
let activeRefinement = null;

/** Accept the last completed pass and discard the currently running pass. */
export function stopRefinement() {
    if (!activeRefinement) return false;
    activeRefinement.accepted = true;
    activeRefinement.cancel();
    return true;
}

/** Discard only the active pass, then continue with the last accepted draft. */
export function skipRefinementStep() {
    const pass = activeRefinement?.pass;
    if (!pass || pass.signal.aborted) return false;
    pass.skipped = true;
    pass.cancel();
    return true;
}

async function reviewRefinementPass(label, reasons, output, signal, reviewing = false) {
    throwIfAborted(signal);
    const context = getContext();
    const content = document.createElement('div');
    const heading = document.createElement('h3');
    heading.textContent = `${reviewing ? 'Review failed pass' : 'Refinement pass rejected'} · ${label}`;
    const body = document.createElement('p');
    body.textContent = `${reasons.join(' ')} The last accepted draft has been kept.${reviewing && !output ? ' Accept will keep that draft because no output was returned.' : ''}`;
    content.append(heading, body);
    if (reviewing) {
        const draft = document.createElement('pre');
        draft.className = 'smarttavern_review_draft';
        draft.textContent = output || '(No output returned)';
        content.append(draft);
    }
    const popup = new context.Popup(content, context.POPUP_TYPE.CONFIRM, '', {
        okButton: reviewing ? 'Accept' : 'Retry pass', cancelButton: 'Skip Pass',
        customButtons: [{ text: reviewing ? 'Retry' : 'Review', result: context.POPUP_RESULT.CUSTOM1 }],
        defaultResult: reviewing ? context.POPUP_RESULT.CUSTOM1 : context.POPUP_RESULT.AFFIRMATIVE,
        wide: reviewing, leftAlign: reviewing,
    });
    const cancel = () => { void popup.complete(context.POPUP_RESULT.CANCELLED); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
        const result = await popup.show();
        throwIfAborted(signal);
        if (result === context.POPUP_RESULT.CUSTOM1) {
            if (reviewing) return 'retry';
            signal.removeEventListener('abort', cancel);
            return await reviewRefinementPass(label, reasons, output, signal, true);
        }
        if (result === context.POPUP_RESULT.AFFIRMATIVE) return reviewing ? 'accept' : 'retry';
        return 'skip';
    } finally {
        signal.removeEventListener('abort', cancel);
    }
}

// Fresh-reply tracking: the interceptor bumps `generationEpoch` on every real
// generation, so refinement can tell a freshly generated reply apart from an existing
// message that is merely being (re-)rendered — chat loads, scrollback and the greeting
// of a brand-new chat must never be refined or veiled.
let generationEpoch = 0;
let refinedEpoch = 0;

export function markFreshGeneration() {
    generationEpoch++;
    // 1:1 chats: a new generation makes the running refinement stale (its epoch check
    // would stop it after the in-flight pass anyway). Cancel it now so the queued
    // refinement of the new reply does not wait for that pass. Group chats keep it:
    // the next member's reply is a different message.
    if (activeRefinement && !getContext().groupId) activeRefinement.cancel();
}

export function hasFreshReply() {
    return generationEpoch > refinedEpoch;
}

export function cancelFreshReply() {
    generationEpoch++;
    refinedEpoch = generationEpoch;
}

/** Consumes the fresh-reply mark; false when this render did not follow a generation. */
function consumeFreshReply() {
    if (!hasFreshReply()) return false;
    refinedEpoch = generationEpoch;
    return true;
}

export function isRefinementBusy() {
    return refinementPending > 0;
}

export function getLastRunResults() {
    return { refinement: lastRefinementRun };
}

function recordLastRun(result, source) {
    lastRefinementRun = {
        char: result.char,
        profile: result.profile,
        stepOutputs: result.stepOutputs,
        stepStats: result.stepStats ?? [],
        injectionText: result.injectionText ?? '',
        notices: result.notices ?? [],
        source,
        at: Date.now(),
    };
    return result;
}

function bootstrapKey(char) {
    const context = getContext();
    return JSON.stringify([context.groupId ?? context.characterId, context.chatId ?? 'no-chat', charKey(char)]);
}

export function resetBootstrapFailures() {
    failedBootstraps.clear();
}

// --------------------------------------------------------------------------------------------

/**
 * Rewrites an echoed numbered draft back to plain text. A paragraph wrapped as
 * <p id="N">…</p> (close tag optional) becomes its inner text; wrappers joined
 * by blank lines keep that layout naturally. Wrappers around an unchanged draft
 * must vanish before the text is shown or saved.
 */
function stripNumberedParagraphs(text) {
    if (!/<p\s+id\s*=/i.test(text)) return text;
    return text.replace(/<p\s+id\s*=\s*["']?\s*\d+\s*["']?\s*>([\s\S]*?)(?:<\/p\s*>|$)/gi, (whole, inner) => inner.trim());
}

/**

/**
 * Builds the resolver for SmartTavern macros. Unknown macros return null so they are left
 * intact for SillyTavern's own substitution pass.
 *
 * `step` (optional) carries a per-pass `lookback` override for {{chat}}. `stepsList` is the
 * pass list behind {{step:Name}} / {{steps}}. `currentDraft` / `originalDraft` feed
 * {{draft}} / {{original_draft}}; `draftMessageId` excludes the message being refined from
 * chat excerpts so the draft is never duplicated inside {{chat}}. `draftPlain` is the
 * unrendered working draft: surgical passes pass the numbered rendering as `currentDraft`
 * and the plain text as `draftPlain`, so {{draft}} shows the numbered paragraphs while
 * {{draft_plain}} / {{draft_paragraphs}} still resolve usefully. `findings` (a string) feeds
 * {{findings}} in passes that triage flagged; `triagePasses` feeds {{passes}} in the triage prompt.
 */
export function makeMacroResolver({ char, profile, chat, stepOutputs, settings, step = null, stepsList = null, currentDraft = null, originalDraft = null, draftPlain = null, draftMessageId = null, findings = null, triagePasses = null }) {
    const fieldLookup = new Map((settings.fields ?? []).map(f => [String(f?.name ?? '').trim().toLowerCase(), String(f?.name ?? '')]));
    const list = Array.isArray(stepsList) ? stepsList : (Array.isArray(settings.refinementSteps) ? settings.refinementSteps : []);
    const stepLookup = new Map(list.map(s => [String(s?.name ?? '').trim().toLowerCase(), String(s?.name ?? '')]));
    const excerptChat = (draftMessageId != null && Array.isArray(chat))
        ? chat.filter((_message, index) => index !== draftMessageId)
        : chat;
    const isCount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
    const lookback = isCount(step?.lookback) ? Math.round(step.lookback) : (settings.chatLookback ?? 24);

    return (macro) => {
        const raw = String(macro ?? '').trim();
        const m = raw.toLowerCase();
        const context = getContext();
        if (m === 'char') return char?.name ?? '';
        if (m === 'user') return context.name1 ?? 'User';
        if (m === 'card') return cardText(char);
        if (m === 'draft') return currentDraft ?? '';
        // {{draft_plain}}: the working draft without the numbered-paragraph
        // rendering surgical passes apply to {{draft}}.
        if (m === 'draft_plain') return draftPlain ?? currentDraft ?? '';
        // {{draft_paragraphs}}: the numbered rendering even in full-rewrite passes
        // (identical to {{draft}} in surgical mode).
        if (m === 'draft_paragraphs') {
            const base = draftPlain ?? currentDraft;
            return base ? numberedDraft(base) : '';
        }
        if (m === 'original_draft') return originalDraft ?? '';
        if (m === 'definitions') return serializeProfile(profile, settings.fields ?? []) || '(no profile stored yet)';
        if (m === 'chat') return chatExcerpt(excerptChat, lookback);
        const chatN = m.match(/^chat:(\d+)$/);
        if (chatN) return chatExcerpt(excerptChat, Number(chatN[1]));
        if (m === 'steps') return stepBlocks(list, stepOutputs).join('\n\n') || '(no step outputs yet)';
        // Triage: this pass's findings (empty without triage) / the assignable pass list.
        if (m === 'findings') return findings ?? '';
        if (m === 'passes' && triagePasses !== null) return triagePasses;
        if (m.startsWith('field:')) {
            const canonical = fieldLookup.get(raw.slice(6).trim().toLowerCase());
            const value = canonical ? profile?.fields?.[canonical] : undefined;
            return typeof value === 'string' ? value : '';
        }
        if (m.startsWith('step:')) {
            const canonical = stepLookup.get(raw.slice(5).trim().toLowerCase());
            const value = canonical ? stepOutputs?.[canonical] : undefined;
            return typeof value === 'string' ? value : '';
        }
        return null;
    };
}

export function expandMacros(template, resolve) {
    return String(template ?? '').replace(MACRO_RE, (whole, inner) => {
        const value = resolve(inner);
        return (value === null || value === undefined) ? whole : String(value);
    });
}

/** "[Name]\noutput" blocks for every enabled pass with non-empty output, in list order. */
function stepBlocks(stepsList, stepOutputs) {
    const parts = [];
    for (const step of (Array.isArray(stepsList) ? stepsList : [])) {
        if (!step || step.enabled === false) continue;
        const output = String(stepOutputs?.[step.name] ?? '').trim();
        if (!output) continue;
        parts.push(`[${step.name}]\n${output}`);
    }
    return parts;
}

// --------------------------------------------------------------------------------------------
// Refinement pipeline (post-generation multi-pass reply editing)
// --------------------------------------------------------------------------------------------

/**
 * The refinement pass list that actually runs: the enabled user passes with a prompt.
 * Single source of truth for everything that enumerates passes: runRefinementPipeline,
 * the interceptor's pre-veil check, chips and veil names.
 */
export function effectiveRefinementSteps(settings) {
    return (Array.isArray(settings.refinementSteps) ? settings.refinementSteps : [])
        .filter(s => s && s.enabled !== false && String(s?.prompt ?? '').trim())
        .map(s => ({ ...s }));
}

/** 'auto' (triage decides), 'always' (every fresh reply) or 'manual' (only when the user runs it). */
export function refinementPassTrigger(step) {
    return passTrigger(step);
}

/** The passes that may run after a fresh reply (triggers 'auto' and 'always'). */
export function autoRefinementSteps(settings) {
    return effectiveRefinementSteps(settings).filter(s => refinementPassTrigger(s) !== 'manual');
}

/** True when a run over `steps` starts with a triage call: triage on, and at least one pass it can decide. */
export function triageActive(settings, steps, { manual = false } = {}) {
    return Boolean(settings?.triageEnabled) && !manual && steps.some(step => refinementPassTrigger(step) === 'auto');
}

export function hasAutoRefinementPasses(settings) {
    return autoRefinementSteps(settings).length > 0;
}

/** Names of the enabled user passes (manual and auto) a manual run can pick from. */
export function manualRefinementPassNames(settings = getSettings()) {
    return effectiveRefinementSteps(settings).filter(s => !s.builtin).map(s => s.name || 'Unnamed pass');
}

/**
 * Steps a run executes. Manual runs: exactly the named passes, in configured order, regardless of
 * trigger. Dry runs preview every effective pass (the automatic ones when triage is on).
 * Automatic runs: the 'auto' and 'always' passes (triage may then drop unflagged 'auto' ones).
 */
function selectRefinementSteps(settings, { passes = null, manual = false, dryRun = false, guide = '' } = {}) {
    if (guide) return [guidedRefinementStep(settings, guide)];
    if (manual) {
        const wanted = new Set((passes ?? []).map(n => String(n).trim().toLowerCase()));
        return effectiveRefinementSteps(settings).filter(s => wanted.has(String(s.name || 'Unnamed pass').trim().toLowerCase()));
    }
    // A dry run previews every pass; with triage it previews what an automatic run would do.
    return dryRun && !settings.triageEnabled ? effectiveRefinementSteps(settings) : autoRefinementSteps(settings);
}

export const GUIDED_PASS_NAME = 'Guided';

/**
 * The one-off surgical pass of a guided run: the user's typed instructions travel as its
 * {{findings}}. Without its own profile it uses the first enabled pass's profile.
 */
export function guidedRefinementStep(settings, guide) {
    const fallbackProfile = effectiveRefinementSteps(settings).find(s => s.profileId)?.profileId ?? '';
    return {
        name: GUIDED_PASS_NAME, builtin: true, enabled: true, role: 'assistant', editMode: 'surgical', trigger: 'manual',
        prompt: settings.guidedPrompt, profileId: settings.guidedProfileId || fallbackProfile,
        lookback: settings.guidedLookback, reasoning: settings.guidedReasoning === true,
        sampling: settings.guidedSampling ?? {}, findings: String(guide).trim(),
    };
}

/**
 * Guided refinement: one surgical pass applies what the user typed to any character
 * message. Same rules as a manual run (no fresh reply needed, no triage).
 */
export async function runGuidedRefinement(messageId, instructions) {
    const settings = getSettings();
    const guide = String(instructions ?? '').trim();
    if (!guide) { toastr.warning('Type what should change in the reply.', 'SmartTavern'); return null; }
    if (!settings.enabled) { toastr.warning('SmartTavern is disabled.', 'SmartTavern'); return null; }
    if (isRefinementBusy()) { toastr.warning('A refinement is already running.', 'SmartTavern'); return null; }
    const result = await runRefinementPipeline(messageId, { guide });
    if (!result) toastr.warning('Could not refine that message.', 'SmartTavern');
    return result;
}

/**
 * Manual refinement of any character message with the chosen passes (names, or null/'all' for
 * every enabled pass). Toasts when busy or nothing matches; never runs the profile auto-update.
 */
export async function runManualRefinement(messageId, passNames = null) {
    const settings = getSettings();
    if (!settings.enabled) { toastr.warning('SmartTavern is disabled.', 'SmartTavern'); return null; }
    if (isRefinementBusy()) { toastr.warning('A refinement is already running.', 'SmartTavern'); return null; }
    const all = manualRefinementPassNames(settings);
    const names = Array.isArray(passNames) && passNames.length ? passNames : all;
    if (!names.length) { toastr.warning('No refinement passes are enabled.', 'SmartTavern'); return null; }
    const result = await runRefinementPipeline(messageId, { passes: names });
    if (!result) toastr.warning('Could not refine that message.', 'SmartTavern');
    return result;
}

/** Strips audit blocks, stray refinement tags, reasoning blocks and a surrounding code fence. */
function stripRefinedNoise(text) {
    let out = stripThinkBlocks(String(text ?? '')).trim();
    const fenced = out.match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
    if (fenced) out = fenced[1].trim();
    out = out.replace(/<audit>[\s\S]*?<\/audit>/gi, '');
    out = out.replace(/<\/?(?:revised_reply|final_reply|audit)>/gi, '');
    // Repair: paragraphs echoed as the numbered <p id="N">…</p> draft (or wrapped
    // inside a full rewrite) recover their plain text.
    out = stripNumberedParagraphs(out);
    return out.trim();
}

/**
 * Extracts the refined reply from a refinement pass. Models may reason inside
 * <audit>...</audit> first; only the <revised_reply>/<final_reply> payload (or the
 * cleaned raw output) becomes the new draft. `<audit>PASS</audit>` keeps the draft.
 *
 * `blocks` switches the pass into surgical mode: the output is parsed as an
 * <edit>/<delete>/<insert> patch against the numbered draft instead, applied on
 * top of `fallbackDraft`'s paragraph structure. A patch that fails validation is
 * ignored (the caller surfaces it through the retry/review flow); a full
 * <revised_reply> inside a surgical pass is still honored as an escape hatch.
 */
export function extractRefinedDraft(rawOutput, fallbackDraft, { blocks = null } = {}) {
    const fallback = typeof fallbackDraft === 'string' ? fallbackDraft : String(fallbackDraft ?? '');
    const text = String(rawOutput ?? '').trim();
    if (!text) return fallback;
    if (blocks) {
        const patch = parseDraftEdits(text);
        if (!editIssues(patch, blocks).length) {
            const patched = applyDraftEdits(patch, blocks);
            if (patched) return patched;
        }
        return fallback;
    }
    const wrapped = text.match(/<revised_reply>([\s\S]*?)<\/revised_reply>/i)
        ?? text.match(/<final_reply>([\s\S]*?)<\/final_reply>/i);
    if (wrapped) return stripRefinedNoise(wrapped[1]) || fallback;
    if (/<audit>\s*PASS\s*<\/audit>/i.test(text)) return fallback;
    return stripRefinedNoise(text) || fallback;
}

/** Last non-hidden character message with content; the refinement draft candidate. */
export function findLastCharacterMessage(chatArr) {
    if (!Array.isArray(chatArr)) return null;
    for (let i = chatArr.length - 1; i >= 0; i--) {
        const message = chatArr[i];
        if (!message || message.is_user || message.is_system || message.is_hidden) continue;
        if (String(message.mes ?? '').trim()) return message;
    }
    return null;
}

/** Persists the chat with the conditional save when the build provides it. */
async function saveRefinedChat() {
    const context = getContext();
    const save = typeof context.saveChatConditional === 'function' ? context.saveChatConditional : context.saveChat;
    if (typeof save === 'function') await save();
}

/** Re-renders the refined message in the chat DOM, then persists the chat. */
async function updateRefinedMessage(messageId, message) {
    const context = getContext();
    if (typeof context.updateMessageBlock === 'function') {
        context.updateMessageBlock(messageId, message);
    } else {
        // Fallback for builds without updateMessageBlock on the context object.
        const $mes = $(`#chat .mes[mesid="${messageId}"]`);
        const $text = $mes.find('.mes_text');
        if ($text.length && typeof context.messageFormatting === 'function') {
            $text.empty().append(context.messageFormatting(
                message.mes, message.name, message.is_system, message.is_user, messageId,
            ));
        }
    }
    await saveRefinedChat();
}

/** Append a revision with matching metadata, preserving existing alternative replies. */
function appendRefinementSwipe(message, draft, originalDraft) {
    if (!Array.isArray(message.swipes) || !message.swipes.length) {
        message.swipes = [originalDraft];
        message.swipe_id = 0;
    }
    if (!Array.isArray(message.swipe_info)) message.swipe_info = [];
    const makeInfo = () => ({
        send_date: message.send_date, gen_started: message.gen_started,
        gen_finished: message.gen_finished,
        extra: JSON.parse(JSON.stringify(message.extra ?? {})),
    });
    for (let index = 0; index < message.swipes.length; index++) {
        message.swipe_info[index] ??= makeInfo();
    }
    message.swipe_info[message.swipes.length] = makeInfo();
    message.swipes.push(draft);
    message.swipe_id = message.swipes.length - 1;
}

/**
 * Runs the enabled refinement passes strictly sequentially against the freshly generated
 * character reply. Every pass receives the current draft via {{draft}} and may return a
 * revised reply; changes are written to the message in place (and appended to the message
 * swipes when `savePassesAsSwipes` is on). With `dryRun: true` nothing is mutated — the final
 * revision is only previewed in the Results tab.
 *
 * Refinement (and its veil) only ever runs for a fresh generation — see
 * `markFreshGeneration`/`consumeFreshReply`. A dry run may be requested at any time.
 *
 * @param {number} messageId Index of the draft message inside `context.chat`
 * @param {{dryRun?: boolean, bootstrap?: boolean}} [options]
 * @returns {Promise<{char, profile, stepOutputs, stepStats, workingDraft, changed}|null>}
 */
export function runRefinementPipeline(messageId, { dryRun = false, bootstrap = true, passes = null, guide = '' } = {}) {
    const settings = getSettings();
    guide = dryRun ? '' : String(guide ?? '').trim();
    // `passes` (array of pass names) marks a MANUAL run: it works on any character
    // message, needs no fresh reply, ignores the refinement master toggle and each
    // pass's trigger, and may re-refine an already refined message.
    // `guide` (typed instructions) is a manual run of the one-off guided pass.
    const manual = !dryRun && (Array.isArray(passes) || Boolean(guide));
    // Every non-dry-run early exit must take down a pre-veil (see armPreVeil) so the
    // message can never stay blurred; dismissVeil is a no-op when no veil is active.
    const bail = () => {
        if (!dryRun) dismissVeil(messageId);
        return Promise.resolve(null);
    };
    if (!settings.enabled || (!manual && !settings.refinementEnabled) || isInternalGeneration()) return bail();
    // Fresh generations only: an existing message re-rendered (new chat load, scrollback)
    // must never be refined or veiled. The mark is consumed now, synchronously, so a
    // re-fired render event cannot enqueue the same reply twice.
    // Invalid targets (user/system/hidden/narration messages, already refined, no
    // character) must not burn the mark either; checked again at run time below.
    if (!refinementTarget(messageId, dryRun, manual)) return bail();
    if (manual) {
        if (!selectRefinementSteps(settings, { passes, manual, guide }).length) return bail();
    } else if (!dryRun) {
        if (!consumeFreshReply()) return bail();
        // Only manual passes enabled: nothing runs automatically (the veil never armed).
        if (!hasAutoRefinementPasses(settings)) return bail();
    }
    refinementPending++;
    const run = refinementChain.then(async () => {
        try {
            return await runRefinementNow(messageId, { dryRun, bootstrap, passes, manual, guide });
        } finally {
            // Early exits skip the inner finally; revealVeil already removed the entry of
            // a completed run, so this never cuts a reveal animation short.
            if (!dryRun) dismissVeil(messageId);
            refinementPending--;
        }
    });
    refinementChain = run.catch(() => null);
    return run;
}

/** The draft message and its character when a refinement may run on `messageId`, else null. */
function refinementTarget(messageId, dryRun, manual = false) {
    const context = getContext();
    const arr = context.chat ?? [];
    const message = Number.isInteger(messageId) ? arr[messageId] : null;
    if (!message || message.is_user || message.is_system || message.is_hidden) return null;
    if (!String(message.mes ?? '').trim()) return null;
    // Refined once already: swipe views and re-renders must not refine again.
    if (!dryRun && !manual && isPlainObject(message.extra) && message.extra.smarttavernRefined) return null;
    const char = context.groupId
        ? (resolveMemberByMessageName(message.name) ?? resolveTargetChar(arr))
        : (getMainCharacter() ?? resolveTargetChar(arr));
    return char ? { arr, message, char } : null;
}

/**
 * The triage call: reads the numbered draft and reports findings per 'auto' pass. Never
 * throws for a bad answer: an error, a skip or an unusable answer comes back with
 * `triage.ok === false` so the caller fails open. Returns null only when the draft went
 * stale (chat change, edit, swipe) and the whole run must stop; aborts propagate.
 */
async function runTriage({ char, profile, arr, messageId, settings, steps, draft, originalDraft, control, isCurrentDraft, markTriage }) {
    const startedAt = Date.now();
    const candidates = steps.filter(step => refinementPassTrigger(step) === 'auto');
    const names = candidates.map(passLabel);
    const passControl = createGenerationControl();
    const cancelPass = () => passControl.cancel();
    control.signal.addEventListener('abort', cancelPass, { once: true });
    if (control.signal.aborted) passControl.cancel();
    control.pass = passControl;
    activityRefinementControls({ onSkip: () => { passControl.skipped = true; passControl.cancel(); }, onEnough: () => { control.accepted = true; control.cancel(); } });
    markTriage('running');
    activityStatus(`${TRIAGE_NAME} · reading the draft`);
    setVeilStatus(messageId, `${TRIAGE_NAME} · reading the draft`);
    const fail = (reason, output = '') => {
        markTriage('failed');
        activityEntry({ title: `${TRIAGE_NAME} unusable · running every automatic pass`, text: [reason, output].filter(Boolean).join('\n\n'), tone: 'error' });
        return { triage: { ok: false, pass: false, findings: {}, unknown: [] }, output, reason,
            stat: { name: TRIAGE_NAME, chars: output.length, elapsedMs: Date.now() - startedAt, failed: true, issues: [reason] } };
    };
    try {
        const resolve = makeMacroResolver({
            char, profile, chat: arr, stepOutputs: {}, settings, stepsList: candidates,
            step: { lookback: settings.triageLookback },
            currentDraft: numberedDraft(draft), draftPlain: draft, originalDraft, draftMessageId: messageId,
            triagePasses: triagePassList(candidates),
        });
        let output = '';
        try {
            const result = await withInternalGeneration(() => generateWithRetry({
                signal: passControl.signal,
                profileId: settings.triageProfileId || '',
                systemPrompt: TRIAGE_SYSTEM,
                sampling: settings.triageSampling ?? {},
                reasoning: settings.triageReasoning === true,
                prompt: substituteParamsSafe(expandMacros(settings.triagePrompt, resolve)),
                maxTokens: settings.stepMaxTokens,
                checkOutput: false,
            }));
            throwIfAborted(passControl.signal);
            output = String(result?.content ?? '').trim();
        } catch (error) {
            if (isAbortError(error)) {
                if (passControl.skipped && !control.signal.aborted) {
                    if (!isCurrentDraft()) return null;
                    return fail('Skipped by you.');
                }
                throw error;
            }
            if (!isCurrentDraft()) return null;
            return fail(`Generation failed: ${error?.message ?? error}`);
        }
        if (!isCurrentDraft()) return null;
        const triage = parseTriage(output, names);
        if (!triage.ok) return fail(triage.unknown.length ? `Findings named unknown passes (${triage.unknown.join(', ')}).` : 'No findings and no PASS in the answer.', output);
        const flagged = Object.keys(triage.findings);
        markTriage('done');
        activityEntry({
            title: `${TRIAGE_NAME} · ${((Date.now() - startedAt) / 1000).toFixed(1)}s · ${triage.pass ? 'no pass needed' : `flagged ${flagged.join(', ')}`}`,
            text: [output, ...(triage.unknown.length ? [`Ignored findings for unknown passes: ${triage.unknown.join(', ')}`] : [])].join('\n\n'),
        });
        return { triage, output, reason: '', stat: { name: TRIAGE_NAME, chars: output.length, elapsedMs: Date.now() - startedAt, failed: false } };
    } finally {
        control.signal.removeEventListener('abort', cancelPass);
        passControl.dispose();
        control.pass = null;
        activityRefinementControls();
    }
}

async function runRefinementNow(messageId, { dryRun, bootstrap, passes = null, manual = false, guide = '' }) {
    const context = getContext();
    const isCurrentChat = captureChatScope();
    const epoch = generationEpoch;
    const settings = getSettings();
    if (!settings.enabled || (!manual && !settings.refinementEnabled)) return null;
    if (isInternalGeneration()) return null;

    // Validity is judged at run time: a queued run sees the chat as it is now.
    const target = refinementTarget(messageId, dryRun, manual);
    if (!target) return null;
    const { arr, message, char } = target;
    const originalDraft = String(message.mes ?? '').trim();
    let expectedDraft = message.mes;
    let expectedSwipe = message.swipe_id;
    const isCurrentDraft = () => isCurrentChat() && arr[messageId] === message
        && message.mes === expectedDraft && message.swipe_id === expectedSwipe
        && settings.enabled && (manual || settings.refinementEnabled)
        // Group chats: the next member's generation bumps the epoch while this member is
        // still being refined; message identity, text and swipe checks already guard
        // against swipes and regenerates there.
        && (dryRun || !!context.groupId || generationEpoch === epoch);

    const steps = selectRefinementSteps(settings, { passes, manual, dryRun, guide });
    // Triage occupies chip 0 when it runs; pass chips follow it.
    const triaging = triageActive(settings, steps, { manual });
    const chipOffset = triaging ? 1 : 0;
    const chipNames = [...(triaging ? [TRIAGE_NAME] : []), ...steps.map(passLabel)];
    const control = createGenerationControl();
    control.accepted = false;
    if (!dryRun) activeRefinement = control;

    // Veiled mode blurs the rendered draft until the final pass lands. The veil goes up
    // BEFORE the optional bootstrap so a first-reply draft is never readable "for free"
    // while the profile compiles. Dry runs preview from the panel and never veil the
    // chat. A veiled run also saves only draft + final as swipes — per-pass swipes would
    // reintroduce the spoiler in one click.
    const veiled = !dryRun && settings.refinementDisplay === 'veiled' && steps.length > 0 && applyVeil(messageId, {
        names: chipNames,
        allowPeek: settings.veilAllowPeek !== false,
        onEnough: stopRefinement,
        onSkip: skipRefinementStep,
    });

    const key = charKey(char);
    const store = getChatStore();
    let profile = null;
    let failed = false;
    let summary = 'No pass changed the reply';
    const stepOutputs = Object.create(null);
    const stepStats = steps.map(step => ({ name: step.name || 'Unnamed pass', chars: 0, elapsedMs: 0, skipped: true }));
    let workingDraft = originalDraft;
    let changed = 0;
    const notices = [];
    let refinementSwipeAdded = false;
    const failureKey = bootstrapKey(char);
    const markStep = (index, state) => {
        activityStepState(index + chipOffset, state);
        if (!dryRun) setVeilStep(messageId, index + chipOffset, state);
    };
    const markTriage = state => {
        activityStepState(0, state);
        if (!dryRun) setVeilStep(messageId, 0, state);
    };
    let triageStat = null;
    let triage = null;

    activityStart({ status: `${dryRun ? 'Refinement dry run' : 'Refining reply'} · ${char.name}`, clearLog: true });
    try {
        if (bootstrap && settings.bootstrapOnFirstMessage && !store.profiles[key] && !failedBootstraps.has(failureKey)) {
            try {
                toastr.info(`SmartTavern is compiling the living profile for ${char.name}…`, 'SmartTavern', { timeOut: 10000 });
                await withInternalGeneration(() => bootstrapProfile(char, { notify: false, signal: control.signal }));
            } catch (error) {
                if (isAbortError(error)) throw error;
                failedBootstraps.add(failureKey);
                warn(`profile bootstrap failed for ${char.name}; continuing without a profile`, error);
            }
        }
        if (!isCurrentDraft()) return null;
        profile = getStoredProfile(key);
        // Profile runs clear the step row, so restore it after bootstrap.
        activitySteps({ names: chipNames });
        activityEntry({
            title: profile
                ? `Living profile loaded — ${Object.keys(profile.fields ?? {}).length} fields`
                : 'No living profile stored yet',
            tone: 'info',
        });

        if (triaging) {
            const result = await runTriage({ char, profile, arr, messageId, settings, steps, draft: workingDraft, originalDraft, control, isCurrentDraft, markTriage });
            if (!result) return null;
            ({ triage, stat: triageStat } = result);
            if (triage.ok) stepOutputs[TRIAGE_NAME] = result.output;
            else notices.push(`${TRIAGE_NAME}: ${result.reason} Every automatic pass ran.`);
        }
        const selected = new Set(selectTriagedSteps(steps, triage));

        // Refinement is inherently sequential: every pass refines the previous draft.
        for (let index = 0; index < steps.length; index++) {
            if (!isCurrentDraft()) return null;
            const step = steps[index];
            const label = passLabel(step);
            if (!selected.has(step)) {
                stepStats[index] = { name: label, chars: 0, elapsedMs: 0, skipped: true, issues: ['Triage found nothing for this pass.'] };
                markStep(index, 'skipped');
                continue;
            }
            // A guided pass carries the user's instructions; others get triage's findings.
            const passFindings = step.findings ?? (triage?.ok ? formatFindings(triage.findings[label]) : '');
            let phase = '';
            const reportProgress = snapshot => {
                if (passControl.signal.aborted || !isCurrentDraft()) return;
                const next = refinementPhase(snapshot);
                if (next === phase) return;
                phase = next;
                const status = `Pass ${index + 1}/${steps.length} · ${label} · ${phase}`;
                activityStatus(status);
                setVeilStatus(messageId, status);
            };
            markStep(index, 'running');
            const startedAt = Date.now();
            const currentDraft = workingDraft;
            const passControl = createGenerationControl();
            const cancelPass = () => passControl.cancel();
            control.signal.addEventListener('abort', cancelPass, { once: true });
            if (control.signal.aborted) passControl.cancel();
            control.pass = passControl;
            activityRefinementControls({ onSkip: () => {
                passControl.skipped = true;
                passControl.cancel();
            }, onEnough: () => { control.accepted = true; control.cancel(); } });
            try {
                // Surgical mode: the draft travels as numbered paragraphs and the
                // model returns only text/paragraph changes (see SURGICAL_SYSTEM).
                // Full mode keeps the classic whole-reply <revised_reply> contract.
                const surgical = step.editMode === 'surgical';
                const draftBlocks = surgical ? paragraphBlocks(currentDraft) : null;
                const resolve = makeMacroResolver({
                    char, profile, chat: arr, stepOutputs, settings,
                    stepsList: steps, step,
                    currentDraft: surgical ? numberedDraft(currentDraft) : currentDraft,
                    draftPlain: currentDraft,
                    originalDraft, draftMessageId: messageId, findings: passFindings,
                });
                // Triage findings reach the pass through {{findings}}, or are appended when its
                // prompt does not place them itself (presets written before triage existed).
                const findingsNote = passFindings && !/\{\{\s*findings\s*\}\}/i.test(String(step.prompt))
                    ? `${step.findings != null ? 'The author wants these changes' : 'Triage findings for this pass'} (fix these; leave everything else as it is unless it is clearly wrong):\n${passFindings}` : '';
                const text = substituteParamsSafe([expandMacros(step.prompt, resolve), findingsNote].filter(Boolean).join('\n\n'));
                let output;
                let extracted;
                let attempts = 0;
                while (true) {
                    attempts++;
                    phase = '';
                    reportProgress({});
                    output = '';
                    extracted = currentDraft;
                    let issues;
                    try {
                        const result = await withInternalGeneration(() => generateWithRetry({
                            signal: passControl.signal,
                            profileId: step.profileId || '',
                            systemPrompt: surgical ? SURGICAL_SYSTEM : REFINEMENT_SYSTEM,
                            sampling: step.sampling ?? {},
                            reasoning: step.reasoning === true,
                            prompt: text,
                            maxTokens: settings.stepMaxTokens,
                            checkOutput: false,
                            onProgress: reportProgress,
                        }));
                        throwIfAborted(passControl.signal);
                        if (!isCurrentDraft()) return null;
                        output = String(result?.content ?? '').trim();
                        extracted = extractRefinedDraft(output, workingDraft, { blocks: draftBlocks });
                        issues = refinementIssues(output, draftBlocks);
                    } catch (error) {
                        if (isAbortError(error)) throw error;
                        issues = [`Generation failed: ${error?.message ?? error}`];
                    }
                    if (!isCurrentDraft()) return null;
                    if (!issues.length) break;
                    activityEntry({ title: `Pass "${label}" rejected`, text: issues.join('\n'), tone: 'error' });
                    stepStats[index] = { name: label, chars: 0, elapsedMs: Date.now() - startedAt, failed: true, attempts, issues };
                    markStep(index, 'failed');
                    activityStatus(`Pass rejected · ${label} · awaiting retry or skip`);
                    setVeilStatus(messageId, `Pass rejected · ${label} · awaiting retry or skip`);
                    const decision = await reviewRefinementPass(label, issues, output, passControl.signal);
                    if (!isCurrentDraft()) return null;
                    if (decision === 'accept') break;
                    if (decision === 'skip') { passControl.skipped = true; passControl.cancel(); }
                    throwIfAborted(passControl.signal);
                    markStep(index, 'running');
                    activityStatus(`Retrying pass ${index + 1}/${steps.length} · ${label}`);
                    setVeilStatus(messageId, `Retrying pass ${index + 1}/${steps.length} · ${label}`);
                }
                control.pass = null;
                activityRefinementControls();
                // A pass that returned no revised payload (bare prose, or only an
                // audit) is a skip, not a revision: keep the last accepted draft
                // rather than adopting untagged output as the reply.
                if (output && !hasRefinedPayload(output, draftBlocks)) {
                    stepOutputs[step.name] = '';
                    stepStats[index] = { name: label, chars: 0, elapsedMs: Date.now() - startedAt, skipped: true, attempts };
                    markStep(index, 'skipped');
                    activityEntry({ title: `Pass "${label}" skipped · no revised reply returned`, tone: 'info', text: output });
                    continue;
                }
                stepOutputs[step.name] = output;
                stepStats[index] = { name: label, chars: output.length, elapsedMs: Date.now() - startedAt, failed: false, attempts };
                markStep(index, 'done');
                // Surgical passes log the edit footprint ("2 of 7 paragraphs") —
                // the whole speed argument of the mode — full passes log chars.
                const patch = draftBlocks ? parseDraftEdits(output) : null;
                const opsLabel = patch?.kind === 'ops'
                    ? `${patch.ops.length} edit(s) across ${new Set(patch.ops.map(op => op.type === 'insert' && op.anchor === 'end' ? 'end' : op.type === 'insert' ? op.anchor : op.id)).size} of ${draftBlocks.length} paragraphs`
                    : 'full rewrite';
                activityEntry({
                    title: `${label} · ${((Date.now() - startedAt) / 1000).toFixed(1)}s · ${draftBlocks ? opsLabel : `${output.length} chars`}`,
                    text: output,
                });
                if (extracted && extracted !== workingDraft) {
                    workingDraft = extracted;
                    changed++;
                    if (!dryRun) {
                        message.mes = workingDraft;
                        if (settings.savePassesAsSwipes && (!veiled || !refinementSwipeAdded)) {
                            appendRefinementSwipe(message, workingDraft, originalDraft);
                            refinementSwipeAdded = true;
                        }
                        // Keep the selected swipe consistent even when saving extra
                        // revisions is disabled; switching away and back must not undo edits.
                        if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)) {
                            message.swipes[message.swipe_id] = workingDraft;
                        }
                        expectedDraft = message.mes;
                        expectedSwipe = message.swipe_id;
                        await updateRefinedMessage(messageId, message);
                        if (!isCurrentDraft()) return null;
                    }
                }
            } catch (error) {
                if (isAbortError(error)) {
                    if (passControl.skipped && !control.signal.aborted && isCurrentDraft()) {
                        stepStats[index] = { ...stepStats[index], name: label, chars: 0, elapsedMs: Date.now() - startedAt, skipped: true };
                        markStep(index, 'skipped');
                        activityEntry({ title: `Pass "${label}" skipped · kept the last accepted draft`, tone: 'info' });
                        continue;
                    }
                    if (!control.accepted || !isCurrentDraft()) return null;
                    stepStats[index] = { name: label, chars: 0, elapsedMs: Date.now() - startedAt, cancelled: true };
                    markStep(index, 'skipped');
                    break;
                }
                warn(`refinement step "${label}" failed`, error);
                stepOutputs[step.name] = '';
                stepStats[index] = { name: label, chars: 0, elapsedMs: Date.now() - startedAt, failed: true };
                markStep(index, 'failed');
                activityFail(`Pass "${label}" failed — ${error?.message ?? error}`);
            } finally {
                control.signal.removeEventListener('abort', cancelPass);
                passControl.dispose();
                control.pass = null;
                activityRefinementControls();
            }
        }

        summary = changed
            ? (dryRun ? `Dry run · ${changed} pass(es) would revise the reply` : `Reply refined · ${changed} pass(es) applied`)
            : (dryRun ? 'Dry run · no pass would change the reply' : 'No pass changed the reply');
        if (!changed && triage?.pass) summary = dryRun ? 'Dry run · triage found nothing to fix' : 'Triage found nothing to fix';
        if (control.accepted) summary = 'Refinement stopped · kept the last completed pass';

        if (!dryRun && changed) {
            // Mark as refined so re-renders (swipe views, scrollback) do not refine again;
            // the interceptor clears this flag whenever a fresh generation starts.
            if (isPlainObject(message.extra)) message.extra.smarttavernRefined = true;
            else message.extra = { smarttavernRefined: true };
            if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)) {
                message.swipes[message.swipe_id] = workingDraft;
            }
            await saveRefinedChat();
        }
        return { char, profile, stepOutputs, stepStats, workingDraft, changed, stopped: control.accepted };
    } catch (error) {
        if (isAbortError(error)) {
            summary = control.accepted ? 'Refinement stopped · kept the original draft' : 'Refinement cancelled';
            return control.accepted && isCurrentDraft()
                ? { char, profile, stepOutputs, stepStats, workingDraft, changed, stopped: true } : null;
        }
        failed = true;
        summary = 'Refinement failed — see console for details';
        activityFail(summary);
        return null;
    } finally {
        control.dispose();
        if (activeRefinement === control) activeRefinement = null;
        stepStats.forEach((stat, index) => {
            if (!stat.skipped && !stat.cancelled) return;
            activityStepState(index + chipOffset, 'skipped');
            if (veiled && isCurrentChat()) setVeilStep(messageId, index + chipOffset, 'skipped');
        });
        const allStats = triageStat ? [triageStat, ...stepStats] : stepStats;
        recordLastRun({ char, profile, stepOutputs, stepStats: allStats, injectionText: workingDraft, notices }, dryRun ? 'dry run' : 'refinement');
        // Failure reveals instantly; completion animates. message.mes always holds the
        // best draft saved so far, so both paths show real content.
        if (veiled && isCurrentChat()) revealVeil(messageId, { failed });
        // Take down any pre-veil (see armPreVeil) this run did not adopt: early exits
        // (busy, already refined, no fresh reply, empty draft) must never leave the
        // message blurred. No-op when no veil is active for the id.
        else if (!dryRun) dismissVeil(messageId);
        activityEnd({ ok: !failed, summary, dismiss: true });
    }
}

// --------------------------------------------------------------------------------------------
// Interceptor (referenced by manifest.json as generate_interceptor)
// --------------------------------------------------------------------------------------------

export async function smarttavernInterceptor(_chat, _contextSize, _abort, type) {
    try {
        if (isInternalGeneration()) return;
        const settings = getSettings();
        if (type === 'quiet' || type === 'impersonate') return;
        if (!settings.enabled || !settings.refinementEnabled) return;
        // A real generation is starting: mark the reply that is about to be rendered as
        // fresh, so refinement (and the veil) may only ever touch it — never an existing
        // message that is merely re-rendered (chat loads, a new chat's greeting).
        markFreshGeneration();
        // A fresh generation clears the refined-flag so the new draft gets refined
        // again; merely viewing an existing message (swipes) never runs this. ST
        // pops the swiped message from the interceptor's core-chat copy, so the
        // flag must be cleared on the live chat: its last character message is
        // where swipe and continue drafts land (a normal reply is a brand-new
        // message that never carried the flag).
        clearRefinedFlag();
        // Armed before any reply token renders — the reply only starts after this returns.
        if (settings.refinementDisplay === 'veiled' && autoRefinementSteps(settings).length) {
            armPreVeil({ isValid: () => hasFreshReply() });
        }
    } catch (error) {
        // Fail open: the generation proceeds untouched.
        warn('interceptor error; generation continues without SmartTavern', error);
    }
}

/**
 * Clears the refined marker on the live chat's last character message — the message a
 * swipe or continue draft lands in. The interceptor's array is a shallow core-chat
 * copy that EXCLUDES the swiped message (Generate pops it for 'swipe'), so clearing
 * on it would leave the real target flagged and every later swipe draft would skip
 * refinement.
 */
function clearRefinedFlag() {
    const target = findLastCharacterMessage(getContext().chat ?? []);
    if (target && isPlainObject(target.extra)) delete target.extra.smarttavernRefined;
}

/**
 * Refinement dry run against the last character message: previews what the enabled
 * passes would change without mutating the message, the chat or the veil.
 * Used by the panel's Results tab and the /smarttavern-run command.
 */
export async function runRefinementDryRun() {
    const arr = getContext().chat ?? [];
    const target = findLastCharacterMessage(arr);
    if (!target) return null;
    return runRefinementPipeline(arr.indexOf(target), { dryRun: true, bootstrap: false });
}

