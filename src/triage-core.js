// Pure refinement-triage logic: one cheap call reads the fresh draft and reports
// concrete findings per refinement pass; only the passes with findings (plus the
// passes set to run always) then edit the reply. No SillyTavern imports, so it is
// unit testable on its own.

export const TRIAGE_NAME = 'Triage';

export const TRIAGE_SYSTEM = 'You are the triage reviewer of a refinement pipeline for an interactive fiction platform. You never edit or rewrite the draft. You only report concrete, fixable problems as the requested tags, or <audit>PASS</audit> when the draft needs no pass. Output only tags with no preamble or commentary.';

/** Pass triggers: 'auto' runs when triage flags it (every reply without triage), 'always' every reply, 'manual' only on request. */
export const PASS_TRIGGERS = Object.freeze(['auto', 'always', 'manual']);

/** The display / lookup name of a pass. */
export function passLabel(step) {
    return String(step?.name ?? '').trim() || 'Unnamed pass';
}

export function passTrigger(step) {
    return PASS_TRIGGERS.includes(step?.trigger) ? step.trigger : 'auto';
}

/** The pass list shown to the triage model: one "- Name: focus" line per pass it may assign. */
export function triagePassList(steps) {
    return (Array.isArray(steps) ? steps : [])
        .map(step => {
            const name = passLabel(step);
            const focus = String(step?.focus ?? '').trim();
            return `- ${name}${focus ? `: ${focus}` : ''}`;
        })
        .join('\n');
}

const ATTR_RE = name => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');

function attr(attrs, name) {
    const match = String(attrs ?? '').match(ATTR_RE(name));
    return match ? (match[1] ?? match[2] ?? match[3] ?? '').trim() : '';
}

/**
 * Parses a triage answer against the passes it may assign.
 * `<finding pass="Name" p="3">text</finding>` (p optional, 0 = whole reply) assigns a
 * finding; pass names match case-insensitively. `<audit>PASS</audit>` (or a bare PASS)
 * with no findings means no pass is needed. Anything else is not a usable answer
 * (`ok: false`), and the caller fails open by running every automatic pass.
 * @returns {{ ok: boolean, pass: boolean, findings: Object<string, {p: number, text: string}[]>, unknown: string[] }}
 */
export function parseTriage(rawOutput, passNames) {
    const text = String(rawOutput ?? '')
        .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '')
        .replace(/^\s*```[^\n]*\n|\n?```\s*$/g, '')
        .trim();
    const lookup = new Map((Array.isArray(passNames) ? passNames : []).map(name => [String(name).trim().toLowerCase(), String(name)]));
    const findings = {};
    const unknown = [];
    let tags = 0;
    for (const match of text.matchAll(/<finding\b([^>]*)>([\s\S]*?)(?:<\/finding\s*>|(?=<finding\b)|$)/gi)) {
        tags++;
        const body = match[2].replace(/\s+/g, ' ').trim();
        const name = lookup.get(attr(match[1], 'pass').toLowerCase());
        if (!name) {
            unknown.push(attr(match[1], 'pass') || '(no pass)');
            continue;
        }
        if (!body) continue;
        const p = Number.parseInt(attr(match[1], 'p'), 10);
        (findings[name] ??= []).push({ p: Number.isFinite(p) && p > 0 ? p : 0, text: body });
    }
    const flagged = Object.keys(findings).length > 0;
    const pass = !flagged && (/<audit>\s*PASS\s*<\/audit>/i.test(text) || /^PASS[.!]?$/i.test(text));
    // Tags that all named unknown passes, with no PASS, are as unusable as prose.
    return { ok: flagged || pass, pass, findings, unknown, tags };
}

/** The findings of one pass as "- (p3) text" lines, or '' when it has none. */
export function formatFindings(list) {
    return (Array.isArray(list) ? list : [])
        .map(item => `- ${item.p ? `(p${item.p}) ` : ''}${item.text}`)
        .join('\n');
}

/**
 * Which of `steps` run after a triage result. 'always' passes run regardless; 'auto' passes
 * run only when triage flagged them. A failed triage (`ok: false`) or no triage at all runs
 * every pass (fail open). Order is preserved.
 */
export function selectTriagedSteps(steps, triage) {
    const list = Array.isArray(steps) ? steps : [];
    if (!triage?.ok) return list;
    return list.filter(step => passTrigger(step) === 'always'
        || Boolean(triage.findings?.[passLabel(step)]?.length));
}
