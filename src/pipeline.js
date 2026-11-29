// SmartTavern — macro expansion, dependency-aware block generation, ephemeral prompt
// injection and the manifest-registered generation interceptor.
//
// Dual pipelines that run together without interfering: 'expansion' runs its steps
// BEFORE generation and injects their outputs into the reply prompt; 'refinement'
// lets SillyTavern draft the reply first, then runs its passes sequentially as
// post-generation refinement. Each pipeline has its own step list and its own
// enable toggle — both, either, or neither can be active.
//
// The interceptor receives the post-processing "core chat" array that SillyTavern builds
// for the current generation. Inserting an ephemeral message here feeds the block into
// World Info scanning and the final prompt for THIS generation only — the real chat
// history is a different array and is never mutated.
import { getContext } from '../../../../extensions.js';
import {
    log, warn, getSettings, getStory,
    cardText, chatExcerpt, charKey, getChatStore, getStoredProfile,
    resolveTargetChar, resolveMemberByMessageName, getMainCharacter, isPlainObject,
    clampInt, substituteParamsSafe, STEP_ROLES, captureChatScope, saveChatStore,
} from './state.js';
import { system_message_types } from '../../../../system-messages.js';
import { generateWithRetry, withInternalGeneration, isInternalGeneration, createGenerationControl, isAbortError, throwIfAborted, withInterceptorScope } from './gen.js';
import { bootstrapProfile, serializeProfile } from './profiles.js';
import { activityStart, activityStatus, activityEntry, activityFail, activityEnd, activitySteps, activityStepState, activityRefinementControls } from './progress.js';
import { refinementPhase, refinementIssues, hasRefinedPayload, parseDraftEdits, editIssues, applyDraftEdits, numberedDraft, paragraphBlocks, stripThinkBlocks } from './refinement-checks.js';
import { applyVeil, setVeilStep, setVeilStatus, revealVeil, dismissVeil, armPreVeil } from './veil.js';
import { stagePromptTail, clearPromptTail, PROFILE_POINTER } from './tail.js';
import { setReplyFields, clearReplyFields, livingProfileTexts } from './description.js';
import {
    scanText, partitionByActivation, stepActivation, selectReplyFields, isUnchangedOutput, anchorIndex,
    previousFromMemory, NO_PREVIOUS, estimateTokens, planTailBudget,
    PRIORITY_BRIEF, PRIORITY_USER_ANSWERS, PRIORITY_SCENE, PRIORITY_PROFILE, DEFAULT_PRIORITY,
} from './lean-core.js';
import { configuredBlocks } from './planner-core.js';
import {
    prepareStoryDirective, storyMacroContext, hasStory,
    markStoryBeatDelivered, recordDirectiveInjection, resetStoryGenerationState,
    recordedDirective, compileStoryDirective,
} from './story.js';
import {
    agentActiveForTurn, runAgentLoop, resetAgentTurn, agentTurnRequirements, getTurnBrief, consumeAgentArm,
} from './agent.js';
import { rollsMacroText } from './agent-core.js';
import { planExpansion } from './planner.js';
import { prepareGmTurn, gmHasWork } from './gm.js';
import { askPlannerUser, savedUserAnswers, userAnswersContext } from './user-context.js';
import { getSceneText, getSceneEntries } from './scene.js';
import { renderScene } from './scene-core.js';
import { getNeedsSection, getNeedsText, getClockText } from './needs.js';
import { buildExpansionRecord, pickExpansionRecord, attachExpansionRecord, expansionOutput, formatExpansionBlocks, NO_EXPANSIONS, EXPANSION_KEY, buildBriefPrompt, formatBriefDetailed, briefHeader, briefWordLimit, briefKeepLimit, briefSpotlightLimit, BRIEF_CHAT_MESSAGES, SPOTLIGHT_HISTORY } from './brief-core.js';
import { styleDirective, refinementStyleNote, inflatesDraft, lengthRange, wordCount } from './style-core.js';

export const EPHEMERAL_FLAG = 'smarttavern_ephemeral';

const MACRO_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;

const STEP_SYSTEM = 'You are a state-assessment engine for an interactive fiction platform. Follow the task instructions precisely and output only the requested prose with no preamble, headings or meta commentary.';

const REFINEMENT_SYSTEM = 'You are a surgical prose editor and continuity auditor for an interactive fiction platform. Make only the targeted adjustments requested by the user prompt while preserving the original scene events, pacing, and structure. Output only the final revised reply (or the requested XML tags) with no meta-commentary or preamble.';

// Surgical passes ('editMode: surgical'): the draft arrives as numbered paragraphs
// (<p id="1">…) and the model returns exact text replacements, paragraph edits,
// deletions or insertions. Unchanged text stays in the locally held draft.
// Unchanged paragraphs are never re-emitted, so a pass that touches 10% of the
// reply costs a fraction of a full rewrite's output tokens — this is the whole
// point of the mode: drastically faster passes. <audit>PASS</audit> keeps the
// draft. Tag-based (never JSON) so reasoning models cannot corrupt a payload.
const SURGICAL_SYSTEM = 'You are a surgical prose editor for an interactive fiction platform. The draft reply is provided as numbered paragraphs (<p id="1">, <p id="2">, …). Make only the targeted adjustments requested by the user prompt. Prefer <replace id="N"><find>exact original text</find><with>replacement text</with></replace> to change a phrase or sentence within paragraph N. Copy <find> exactly, including whitespace and markup; it must match exactly once in that paragraph. Include more context if ambiguous. Multiple replacements in one paragraph must not overlap and must refer to the original draft. An empty <with></with> deletes the matched chunk. Use <edit id="N">…</edit> for a complete paragraph replacement only when most of it needs rewriting; never mix it or <delete> with replacements for the same paragraph. Output <delete id="N"/> to remove a paragraph, and <insert after="N">…</insert> (or <insert after="end">) to add a new one. Ids must match the draft exactly. Never quote or re-output paragraphs you are not changing: unchanged paragraphs must not appear in your output at all. Do not output audit explanations. If nothing needs changing, output <audit>PASS</audit> only. Output only the requested tags with no meta-commentary or preamble.';

// Built-in enforcement pass, prepended to the refinement list while REQUIRED EVENTS are
// pending: the story beat's must, the thinking agent's musts and one line per binding
// dice roll. Runs in surgical mode (see SURGICAL_SYSTEM): <audit>PASS</audit> keeps the
// draft, otherwise only operation tags weaving the missing event(s)
// in, usually near the top of the draft.
const DIRECTIVE_ENFORCEMENT_NAME = 'Directive Enforcement';
const DIRECTIVE_ENFORCEMENT_PROMPT = [
    'You are checking the DRAFT reply of {{char}} against a list of REQUIRED EVENTS.',
    'REQUIRED EVENTS (each must visibly happen on the page, not merely be alluded to):',
    '{{must}}',
    '',
    'TURN BRIEF (what the reply model was told; judge dice outcomes by its declared difficulty and interpretation):',
    '{{brief}}',
    '',
    'Scene state (established facts):',
    '{{scene}}',
    '',
    'Recent chat:',
    '{{chat}}',
    '',
    'DRAFT (paragraphs are numbered):',
    '{{draft}}',
    '',
    'If every event is contained: output <audit>PASS</audit> only.',
    'If any is missing: output only operation tags. Prefer <replace id="N"><find>exact original text</find><with>replacement text</with></replace> for small changes, or weave the missing event(s) in with <edit id="N">...</edit> (full replacement text for that paragraph) and/or <insert after="N">...</insert> tags, editing as few paragraphs as possible and placing the event(s) in the first half. Match voice and format. Dice results are binding: the reply must reflect the agent\'s interpretation and declared difficulty; only d20 extremes are fixed (1 -- complete failure; 20 -- critical success). Delete nothing meaningful. Never add actions, words or feelings for {{user}}.',
].join('\n');

// Characters whose bootstrap already failed this session — no retry spam per generation.
const failedBootstraps = new Set();

// Most recent run per pipeline (generation or dry run), shown in the panel's Results tab.
let lastExpansionRun = null;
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

// Expansion record of the generation in flight; attached to the reply message when it lands.
let pendingExpansion = null;

export function discardPendingExpansion() {
    pendingExpansion = null;
}

/** Attaches (and clears) the pending record to the freshly landed reply; saves the chat. */
export async function attachPendingExpansion(messageId) {
    const record = pendingExpansion;
    if (!record) return false;
    pendingExpansion = null;
    const context = getContext();
    if ((record.chatId ?? null) !== (context.chatId ?? null)) return false;
    // A record left over from a generation that never rendered must not land on an unrelated later message.
    if (Number.isFinite(record.createdAt) && Date.now() - record.createdAt > 15 * 60 * 1000) return false;
    const message = Number.isInteger(messageId) ? context.chat?.[messageId] : null;
    if (!message || message.is_user || message.is_system || message[EPHEMERAL_FLAG]) return false;
    attachExpansionRecord(message, record);
    await saveRefinedChat();
    return true;
}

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
    return { expansion: lastExpansionRun, refinement: lastRefinementRun };
}

function recordLastRun(result, pipeline, source) {
    const record = {
        char: result.char,
        profile: result.profile,
        stepOutputs: result.stepOutputs,
        stepStats: result.stepStats ?? [],
        injectionText: result.injectionText ?? '',
        storyDirective: result.storyDirective ?? '',
        agentRan: Boolean(result.agentRan),
        brief: result.brief ?? '',
        agentTranscript: result.agentTranscript ?? null,
        planner: result.planner ?? null,
        gm: result.gm ?? null,
        activation: result.activation ?? { skipped: [], inactive: [] },
        tail: result.tail ?? null,
        compactBrief: result.compactBrief ?? '',
        briefStatus: result.briefStatus ?? '',
        notices: result.notices ?? [],
        effectiveSteps: result.effectiveSteps ?? [],
        surfacedRulings: result.surfacedRulings ?? [],
        source,
        at: Date.now(),
    };
    if (pipeline === 'refinement') lastRefinementRun = record;
    else lastExpansionRun = record;
    return result;
}

function bootstrapKey(char) {
    const context = getContext();
    return JSON.stringify([context.groupId ?? context.characterId, context.chatId ?? 'no-chat', charKey(char)]);
}

export function resetBootstrapFailures() {
    failedBootstraps.clear();
}

/** Removes leftover ephemeral messages. Defensive only: the real chat array is never touched. */
export function sweepEphemeral(chatArr = null) {
    const arr = Array.isArray(chatArr) ? chatArr : (getContext().chat ?? []);
    let removed = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i]?.[EPHEMERAL_FLAG]) {
            arr.splice(i, 1);
            removed++;
        }
    }
    if (removed) warn(`swept ${removed} leftover ephemeral message(s)`);
    return removed;
}

// --------------------------------------------------------------------------------------------
// Macros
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
 * The REQUIRED EVENTS list for the built-in enforcement pass (and the {{must}}
 * macro): the story beat's must plus the thinking agent's musts plus one line per
 * binding dice roll. Single source of truth — refinement passes and the panel read
 * the same list.
 */
export function turnMustList(storyMust = null) {
    const items = [];
    const story = String(storyMust ?? '').trim();
    if (story) items.push(story);
    const agent = agentTurnRequirements();
    items.push(...agent.must);
    for (const roll of agent.rolls) {
        items.push(roll.outcome
            ? `Binding dice outcome (${roll.text}): ${roll.outcome}`
            : `the outcome of the dice roll (${roll.spec ?? ''}${roll.spec ? ' ' : ''}${roll.text}${roll.difficulty ? `; agent-defined difficulty: ${roll.difficulty}` : ''}) is reflected in what happens according to the agent's interpretation`);
    }
    return items.filter(Boolean);
}

export function turnMustText(storyMust = null) {
    return turnMustList(storyMust).map(item => `- ${item}`).join('\n');
}

/**
 * True when the built-in Directive Enforcement pass belongs to the refinement list:
 * enforcement is on, refinement runs, and at least one required event exists — the
 * story beat's must, an agent must, or a binding dice roll. Before the pipeline runs
 * (pre-veil arming, dry runs) the live story is compiled speculatively — the same pure
 * function, so the prediction matches what will be injected.
 */
export function turnEnforcementActive(settings = getSettings()) {
    if (!settings || settings.enabled === false || settings.refinementEnabled === false) return false;
    if (settings.turnEnforce === false) return false;
    const directive = recordedDirective();
    let storyMust = directive?.must ?? '';
    if (!directive) {
        try {
            storyMust = compileStoryDirective(getStory(), settings)?.must ?? '';
        } catch {
            storyMust = '';
        }
    }
    if (storyMust) return true;
    const agent = agentTurnRequirements();
    return agent.must.length > 0 || agent.rolls.length > 0;
}

/**
 * Builds the resolver for SmartTavern macros. Unknown macros return null so they are left
 * intact for SillyTavern's own substitution pass.
 *
 * `step` (optional) carries a per-step `lookback` override for {{chat}}. `stepsList`
 * selects the step list behind {{step:Name}} / {{steps}} (expansion steps or refinement
 * passes — refinement macros must never resolve against the expansion list).
 * `currentDraft` / `originalDraft` feed {{draft}} / {{original_draft}} in refinement
 * passes; `draftMessageId` excludes the message being refined from chat excerpts so
 * the draft is never duplicated inside {{chat}}. `draftPlain` is the unrendered
 * working draft: surgical passes pass the numbered rendering as `currentDraft` and
 * the plain text as `draftPlain`, so {{draft}} shows the numbered paragraphs while
 * {{draft_plain}} / {{draft_paragraphs}} still resolve usefully.
 * Lean context: `previous` is the step's stored previous output for {{previous}};
 * `definitionsFields` (the reply model's field subset) and `definitionsText` (a fixed
 * replacement, e.g. '' when the budget dropped the profile) override {{definitions}} —
 * only the reply tail / history header pass them; internal prompts keep the full profile.
 */
export function makeMacroResolver({ char, profile, chat, stepOutputs, settings, step = null, stepsList = null, currentDraft = null, originalDraft = null, draftPlain = null, draftMessageId = null, story = null, agent = null, previous = null, definitionsFields = null, definitionsText = null, expansion = undefined }) {
    const fieldLookup = new Map((settings.fields ?? []).map(f => [String(f?.name ?? '').trim().toLowerCase(), String(f?.name ?? '')]));
    const list = Array.isArray(stepsList) ? stepsList : (Array.isArray(settings.steps) ? settings.steps : []);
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
        if (m === 'definitions') {
            if (definitionsText !== null) return definitionsText;
            return serializeProfile(profile, definitionsFields ?? settings.fields ?? []) || '(no profile stored yet)';
        }
        if (m === 'previous') return previous || NO_PREVIOUS;
        if (m === 'chat') return chatExcerpt(excerptChat, lookback);
        const chatN = m.match(/^chat:(\d+)$/);
        if (chatN) return chatExcerpt(excerptChat, Number(chatN[1]));
        // Refinement-only expansion macros: `expansion` is the record of the reply being
        // refined ({} = none stored). Without it (expansion prompts, tail) they stay intact.
        if (expansion !== undefined && (m === 'expansions' || m === 'compact_brief' || m.startsWith('expansion:'))) {
            const record = pickRecordObject(expansion);
            if (m === 'expansions') return record ? formatExpansionBlocks(record, settings.steps) : NO_EXPANSIONS;
            if (m === 'compact_brief') return typeof record?.compactBrief === 'string' ? record.compactBrief : '';
            return expansionOutput(record, raw.slice(10));
        }
        if (m === 'steps') return stepBlocks(list, stepOutputs).join('\n\n') || '(no step outputs yet)';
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
        // Story Director macros. story-core's compiled directive contains no secrets,
        // cast secrets or future chapters — neither may any of these.
        if (m === 'story') return story?.text ?? '';
        // {{must}} is the full REQUIRED EVENTS list (story beat + agent musts + rolls).
        if (m === 'must') return turnMustText(story?.must ?? null) || String(story?.must ?? '');
        if (m === 'beat') return story?.beat ?? '';
        if (m === 'chapter') return story?.chapter ?? '';
        if (m === 'ledger') return story?.ledger ?? '';
        // Thinking agent macros: the compiled Turn Brief, the dice line(s) and the
        // established-behavior lines.
        if (m === 'brief') return agent?.brief ?? '';
        // Reply style directive (perspective + length); '' while both are off.
        if (m === 'style') return styleDirective(settings, { char: char?.name, user: context.name1 });
        if (m === 'rolls') return agent?.rollsText ?? '';
        if (m === 'rulings') return agent?.rulingsText ?? '';
        // Shared scene state: compact "key: value" lines (see scene.js / scene-core.js).
        if (m === 'scene') return getSceneText(chat ?? undefined);
        // Life sim: the needs line (level words only, never numbers) and the in-story clock.
        if (m === 'needs') return getNeedsText(chat ?? undefined);
        if (m === 'clock') return getClockText(chat ?? undefined);
        return null;
    };
}

function pickRecordObject(value) {
    return value && typeof value === 'object' && value.stepOutputs && typeof value.stepOutputs === 'object' ? value : null;
}

export function expandMacros(template, resolve) {
    return String(template ?? '').replace(MACRO_RE, (whole, inner) => {
        const value = resolve(inner);
        return (value === null || value === undefined) ? whole : String(value);
    });
}

// --------------------------------------------------------------------------------------------
// Injection
// --------------------------------------------------------------------------------------------

/** "[Name]\noutput" blocks for every enabled step with non-empty output, in list order. */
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

export function assembleInjection({ settings, char, profile, chat, stepOutputs, story = null, definitionsFields = null }) {
    return assembleInjectionBlocks({ settings, char, profile, chat, stepOutputs, story, definitionsFields })
        .map(block => block.text).join('\n\n');
}

export function assembleInjectionBlocks({ settings, char, profile, chat, stepOutputs, story = null, definitionsFields = null }) {
    const resolve = makeMacroResolver({ char, profile, chat, stepOutputs, settings, story, definitionsFields });
    const parts = [];
    const roleFor = step => STEP_ROLES.includes(step?.role) ? step.role : 'assistant';
    const add = (text, role) => { if (text) parts.push({ text, role }); };
    const header = expandMacros(settings.injectionHeader ?? '', resolve).trim();
    for (const step of settings.steps ?? []) {
        if (!step || step.enabled === false) continue;
        const output = String(stepOutputs?.[step.name] ?? '').trim();
        if (output) add(`[${step.name}]\n${output}`, roleFor(step));
    }
    const footer = expandMacros(settings.injectionFooter ?? '', resolve).trim();
    // No prompt/header-only injection when every assessment failed.
    if (!parts.length) return parts;
    if (header) parts[0].text = `${header}\n\n${parts[0].text}`;
    if (footer) parts[parts.length - 1].text += `\n\n${footer}`;
    return parts;
}

function findLastUserIndex(chatArr) {
    for (let i = chatArr.length - 1; i >= 0; i--) {
        if (chatArr[i]?.is_user) return i;
    }
    return -1;
}

/**
 * Insert position of the ephemeral block in the core chat array. The anchor defines where
 * the block sits relative to the user's latest message; legacy 'depth' (and any Situation
 * without a user message) falls back to injectDepth-from-the-end.
 */
function resolveInjectIndex(chatArr, settings) {
    const depth = clampInt(settings.injectDepth, 0, 50, 1);
    const fallback = Math.max(0, chatArr.length - depth);
    switch (settings.injectAnchor) {
        case 'top-of-history':
            return 0;
        case 'before-last-user':
        case 'after-last-user': {
            const i = findLastUserIndex(chatArr);
            if (i === -1) return fallback;
            return settings.injectAnchor === 'before-last-user' ? i : i + 1;
        }
        default:
            return fallback;
    }
}

export function injectEphemeral(chatArr, text, settings, role = 'assistant', index = resolveInjectIndex(chatArr, settings)) {
    const context = getContext();
    const message = {
        name: role === 'user' ? context.name1 : (context.name2 || settings.injectName || 'SmartTavern'),
        is_user: role === 'user',
        is_system: role === 'system',
        mes: text,
        send_date: typeof context.humanizedDateTime === 'function' ? context.humanizedDateTime() : new Date().toISOString(),
        // ST maps narrator messages to the system role; is_system alone does not.
        extra: { isSmartTavern: true, ...(role === 'system' ? { type: system_message_types.NARRATOR } : {}) },
        [EPHEMERAL_FLAG]: true,
    };
    chatArr.splice(index, 0, message);
    return index;
}

// --------------------------------------------------------------------------------------------
// Compact brief mode (see brief-core.js)
// --------------------------------------------------------------------------------------------

const BRIEF_TIMEOUT_MS = 90 * 1000;
let lastBriefToast = 0;

/** True when the reply model should receive a distilled brief instead of the separate context blocks. */
export function briefModeActive(settings = getSettings()) {
    return settings.contextMode === 'brief';
}

/** The connection the distill call uses: the pinned profile, else the one the expansion steps use. */
function briefProfileId(settings) {
    if (settings.briefProfileId) return settings.briefProfileId;
    const pinned = (Array.isArray(settings.steps) ? settings.steps : []).find(step => step && step.enabled !== false && step.profileId);
    return pinned?.profileId ?? '';
}

function reportBriefFallback(reason) {
    warn(`compact brief unavailable (${reason}); using the standard context for this turn`);
    activityEntry({ title: 'Compact brief failed — using the standard context', text: reason, tone: 'error' });
    const now = Date.now();
    if (now - lastBriefToast < 60000) return;
    lastBriefToast = now;
    toastr.warning(`Compact brief failed (${String(reason).slice(0, 160)}). SmartTavern used the standard context for this turn.`, 'SmartTavern');
}

/** Spotlight history still valid for this chat: entries from before the current end of the chat, last few only. */
function validSpotlights(chatLength) {
    const list = getChatStore().briefSpotlights;
    return (Array.isArray(list) ? list : [])
        .filter(item => item && typeof item.text === 'string' && item.text.trim() && Number.isFinite(item.index) && item.index < chatLength)
        .slice(-SPOTLIGHT_HISTORY);
}

/** Profile text the distill call sees: the reply-model profile fields, else the card's description. */
function spotlightProfileText(char, profile, fields) {
    const living = serializeProfile(profile, fields);
    if (living) return living;
    return [char?.description, char?.personality].map(value => String(value ?? '').trim()).filter(Boolean).join('\n\n');
}

/**
 * One distill call: step outputs, scene, directive, GM brief and the recent chat in, a
 * short rendered brief out. Fails open: any failure, timeout or unparseable answer
 * returns '' (the caller falls back to the standard injection). A user Stop still aborts.
 */
async function distillBrief({ char, settings, input, signal, out = {} }) {
    const limit = briefWordLimit(settings.briefMaxWords);
    const spotlight = briefSpotlightLimit(settings.briefSpotlightWords);
    const { system, prompt } = buildBriefPrompt({ char: char.name, user: getContext().name1, maxWords: limit, spotlightWords: spotlight, ...input });
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new DOMException('The brief took too long', 'TimeoutError')), BRIEF_TIMEOUT_MS);
    const relay = () => timeout.abort(signal.reason);
    signal.addEventListener('abort', relay, { once: true });
    try {
        activityStatus('Distilling the brief');
        const result = await withInternalGeneration(() => generateWithRetry({
            signal: timeout.signal,
            profileId: briefProfileId(settings),
            systemPrompt: system,
            sampling: { temperature: 0.3 },
            reasoning: null,
            prompt,
            maxTokens: Math.max(256, (limit + spotlight) * 3),
            checkOutput: false,
        }));
        throwIfAborted(signal);
        const { text, keep } = formatBriefDetailed(result?.content, limit, spotlight);
        if (!text) throw new Error('the model returned no parseable brief');
        out.keep = keep;
        return text;
    } catch (error) {
        if (signal.aborted) throw error;
        reportBriefFallback(String(error?.message ?? error));
        return '';
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', relay);
    }
}

// --------------------------------------------------------------------------------------------
// Pipeline
// --------------------------------------------------------------------------------------------

async function runSteps({ char, profile, chat, settings, signal, dryRun = false, type = 'normal', userAnswers = [] }) {
    const stepOutputs = Object.create(null);
    const steps = (Array.isArray(settings.steps) ? settings.steps : [])
        .filter(s => s && s.enabled !== false && String(s?.prompt ?? '').trim());
    const stepStats = steps.map(step => ({ name: step.name || 'Unnamed step', chars: 0, elapsedMs: 0, skipped: true }));
    activitySteps({ names: steps.map(s => s.name || 'Unnamed step') });
    // Reusable assessments: each step's previous output lives in chat metadata, anchored
    // to the saved chat message that was last when it was produced (see previousFromMemory).
    const savedChat = getContext().chat ?? [];
    const anchorAt = anchorIndex(savedChat, chat);
    const memory = getChatStore().stepMemory;
    const previousFor = step => (anchorAt >= 0 && step.generated !== true && step.kind !== 'user' && isPlainObject(memory) && Object.hasOwn(memory, step.name))
        ? previousFromMemory(memory[step.name], savedChat, anchorAt) : '';
    const remember = (step, text) => {
        // Only real generations store; a dry run must not move the anchor of a live chat.
        if (dryRun || anchorAt < 0 || !text || step.generated === true || step.kind === 'user' || step.name === '__proto__') return;
        if (step.reuseUnchanged !== true && !/\{\{\s*previous\s*\}\}/i.test(String(step.prompt))) return;
        const store = getChatStore();
        if (!isPlainObject(store.stepMemory)) store.stepMemory = {};
        store.stepMemory[step.name] = { text, sourceIndex: anchorAt, sourceText: String(savedChat[anchorAt]?.mes ?? '') };
        saveChatStore();
    };
    const runStep = async (step, index) => {
        const label = step.name || 'Unnamed step';
        activityStatus(`Step ${index + 1}/${steps.length} · ${label}`);
        activityStepState(index, 'running');
        const startedAt = Date.now();
        try {
            throwIfAborted(signal);
            const earlierOutputs = Object.fromEntries(steps.slice(0, index)
                .filter(previous => Object.hasOwn(stepOutputs, previous.name))
                .map(previous => [previous.name, stepOutputs[previous.name]]));
            const previous = previousFor(step);
            const resolve = makeMacroResolver({ char, profile, chat, stepOutputs: earlierOutputs, settings, stepsList: steps, step, previous });
            const expanded = expandMacros(step.prompt, resolve);
            if (step.kind === 'user') {
                const output = await askPlannerUser(substituteParamsSafe(expanded), { signal, dryRun,
                    replay: ['swipe', 'regenerate', 'continue'].includes(type), answers: userAnswers });
                stepOutputs[step.name] = output;
                stepStats[index] = { name: label, chars: output.length, elapsedMs: Date.now() - startedAt, skipped: !output };
                activityStepState(index, output ? 'done' : 'skipped');
                activityEntry({ title: `User context · ${label}`, text: output || 'No answer supplied; continue without assumptions.', tone: 'info' });
                return;
            }
            const userContext = settings.agentEngine !== 'legacy' ? userAnswersContext(userAnswers) : '';
            const text = substituteParamsSafe([step.generated ? `${step.sharedContext}\n\n[TASK]\n${expanded}` : expanded,
                userContext].filter(Boolean).join('\n\n'));
            const result = await withInternalGeneration(() => generateWithRetry({
                signal,
                profileId: step.profileId || '',
                systemPrompt: STEP_SYSTEM,
                sampling: step.sampling ?? {},
                reasoning: step.reasoning === true,
                prompt: text,
                maxTokens: settings.stepMaxTokens,
            }));
            let output = String(result?.content ?? '').trim();
            // "UNCHANGED" answers reuse the stored previous output; without one they are empty.
            let reused = false;
            if (step.reuseUnchanged === true && isUnchangedOutput(output)) {
                reused = Boolean(previous);
                output = previous;
            }
            stepOutputs[step.name] = output;
            stepStats[index] = { name: label, chars: output.length, elapsedMs: Date.now() - startedAt, failed: false, ...(reused ? { reused: true } : {}) };
            activityStepState(index, 'done');
            activityEntry({
                title: `${label} · ${((Date.now() - startedAt) / 1000).toFixed(1)}s · ${output.length} chars${reused ? ' · reused (unchanged)' : ''}`,
                text: output,
            });
            remember(step, output);
            log(`step "${label}" finished (${output.length} chars)`);
        } catch (error) {
            if (isAbortError(error)) throw error;
            warn(`pipeline step "${label}" failed`, error);
            stepOutputs[step.name] = '';
            stepStats[index] = { name: label, chars: 0, elapsedMs: Date.now() - startedAt, failed: true };
            activityStepState(index, 'failed');
            activityFail(`Step "${label}" failed — ${error?.message ?? error}`);
        }
    };
    // Explicit macro dependencies and earlier user questions impose ordering.
    // {{steps}} needs all earlier outputs. Forward references stay empty.
    const tasks = [];
    steps.forEach((step, index) => {
        const macros = [...String(step.prompt).matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)]
            .map(match => match[1].trim().toLowerCase());
        const dependencies = steps.slice(0, index).flatMap((previous, previousIndex) => {
            const name = String(previous.name ?? '').trim().toLowerCase();
            const depends = settings.stepExecution === 'sequential' || previous.kind === 'user' || macros.includes('steps')
                || name === String(step.name ?? '').trim().toLowerCase()
                || macros.some(macro => macro.startsWith('step:') && macro.slice(5).trim() === name);
            return depends ? [tasks[previousIndex]] : [];
        });
        tasks.push(Promise.all(dependencies).then(() => runStep(step, index)));
    });
    await Promise.all(tasks);
    return { stepOutputs, stepStats };
}

/**
 * Runs the full SmartTavern expansion flow: optional inline bootstrap, enabled steps in
 * dependency order, then (unless `inject: false`) ephemeral history injection or
 * prompt-tail staging. Refinement is a separate pipeline (see runRefinementPipeline).
 *
 * @returns {Promise<{char, profile, stepOutputs, stepStats, injectionText}|null>} null when nothing ran
 */
export async function runPipeline({ chat = null, inject = true, bootstrap = true, type = 'normal' } = {}) {
    const context = getContext();
    const isCurrentChat = captureChatScope();
    let settings = getSettings();
    if (!settings.enabled) return null;
    if (type === 'quiet' || type === 'impersonate') return null;
    if (isInternalGeneration()) return null;

    const arr = Array.isArray(chat) ? chat : (context.chat ?? []);
    if (!arr.length) return null;

    // Story directive — its own gate, independent of expansion. Compiled here (and,
    // for swipe/regenerate, re-armed first) so it can feed the {{story}} macros below
    // AND the thinking agent (which must see exactly what the reply model is told).
    // Any compile error fails open to null (no directive, never a blocked generation).
    const directive = prepareStoryDirective({ type, mutate: inject });
    // The thinking agent is its own gate too: it runs (and injects its brief) even
    // when expansion is disabled and no story exists.
    const plannerMode = settings.agentEngine !== 'legacy';
    const agentWanted = !plannerMode && agentActiveForTurn(settings);
    // GM engine: a prepared brief (or a tick still running) is a reason to run even when
    // expansion is off and no story exists — the brief is injected like the legacy agent's.
    const gmEngine = settings.agentEngine === 'gm';
    const briefMode = briefModeActive(settings);
    // Life sim: the clock line (plus any noticeable needs), rendered by code. '' while the life sim is off.
    const needsText = getNeedsSection(arr);
    if (!settings.expansionEnabled && !directive && !agentWanted && !(gmEngine && gmHasWork()) && !briefMode && !styleDirective(settings) && !needsText) return null;

    if (inject) {
        pendingExpansion = null;
        clearPromptTail();
        // The previous generation's reply-field selection must never reach this one.
        clearReplyFields();
        sweepEphemeral(arr);
    }

    const char = resolveTargetChar(arr);
    if (!char) return null;

    const key = charKey(char);
    const store = getChatStore();
    const failureKey = bootstrapKey(char);
    const control = createGenerationControl();
    const isDryRun = !inject;
    const styleText = styleDirective(settings, { char: char.name, user: context.name1 });
    activityStart({ status: `${isDryRun ? 'Dry run' : 'Pipeline'} · ${char.name}`, clearLog: true });
    let failed = false;
    let summary = isDryRun ? 'Dry run finished' : 'State block injected';
    try {
        if (bootstrap && settings.bootstrapOnFirstMessage && !store.profiles[key] && !failedBootstraps.has(failureKey)) {
            try {
                toastr.info(`SmartTavern is compiling the living profile for ${char.name}…`, 'SmartTavern', { timeOut: 10000 });
                await withInternalGeneration(() => bootstrapProfile(char, { notify: false, signal: control.signal }));
            } catch (error) {
                if (isAbortError(error)) throw error;
                failedBootstraps.add(failureKey);
                warn(`profile bootstrap failed for ${char.name}; continuing without injection`, error);
            }
        }
        if (!isCurrentChat()) return null;
        const profile = getStoredProfile(key);
        activityEntry({
            title: profile
                ? `Living profile loaded — ${Object.keys(profile.fields ?? {}).length} fields`
                : 'No living profile stored yet',
            tone: 'info',
        });

        const expand = settings.expansionEnabled !== false;
        // Lean context: keyword-gated blocks whose keywords are absent from the last
        // `activationScanDepth` messages do not run (and leave no output, so {{step:Name}}
        // resolves to ''). 'planner' blocks pass here; the planner may skip them below.
        const scanned = scanText(arr, settings.activationScanDepth);
        const activation = { skipped: [], inactive: [] };
        if (expand) {
            const gated = partitionByActivation(configuredBlocks(settings.steps), scanned);
            activation.inactive = gated.inactive.map(item => item.name);
            if (gated.inactive.length) {
                const off = new Set(configuredBlocks(settings.steps).filter(step => !gated.active.includes(step)));
                settings = { ...settings, steps: settings.steps.filter(step => !off.has(step)) };
                activityEntry({ title: `${gated.inactive.length} block(s) not triggered`, text: activation.inactive.map(name => `Not triggered: ${name}`).join('\n'), tone: 'info' });
            }
        }
        // GM engine: the brief prepared between turns replaces the planner call (its field and
        // skip choices stand in for the planner's record). A missing, stale or unusable brief
        // falls back to the planner path below, exactly as for the planner engine.
        let gmTurn = null;
        if (gmEngine) {
            gmTurn = await prepareGmTurn({ settings, type, dryRun: isDryRun, signal: control.signal, char });
            if (!isCurrentChat()) return null;
        }
        let planner = null;
        if (gmTurn?.ok) {
            planner = gmTurn.planner;
            activation.skipped = planner.skips ?? [];
            if (expand) settings = { ...settings, steps: gmTurn.steps };
        } else if (expand && plannerMode) {
            const active = agentActiveForTurn(settings);
            if (active && inject && settings.agentMode === 'armed') consumeAgentArm();
            const planned = await planExpansion({ char, profile, chat: arr, settings, directive, signal: control.signal, active });
            planner = planned.record;
            activation.skipped = planned.record.skips ?? [];
            settings = { ...settings, steps: planned.steps };
            if (!isCurrentChat()) return null;
        }
        // Disposable answers belong to this invocation only; only explicit opt-ins survive.
        const userAnswers = plannerMode ? [...savedUserAnswers()] : [];
        let stepOutputs = Object.create(null);
        let stepStats = [];
        if (expand) {
            ({ stepOutputs, stepStats } = await runSteps({ char, profile, chat: arr, settings, signal: control.signal, dryRun: isDryRun, type, userAnswers }));
        } else {
            activitySteps({ names: [] }); // no expansion chips to show
        }
        throwIfAborted(control.signal);
        if (!isCurrentChat()) return null;

        // Thinking agent: runs AFTER the expansion steps (it may read their outputs as
        // context) and BEFORE the directive placement (the brief sits in front of it).
        // Any failure fails open to an empty brief — the generation continues.
        let agentResult = null;
        if (agentWanted) {
            agentResult = await runAgentLoop({
                chat: arr, char, profile, stepOutputs, directive, settings, type, dryRun: isDryRun,
            });
        } else if (gmTurn?.ok) {
            // The GM's compiled brief (already published through agent.js setPreparedTurn, so
            // its musts and dice reach the enforcement pass) takes the legacy result's place.
            agentResult = { ran: true, turn: gmTurn.turn, brief: gmTurn.brief, transcript: gmTurn.transcript };
        }
        throwIfAborted(control.signal);
        if (!isCurrentChat()) return null;

        // Reply-model field set (per-field inject modes). The planner's ## Fields answer
        // only counts when the planner ran, did not fail and actually sent the heading.
        const replyFieldList = selectReplyFields(settings.fields ?? [], {
            plannerFields: planner?.fields ?? null, plannerRan: Boolean(planner?.ran) && !planner?.error, recentText: scanned,
        });
        const leanFields = replyFieldList.length !== (settings.fields ?? []).length;
        if (leanFields) {
            const dropped = (settings.fields ?? []).filter(field => !replyFieldList.includes(field)).map(field => field.name);
            activityEntry({ title: `Reply profile: ${replyFieldList.length} of ${settings.fields.length} field(s)`, text: `Not sent to the reply model: ${dropped.join(', ')}`, tone: 'info' });
        }
        // A dry run only reports; it must not leave a selection behind for a later generation.
        if (inject) setReplyFields(replyFieldList);
        const storyContext = directive ? storyMacroContext(directive) : null;
        const briefText = agentResult?.brief ?? '';
        const surfacedRulings = (Array.isArray(agentResult?.turn?.rulings) ? agentResult.turn.rulings : [])
            .map(record => ({ id: Number(record?.id) || 0, ruling: String(record?.ruling ?? '').trim() }))
            .filter(record => record.ruling);
        const agentMacro = briefText || (agentResult?.turn?.rolls?.length) || surfacedRulings.length
            ? {
                brief: briefText,
                rollsText: rollsMacroText(agentResult?.turn?.rolls ?? []),
                rulingsText: surfacedRulings.map(record => record.ruling).join(' | '),
            }
            : null;
        const hasStepBlocks = stepBlocks(settings.steps, stepOutputs).length > 0;
        // A tail template that embeds {{story}} / {{brief}} carries those sections
        // itself; otherwise they are appended below in fixed order — expansion outputs,
        // then the Turn Brief, then the directive as the FINAL tail section closest to
        // generation (brief last when the Story Director is inactive).
        const tailTemplate = String(settings.tailPrompt ?? '');
        const usesStoryMacro = /\{\{\s*story\s*\}\}/i.test(tailTemplate);
        const usesBriefMacro = /\{\{\s*(brief|rolls)\s*\}\}/i.test(tailTemplate);
        const usesSceneMacro = /\{\{\s*scene\s*\}\}/i.test(tailTemplate) && getSceneEntries(arr).length > 0;
        const usesNeedsMacro = Boolean(needsText) && /\{\{\s*(needs|clock)\s*\}\}/i.test(tailTemplate);
        const savedUserContext = expand && plannerMode ? userAnswersContext(userAnswers) : '';
        // Scene state in the tail (sceneInTail 'on'): its own droppable section before the
        // Turn Brief — unless the template places {{scene}} itself. Empty scene = no section.
        const sceneEntries = settings.sceneInTail === 'on' && !/\{\{\s*scene\s*\}\}/i.test(tailTemplate) ? getSceneEntries(arr) : [];
        const sceneSection = sceneEntries.length ? `[Scene state]\n${renderScene(sceneEntries)}` : '';
        // Compact brief mode: everything gathered above goes into ONE distill call and the
        // reply model gets the brief instead. '' = off or failed (standard behaviour this turn).
        let distilled = '';
        let briefStatus = '';
        if (briefMode) {
            const noteSteps = (Array.isArray(settings.steps) ? settings.steps : [])
                .filter(item => item && item.enabled !== false && String(stepOutputs[item.name] ?? '').trim())
                .map(item => ({ name: item.name, text: String(stepOutputs[item.name]).trim() }));
            const sceneNow = getSceneEntries(arr);
            const mustText = turnMustText(directive?.must ?? null);
            const input = {
                steps: noteSteps,
                scene: sceneNow.length ? renderScene(sceneNow) : '',
                story: [directive?.text ?? '', mustText ? `REQUIRED EVENTS:\n${mustText}` : ''].filter(Boolean).join('\n\n'),
                gm: briefText,
                answers: savedUserContext,
                chat: chatExcerpt(arr, BRIEF_CHAT_MESSAGES),
                // Context only: the distiller may let "This turn" account for it but never restates it.
                needs: needsText,
            };
            const spotlightOn = briefSpotlightLimit(settings.briefSpotlightWords) > 0;
            const spotlightHistory = spotlightOn ? validSpotlights(arr.length) : [];
            if (spotlightOn) {
                input.profile = spotlightProfileText(char, profile, replyFieldList);
                input.recentSpotlights = spotlightHistory.map(item => item.text);
            }
            const distillOut = {};
            const hasInputs = Boolean(noteSteps.length || input.scene || input.story || input.gm || input.answers);
            if (hasInputs || settings.briefWhenEmpty !== false) {
                distilled = await distillBrief({ char, settings, input, signal: control.signal, out: distillOut });
                if (!isCurrentChat()) return null;
                if (distilled && distillOut.keep && !isDryRun) {
                    getChatStore().briefSpotlights = [...spotlightHistory, { index: arr.length, text: distillOut.keep }].slice(-SPOTLIGHT_HISTORY);
                    saveChatStore();
                }
                briefStatus = distilled ? 'brief' : 'fallback';
            } else briefStatus = 'standard';
        }
        const briefActive = Boolean(distilled);
        const useTail = briefActive || settings.injectAnchor === 'prompt-end';
        // Code-rendered, never droppable. A tail template that embeds {{needs}} / {{clock}} places it itself.
        const needsSection = needsText && (briefActive || !(useTail && usesNeedsMacro)) ? needsText : '';
        // Prompt-end tail. Templates may reference the turn macros anywhere; their complete
        // sections are relocated so the directive is still last and the brief directly
        // precedes it. `drop` (tail budget) removes whole sections by re-expanding the
        // template against the reduced set — never by cutting text.
        const buildTail = (drop = new Set()) => {
            const outputs = Object.assign(Object.create(null), stepOutputs);
            for (const id of drop) if (id.startsWith('step:')) delete outputs[id.slice(5)];
            const brief = drop.has('brief') ? '' : briefText;
            const answers = drop.has('answers') ? '' : savedUserContext;
            const scene = drop.has('scene') ? '' : sceneSection;
            const agentView = agentMacro ? { ...agentMacro, brief } : null;
            const resolve = makeMacroResolver({ char, profile, chat: arr, stepOutputs: outputs, settings, stepsList: settings.steps,
                story: storyContext, agent: agentView, definitionsFields: replyFieldList, definitionsText: drop.has('profile') ? '' : null });
            let text = '';
            if ((expand && stepBlocks(settings.steps, outputs).length > 0) || (directive && usesStoryMacro) || (brief && usesBriefMacro) || usesSceneMacro || usesNeedsMacro) {
                text = substituteParamsSafe(expandMacros(tailTemplate, resolve)).trim();
            }
            if (brief && !text.includes(brief)) text = text ? `${text}\n\n${brief}` : brief;
            if (directive?.text && !text.includes(directive.text)) text = text ? `${text}\n\n${directive.text}` : directive.text;
            // The style directive is always the last section and is never shed by the tail budget.
            const turn = [answers, scene, needsSection, brief, directive?.text ?? '', styleText].filter(Boolean);
            for (const section of turn) text = text.split(section).join('').trim();
            return [text, ...turn].filter(Boolean).join('\n\n');
        };
        // Sizes the tail's sections (each one's marginal cost in the expanded tail) and, with
        // a budget, picks the whole sections to drop. The profile inside the tail is skipped
        // when the description override already carries it (tail.js swaps it for a pointer).
        const planTail = budget => {
            const full = buildTail();
            const leanDefinitions = serializeProfile(profile, replyFieldList);
            const profileDeduped = Boolean(leanDefinitions) && livingProfileTexts().includes(leanDefinitions);
            const tokensOf = text => estimateTokens(profileDeduped ? text.split(leanDefinitions).join(PROFILE_POINTER) : text);
            const total = tokensOf(full);
            const candidates = [];
            for (const step of settings.steps ?? []) {
                if (!step || step.enabled === false || !String(stepOutputs[step.name] ?? '').trim()) continue;
                candidates.push({ id: `step:${step.name}`, label: step.name, priority: clampInt(step.priority, 0, 100, DEFAULT_PRIORITY) });
            }
            if (!profileDeduped && leanDefinitions && /\{\{\s*definitions\s*\}\}/i.test(tailTemplate)) {
                candidates.push({ id: 'profile', label: 'Living profile', priority: PRIORITY_PROFILE });
            }
            if (savedUserContext) candidates.push({ id: 'answers', label: 'Saved answers', priority: PRIORITY_USER_ANSWERS });
            if (sceneSection) candidates.push({ id: 'scene', label: 'Scene state', priority: PRIORITY_SCENE });
            if (briefText) candidates.push({ id: 'brief', label: 'Turn Brief', priority: PRIORITY_BRIEF });
            const sections = candidates.map(item => ({ ...item, tokens: Math.max(0, total - tokensOf(buildTail(new Set([item.id])))) }));
            const required = [];
            if (directive?.text) required.push({ id: 'directive', label: 'Story directive', tokens: estimateTokens(directive.text), required: true });
            const fixed = Math.max(0, total - sections.concat(required).reduce((sum, item) => sum + item.tokens, 0));
            if (styleText) required.push({ id: 'style', label: 'Reply style', tokens: estimateTokens(styleText), required: true });
            const fixedTokens = Math.max(0, fixed - (styleText ? estimateTokens(styleText) : 0));
            required.push({ id: 'template', label: 'Template and fixed text', tokens: fixedTokens, required: true });
            const plan = planTailBudget([...sections, ...required], budget);
            const dropIds = new Set(plan.dropped);
            const label = id => sections.find(item => item.id === id)?.label ?? id;
            return {
                budget, tokens: total, dropIds,
                sections: [...sections, ...required].map(item => ({ label: item.label, tokens: item.tokens, dropped: dropIds.has(item.id) })),
                dropped: plan.dropped.map(label),
                savedTokens: dropIds.size ? total - tokensOf(buildTail(dropIds)) : 0,
            };
        };
        let injectionText = '';
        let tail = null;
        if (briefActive) {
            // Brief tail: the living profile (only when the description override does not
            // already carry it), the brief and the style directive. Nothing else is injected.
            const leanDefinitions = serializeProfile(profile, replyFieldList);
            const profileInTail = leanDefinitions && !livingProfileTexts().includes(leanDefinitions)
                ? `Living profile:\n${leanDefinitions}` : '';
            injectionText = [profileInTail, `${briefHeader(char.name)}\n${distilled}`, needsSection, styleText].filter(Boolean).join('\n\n');
        } else if (settings.injectAnchor === 'prompt-end') {
            injectionText = buildTail();
            tail = planTail(clampInt(settings.tailMaxTokens, 0, 32000, 0));
            if (tail.dropped.length) injectionText = buildTail(tail.dropIds);
        } else if (expand && hasStepBlocks) {
            injectionText = assembleInjection({ settings, char, profile, chat: arr, stepOutputs, story: storyContext, definitionsFields: replyFieldList });
            if (briefText && !injectionText.includes(briefText)) {
                injectionText = injectionText ? `${injectionText}\n\n${briefText}` : briefText;
            }
            if (directive?.text && !injectionText.includes(directive.text)) {
                injectionText = injectionText ? `${injectionText}\n\n${directive.text}` : directive.text;
            }
        } else if (briefText || directive?.text) {
            injectionText = [briefText, directive?.text ?? ''].filter(Boolean).join('\n\n');
        }
        const turnSections = [savedUserContext, sceneSection, needsSection, briefText, directive?.text ?? '', styleText].filter(Boolean);
        if (!useTail) {
            for (const section of turnSections) injectionText = injectionText.split(section).join('').trim();
            injectionText = [injectionText, ...turnSections].filter(Boolean).join('\n\n');
        }
        if (tail?.dropped.length) {
            const note = `Tail budget: dropped ${tail.dropped.join(', ')} (\u2248${tail.savedTokens} tokens)`;
            activityEntry({ title: note, tone: 'info' });
        }
        const agentRecord = {
            planner,
            effectiveSteps: (Array.isArray(settings.steps) ? settings.steps : []).filter(Boolean)
                .map(({ name, prompt, generated, kind, activation: mode }) => ({ name, prompt, generated: Boolean(generated), ...(kind ? { kind } : {}),
                    ...(stepActivation({ activation: mode }) !== 'always' ? { activation: stepActivation({ activation: mode }) } : {}) })),
            activation,
            tail,
            agentRan: Boolean(agentResult),
            brief: briefText,
            agentTranscript: agentResult?.transcript ?? null,
            surfacedRulings,
            gm: gmTurn?.record ?? null,
            compactBrief: distilled,
            briefStatus,
        };
        if (!inject) return recordLastRun({ char, profile, stepOutputs, stepStats, injectionText, storyDirective: directive?.text ?? '', ...agentRecord }, 'expansion', 'dry run');
        // Real generation: remember what produced the reply about to be written, so refinement
        // can read it from that message (see attachPendingExpansion).
        pendingExpansion = buildExpansionRecord({ stepsList: settings.steps, stepOutputs, compactBrief: distilled, chatId: context.chatId ?? null });

        if (useTail) {
            if (injectionText) {
                const role = STEP_ROLES.includes(settings.tailRole) ? settings.tailRole : 'assistant';
                if (briefActive && Array.isArray(chat)) {
                    // ST hands the interceptor a filtered copy of the chat (core chat), so dropping the
                    // older entries only shortens THIS prompt; the messages themselves and the saved
                    // chat are untouched. Done before the reservation so its index stays right.
                    const keep = briefKeepLimit(settings.briefKeepMessages);
                    const dropped = Math.max(0, arr.length - keep);
                    if (dropped) arr.splice(0, dropped);
                    activityEntry({ title: `History trimmed: the reply model sees the last ${arr.length} message(s) (${dropped} older omitted)`, tone: 'info' });
                }
                const reservation = stagePromptTail(injectionText, role);
                // Preserve the actual final history message: continue-generation
                // processing must not mistake our reservation for its target.
                injectEphemeral(arr, reservation, settings, role, Math.max(0, arr.length - 1));
                if (directive?.text) recordDirectiveInjection(directive);
                summary = 'Reply prompt tail prepared';
                activityEntry({ title: `Prompt tail prepared · ${role} · ${injectionText.length} chars`, tone: 'info', text: injectionText });
            } else summary = 'Nothing to inject';
            return recordLastRun({ char, profile, stepOutputs, stepStats, injectionText, storyDirective: directive?.text ?? '', ...agentRecord }, 'expansion', 'generation');
        }
        const blocks = (expand ? assembleInjectionBlocks({ settings, char, profile, chat: arr, stepOutputs, story: storyContext }) : [])
            .map(block => ({ ...block, text: turnSections.reduce((text, section) => text.split(section).join(''), block.text).trim() }))
            .filter(block => block.text);
        const blockRole = STEP_ROLES.includes(settings.tailRole) ? settings.tailRole : 'assistant';
        if (savedUserContext) blocks.push({ text: savedUserContext, role: blockRole });
        if (sceneSection) blocks.push({ text: sceneSection, role: blockRole });
        if (needsSection) blocks.push({ text: needsSection, role: blockRole });
        // Turn Brief first, then the directive — history anchors keep the same relative
        // order as the prompt-end tail (expansion outputs → brief → directive last).
        if (briefText && !blocks.some(block => block.text.includes(briefText))) {
            blocks.push({ text: briefText, role: blockRole });
        }
        if (directive?.text && !blocks.some(block => block.text.includes(directive.text))) {
            blocks.push({ text: directive.text, role: blockRole });
        }
        if (styleText) blocks.push({ text: styleText, role: blockRole });
        if (!blocks.length) {
            summary = 'Nothing to inject';
            return recordLastRun({ char, profile, stepOutputs, stepStats, injectionText, storyDirective: directive?.text ?? '', ...agentRecord }, 'expansion', 'generation');
        }

        let index = resolveInjectIndex(arr, settings);
        for (const block of blocks) {
            injectEphemeral(arr, block.text, settings, block.role, index++);
            activityEntry({ title: `Injecting ${block.text.length} chars as ${block.role}`, tone: 'info', text: block.text });
        }
        if (directive?.text) recordDirectiveInjection(directive);
        return recordLastRun({ char, profile, stepOutputs, stepStats, injectionText, storyDirective: directive?.text ?? '', ...agentRecord }, 'expansion', 'generation');
    } catch (error) {
        if (isAbortError(error)) {
            control.cancel();
            summary = 'Expansion cancelled';
            return null;
        }
        failed = true;
        summary = 'Pipeline failed — see console for details';
        activityFail(summary);
        throw error;
    } finally {
        control.dispose();
        activityEnd({ ok: !failed, summary });
    }
}

// --------------------------------------------------------------------------------------------
// Refinement pipeline (post-generation multi-pass reply editing)
// --------------------------------------------------------------------------------------------

/**
 * The refinement pass list that actually runs: the enabled user passes plus the
 * built-in Directive Enforcement pass prepended while REQUIRED EVENTS are pending
 * (story beat, agent musts, dice outcomes; see turnEnforcementActive). Single source
 * of truth for everything that enumerates passes: runRefinementPipeline, the
 * interceptor's pre-veil check, chips and veil names.
 */
export function effectiveRefinementSteps(settings) {
    const steps = (Array.isArray(settings.refinementSteps) ? settings.refinementSteps : [])
        .filter(s => s && s.enabled !== false && String(s?.prompt ?? '').trim())
        .map(s => ({ ...s }));
    if (turnEnforcementActive(settings)) {
        steps.unshift({
            name: DIRECTIVE_ENFORCEMENT_NAME,
            builtin: true,
            enabled: true,
            role: 'assistant',
            profileId: settings.storyProfileId || '',
            lookback: 3,
            editMode: 'surgical',
            prompt: DIRECTIVE_ENFORCEMENT_PROMPT,
        });
    }
    return steps;
}

/** 'manual' when the user runs the pass themselves; anything else (built-ins included) is 'auto'. */
export function refinementPassTrigger(step) {
    return step?.trigger === 'manual' && !step?.builtin ? 'manual' : 'auto';
}

/** The passes that run automatically after a fresh reply (trigger 'auto', plus Directive Enforcement). */
export function autoRefinementSteps(settings) {
    return effectiveRefinementSteps(settings).filter(s => refinementPassTrigger(s) === 'auto');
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
 * trigger. Dry runs preview every effective pass. Automatic runs: the 'auto' passes only.
 */
function selectRefinementSteps(settings, { passes = null, manual = false, dryRun = false } = {}) {
    if (manual) {
        const wanted = new Set((passes ?? []).map(n => String(n).trim().toLowerCase()));
        return effectiveRefinementSteps(settings).filter(s => wanted.has(String(s.name || 'Unnamed pass').trim().toLowerCase()));
    }
    return dryRun ? effectiveRefinementSteps(settings) : autoRefinementSteps(settings);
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
        if (!message || message.is_user || message.is_system || message[EPHEMERAL_FLAG] || message.is_hidden) continue;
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
    const record = pickExpansionRecord(message);
    message.swipe_info[message.swipes.length] = makeInfo();
    if (record) {
        const info = message.swipe_info[message.swipes.length];
        info.extra[EXPANSION_KEY] = JSON.parse(JSON.stringify(record));
    }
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
export function runRefinementPipeline(messageId, { dryRun = false, bootstrap = true, passes = null } = {}) {
    const settings = getSettings();
    // `passes` (array of pass names) marks a MANUAL run: it works on any character
    // message, needs no fresh reply, ignores the refinement master toggle and each
    // pass's trigger, and may re-refine an already refined message.
    const manual = !dryRun && Array.isArray(passes);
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
        if (!selectRefinementSteps(settings, { passes, manual }).length) return bail();
    } else if (!dryRun) {
        if (!consumeFreshReply()) return bail();
        // Only manual passes enabled: nothing runs automatically (the veil never armed).
        if (!hasAutoRefinementPasses(settings)) return bail();
    }
    refinementPending++;
    const run = refinementChain.then(async () => {
        try {
            return await runRefinementNow(messageId, { dryRun, bootstrap, passes, manual });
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
    if (!message || message.is_user || message.is_system || message[EPHEMERAL_FLAG] || message.is_hidden || message.extra?.smarttavernNarration) return null;
    if (!String(message.mes ?? '').trim()) return null;
    // Refined once already: swipe views and re-renders must not refine again.
    if (!dryRun && !manual && isPlainObject(message.extra) && message.extra.smarttavernRefined) return null;
    const char = context.groupId
        ? (resolveMemberByMessageName(message.name) ?? resolveTargetChar(arr))
        : (getMainCharacter() ?? resolveTargetChar(arr));
    return char ? { arr, message, char } : null;
}

async function runRefinementNow(messageId, { dryRun, bootstrap, passes = null, manual = false }) {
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

    const steps = selectRefinementSteps(settings, { passes, manual, dryRun });
    const control = createGenerationControl();
    control.accepted = false;
    if (!dryRun) activeRefinement = control;

    // Veiled mode blurs the rendered draft until the final pass lands. The veil goes up
    // BEFORE the optional bootstrap so a first-reply draft is never readable "for free"
    // while the profile compiles. Dry runs preview from the panel and never veil the
    // chat. A veiled run also saves only draft + final as swipes — per-pass swipes would
    // reintroduce the spoiler in one click.
    const veiled = !dryRun && settings.refinementDisplay === 'veiled' && steps.length > 0 && applyVeil(messageId, {
        names: steps.map(s => s.name || 'Unnamed pass'),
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
        activitySteps({ names: steps.map(s => s.name || 'Unnamed pass') });
        activityEntry({
            title: profile
                ? `Living profile loaded — ${Object.keys(profile.fields ?? {}).length} fields`
                : 'No living profile stored yet',
            tone: 'info',
        });

        // Refinement is inherently sequential: every pass refines the previous draft.
        // The story macro context carries the {{must}} of the directive injected into
        // THIS generation (the built-in enforcement pass) plus {{story}}/{{beat}}/
        // {{chapter}}/{{ledger}} for user passes.
        const storyCtx = storyMacroContext();
        for (let index = 0; index < steps.length; index++) {
            if (!isCurrentDraft()) return null;
            const step = steps[index];
            const label = step.name || 'Unnamed pass';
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
            activityStepState(index, 'running');
            setVeilStep(messageId, index, 'running');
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
                    originalDraft, draftMessageId: messageId, story: storyCtx,
                    expansion: pickExpansionRecord(message) ?? {},
                    agent: { brief: getTurnBrief(), rollsText: rollsMacroText(agentTurnRequirements().rolls) },
                });
                // Reply style: every pass is told the perspective/length target (unless its prompt
                // places {{style}} itself) so refinement does not drift or inflate the reply.
                const styleNote = /\{\{\s*style\s*\}\}/i.test(String(step.prompt)) ? '' : refinementStyleNote(settings, { char: char.name, user: context.name1 });
                const text = substituteParamsSafe([expandMacros(step.prompt, resolve), styleNote].filter(Boolean).join('\n\n'));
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
                    activityStepState(index, 'failed');
                    setVeilStep(messageId, index, 'failed');
                    activityStatus(`Pass rejected · ${label} · awaiting retry or skip`);
                    setVeilStatus(messageId, `Pass rejected · ${label} · awaiting retry or skip`);
                    const decision = await reviewRefinementPass(label, issues, output, passControl.signal);
                    if (!isCurrentDraft()) return null;
                    if (decision === 'accept') break;
                    if (decision === 'skip') { passControl.skipped = true; passControl.cancel(); }
                    throwIfAborted(passControl.signal);
                    activityStepState(index, 'running');
                    setVeilStep(messageId, index, 'running');
                    activityStatus(`Retrying pass ${index + 1}/${steps.length} · ${label}`);
                    setVeilStatus(messageId, `Retrying pass ${index + 1}/${steps.length} · ${label}`);
                }
                control.pass = null;
                activityRefinementControls();
                // Directive Enforcement: a clean pass (PASS audit, or a revision that
                // wove the event in) means the required event is on the page — deliver
                // the beat. Skipped/failed passes leave it pending for re-injection.
                if (step.builtin && !dryRun && markStoryBeatDelivered(messageId)) {
                    activityEntry({ title: 'Story beat delivered', tone: 'info', text: 'The required event is on the page; its fact joined the story ledger.' });
                }
                // A pass that returned no revised payload (bare prose, or only an
                // audit) is a skip, not a revision: keep the last accepted draft
                // rather than adopting untagged output as the reply.
                if (output && !hasRefinedPayload(output, draftBlocks)) {
                    stepOutputs[step.name] = '';
                    stepStats[index] = { name: label, chars: 0, elapsedMs: Date.now() - startedAt, skipped: true, attempts };
                    activityStepState(index, 'skipped');
                    setVeilStep(messageId, index, 'skipped');
                    activityEntry({ title: `Pass "${label}" skipped · no revised reply returned`, tone: 'info', text: output });
                    continue;
                }
                // Length guard: a pass that inflated the reply far past the target is rejected
                // outright; the previous draft stands.
                if (extracted !== currentDraft && inflatesDraft(currentDraft, extracted, settings)) {
                    const notice = `Rejected: the pass grew the reply to ${wordCount(extracted)} words (target maximum ${lengthRange(settings).max}, from ${wordCount(currentDraft)}). The previous draft was kept.`;
                    notices.push(`${label}: ${notice}`);
                    stepOutputs[step.name] = '';
                    stepStats[index] = { name: label, chars: 0, elapsedMs: Date.now() - startedAt, skipped: true, attempts, issues: [notice] };
                    activityStepState(index, 'skipped');
                    setVeilStep(messageId, index, 'skipped');
                    activityEntry({ title: `Pass "${label}" rejected \u00b7 reply inflated`, tone: 'error', text: notice });
                    continue;
                }
                stepOutputs[step.name] = output;
                stepStats[index] = { name: label, chars: output.length, elapsedMs: Date.now() - startedAt, failed: false, attempts };
                activityStepState(index, 'done');
                setVeilStep(messageId, index, 'done');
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
                        activityStepState(index, 'skipped');
                        setVeilStep(messageId, index, 'skipped');
                        activityEntry({ title: `Pass "${label}" skipped · kept the last accepted draft`, tone: 'info' });
                        continue;
                    }
                    if (!control.accepted || !isCurrentDraft()) return null;
                    stepStats[index] = { name: label, chars: 0, elapsedMs: Date.now() - startedAt, cancelled: true };
                    activityStepState(index, 'skipped');
                    setVeilStep(messageId, index, 'skipped');
                    break;
                }
                warn(`refinement step "${label}" failed`, error);
                stepOutputs[step.name] = '';
                stepStats[index] = { name: label, chars: 0, elapsedMs: Date.now() - startedAt, failed: true };
                activityStepState(index, 'failed');
                setVeilStep(messageId, index, 'failed');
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
            activityStepState(index, 'skipped');
            if (veiled && isCurrentChat()) setVeilStep(messageId, index, 'skipped');
        });
        recordLastRun({ char, profile, stepOutputs, stepStats, injectionText: workingDraft, notices }, 'refinement', dryRun ? 'dry run' : 'refinement');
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

export async function smarttavernInterceptor(chat, _contextSize, _abort, type) {
    try {
        if (isInternalGeneration()) return;
        const settings = getSettings();
        if (type === 'quiet' || type === 'impersonate') return;
        // Any real generation starts without a leftover expansion record; only this run may set one.
        discardPendingExpansion();
        if (!settings.enabled) return;
        if (settings.refinementEnabled) {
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
        }
        // A new generation invalidates the previous one's story bookkeeping before the
        // directive is compiled (swipe/regenerate re-arm the beat as pending inside).
        resetStoryGenerationState();
        // …and the previous generation's thinking-agent turn state (its musts/rolls feed
        // the enforcement pass for THIS generation's reply, so it must be fresh).
        resetAgentTurn();
        // The story directive and the thinking agent are their own gates: with an active
        // story or an active agent the pipeline runs (and injects) even when expansion
        // is disabled.
        if (settings.expansionEnabled || (settings.storyEnabled !== false && hasStory()) || agentActiveForTurn(settings)
            || (settings.agentEngine === 'gm' && gmHasWork()) || briefModeActive(settings) || styleDirective(settings)) {
            // The foreground generation is parked on this interceptor while the pipeline
            // runs, so its internal calls are exempt from gen.js's foreground-idle wait.
            await withInterceptorScope(() => runPipeline({ chat, inject: true, type }));
        }
        // Armed after the pipeline so the directive it just recorded is visible to
        // effectiveRefinementSteps (the enforcement pass joins the veil chips). Still
        // before any reply token renders — the reply only starts after this returns.
        if (settings.refinementEnabled && settings.refinementDisplay === 'veiled'
            && autoRefinementSteps(settings).length) {
            armPreVeil({ isValid: () => hasFreshReply() });
        }
    } catch (error) {
        // Fail open: the generation proceeds without the SmartTavern block.
        warn('interceptor error; generation continues without the SmartTavern injection', error);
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
