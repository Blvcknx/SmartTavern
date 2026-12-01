// SmartTavern — settings, per-chat profile store, character resolution and shared helpers.
import { getContext } from '../../../../extensions.js';
import { FIELD_INJECT_MODES } from './lean-core.js';
import { PASS_TRIGGERS } from './triage-core.js';

export const MODULE_NAME = 'SmartTavern';
export const LOG_PREFIX = '[SmartTavern]';
export const SETTINGS_KEY = 'smarttavern';
export const STORE_KEY = 'smarttavern';
export const STORE_VERSION = 1;

// Soft cap for a single message inside chat excerpts; high enough that chat history
// reaches internal prompts essentially uncut.
export const MAX_EXCERPT_MESSAGE_CHARS = 100000;

// Per-field `inject` decides what the REPLY model sees (internal prompts always get the
// full profile): 'always', 'relevant' (keyword-matched; see lean-core.js)
// or 'never'. Optional `keywords` feed the 'relevant' mode.
export const DEFAULT_FIELDS = Object.freeze([
    { name: 'Brief Summary', description: 'One short paragraph distilling who the character is right now.', inject: 'always' },
    { name: 'Appearance', description: 'The character\'s current appearance, clothing and notable physical details.', inject: 'relevant' },
    { name: 'Background', description: 'A long, winding account of the character\'s life and history up to the present. May accumulate detail over time.', inject: 'never' },
    { name: 'Personality', description: 'Personality, temperament, mannerisms and speech patterns, including sexual preferences. Should remain essentially stable over time.', stable: true, inject: 'always' },
    { name: 'Aspirations', description: 'What the character wants, strives for and dreams of.', stable: true, inject: 'relevant' },
    { name: 'Fears', description: 'What the character fears, avoids and dreads.', stable: true, inject: 'relevant' },
    { name: 'Values', description: 'Political, ethical, moral and religious values and convictions.', stable: true, inject: 'relevant' },
]);

export const STEP_SAMPLING = Object.freeze({ temperature: 0.7, repetition_penalty: 1, presence_penalty: 0, frequency_penalty: 0 });

export function normalizeStepSampling(value) {
    return Object.fromEntries(Object.entries(STEP_SAMPLING).map(([key, fallback]) => {
        const number = value?.[key];
        const min = key === 'temperature' || key === 'repetition_penalty' ? 0 : -2;
        return [key, typeof number === 'number' && Number.isFinite(number) ? Math.max(min, Math.min(2, number)) : fallback];
    }));
}

export const LEGACY_SURGICAL_REFINEMENT_STEPS = Object.freeze([
    {
        name: 'Body & Spatial Awareness',
        enabled: true,
        role: 'assistant',
        profileId: '',
        lookback: 3,
        editMode: 'surgical',
        prompt: [
            'You are auditing the latest reply of {{char}} (the DRAFT) for body and spatial continuity.',
            '',
            'Recent conversation (context):',
            '{{chat}}',
            '',
            'DRAFT reply to refine (paragraphs are numbered):',
            '{{draft}}',
            '',
            'Task: Check the draft against the recent conversation for physical posture and position, held or worn objects, injuries, pain, exhaustion, arousal, breathing, and the continuity of the surrounding space and anatomy. Fix ONLY physical and spatial inconsistencies so positions, objects and body states agree with the conversation.',
            'First reason briefly inside <audit>...</audit>, then output one <edit id="N">...</edit> per paragraph you change (the complete replacement text for that paragraph), <delete id="N"/> to drop one, or <insert after="N">...</insert> to add one. Never re-output unchanged paragraphs. Preserve every event, action, line of dialogue (including its meaning), pacing, formatting and length. If nothing needs changing, output <audit>PASS</audit> and nothing else.',
        ].join('\n'),
    },
    {
        name: 'Character & Psychological Authenticity',
        enabled: true,
        role: 'assistant',
        profileId: '',
        lookback: 6,
        editMode: 'surgical',
        prompt: [
            'You are auditing the latest reply of {{char}} (the DRAFT) for character and psychological authenticity.',
            '',
            'Character definitions:',
            '{{definitions}}',
            '',
            'Recent conversation (context):',
            '{{chat}}',
            '',
            'DRAFT reply to refine (paragraphs are numbered):',
            '{{draft}}',
            '',
            'Task: Check the draft against the character definitions and the recent conversation for voice and speech patterns, psychology, temperament, values, fears, aspirations, and motivations. Adjust ONLY passages that break character or motivation consistency.',
            'First reason briefly inside <audit>...</audit>, then output one <edit id="N">...</edit> per paragraph you adjust (the complete replacement text for that paragraph), <delete id="N"/> to drop one, or <insert after="N">...</insert> to add one. Never re-output unchanged paragraphs. Preserve every event, action, line of dialogue (including its meaning), pacing, formatting and length. If nothing needs changing, output <audit>PASS</audit> and nothing else.',
        ].join('\n'),
    },
    {
        name: 'Prose & Wording Polish',
        enabled: true,
        role: 'assistant',
        profileId: '',
        lookback: 0,
        editMode: 'surgical',
        prompt: [
            'You are polishing the prose of the latest reply of {{char}} (the DRAFT).',
            '',
            'DRAFT reply to polish (paragraphs are numbered):',
            '{{draft}}',
            '',
            'Task: Perform purely linguistic and prose enhancements — wording choice, sentence flow, repetition removal, grammar, punctuation and paragraphing. Do NOT alter events, actions, or the meaning of any dialogue, and do not add or remove information. Judge the text on its own; no chat history or character definitions are provided.',
            'First reason briefly inside <audit>...</audit>, then output one <edit id="N">...</edit> per paragraph you improve (the complete replacement text for that paragraph). Never re-output unchanged paragraphs. If the prose is already clean, output <audit>PASS</audit> and nothing else.',
        ].join('\n'),
    },
]);

// Keep the previous preset above for exact-match migration of saved prompts.
const TEXT_REPLACEMENT_INSTRUCTIONS = 'Prefer <replace id="N"><find>exact original text</find><with>replacement text</with></replace> for a phrase or sentence. Copy <find> exactly, including whitespace and markup; it must occur exactly once in that paragraph (include more context if needed). Multiple replacements in one paragraph must not overlap and must all refer to the original draft. Use an empty <with></with> to remove a chunk. Use <edit id="N">complete paragraph</edit> only when most of a paragraph needs rewriting; never combine it or <delete> with replacements for the same paragraph. Use <delete id="N"/> to drop a paragraph or <insert after="N">...</insert> to add one. Preserve unchanged text, events, dialogue meaning, pacing and formatting. Output only operation tags, with no audit explanation. If nothing needs changing, output <audit>PASS</audit> only.';
export const DEFAULT_REFINEMENT_STEPS = Object.freeze(LEGACY_SURGICAL_REFINEMENT_STEPS.map(step => ({
    ...step,
    prompt: step.prompt.slice(0, step.prompt.lastIndexOf('\n') + 1) + TEXT_REPLACEMENT_INSTRUCTIONS,
})));

// The pre-surgical default passes (whole-reply <revised_reply> contract), kept verbatim
// so a stored config still carrying one of them upgrades to the surgical preset once.
export const LEGACY_REFINEMENT_STEPS = Object.freeze([
    {
        name: 'Body & Spatial Awareness',
        prompt: [
            'You are auditing the latest reply of {{char}} (the DRAFT) for body and spatial continuity.',
            '',
            'Recent conversation (context):',
            '{{chat}}',
            '',
            'DRAFT reply to refine:',
            '{{draft}}',
            '',
            'Task: Check the draft against the recent conversation for physical posture and position, held or worn objects, injuries, pain, exhaustion, arousal, breathing, and the continuity of the surrounding space and anatomy. Fix ONLY physical and spatial inconsistencies with minimal, surgical edits so positions, objects and body states agree with the conversation. Preserve every event, action, line of dialogue (including its meaning), pacing, formatting and length.',
            'First reason briefly inside <audit>...</audit>, then output the full corrected reply inside <revised_reply>...</revised_reply>. If nothing needs changing, output <audit>PASS</audit> and nothing else.',
        ].join('\n'),
    },
    {
        name: 'Character & Psychological Authenticity',
        prompt: [
            'You are auditing the latest reply of {{char}} (the DRAFT) for character and psychological authenticity.',
            '',
            'Character definitions:',
            '{{definitions}}',
            '',
            'Recent conversation (context):',
            '{{chat}}',
            '',
            'DRAFT reply to refine:',
            '{{draft}}',
            '',
            'Task: Check the draft against the character definitions and the recent conversation for voice and speech patterns, psychology, temperament, values, fears, aspirations, and motivations. Adjust ONLY passages that break character or motivation consistency — surgical adjustments, never full rewrites. Preserve every event, action, line of dialogue (including its meaning), pacing, formatting and length.',
            'First reason briefly inside <audit>...</audit>, then output the full adjusted reply inside <revised_reply>...</revised_reply>. If nothing needs changing, output <audit>PASS</audit> and nothing else.',
        ].join('\n'),
    },
    {
        name: 'Prose & Wording Polish',
        prompt: [
            'You are polishing the prose of the latest reply of {{char}} (the DRAFT).',
            '',
            'DRAFT reply to polish:',
            '{{draft}}',
            '',
            'Task: Perform purely linguistic and prose enhancements — wording choice, sentence flow, repetition removal, grammar, punctuation and paragraphing. Do NOT alter events, actions, or the meaning of any dialogue, and do not add or remove information. Judge the text on its own; no chat history or character definitions are provided.',
            'First reason briefly inside <audit>...</audit>, then output the full polished reply inside <revised_reply>...</revised_reply>. If the prose is already clean, output <audit>PASS</audit> and nothing else.',
        ].join('\n'),
    },
]);

// Valid values for per-step and tail `role` and the injection anchor.
export const STEP_ROLES = Object.freeze(['user', 'system', 'assistant']);

export const DEFAULT_STEP_MAX_TOKENS = 8192;
export const DEFAULT_UPDATER_MAX_TOKENS = 8192;
// Field names that were implicitly held stable by the old hard-coded updater prompt.
const LEGACY_STABLE_FIELDS = ['personality', 'aspirations', 'fears', 'values'];

export const DEFAULT_TRIAGE_PROMPT = [
    'You are the triage reviewer for the latest reply of {{char}} (the DRAFT) in an interactive story. You do not edit anything; you decide which editing passes the draft needs.',
    '',
    'Character profile:',
    '{{definitions}}',
    '',
    'Recent conversation (context):',
    '{{chat}}',
    '',
    'DRAFT (paragraphs are numbered):',
    '{{draft}}',
    '',
    'Editing passes you can assign:',
    '{{passes}}',
    '',
    'Report only concrete, fixable problems a reader would notice. For each one output exactly one tag:',
    '<finding pass="Pass name" p="N">what is wrong and what it should become, in one sentence</finding>',
    'Use p="0" when the problem is not tied to one paragraph. Assign each problem to the single pass whose focus fits best. Do not report matters of taste or things that already work. Never add actions, words or feelings for {{user}}.',
    'If the draft needs no pass, output <audit>PASS</audit> and nothing else. Output only tags.',
].join('\n');

// Guided refinement: the user types what to fix and one surgical pass applies exactly that.
export const DEFAULT_GUIDED_PROMPT = [
    'You are editing the latest reply of {{char}} (the DRAFT) in an interactive story, following the author\'s instructions.',
    '',
    'Character definitions:',
    '{{definitions}}',
    '',
    'Recent conversation (context):',
    '{{chat}}',
    '',
    'DRAFT reply to edit (paragraphs are numbered):',
    '{{draft}}',
    '',
    'The author wants these changes:',
    '{{findings}}',
    '',
    'Task: Apply exactly what the author asked for, with the smallest edits that achieve it, and keep the result consistent with the character and the conversation. Leave everything the instructions do not touch as it is. Never add actions, words or feelings for {{user}} unless the author asks for it.',
    TEXT_REPLACEMENT_INSTRUCTIONS,
].join('\n');

// Triage preset: three grouped surgical passes for the automatic triage. Their
// focus lines are what the triage call reads; {{findings}} carries its report.
const triagePassPrompt = (intro, context, task) => [
    intro,
    '',
    ...context,
    'DRAFT reply to refine (paragraphs are numbered):',
    '{{draft}}',
    '',
    'Problems the reviewer found (fix these; change nothing else unless it is clearly wrong):',
    '{{findings}}',
    '',
    task,
    TEXT_REPLACEMENT_INSTRUCTIONS,
].join('\n');
export const TRIAGE_REFINEMENT_STEPS = Object.freeze([
    {
        name: 'Truth', enabled: true, role: 'assistant', profileId: '', lookback: 6, editMode: 'surgical', trigger: 'auto',
        focus: 'character consistency (voice, psychology, motivation, knowledge) and logic (physical continuity, positions, objects, cause and effect, common sense)',
        prompt: triagePassPrompt('You are fixing the latest reply of {{char}} (the DRAFT) for character truth and logic.',
            ['Character definitions:', '{{definitions}}', '', 'Recent conversation (context):', '{{chat}}', ''],
            'Task: Fix each listed problem so the draft agrees with the character definitions and the conversation: voice, psychology and motivation; positions, held objects, body states and cause and effect. Preserve every event, line of dialogue (including its meaning), pacing and formatting.'),
    },
    {
        name: 'Craft', enabled: true, role: 'assistant', profileId: '', lookback: 4, editMode: 'surgical', trigger: 'auto',
        focus: 'flat or vague passages that need a vivid concrete detail, or a dead moment where a natural, in-character beat (humor, a small gesture, a nudge) would help; never new plot',
        prompt: triagePassPrompt('You are enriching the latest reply of {{char}} (the DRAFT) where the reviewer found it flat.',
            ['Character definitions:', '{{definitions}}', '', 'Recent conversation (context):', '{{chat}}', ''],
            'Task: For each listed spot, add a vivid concrete sensory detail or a small natural in-character beat. Keep additions short, never invent plot events, and never add actions, words or feelings for {{user}}.'),
    },
    {
        name: 'Polish', enabled: true, role: 'assistant', profileId: '', lookback: 0, editMode: 'surgical', trigger: 'auto',
        focus: 'repetition (repeated words, phrases, sentence openings, stock phrases), clumsy wording, grammar and punctuation',
        prompt: triagePassPrompt('You are polishing the prose of the latest reply of {{char}} (the DRAFT).', [],
            'Task: Fix each listed wording problem: repetition, stock phrases, clumsy sentences, grammar and punctuation. Do not alter events, actions or the meaning of dialogue, and do not add or remove information.'),
    },
]);

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    autoUpdate: true,
    bootstrapOnFirstMessage: true,
    // Swap the card's description text for the stored living profile inside the
    // assembled generation prompt (Prompt Manager "Char Description" entry, instruct
    // story string, {{description}} macro in custom prompts). The card itself is never
    // modified; without a stored profile the original description is kept.
    replaceDescription: true,
    // Refinement post-edits the fresh reply after SillyTavern drafted it.
    refinementEnabled: true,
    // Triage: one call reads the fresh draft and reports findings per pass; only flagged
    // 'auto' passes (plus 'always' passes) run. Failure or garbage runs every pass.
    triageEnabled: false,
    triageProfileId: '',
    triageLookback: 4,
    triageReasoning: false,
    triageSampling: { temperature: 0.3, repetition_penalty: 1, presence_penalty: 0, frequency_penalty: 0 },
    triagePrompt: DEFAULT_TRIAGE_PROMPT,
    // Guided refinement (typed instructions). Profile '' uses the first enabled pass's profile.
    guidedProfileId: '',
    guidedLookback: 6,
    guidedReasoning: false,
    guidedSampling: { temperature: 0.5, repetition_penalty: 1, presence_penalty: 0, frequency_penalty: 0 },
    guidedPrompt: DEFAULT_GUIDED_PROMPT,
    // 'veiled' blurs the fresh reply in chat until the final pass lands (spoiler-free);
    // 'off' keeps the classic behavior where every pass lands visibly in the message.
    refinementDisplay: 'veiled',
    veilAllowPeek: true,
    savePassesAsSwipes: true,
    updateInterval: 12,
    chatLookback: 24,
    profileUpdateLookback: 24,
    profileUpdateProfileId: '',
    // Output budgets for internal calls. Each call is additionally capped to the
    // connection's context window and to any output limit a provider reports.
    updaterMaxTokens: DEFAULT_UPDATER_MAX_TOKENS,
    stepMaxTokens: DEFAULT_STEP_MAX_TOKENS,
    // When a pinned Connection Manager profile fails, retry the call on the active
    // connection. Every fallback is reported in the activity log and a toast.
    fallbackToActive: true,
    // 'relevant' profile fields are matched against the last N non-system messages.
    activationScanDepth: 2,
    // Internal LLM calls (refinement passes, profile bootstrap/update) are retried when
    // they fail, come back empty, or collapse into a repetition loop. `genRetries`
    // counts EXTRA attempts after the first; the delay grows linearly per attempt.
    genRetries: 2,
    genRetryDelayMs: 500,
    // Floating UI: the summoned panel, the avatar context menu and the wand-menu button.
    // `ui` stores the last open tab and the panel position (null = default, left-center).
    disableFloatingUI: false,
    // Clear the activity log at the start of each refinement run (newest on top).
    autoClearLog: true,
    ui: { tab: 'profile', x: null, y: null },
    fields: clone(DEFAULT_FIELDS),
    refinementSteps: clone(DEFAULT_REFINEMENT_STEPS),
});

function clone(value) {
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            /* fall through */
        }
    }
    return JSON.parse(JSON.stringify(value));
}

export function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Recursively fills missing keys from `source` into `target`. Existing values (including
// arrays like fields/steps) are always preserved — defaults never overwrite user data.
export function deepMerge(target, source) {
    for (const [key, sourceValue] of Object.entries(source)) {
        const targetValue = target[key];
        if (targetValue === undefined || targetValue === null) {
            target[key] = clone(sourceValue);
            continue;
        }
        if (isPlainObject(targetValue) && isPlainObject(sourceValue)) {
            deepMerge(targetValue, sourceValue);
        }
    }
    return target;
}

/**
 * Repairs invalid roles/lookbacks/edit modes and runs the one-time migrations that still
 * matter for refinement and profiles. Keys of removed features (expansion steps, story,
 * agent, GM, scene, life sim, brief, reply style) are left untouched in saved settings:
 * they are simply ignored, so switching back to an older build loses nothing.
 */
function normalizeSettings(settings) {
    let changed = false;

    // v2: the mutually exclusive pipelineMode split into two pipelines. A pre-v2 config
    // in refinement mode kept its passes in the shared `steps` list: move them over.
    if (settings.pipelinesVersion !== 2) {
        if (settings.pipelineMode !== undefined && settings.pipelineMode !== 'expansion'
            && Array.isArray(settings.steps) && settings.steps.length) {
            settings.refinementSteps = settings.steps;
        }
        if (!Array.isArray(settings.refinementSteps)) settings.refinementSteps = clone(DEFAULT_REFINEMENT_STEPS);
        settings.refinementEnabled = settings.refinementEnabled !== false;
        delete settings.pipelineMode;
        settings.pipelinesVersion = 2;
        changed = true;
    }
    if (!Array.isArray(settings.refinementSteps)) {
        settings.refinementSteps = clone(DEFAULT_REFINEMENT_STEPS);
        changed = true;
    }
    if (settings.refinementDisplay !== 'veiled' && settings.refinementDisplay !== 'off') {
        settings.refinementDisplay = 'veiled';
        changed = true;
    }
    for (const key of ['veilAllowPeek', 'replaceDescription', 'refinementEnabled', 'fallbackToActive', 'triageEnabled', 'triageReasoning', 'guidedReasoning']) {
        if (typeof settings[key] !== 'boolean') {
            settings[key] = DEFAULT_SETTINGS[key];
            changed = true;
        }
    }
    // v2 contract: refinement passes move from whole-reply rewrites to surgical
    // paragraph edits. Saved passes still carrying a legacy default prompt (exact
    // match) upgrade to the new surgical prompt automatically; anything custom
    // keeps its prompt and stays on the classic full-rewrite contract.
    if (settings.refinementContractVersion !== 2) {
        for (const step of settings.refinementSteps) {
            if (!isPlainObject(step)) continue;
            const legacy = LEGACY_REFINEMENT_STEPS.find(s => s.name === step.name && s.prompt === step.prompt);
            const preset = legacy && DEFAULT_REFINEMENT_STEPS.find(s => s.name === legacy.name);
            if (preset) {
                step.prompt = preset.prompt;
                step.editMode = 'surgical';
            }
        }
        settings.refinementContractVersion = 2;
        changed = true;
    }
    if (settings.refinementTextEditsVersion !== 1) {
        for (const step of settings.refinementSteps) {
            if (!isPlainObject(step) || step.editMode !== 'surgical') continue;
            const index = LEGACY_SURGICAL_REFINEMENT_STEPS.findIndex(preset => preset.name === step.name && preset.prompt === step.prompt);
            if (index >= 0) step.prompt = DEFAULT_REFINEMENT_STEPS[index].prompt;
        }
        settings.refinementTextEditsVersion = 1;
        changed = true;
    }
    for (const step of settings.refinementSteps) {
        if (!isPlainObject(step)) continue;
        if (!STEP_ROLES.includes(step.role)) {
            step.role = 'assistant';
            changed = true;
        }
        const lookback = typeof step.lookback === 'number' && Number.isFinite(step.lookback)
            ? Math.max(0, Math.round(step.lookback))
            : null;
        if (step.lookback !== lookback) {
            step.lookback = lookback;
            changed = true;
        }
        // Edit mode: 'surgical' paragraph patches or the classic 'full' rewrite.
        const editMode = step.editMode === 'surgical' ? 'surgical' : 'full';
        if (step.editMode !== editMode) {
            step.editMode = editMode;
            changed = true;
        }
        // Trigger: 'auto' (when triage flags it; every fresh reply without triage),
        // 'always' (every fresh reply) or 'manual' (only when the user runs it).
        const trigger = PASS_TRIGGERS.includes(step.trigger) ? step.trigger : 'auto';
        if (step.trigger !== trigger) {
            step.trigger = trigger;
            changed = true;
        }
        // One-line focus the triage call reads to decide whether this pass is needed.
        if (typeof step.focus !== 'string') {
            step.focus = '';
            changed = true;
        }
    }
    for (const key of ['triageProfileId', 'guidedProfileId']) {
        if (typeof settings[key] !== 'string') {
            settings[key] = '';
            changed = true;
        }
    }
    if (typeof settings.guidedPrompt !== 'string' || !settings.guidedPrompt.trim()) {
        settings.guidedPrompt = DEFAULT_GUIDED_PROMPT;
        changed = true;
    }
    const guidedLookback = clampInt(settings.guidedLookback, 0, 200, DEFAULT_SETTINGS.guidedLookback);
    if (settings.guidedLookback !== guidedLookback) {
        settings.guidedLookback = guidedLookback;
        changed = true;
    }
    if (typeof settings.triagePrompt !== 'string' || !settings.triagePrompt.trim()) {
        settings.triagePrompt = DEFAULT_TRIAGE_PROMPT;
        changed = true;
    }
    const triageLookback = clampInt(settings.triageLookback, 0, 200, DEFAULT_SETTINGS.triageLookback);
    if (settings.triageLookback !== triageLookback) {
        settings.triageLookback = triageLookback;
        changed = true;
    }
    const genRetries = clampInt(settings.genRetries, 0, 5, 2);
    if (settings.genRetries !== genRetries) {
        settings.genRetries = genRetries;
        changed = true;
    }
    const genRetryDelayMs = clampInt(settings.genRetryDelayMs, 0, 30000, 500);
    if (settings.genRetryDelayMs !== genRetryDelayMs) {
        settings.genRetryDelayMs = genRetryDelayMs;
        changed = true;
    }
    // v2: the forced 100000-token budget exceeded most providers' output limits and
    // made requests fail. Reset only that exact value; custom budgets are kept.
    if (settings.tokenCapsVersion !== 2) {
        if (Number(settings.updaterMaxTokens) === 100000) settings.updaterMaxTokens = DEFAULT_UPDATER_MAX_TOKENS;
        if (Number(settings.stepMaxTokens) === 100000) settings.stepMaxTokens = DEFAULT_STEP_MAX_TOKENS;
        settings.tokenCapsVersion = 2;
        changed = true;
    }
    for (const [key, fallback] of [['stepMaxTokens', DEFAULT_STEP_MAX_TOKENS], ['updaterMaxTokens', DEFAULT_UPDATER_MAX_TOKENS]]) {
        const normalized = clampInt(settings[key], 16, 100000, fallback);
        if (settings[key] !== normalized) {
            settings[key] = normalized;
            changed = true;
        }
    }
    // Schema fields carry a `stable` flag: the updater keeps stable fields essentially
    // unchanged. Formerly hard-coded by name; migrate those names once.
    if (settings.stableFieldsVersion !== 1) {
        for (const field of (Array.isArray(settings.fields) ? settings.fields : [])) {
            if (!isPlainObject(field) || typeof field.stable === 'boolean') continue;
            field.stable = LEGACY_STABLE_FIELDS.includes(String(field.name ?? '').trim().toLowerCase());
        }
        settings.stableFieldsVersion = 1;
        changed = true;
    }
    const scanDepth = clampInt(settings.activationScanDepth, 1, 20, DEFAULT_SETTINGS.activationScanDepth);
    if (settings.activationScanDepth !== scanDepth) {
        settings.activationScanDepth = scanDepth;
        changed = true;
    }
    for (const field of (Array.isArray(settings.fields) ? settings.fields : [])) {
        if (!isPlainObject(field)) continue;
        if (!FIELD_INJECT_MODES.includes(field.inject)) {
            field.inject = 'always';
            changed = true;
        }
        if (typeof field.keywords !== 'string') {
            field.keywords = '';
            changed = true;
        }
    }
    if (changed) saveSettings();
}

export function loadSettings() {
    const context = getContext();
    const settings = isPlainObject(context.extensionSettings[SETTINGS_KEY]) ? context.extensionSettings[SETTINGS_KEY] : {};
    context.extensionSettings[SETTINGS_KEY] = settings;
    deepMerge(settings, DEFAULT_SETTINGS);
    normalizeSettings(settings);
    return settings;
}

export function getSettings() {
    const settings = getContext().extensionSettings[SETTINGS_KEY];
    return isPlainObject(settings) ? settings : DEFAULT_SETTINGS;
}

export function saveSettings() {
    getContext().saveSettingsDebounced();
}

// --------------------------------------------------------------------------------------------
// Per-chat profile store (chat metadata). Keyed by character avatar filename.
// --------------------------------------------------------------------------------------------

export function getChatStore() {
    const context = getContext();
    const metadata = context.chatMetadata;
    if (!isPlainObject(metadata)) {
        return { version: STORE_VERSION, profiles: {} };
    }
    let store = metadata[STORE_KEY];
    if (!isPlainObject(store)) {
        store = { version: STORE_VERSION, profiles: {} };
        metadata[STORE_KEY] = store;
    }
    if (!isPlainObject(store.profiles)) {
        store.profiles = {};
    }
    store.version ??= STORE_VERSION;
    return store;
}

export function saveChatStore(immediate = false) {
    const context = getContext();
    if (immediate || typeof context.saveMetadataDebounced !== 'function') {
        context.saveMetadata();
    } else {
        context.saveMetadataDebounced();
    }
}

export function getStoredProfile(key) {
    return getChatStore().profiles[key] ?? null;
}

/** Capture chat ownership before awaiting a model; context objects are live snapshots. */
export function captureChatScope() {
    const { chat, chatMetadata, chatId, characterId, groupId } = getContext();
    return () => {
        const current = getContext();
        return current.chat === chat && current.chatMetadata === chatMetadata
            && current.chatId === chatId && current.characterId === characterId
            && current.groupId === groupId;
    };
}

export function setStoredProfile(key, record) {
    const store = getChatStore();
    store.profiles[key] = record;
    saveChatStore();
    return record;
}

export function deleteStoredProfile(key) {
    const store = getChatStore();
    const existed = Object.hasOwn(store.profiles, key);
    delete store.profiles[key];
    if (existed) saveChatStore();
    return existed;
}

export function clearAllProfiles() {
    const store = getChatStore();
    const count = Object.keys(store.profiles).length;
    store.profiles = {};
    saveChatStore(true);
    return count;
}

export function allStoredProfiles() {
    return Object.entries(getChatStore().profiles);
}

// --------------------------------------------------------------------------------------------
// Character resolution
// --------------------------------------------------------------------------------------------

export function isGroupChat() {
    return Boolean(getContext().groupId);
}

export function getGroupMembers() {
    const context = getContext();
    if (!context.groupId) return [];
    const group = (context.groups ?? []).find(g => g.id === context.groupId);
    const avatars = Array.isArray(group?.members) ? group.members : [];
    return avatars
        .map(avatar => (context.characters ?? []).find(ch => ch?.avatar === avatar))
        .filter(Boolean);
}

export function getMainCharacter() {
    const context = getContext();
    const id = context.characterId;
    if (id === undefined || id === null || id === '') return null;
    return context.characters?.[id] ?? null;
}

export function findCharacterByName(name) {
    const needle = String(name ?? '').trim().toLowerCase();
    if (!needle) return null;
    return (getContext().characters ?? []).find(ch => String(ch?.name ?? '').trim().toLowerCase() === needle) ?? null;
}

export function findGroupMemberByName(name) {
    const needle = String(name ?? '').trim().toLowerCase();
    if (!needle) return null;
    return getGroupMembers().find(ch => String(ch?.name ?? '').trim().toLowerCase() === needle) ?? null;
}

/**
 * Resolves the character whose profile governs the current generation.
 * Group chats: the drafting member (tracked by the global `name2` at generation time),
 * falling back to the author of the last non-user message, then the first group member.
 * Single chats: the selected character.
 */
export function resolveTargetChar(fallbackChat = null) {
    const context = getContext();
    const chat = Array.isArray(fallbackChat) && fallbackChat.length ? fallbackChat : (context.chat ?? []);

    if (isGroupChat()) {
        const draftName = String(context.name2 ?? '').trim();
        if (draftName) {
            const member = findGroupMemberByName(draftName);
            if (member) return member;
        }
        for (let i = chat.length - 1; i >= 0; i--) {
            const message = chat[i];
            if (!message || message.is_user || message.is_system) continue;
            const member = findGroupMemberByName(message.name);
            if (member) return member;
        }
        return getGroupMembers()[0] ?? null;
    }

    const main = getMainCharacter();
    if (main) return main;
    for (let i = chat.length - 1; i >= 0; i--) {
        const message = chat[i];
        if (!message || message.is_user || message.is_system) continue;
        const char = findCharacterByName(message.name);
        if (char) return char;
    }
    return null;
}

/** Resolves a chat participant (group member in groups, any character otherwise) by message author name. */
export function resolveMemberByMessageName(name) {
    const needle = String(name ?? '').trim().toLowerCase();
    if (!needle) return null;
    const context = getContext();
    const pool = context.groupId ? getGroupMembers() : (context.characters ?? []);
    return pool.find(ch => String(ch?.name ?? '').trim().toLowerCase() === needle) ?? null;
}

/** Storage key for a character: avatar filename (stable across renames within a chat), name as fallback. */
export function charKey(char) {
    return char?.avatar || char?.name || 'unknown';
}

/** Flattens a character card into labeled plain text for LLM consumption. */
export function cardText(char) {
    if (!char) return '';
    const parts = [];
    if (char.name) parts.push(`Name: ${char.name}`);
    if (char.description) parts.push(`Description: ${char.description}`);
    if (char.personality) parts.push(`Personality: ${char.personality}`);
    if (char.scenario) parts.push(`Scenario: ${char.scenario}`);
    if (char.first_mes) parts.push(`First message:\n${char.first_mes}`);
    return parts.join('\n\n');
}

/** Last N usable messages as "Name: text" blocks, most recent last. */
export function chatExcerpt(messages, lookback, { capPerMessage = MAX_EXCERPT_MESSAGE_CHARS } = {}) {
    const context = getContext();
    const list = [];
    for (let i = (messages?.length ?? 0) - 1; i >= 0 && list.length < lookback; i--) {
        const message = messages[i];
        if (!message || message.is_system || message.is_hidden) continue;
        const raw = String(message.mes ?? '').trim();
        if (!raw) continue;
        const name = message.is_user ? (context.name1 ?? 'User') : (message.name ?? 'Assistant');
        const text = raw.length > capPerMessage ? raw.slice(0, capPerMessage) + '…' : raw;
        list.unshift(`${name}: ${text}`);
    }
    return list.join('\n\n');
}

// --------------------------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------------------------

export function clampInt(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
}

/**
 * Runs ST macro substitution over text, degrading to the input on failure.
 * `env` mirrors baseChatReplace's substitution environment (e.g. a per-member
 * `name2Override` for group-chat card joins).
 */
export function substituteParamsSafe(text, env = undefined) {
    try {
        return getContext().substituteParams(String(text ?? ''), env);
    } catch {
        return text;
    }
}

export function log(message, ...args) {
    console.log(`${LOG_PREFIX} ${message}`, ...args);
}

export function warn(message, ...args) {
    console.warn(`${LOG_PREFIX} ${message}`, ...args);
}
