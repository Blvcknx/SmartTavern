// SmartTavern — pure helpers for the refinement pickers (no SillyTavern imports; unit-tested).

/** The newest `limit` refinable character messages, newest first, as { id, label }. */
export function recentReplyOptions(chat, limit = 10, labelLen = 60) {
    const out = [];
    if (!Array.isArray(chat)) return out;
    for (let i = chat.length - 1; i >= 0 && out.length < limit; i--) {
        const m = chat[i];
        if (!m || m.is_user || m.is_system || m.is_hidden) continue;
        const text = String(m.mes ?? '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        out.push({ id: i, label: `#${i} ${text.length > labelLen ? `${text.slice(0, labelLen).trimEnd()}…` : text}` });
    }
    return out;
}

/** Pass choices: "All enabled passes" (value null) then each pass; manual ones are labelled. */
export function passOptions(names, triggers) {
    return [
        { value: null, label: 'All enabled passes' },
        ...names.map(name => ({ value: name, label: triggers.get(name) === 'manual' ? `${name} (manual)` : name })),
    ];
}
