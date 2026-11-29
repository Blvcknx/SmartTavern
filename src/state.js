// SmartTavern — settings, per-chat profile store, character resolution and shared helpers.
import { getContext } from '../../../../extensions.js';
import { ACTIVATIONS, FIELD_INJECT_MODES, DEFAULT_PRIORITY } from './lean-core.js';
import { briefWordLimit, briefKeepLimit, briefSpotlightLimit, BRIEF_MODES } from './brief-core.js';
import { PERSPECTIVES, LENGTHS, CUSTOM_WORDS_MIN, CUSTOM_WORDS_MAX, CUSTOM_WORDS_DEFAULT } from './style-core.js';

export const MODULE_NAME = 'SmartTavern';
export const LOG_PREFIX = '[SmartTavern]';
export const SETTINGS_KEY = 'smarttavern';
export const STORE_KEY = 'smarttavern';
export const STORE_VERSION = 1;

// Soft cap for a single message inside chat excerpts; high enough that chat history
// reaches internal prompts essentially uncut.
export const MAX_EXCERPT_MESSAGE_CHARS = 100000;

// Per-field `inject` decides what the REPLY model sees (internal prompts always get the
// full profile): 'always', 'relevant' (planner-listed or keyword-matched; see lean-core.js)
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

export const DEFAULT_STEPS = Object.freeze([
    {
        name: 'Physical Condition',
        enabled: true,
        role: 'assistant',
        profileId: '',
        lookback: null,
        reuseUnchanged: true,
        prompt: [
            'You are narrating the body of {{char}}.',
            '',
            'Character profile:',
            '{{definitions}}',
            '',
            'Previous assessment:',
            '{{previous}}',
            '',
            'Recent conversation:',
            '{{chat}}',
            '',
            'Task: Describe {{char}}\'s immediate PHYSICAL state only — health, injuries, pain, exhaustion, arousal, breathing, posture and energy level. Be concrete and consistent with the profile and the recent events. Write in second person ("you"). 3–6 sentences. No preamble, no headings, no out-of-character commentary.',
            'If nothing relevant changed since the previous assessment, output exactly UNCHANGED.',
        ].join('\n'),
    },
    {
        name: 'Mental Condition',
        enabled: true,
        role: 'assistant',
        profileId: '',
        lookback: null,
        reuseUnchanged: true,
        prompt: [
            'You are narrating the mind of {{char}}.',
            '',
            'Character profile:',
            '{{definitions}}',
            '',
            'Physical state (just assessed):',
            '{{step:Physical Condition}}',
            '',
            'Previous assessment:',
            '{{previous}}',
            '',
            'Recent conversation:',
            '{{chat}}',
            '',
            'Task: Describe {{char}}\'s immediate MENTAL and EMOTIONAL state — mood, thoughts, desires and what they are fixated on right now. It must be consistent with the profile\'s Personality, Values, Fears and Aspirations, and with the physical state that was just assessed. Write in second person ("you"). 3–6 sentences. No preamble, no headings, no out-of-character commentary.',
            'If nothing relevant changed since the previous assessment, output exactly UNCHANGED.',
        ].join('\n'),
    },
]);

// The previous default expansion prompts, kept verbatim so a saved step still carrying one
// (exact match) upgrades to the reusable-assessment prompt below exactly once.
export const LEGACY_EXPANSION_STEPS = Object.freeze([
    {
        name: 'Physical Condition',
        enabled: true,
        role: 'assistant',
        profileId: '',
        lookback: null,
        prompt: [
            'You are narrating the body of {{char}}.',
            '',
            'Character profile:',
            '{{definitions}}',
            '',
            'Recent conversation:',
            '{{chat}}',
            '',
            'Task: Describe {{char}}\'s immediate PHYSICAL state only — health, injuries, pain, exhaustion, arousal, breathing, posture and energy level. Be concrete and consistent with the profile and the recent events. Write in second person ("you"). 3–6 sentences. No preamble, no headings, no out-of-character commentary.',
        ].join('\n'),
    },
    {
        name: 'Mental Condition',
        enabled: true,
        role: 'assistant',
        profileId: '',
        lookback: null,
        prompt: [
            'You are narrating the mind of {{char}}.',
            '',
            'Character profile:',
            '{{definitions}}',
            '',
            'Physical state (just assessed):',
            '{{step:Physical Condition}}',
            '',
            'Recent conversation:',
            '{{chat}}',
            '',
            'Task: Describe {{char}}\'s immediate MENTAL and EMOTIONAL state — mood, thoughts, desires and what they are fixated on right now. It must be consistent with the profile\'s Personality, Values, Fears and Aspirations, and with the physical state that was just assessed. Write in second person ("you"). 3–6 sentences. No preamble, no headings, no out-of-character commentary.',
        ].join('\n'),
    },
]);

// Preset for 'refinement' pipeline: each pass audits and surgically edits the fresh reply.
// Per-step `lookback`: messages of chat history for {{chat}} in that step
// (null = use the global `chatLookback`, 0 = no chat history).
// Per-step `editMode`: 'surgical' (default preset) sends the draft as numbered
// paragraphs and the model returns only changed chunks via <replace>, or whole
// paragraph operations via <edit> / <delete> / <insert> — a pass
// that touches 10% of the reply costs a fraction of a full rewrite's output
// tokens, which makes refinement drastically faster. 'full' keeps the classic
// whole-reply <revised_reply> contract.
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
export const INJECT_ANCHORS = Object.freeze(['prompt-end', 'before-last-user', 'after-last-user', 'top-of-history', 'depth']);

export const DEFAULT_STEP_MAX_TOKENS = 8192;
export const DEFAULT_UPDATER_MAX_TOKENS = 8192;
// Field names that were implicitly held stable by the old hard-coded updater prompt.
const LEGACY_STABLE_FIELDS = ['personality', 'aspirations', 'fears', 'values'];

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    autoUpdate: true,
    bootstrapOnFirstMessage: true,
    // Swap the card's description text for the stored living profile inside the
    // assembled generation prompt (Prompt Manager "Char Description" entry, instruct
    // story string, {{description}} macro in custom prompts). The card itself is never
    // modified; without a stored profile the original description is kept.
    replaceDescription: true,
    // Dual pipelines that run together: 'expansion' injects its step outputs into
    // the reply prompt BEFORE generation; 'refinement' post-edits the fresh reply
    // AFTER it. Each pipeline has its own step list and can be toggled off.
    expansionEnabled: true,
    refinementEnabled: true,
    // 'veiled' blurs the fresh reply in chat until the final pass lands (spoiler-free);
    // 'off' keeps the classic behavior where every pass lands visibly in the message.
    refinementDisplay: 'veiled',
    veilAllowPeek: true,
    savePassesAsSwipes: true,
    // Story Director: a manually triggered director that crafts a scenario (bible),
    // compiles one concrete event per turn (beat) and injects it as the final tail
    // section. The reply model never sees the bible — only the compiled directive.
    storyEnabled: true,
    // A built-in first refinement pass (Directive Enforcement) checks that every
    // REQUIRED EVENT (story beat + agent musts + dice outcomes) is on the page and
    // weaves the missing ones in. Formerly `storyEnforce` (migrated silently).
    turnEnforce: true,
    // Idle turns after delivery before the world escalates on its own (deterministic
    // idle clock: rung advances every further storyIdleTurns turns).
    storyIdleTurns: 3,
    // Hard word cap of the compiled directive (ledger lines are shed first).
    storyDirectiveMaxWords: 140,
    // Connection Manager profile for the Director/architect calls.
    storyProfileId: '',
    updateInterval: 12,
    chatLookback: 24,
    profileUpdateLookback: 24,
    injectDepth: 1,
    // 'prompt-end' relocates the budgeted reservation after assembly. Other
    // anchors retain history placement for comparisons.
    injectAnchor: 'prompt-end',
    injectName: 'SmartTavern',
    injectionHeader: [
        '[Living profile of {{char}} — dynamically maintained; treat as authoritative over the static character card when they conflict]',
        '{{definitions}}',
        '',
        '[Current state assessment — freshly computed; highly relevant to {{char}}\'s next reply:]',
    ].join('\n'),
    injectionFooter: '[End of SmartTavern state block]',
    tailRole: 'assistant',
    tailPrompt: [
        '[Working assessments for {{char}}\'s upcoming reply]',
        '',
        'Living profile:',
        '{{definitions}}',
        '',
        '{{steps}}',
        '',
        'Use these assessments to guide the upcoming reply: account for the current physical state, motivations, and relevant constraints. Treat assessments as working interpretations; the latest explicit conversation evidence takes precedence. Continue the scene as {{char}} in response to {{user}}. Keep these notes out of the visible reply; do not summarize or repeat them.',
    ].join('\n'),
    profileUpdateProfileId: '',
    // Planner adds temporary context tasks before expansion. Legacy retains the
    // original tool loop and Turn Brief; its settings and per-chat data are preserved.
    // GM thinks between turns: a background tool loop after each finalized character reply
    // prepares the NEXT turn (brief, musts, branches, clocks, NPC agendas); send time only
    // reads it. It is opt-in — it adds background calls — and never replaces stored data.
    agentEngine: 'planner',                  // 'planner' | 'gm' | 'legacy'; other engines' data is retained
    plannerTask: 'Add expansion prompts only for important context missing from the existing blocks. Prefer no additions when they already cover this turn.',
    agentMode: 'always',                     // 'off' | 'always' | 'armed' (one-shot)
    agentTask: 'Plan concrete events for the next reply. Check continuity, consult relevant lore, and use tools when they can change the scene.',
    agentProfileId: '',                      // Connection Manager profile for the loop
    innerVoiceProfileId: '',                 // consult_character calls ('' = agent profile)
    expertProfileId: '',                      // consult_expert calls ('' = agent profile)
    agentRulingsEnabled: true,                // character-ruling ledger (rulings.js)
    rulingProfileId: '',                      // character-oracle calls ('' = agent profile)
    agentConsultPerTurn: 2,                   // character_ruling calls per turn (0 disables)
    agentRulingsMax: 60,                      // ledger cap per chat (pruned on create)
    agentRulingsSurfaceMax: 2,                // rulings auto-surfaced into one brief
    agentRulingReuseThreshold: 0.6,           // reuse an existing ruling at/above this score
    agentRulingSurfaceThreshold: 0.34,        // surface a ruling into the brief at/above this score
    agentMaxIterations: 3,
    agentMaxToolCalls: 6,
    agentTimeoutMs: 0,                       // 0 = unlimited; pauses while an ask_user popup is open
    agentLookback: 8,                        // chat messages the agent sees
    agentBriefMaxWords: 130,
    agentAuxMaxTokens: 4000,
    agentAskUser: true,
    agentAskPerTurn: 1,
    agentMemoryMode: 'auto',                 // 'auto' | 'confirm' | 'off'
    agentMemoryWritesPerTurn: 3,             // shared by create/update/delete/npc-persist
    agentExposeNativeTools: false,          // reserved for an optional native-tool bridge
    gmProfileId: '',                         // GM tick connection profile ('' = agent profile)
    gmFitProfileId: '',                      // send-time branch fit check ('' = GM, then agent profile)
    gmTask: 'Look ahead from the last reply: decide what the world and the NPCs do next, advance clocks the story has earned, roll for risky off-screen events, and prepare a short brief with conditional branches for the player\'s likely next moves.',
    gmTickMode: 'every',                     // 'every' | 'everyN' | 'armed' (after "Think next turn")
    gmEveryN: 3,                             // everyN: tick on every Nth character reply (2..20, per chat)
    gmWaitMs: 10000,                         // send time: wait this long for a running tick (0..60000)
    gmToolTransport: 'tags',                 // 'tags' | 'native' | 'auto' (native function calling for the GM tick)
    mcpEnabled: false,                       // GM may call MCP tools through the smarttavern-mcp server plugin
    mcpCallsPerTurn: 3,                      // shared budget of MCP calls per GM tick (0..10)
    mcpDisabledTools: [],                    // "server:tool" entries the user unticked
    agentToolsEnabled: {
        roll_dice: true,
        consult_character: true,
        consult_expert: true,
        scene: true,
        ask_user: true,
        introduce_npc: true,
        memory: true,
        ruling: true,
        clock: true,                         // GM engine only
        npc_intent: true,                    // GM engine only
    },
    // Output budgets for internal calls. Each call is additionally capped to the
    // connection's context window and to any output limit a provider reports.
    updaterMaxTokens: DEFAULT_UPDATER_MAX_TOKENS,
    stepMaxTokens: DEFAULT_STEP_MAX_TOKENS,
    // When a pinned Connection Manager profile fails, retry the call on the active
    // connection. Every fallback is reported in the activity log and a toast.
    fallbackToActive: true,
    // Shared scene state: facts anchored to saved chat messages (rewind-safe), written
    // by the scene tracker (background call after each finalized character reply), the
    // legacy agent and the user. Existing installs start with the tracker OFF (see the
    // sceneVersion migration in normalizeSettings); new installs start with it on.
    sceneTrackerEnabled: true,
    sceneTrackerProfileId: '',               // Connection Manager profile ('' = active connection)
    sceneTrackerEvery: 1,                    // run every N character replies (per chat)
    sceneTrackerLookback: 4,                 // recent messages the tracker reads
    sceneTrackerMaxTokens: 1024,
    sceneMaxFacts: 40,                       // cap on the RESOLVED scene (least recently set unpinned keys evicted)
    sceneInTail: 'off',                      // 'off' | 'on': add a [Scene state] section to the reply tail
    // Life sim (needs): needs drain with IN-STORY time; a small classifier call after each reply
    // reports what happened and for how long, fixed rules apply the numbers (needs-core.js).
    needsEnabled: false,
    needsProfileId: '',                      // Connection Manager profile ('' = the scene tracker's connection)
    needsTemperature: 0.1,                   // classifier sampling temperature (0..1)
    needsMaxTurnMinutes: 120,                // cap on in-story minutes one exchange may cover (5..720)
    needsThreshold: 2,                       // lowest level (1..4) that reaches the reply model
    needsStartTime: '08:00',                 // in-story time of day at "Day 1"
    needsActors: 'both',                     // 'both' | 'user' | 'char'
    needsDefinitions: [],                    // per-need overrides by id ({ id, enabled, ratePerHour, levels }); [] = defaults
    needsCast: {},                           // per-card cast setup keyed by avatar file name (see needs-core.js resolveCast)
    needsHud: true,                          // slim needs strip under the user's latest message
    stepExecution: 'dependencies',
    // Lean context. Expansion steps may be gated (`activation`: always | keywords |
    // planner) by keywords found in the last `activationScanDepth` non-system messages;
    // `tailMaxTokens` caps the prompt-end reply tail (0 = off; lowest-priority whole
    // sections are dropped first). See lean-core.js.
    activationScanDepth: 2,
    tailMaxTokens: 0,
    // Compact brief mode: instead of injecting the expansion outputs, scene, directive and
    // GM brief separately and sending the whole chat, ONE distill call turns them (plus the
    // recent chat) into a short tagged brief; the reply model gets the profile, the brief
    // and only the last `briefKeepMessages` messages. New installs start in 'brief';
    // existing installs keep 'standard' (contextModeVersion migration). See brief-core.js.
    contextMode: 'brief',                    // 'standard' | 'brief'
    briefMaxWords: 180,                      // hard word cap of the brief (60..600)
    briefSpotlightWords: 60,                 // word budget of the "Keep in mind" profile spotlight (0 = off, 0..200)
    briefKeepMessages: 6,                    // chat messages the reply model still sees (2..40)
    briefProfileId: '',                      // Connection Manager profile ('' = the expansion steps' connection)
    briefWhenEmpty: true,                    // distill from the recent chat even with no expansion inputs
    // Reply style (style-core.js): perspective and size directive for the reply tail, the
    // {{style}} macro and every refinement pass.
    replyPerspective: 'off',                 // 'off' | 'first' | 'second' | 'third'
    replyLength: 'off',                      // 'off' | 'short' | 'medium' | 'long' | 'custom'
    replyLengthWords: 250,                   // custom target (30..2000); the range is about +-20%
    // Internal LLM calls (pipeline steps, profile bootstrap/update) are retried when
    // they fail, come back empty, or collapse into a repetition loop. `genRetries`
    // counts EXTRA attempts after the first; the delay grows linearly per attempt.
    genRetries: 2,
    genRetryDelayMs: 500,
    // Floating UI: the summoned panel, the avatar context menu and the wand-menu button.
    // `ui` stores the last open tab and the panel position (null = default, left-center).
    disableFloatingUI: false,
    // Clear the activity log at the start of each expansion/refinement run (newest on top).
    autoClearLog: true,
    ui: { tab: 'profile', x: null, y: null },
    fields: clone(DEFAULT_FIELDS),
    steps: clone(DEFAULT_STEPS),                 // expansion steps (pre-reply context)
    refinementSteps: clone(DEFAULT_REFINEMENT_STEPS), // refinement passes (post-reply editing)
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
 * Repairs invalid roles/anchors/lookbacks, migrates the removed consolidation pass to
 * local prompt-tail assembly, and migrates the single pipelineMode + shared step list
 * into the two independent pipelines (expansion steps + refinement passes).
 */
function normalizeSettings(settings, isNewInstall = false) {
    let changed = false;

    // v2: the mutually exclusive pipelineMode split into two independent pipelines.
    // The old shared step list always belonged to the active mode, so it migrates
    // into the matching list; the other list gets its own defaults back. The old
    // `pipelineMode` key marks a pre-v2 config (deepMerge has already filled the
    // new lists with defaults, so its presence is the upgrade signal).
    if (settings.pipelinesVersion !== 2) {
        if (settings.pipelineMode !== undefined) {
            if (settings.pipelineMode !== 'expansion') {
                // The old list held refinement passes: move them to their own list and
                // give expansion its default preset back.
                if (Array.isArray(settings.steps) && settings.steps.length) settings.refinementSteps = settings.steps;
                settings.steps = clone(DEFAULT_STEPS);
            }
        }
        if (!Array.isArray(settings.refinementSteps)) settings.refinementSteps = clone(DEFAULT_REFINEMENT_STEPS);
        if (!Array.isArray(settings.steps)) settings.steps = clone(DEFAULT_STEPS);
        settings.refinementEnabled = settings.refinementEnabled !== false;
        settings.expansionEnabled = settings.expansionEnabled !== false;
        delete settings.pipelineMode;
        settings.pipelinesVersion = 2;
        changed = true;
    }
    if (settings.refinementDisplay !== 'veiled' && settings.refinementDisplay !== 'off') {
        settings.refinementDisplay = 'veiled';
        changed = true;
    }
    if (typeof settings.veilAllowPeek !== 'boolean') {
        settings.veilAllowPeek = true;
        changed = true;
    }
    if (typeof settings.replaceDescription !== 'boolean') {
        settings.replaceDescription = true;
        changed = true;
    }
    // Roles formerly selected the role of the generation instructions. They now
    // describe generated output in the reply prompt. Start existing configs as assistant.
    if (settings.outputRolesVersion !== 1) {
        for (const list of [settings.steps, settings.refinementSteps]) {
            for (const step of (Array.isArray(list) ? list : [])) {
                if (isPlainObject(step)) step.role = 'assistant';
            }
        }
        settings.outputRolesVersion = 1;
        changed = true;
    }
    // v2 contract: refinement passes move from whole-reply rewrites to surgical
    // paragraph edits. Saved passes still carrying a legacy default prompt (exact
    // match) upgrade to the new surgical prompt automatically; anything custom
    // keeps its prompt and stays on the classic full-rewrite contract.
    if (settings.refinementContractVersion !== 2) {
        if (Array.isArray(settings.refinementSteps)) {
            for (const step of settings.refinementSteps) {
                if (!isPlainObject(step)) continue;
                const legacy = LEGACY_REFINEMENT_STEPS.find(s => s.name === step.name && s.prompt === step.prompt);
                const preset = legacy && DEFAULT_REFINEMENT_STEPS.find(s => s.name === legacy.name);
                if (preset) {
                    step.prompt = preset.prompt;
                    step.editMode = 'surgical';
                    changed = true;
                }
            }
        }
        settings.refinementContractVersion = 2;
        changed = true;
    }
    if (settings.refinementTextEditsVersion !== 1) {
        for (const step of (Array.isArray(settings.refinementSteps) ? settings.refinementSteps : [])) {
            if (!isPlainObject(step) || step.editMode !== 'surgical') continue;
            const index = LEGACY_SURGICAL_REFINEMENT_STEPS.findIndex(preset => preset.name === step.name && preset.prompt === step.prompt);
            if (index >= 0) step.prompt = DEFAULT_REFINEMENT_STEPS[index].prompt;
        }
        settings.refinementTextEditsVersion = 1;
        changed = true;
    }
    const normalizeStepList = (steps) => {
        for (const step of (Array.isArray(steps) ? steps : [])) {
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
        }
    };
    normalizeStepList(settings.steps);
    normalizeStepList(settings.refinementSteps);
    // Refinement passes carry an edit mode ('surgical' paragraph patches or the
    // classic 'full' rewrite). Expansion steps never get the field.
    for (const step of (Array.isArray(settings.refinementSteps) ? settings.refinementSteps : [])) {
        if (!isPlainObject(step)) continue;
        const editMode = step.editMode === 'surgical' ? 'surgical' : 'full';
        if (step.editMode !== editMode) {
            step.editMode = editMode;
            changed = true;
        }
        // Trigger: 'auto' (every fresh reply) or 'manual' (only when the user runs it).
        const trigger = step.trigger === 'manual' ? 'manual' : 'auto';
        if (step.trigger !== trigger) {
            step.trigger = trigger;
            changed = true;
        }
    }
    if (!INJECT_ANCHORS.includes(settings.injectAnchor)) {
        settings.injectAnchor = 'prompt-end';
        changed = true;
    }
    if (Object.hasOwn(settings, 'finalStep')) {
        delete settings.finalStep;
        changed = true;
    }
    if (settings.promptTailVersion !== 1) {
        settings.injectAnchor = 'prompt-end';
        settings.promptTailVersion = 1;
        changed = true;
    }
    if (!STEP_ROLES.includes(settings.tailRole)) {
        settings.tailRole = 'assistant';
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
    if (typeof settings.storyEnabled !== 'boolean') {
        settings.storyEnabled = true;
        changed = true;
    }
    // v-agent: `storyEnforce` was renamed to `turnEnforce` (the enforcement pass now
    // also covers agent musts and dice outcomes). A persisted old key always wins —
    // its presence marks a pre-rename config, and deepMerge has already filled the
    // new key with the default.
    if (Object.hasOwn(settings, 'storyEnforce')) {
        if (typeof settings.storyEnforce === 'boolean') settings.turnEnforce = settings.storyEnforce;
        delete settings.storyEnforce;
        changed = true;
    }
    if (typeof settings.turnEnforce !== 'boolean') {
        settings.turnEnforce = true;
        changed = true;
    }
    const storyIdleTurns = clampInt(settings.storyIdleTurns, 1, 20, 3);
    if (settings.storyIdleTurns !== storyIdleTurns) {
        settings.storyIdleTurns = storyIdleTurns;
        changed = true;
    }
    const storyDirectiveMaxWords = clampInt(settings.storyDirectiveMaxWords, 60, 400, 140);
    if (settings.storyDirectiveMaxWords !== storyDirectiveMaxWords) {
        settings.storyDirectiveMaxWords = storyDirectiveMaxWords;
        changed = true;
    }
    if (typeof settings.storyProfileId !== 'string') {
        settings.storyProfileId = '';
        changed = true;
    }
    // ------------------------------------------------------------------
    // Thinking Agent
    // ------------------------------------------------------------------
    if (!['planner', 'gm', 'legacy'].includes(settings.agentEngine)) {
        settings.agentEngine = 'planner';
        changed = true;
    }
    if (typeof settings.plannerTask !== 'string') {
        settings.plannerTask = DEFAULT_SETTINGS.plannerTask;
        changed = true;
    }
    if (typeof settings.agentTask !== 'string') {
        settings.agentTask = DEFAULT_SETTINGS.agentTask;
        changed = true;
    }
    if (!['off', 'always', 'armed'].includes(settings.agentMode)) {
        settings.agentMode = 'always';
        changed = true;
    }
    for (const key of ['agentProfileId', 'innerVoiceProfileId', 'expertProfileId', 'rulingProfileId']) {
        if (typeof settings[key] !== 'string') {
            settings[key] = '';
            changed = true;
        }
    }
    for (const [key, min, max, fallback] of [
        ['agentMaxIterations', 1, 8, 3],
        ['agentMaxToolCalls', 1, 24, 6],
        ['agentTimeoutMs', 0, 600000, 0],
        ['agentLookback', 0, 100, 8],
        ['agentBriefMaxWords', 40, 400, 130],
        ['agentAuxMaxTokens', 1, 100000, 4000],
        ['agentAskPerTurn', 0, 3, 1],
        ['agentMemoryWritesPerTurn', 0, 10, 3],
        ['agentConsultPerTurn', 0, 4, 2],
        ['agentRulingsMax', 5, 300, 60],
        ['agentRulingsSurfaceMax', 0, 4, 2],
    ]) {
        const normalized = clampInt(settings[key], min, max, fallback);
        if (settings[key] !== normalized) {
            settings[key] = normalized;
            changed = true;
        }
    }
    // Ruling thresholds are floats — clampInt would round them away.
    for (const [key, min, max, fallback] of [
        ['agentRulingReuseThreshold', 0.3, 0.95, 0.6],
        ['agentRulingSurfaceThreshold', 0.3, 0.95, 0.34],
    ]) {
        const num = Number(settings[key]);
        const normalized = Number.isFinite(num) ? Math.min(max, Math.max(min, num)) : fallback;
        if (settings[key] !== normalized) {
            settings[key] = normalized;
            changed = true;
        }
    }
    if (typeof settings.agentRulingsEnabled !== 'boolean') {
        settings.agentRulingsEnabled = true;
        changed = true;
    }
    if (typeof settings.agentAskUser !== 'boolean') {
        settings.agentAskUser = true;
        changed = true;
    }
    if (typeof settings.agentExposeNativeTools !== 'boolean') settings.agentExposeNativeTools = false;
    if (!['auto', 'confirm', 'off'].includes(settings.agentMemoryMode)) {
        settings.agentMemoryMode = 'auto';
        changed = true;
    }
    if (!isPlainObject(settings.agentToolsEnabled)) settings.agentToolsEnabled = {};
    for (const tool of ['roll_dice', 'consult_character', 'consult_expert', 'scene', 'ask_user', 'introduce_npc', 'memory', 'ruling', 'clock', 'npc_intent']) {
        if (typeof settings.agentToolsEnabled[tool] !== 'boolean') {
            settings.agentToolsEnabled[tool] = true;
            changed = true;
        }
    }
    // GM engine. deepMerge has just filled the new keys; an existing install keeps its
    // engine (planner or legacy) — the GM is opt-in because every tick is an extra
    // background call. Later releases can gate their GM defaults on gmVersion.
    if (settings.gmVersion !== 1) {
        settings.gmVersion = 1;
        changed = true;
    }
    for (const key of ['gmProfileId', 'gmFitProfileId']) {
        if (typeof settings[key] !== 'string') {
            settings[key] = '';
            changed = true;
        }
    }
    if (typeof settings.gmTask !== 'string') {
        settings.gmTask = DEFAULT_SETTINGS.gmTask;
        changed = true;
    }
    if (!['every', 'everyN', 'armed'].includes(settings.gmTickMode)) {
        settings.gmTickMode = 'every';
        changed = true;
    }
    for (const [key, min, max, fallback] of [['gmEveryN', 2, 20, 3], ['gmWaitMs', 0, 60000, 10000]]) {
        const normalized = clampInt(settings[key], min, max, fallback);
        if (settings[key] !== normalized) {
            settings[key] = normalized;
            changed = true;
        }
    }
    // Native tool calling + MCP bridge (both opt-in; defaults keep the tag transport, MCP off).
    if (settings.toolTransportVersion !== 1) {
        settings.toolTransportVersion = 1;
        changed = true;
    }
    if (!['tags', 'native', 'auto'].includes(settings.gmToolTransport)) {
        settings.gmToolTransport = 'tags';
        changed = true;
    }
    if (typeof settings.mcpEnabled !== 'boolean') {
        settings.mcpEnabled = false;
        changed = true;
    }
    const mcpCalls = clampInt(settings.mcpCallsPerTurn, 0, 10, 3);
    if (settings.mcpCallsPerTurn !== mcpCalls) {
        settings.mcpCallsPerTurn = mcpCalls;
        changed = true;
    }
    if (!Array.isArray(settings.mcpDisabledTools) || settings.mcpDisabledTools.some(item => typeof item !== 'string')) {
        settings.mcpDisabledTools = Array.isArray(settings.mcpDisabledTools) ? settings.mcpDisabledTools.filter(item => typeof item === 'string') : [];
        changed = true;
    }
    // Replace the old default deadline once; preserve custom deadlines and future edits.
    if (settings.agentTimeoutVersion !== 1) {
        if (settings.agentTimeoutMs === 90000) settings.agentTimeoutMs = 0;
        settings.agentTimeoutVersion = 1;
        changed = true;
    }
    // Raise persisted token caps (formerly 5000) so long outputs — revised replies,
    // expansion step payloads — are no longer cropped mid-generation.
    if (settings.tokenCapsVersion !== 1) {
        settings.tokenCapsVersion = 1;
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
    if (typeof settings.fallbackToActive !== 'boolean') {
        settings.fallbackToActive = true;
        changed = true;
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
    // Lean context. Existing configs keep their old behaviour: every field is injected
    // 'always', every block 'always' active, nothing reused, no tail budget.
    const scanDepth = clampInt(settings.activationScanDepth, 1, 20, DEFAULT_SETTINGS.activationScanDepth);
    if (settings.activationScanDepth !== scanDepth) {
        settings.activationScanDepth = scanDepth;
        changed = true;
    }
    const tailMaxTokens = clampInt(settings.tailMaxTokens, 0, 32000, 0);
    if (settings.tailMaxTokens !== tailMaxTokens) {
        settings.tailMaxTokens = tailMaxTokens;
        changed = true;
    }
    for (const step of (Array.isArray(settings.steps) ? settings.steps : [])) {
        if (!isPlainObject(step)) continue;
        if (!ACTIVATIONS.includes(step.activation)) {
            step.activation = 'always';
            changed = true;
        }
        if (typeof step.keywords !== 'string') {
            step.keywords = '';
            changed = true;
        }
        if (typeof step.reuseUnchanged !== 'boolean') {
            step.reuseUnchanged = false;
            changed = true;
        }
        const priority = clampInt(step.priority, 0, 100, DEFAULT_PRIORITY);
        if (step.priority !== priority) {
            step.priority = priority;
            changed = true;
        }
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
    // Saved Physical / Mental Condition steps still carrying the exact old default prompt
    // move to the reusable-assessment prompt; custom prompts are never touched.
    if (settings.leanContextVersion !== 1) {
        for (const step of (Array.isArray(settings.steps) ? settings.steps : [])) {
            if (!isPlainObject(step)) continue;
            if (!LEGACY_EXPANSION_STEPS.some(preset => preset.name === step.name && preset.prompt === step.prompt)) continue;
            step.prompt = DEFAULT_STEPS.find(preset => preset.name === step.name).prompt;
            step.reuseUnchanged = true;
        }
        settings.leanContextVersion = 1;
        changed = true;
    }
    // Shared scene state. deepMerge has just filled the new keys with their defaults, so
    // an EXISTING install (settings were already saved before this version) is switched
    // back to tracker-off once: the tracker is an extra background LLM call after every
    // reply, and an upgrade must never start costing money silently. New installs keep
    // the default (on); users of existing setups opt in from Settings → Scene state.
    if (settings.sceneVersion !== 1) {
        if (!isNewInstall) settings.sceneTrackerEnabled = false;
        settings.sceneVersion = 1;
        changed = true;
    }
    if (typeof settings.sceneTrackerEnabled !== 'boolean') {
        settings.sceneTrackerEnabled = DEFAULT_SETTINGS.sceneTrackerEnabled;
        changed = true;
    }
    if (typeof settings.sceneTrackerProfileId !== 'string') {
        settings.sceneTrackerProfileId = '';
        changed = true;
    }
    for (const [key, min, max] of [['sceneTrackerEvery', 1, 20], ['sceneTrackerLookback', 1, 20], ['sceneTrackerMaxTokens', 128, 32000], ['sceneMaxFacts', 10, 200]]) {
        const value = clampInt(settings[key], min, max, DEFAULT_SETTINGS[key]);
        if (settings[key] !== value) {
            settings[key] = value;
            changed = true;
        }
    }
    if (settings.sceneInTail !== 'on' && settings.sceneInTail !== 'off') {
        settings.sceneInTail = 'off';
        changed = true;
    }
    // Life sim settings.
    if (typeof settings.needsEnabled !== 'boolean') {
        settings.needsEnabled = false;
        changed = true;
    }
    if (typeof settings.needsProfileId !== 'string') {
        settings.needsProfileId = '';
        changed = true;
    }
    {
        const temperature = Number(settings.needsTemperature);
        const value = Number.isFinite(temperature) ? Math.min(1, Math.max(0, temperature)) : DEFAULT_SETTINGS.needsTemperature;
        if (settings.needsTemperature !== value) {
            settings.needsTemperature = value;
            changed = true;
        }
    }
    for (const [key, min, max] of [['needsMaxTurnMinutes', 5, 720], ['needsThreshold', 1, 4]]) {
        const value = clampInt(settings[key], min, max, DEFAULT_SETTINGS[key]);
        if (settings[key] !== value) {
            settings[key] = value;
            changed = true;
        }
    }
    if (typeof settings.needsStartTime !== 'string' || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(settings.needsStartTime.trim())) {
        settings.needsStartTime = DEFAULT_SETTINGS.needsStartTime;
        changed = true;
    }
    if (!['both', 'user', 'char'].includes(settings.needsActors)) {
        settings.needsActors = 'both';
        changed = true;
    }
    if (!Array.isArray(settings.needsDefinitions)) {
        settings.needsDefinitions = [];
        changed = true;
    }
    if (!isPlainObject(settings.needsCast)) {
        settings.needsCast = {};
        changed = true;
    }
    if (typeof settings.needsHud !== 'boolean') {
        settings.needsHud = true;
        changed = true;
    }
    // Compact brief mode is the default for new installs only; configs that existed before it
    // keep the standard expansion injection until the user opts in.
    if (settings.contextModeVersion !== 1) {
        if (!isNewInstall) settings.contextMode = 'standard';
        settings.contextModeVersion = 1;
        changed = true;
    }
    if (!BRIEF_MODES.includes(settings.contextMode)) {
        settings.contextMode = 'standard';
        changed = true;
    }
    for (const [key, normalize] of [['briefMaxWords', briefWordLimit], ['briefKeepMessages', briefKeepLimit], ['briefSpotlightWords', briefSpotlightLimit]]) {
        const value = normalize(settings[key]);
        if (settings[key] !== value) {
            settings[key] = value;
            changed = true;
        }
    }
    if (typeof settings.briefProfileId !== 'string') {
        settings.briefProfileId = '';
        changed = true;
    }
    if (typeof settings.briefWhenEmpty !== 'boolean') {
        settings.briefWhenEmpty = true;
        changed = true;
    }
    if (!PERSPECTIVES.includes(settings.replyPerspective)) {
        settings.replyPerspective = 'off';
        changed = true;
    }
    if (!LENGTHS.includes(settings.replyLength)) {
        settings.replyLength = 'off';
        changed = true;
    }
    const replyWords = clampInt(settings.replyLengthWords, CUSTOM_WORDS_MIN, CUSTOM_WORDS_MAX, CUSTOM_WORDS_DEFAULT);
    if (settings.replyLengthWords !== replyWords) {
        settings.replyLengthWords = replyWords;
        changed = true;
    }
    if (changed) saveSettings();
}

export function loadSettings() {
    const context = getContext();
    // No saved settings object yet = a fresh install (drives the sceneVersion migration).
    const isNewInstall = !isPlainObject(context.extensionSettings[SETTINGS_KEY])
        || Object.keys(context.extensionSettings[SETTINGS_KEY]).length === 0;
    const settings = isPlainObject(context.extensionSettings[SETTINGS_KEY]) ? context.extensionSettings[SETTINGS_KEY] : {};
    context.extensionSettings[SETTINGS_KEY] = settings;
    deepMerge(settings, DEFAULT_SETTINGS);
    normalizeSettings(settings, isNewInstall);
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
// Story Director store (chat metadata). The whole feature is inert without one.
// Shape: { v:1, bible, chapterIndex, beat, ledger:[], turnsSinceDelivery, seed, createdAt }
// --------------------------------------------------------------------------------------------

export function getStory() {
    return getChatStore().story ?? null;
}

export function setStory(story) {
    getChatStore().story = story;
    saveChatStore();
    return story;
}

/** Mutates the stored story in place through `mutator`, then persists it. */
export function updateStory(mutator) {
    const story = getStory();
    if (!story) return null;
    mutator(story);
    setStory(story);
    return story;
}

export function clearStory() {
    const store = getChatStore();
    const existed = Object.hasOwn(store, 'story');
    delete store.story;
    if (existed) saveChatStore();
    return existed;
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
