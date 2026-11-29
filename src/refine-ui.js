// SmartTavern — manual refinement entry points: the per-message wand button (added to ST's
// message extra buttons) and the pass picker shared with the /smarttavern-refine command.
import { getContext } from '../../../../extensions.js';
import { getSettings } from './state.js';
import { recentReplyOptions, passOptions } from './refine-core.js';
import {
    manualRefinementPassNames, refinementPassTrigger, effectiveRefinementSteps, runManualRefinement, findLastCharacterMessage,
} from './pipeline.js';

const BUTTON_CLASS = 'smarttavern_refine_btn';
const ALL_RESULT = 1000;

/** Adds the button to ST's message template (every rendered message clones it) and wires clicks. */
export function initRefineButton() {
    const buttons = $('#message_template .mes_buttons .extraMesButtons');
    if (buttons.length && !buttons.find(`.${BUTTON_CLASS}`).length) {
        buttons.prepend(`<div title="SmartTavern: refine" class="mes_button ${BUTTON_CLASS} fa-solid fa-wand-magic-sparkles"></div>`);
    }
    window.SmartTavern = Object.assign(window.SmartTavern ?? {}, {
        refineMessage: (messageId) => pickAndRefine(messageId),
        refinePassNames: () => manualRefinementPassNames(getSettings()),
    });
    $(document).on('click', `.${BUTTON_CLASS}`, async function () {
        const id = Number($(this).closest('.mes').attr('mesid'));
        if (Number.isInteger(id)) await pickAndRefine(id);
    });
}

/** Resolves a user-typed pass name to its configured name (case-insensitive), or null. */
export function matchPassName(arg, names = manualRefinementPassNames()) {
    const wanted = String(arg ?? '').trim().toLowerCase();
    return names.find(n => n.trim().toLowerCase() === wanted) ?? null;
}

/** Pass list shared by the per-message picker and the reply picker: { names, options } or null. */
function loadPassChoices() {
    const names = manualRefinementPassNames(getSettings());
    if (!names.length) {
        toastr.warning('No refinement passes are enabled.', 'SmartTavern');
        return null;
    }
    const triggers = new Map(effectiveRefinementSteps(getSettings()).map(s => [s.name || 'Unnamed pass', refinementPassTrigger(s)]));
    return { names, options: passOptions(names, triggers) };
}

/** Menu: "All enabled passes" plus each enabled pass; runs the choice on `messageId`. */
export async function pickAndRefine(messageId) {
    const context = getContext();
    const choices = loadPassChoices();
    if (!choices) return null;
    const content = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = 'SmartTavern: refine this message';
    content.append(title);
    const customButtons = choices.options.map((opt, i) => ({ text: opt.label, result: ALL_RESULT + i, appendAtEnd: false }));
    const popup = new context.Popup(content, context.POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: 'Cancel', customButtons });
    const result = await popup.show();
    if (!Number.isInteger(result) || result < ALL_RESULT) return null;
    const picked = choices.options[result - ALL_RESULT]?.value ?? null;
    return await runManualRefinement(messageId, picked === null ? null : [picked]);
}

/** Wand-menu entry: choose which recent reply and which pass (or all), then refine. */
export async function pickMessageAndRefine() {
    const context = getContext();
    const replies = recentReplyOptions(context.chat ?? []);
    if (!replies.length) {
        toastr.warning('There is no character message to refine.', 'SmartTavern');
        return null;
    }
    const choices = loadPassChoices();
    if (!choices) return null;
    const content = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = 'SmartTavern: refine a reply';
    const replySelect = document.createElement('select');
    replySelect.className = 'text_pole';
    replies.forEach(r => replySelect.add(new Option(r.label, String(r.id))));
    const passSelect = document.createElement('select');
    passSelect.className = 'text_pole';
    choices.options.forEach((o, i) => passSelect.add(new Option(o.label, String(i))));
    const label = (text, el) => {
        const l = document.createElement('label');
        l.textContent = text;
        l.style.display = 'block';
        l.style.margin = '8px 0 4px';
        return [l, el];
    };
    content.append(title, ...label('Reply', replySelect), ...label('Refinement', passSelect));
    const popup = new context.Popup(content, context.POPUP_TYPE.TEXT, '', { okButton: 'Refine', cancelButton: 'Cancel' });
    const result = await popup.show();
    if (!result) return null;
    const picked = choices.options[Number(passSelect.value)]?.value ?? null;
    return await runManualRefinement(Number(replySelect.value), picked === null ? null : [picked]);
}

/** /smarttavern-refine [pass name]: the last character message; no argument = all enabled passes. */
export async function runRefineCommand(arg) {
    const names = manualRefinementPassNames(getSettings());
    const text = String(arg ?? '').trim();
    let picked = null;
    if (text) {
        const match = matchPassName(text, names);
        if (!match) {
            toastr.warning(`Unknown pass "${text}". Valid passes: ${names.join(', ') || '(none enabled)'}`, 'SmartTavern');
            return null;
        }
        picked = [match];
    }
    const arr = getContext().chat ?? [];
    const target = findLastCharacterMessage(arr);
    if (!target) {
        toastr.warning('There is no character message to refine.', 'SmartTavern');
        return null;
    }
    return await runManualRefinement(arr.indexOf(target), picked);
}
