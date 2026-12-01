// Pure profile-field selection logic: which living-profile fields the reply model sees
// (always / relevant by keyword / never). No SillyTavern imports, so it is unit testable
// on its own.

export const FIELD_INJECT_MODES = Object.freeze(['always', 'relevant', 'never']);
export const DEFAULT_SCAN_DEPTH = 2;

// --------------------------------------------------------------------------------------------
// Keywords
// --------------------------------------------------------------------------------------------

/**
 * Parses a keyword list: entries are separated by commas or newlines. An entry wrapped
 * as /pattern/flags is a regular expression, anything else a case-insensitive substring.
 * A regex that contains a comma must sit alone on its own line. Invalid regexes are
 * dropped. The stateful g / y flags are ignored so matching is repeatable.
 * @returns {{ text: string, regex: RegExp|null }[]}
 */
export function parseKeywords(value) {
    const entries = [];
    for (const line of String(value ?? '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const whole = parseKeywordEntry(trimmed);
        if (whole?.regex) {
            entries.push(whole);
            continue;
        }
        for (const piece of trimmed.split(',')) {
            const entry = parseKeywordEntry(piece.trim());
            if (entry) entries.push(entry);
        }
    }
    return entries;
}

function parseKeywordEntry(text) {
    if (!text) return null;
    const match = text.match(/^\/(.+)\/([a-z]*)$/s);
    if (match) {
        try {
            return { text, regex: new RegExp(match[1], match[2].replace(/[gy]/g, '')) };
        } catch {
            return null;
        }
    }
    return { text: text.toLowerCase(), regex: null };
}

export function hasKeywords(value) {
    return parseKeywords(value).length > 0;
}

/** True when at least one keyword entry matches `text` (an empty list never matches). */
export function keywordsMatch(value, text) {
    const haystack = String(text ?? '');
    const lower = haystack.toLowerCase();
    return parseKeywords(value).some(entry => entry.regex ? entry.regex.test(haystack) : lower.includes(entry.text));
}

/** The last `depth` non-system chat messages (ST-injected ones excluded), newest last, as one text. */
export function scanText(chat, depth = DEFAULT_SCAN_DEPTH) {
    const count = Math.max(1, Math.min(20, Math.round(Number(depth)) || DEFAULT_SCAN_DEPTH));
    return (Array.isArray(chat) ? chat : [])
        .filter(message => message && !message.is_system && !message.extra?.isSmartTavern
            && String(message.mes ?? '').trim())
        .slice(-count).map(message => String(message.mes)).join('\n');
}

// --------------------------------------------------------------------------------------------
// Per-field reply injection
// --------------------------------------------------------------------------------------------

export function fieldInjectMode(field) {
    return FIELD_INJECT_MODES.includes(field?.inject) ? field.inject : 'always';
}

/**
 * The schema fields the REPLY model sees (description override). 'always' fields are in,
 * 'never' fields are out. A 'relevant' field is in when its keywords match the recent
 * messages; a relevant field WITHOUT keywords stays in (fail open).
 * @param {object[]} fields
 * @param {{ recentText?: string }} [options]
 * @returns {object[]} the selected fields, in schema order
 */
export function selectReplyFields(fields, { recentText = '' } = {}) {
    return (Array.isArray(fields) ? fields : []).filter(field => {
        const mode = fieldInjectMode(field);
        if (mode === 'always') return true;
        if (mode === 'never') return false;
        if (keywordsMatch(field?.keywords, recentText)) return true;
        return !hasKeywords(field?.keywords);
    });
}
