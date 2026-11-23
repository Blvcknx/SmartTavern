// SmartTavern — reply style pure core: the perspective / length directive the reply model
// (and every refinement pass) is told, plus the deterministic length guard for refinement.
// NO SillyTavern imports (same style as lean-core.js / brief-core.js): unit testable with
// `node --test`. The ST-bound half lives in pipeline.js.

export const PERSPECTIVES = Object.freeze(['off', 'first', 'second', 'third']);
export const LENGTHS = Object.freeze(['off', 'short', 'medium', 'long', 'custom']);
export const LENGTH_PRESETS = Object.freeze({
    short: Object.freeze({ min: 80, max: 150 }),
    medium: Object.freeze({ min: 150, max: 300 }),
    long: Object.freeze({ min: 300, max: 600 }),
});
export const CUSTOM_WORDS_MIN = 30;
export const CUSTOM_WORDS_MAX = 2000;
export const CUSTOM_WORDS_DEFAULT = 250;
/** A refinement result longer than this multiple of the target maximum (and longer than its input) is rejected. */
export const LENGTH_GUARD_FACTOR = 1.5;

export function wordCount(text) {
    const value = String(text ?? '').trim();
    return value ? value.split(/\s+/).length : 0;
}

/**
 * The reply's word range for the settings, or null when length is off.
 * Presets use fixed ranges; custom is roughly +-20% around the target.
 * @returns {{ min: number, max: number }|null}
 */
export function lengthRange(settings) {
    const mode = String(settings?.replyLength ?? 'off');
    if (Object.hasOwn(LENGTH_PRESETS, mode)) return { ...LENGTH_PRESETS[mode] };
    if (mode !== 'custom') return null;
    const raw = Math.round(Number(settings?.replyLengthWords));
    const target = Number.isFinite(raw) && raw > 0 ? Math.min(CUSTOM_WORDS_MAX, Math.max(CUSTOM_WORDS_MIN, raw)) : CUSTOM_WORDS_DEFAULT;
    return { min: Math.round(target * 0.8), max: Math.round(target * 1.2) };
}

function perspectiveSentence(mode, char, user) {
    switch (mode) {
        case 'first':
            return `Write the reply in first person: ${char} narrates as "I".`;
        case 'second':
            return `Write the reply in second person: the narration addresses ${user} as "you".`;
        case 'third':
            return `Write the reply in third person: narrate ${char} by name or with he/she/they, and ${user} by name.`;
        default:
            return '';
    }
}

/**
 * One or two sentences telling the model how to write the reply; '' when both
 * perspective and length are off.
 * @param {object} settings replyPerspective / replyLength / replyLengthWords
 * @param {{ char?: string, user?: string }} [names]
 */
export function styleDirective(settings, { char = '', user = '' } = {}) {
    const charName = String(char ?? '').trim() || '{{char}}';
    const userName = String(user ?? '').trim() || '{{user}}';
    const parts = [perspectiveSentence(String(settings?.replyPerspective ?? 'off'), charName, userName)];
    const range = lengthRange(settings);
    if (range) parts.push(`Keep the reply about ${range.min}-${range.max} words; end at a natural beat rather than padding.`);
    return parts.filter(Boolean).join(' ');
}

/** The style note appended to every refinement pass prompt ('' when nothing is set). */
export function refinementStyleNote(settings, names) {
    const directive = styleDirective(settings, names);
    if (!directive) return '';
    return lengthRange(settings) ? `${directive} Do not lengthen the draft beyond the target length.` : directive;
}

/**
 * Deterministic length guard: true when a refinement pass inflated the reply, i.e. the
 * new draft exceeds 1.5x the target upper bound AND is longer than the draft it came from.
 */
export function inflatesDraft(before, after, settings) {
    const range = lengthRange(settings);
    if (!range) return false;
    const next = wordCount(after);
    return next > range.max * LENGTH_GUARD_FACTOR && next > wordCount(before);
}
