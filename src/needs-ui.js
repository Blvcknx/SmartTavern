// SmartTavern — life sim slash commands and the /st-needs popup (a thin view over needs.js).
//   /st-wait <2h|30m|1h30m>   /st-sleep [hours]   /st-work [hours]   /st-eat [snack|meal|feast]   /st-wash   /st-needs
// Every command acts on the user's actor unless the first word names another tracked actor
// ("char" = the character): /st-sleep char 6.
import { getContext } from '../../../../extensions.js';
import { getSettings } from './state.js';
import { applyManualNeeds, getNeedsState, needsActorNames, needsActive, getCast } from './needs.js';
import { parseDuration, formatMinutes, clockText, needsOverview, SIZES, LEVEL_NAMES } from './needs-core.js';

/** Splits "[actor] rest": the first word may be "char" or a tracked actor's name (case-insensitive). */
export function splitActorArg(arg, { names, user, char }) {
    const text = String(arg ?? '').trim();
    if (/^char(\s|$)/i.test(text) && char) return { who: char, rest: text.slice(4).trim() };
    for (const name of [...names].sort((a, b) => b.length - a.length)) {
        if (text.toLowerCase() === name.toLowerCase() || text.toLowerCase().startsWith(`${name.toLowerCase()} `)) return { who: name, rest: text.slice(name.length).trim() };
    }
    return { who: user, rest: text };
}

/** "8", "8h", "hours=8", "90m" -> hours-as-minutes; a bare number counts as hours. '' -> the default. */
export function hoursArg(text, defaultHours) {
    const value = String(text ?? '').replace(/^\s*(hours|h)\s*=\s*/i, '').trim();
    if (!value) return defaultHours * 60;
    if (/^\d+(\.\d+)?$/.test(value)) return Number(value) > 0 ? Number(value) * 60 : null;
    return parseDuration(value);
}

function report(outcome, label) {
    if (!outcome.ok) {
        toastr.warning(`Life sim: ${outcome.error}`, 'SmartTavern');
        return;
    }
    const crossed = outcome.changes.length ? ` (${outcome.changes.length} need${outcome.changes.length === 1 ? '' : 's'} changed level)` : '';
    toastr.success(`${label} — now ${clockText(outcome.state.clock)}${crossed}.`, 'SmartTavern');
}

/** kind: wait | sleep | work | eat | wash */
export async function runNeedsCommand(kind, arg) {
    const settings = getSettings();
    if (!needsActive(settings)) {
        toastr.warning('Life sim: it is off. Enable it under Settings → Life sim.', 'SmartTavern');
        return;
    }
    const { who, rest } = splitActorArg(arg, needsActorNames(settings));
    let outcome;
    if (kind === 'wait') {
        const minutes = parseDuration(rest);
        if (!minutes) { toastr.warning('Life sim: give a duration such as 2h, 30m or 1h30m.', 'SmartTavern'); return; }
        outcome = await applyManualNeeds({ actions: [{ who, do: 'wait' }], minutes });
        report(outcome, `Waited ${formatMinutes(minutes)}`);
    } else if (kind === 'sleep' || kind === 'work') {
        const minutes = hoursArg(rest, 8);
        if (!minutes || minutes > 24 * 60) { toastr.warning('Life sim: give hours between 0 and 24, e.g. 8 or 7h30m.', 'SmartTavern'); return; }
        outcome = await applyManualNeeds({ actions: [{ who, do: kind, hours: minutes / 60 }], minutes });
        report(outcome, `${who}: ${kind} ${formatMinutes(minutes)}`);
    } else if (kind === 'eat') {
        const size = SIZES.includes(rest.toLowerCase()) ? rest.toLowerCase() : 'meal';
        if (rest && !SIZES.includes(rest.toLowerCase())) { toastr.warning(`Life sim: size must be ${SIZES.join(', ')}.`, 'SmartTavern'); return; }
        outcome = await applyManualNeeds({ actions: [{ who, do: 'eat', size }] });
        report(outcome, `${who}: ate (${size})`);
    } else if (kind === 'wash') {
        outcome = await applyManualNeeds({ actions: [{ who, do: 'wash' }] });
        report(outcome, `${who}: washed`);
    }
}

const BAR_COLORS = ['#4caf50', '#8bc34a', '#ffc107', '#ff9800', '#f44336'];

/** The player's own view: the clock and every tracked actor's needs as level words and bars (numbers shown here only). */
export async function showNeedsState() {
    const context = getContext();
    const settings = getSettings();
    if (!needsActive(settings)) {
        toastr.info('Life sim: it is off. Enable it under Settings → Life sim.', 'SmartTavern');
        return;
    }
    const state = getNeedsState();
    const content = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = `Life sim — ${clockText(state.clock)}`;
    content.append(title);
    for (const { actor, needs } of needsOverview(state, { definitions: settings.needsDefinitions, cast: getCast(), actors: needsActorNames(settings).names })) {
        const heading = document.createElement('div');
        heading.className = 'smarttavern_popup_section_title';
        heading.textContent = actor;
        content.append(heading);
        for (const need of needs) {
            const row = document.createElement('div');
            row.style.cssText = 'display:grid;grid-template-columns:7em 6.5em 1fr 3em;gap:8px;align-items:center;margin:3px 0;';
            const label = document.createElement('span');
            label.textContent = need.label;
            const word = document.createElement('span');
            word.textContent = LEVEL_NAMES[need.level];
            const track = document.createElement('div');
            track.style.cssText = 'height:8px;border-radius:4px;background:rgba(128,128,128,.3);overflow:hidden;';
            const fill = document.createElement('div');
            fill.style.cssText = `height:100%;width:${need.value}%;background:${BAR_COLORS[need.level]};`;
            track.append(fill);
            const number = document.createElement('span');
            number.style.opacity = '.7';
            number.textContent = String(need.value);
            row.append(label, word, track, number);
            content.append(row);
        }
    }
    await context.callGenericPopup(content, context.POPUP_TYPE.TEXT, '', { wide: false, large: false, allowVerticalScrolling: true });
}
