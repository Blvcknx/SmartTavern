// SmartTavern — manual refinement entry points: the per-message wand button (added to ST's
// message extra buttons) and the pass picker shared with the /smarttavern-refine command.
import { getContext } from '../../../../extensions.js';
import { getSettings } from './state.js';
import { recentReplyOptions, passOptions } from './refine-core.js';
import {
    manualRefinementPassNames, refinementPassTrigger, effectiveRefinementSteps, runManualRefinement, runGuidedRefinement, findLastCharacterMessage,
} from './pipeline.js';

const BUTTON_CLASS = 'smarttavern_refine_btn';
const ALL_RESULT = 1000;
const GUIDED_RESULT = 999;

/** Adds the button to ST's message template (every rendered message clones it) and wires clicks. */
export function initRefineButton() {
    const buttons = $('#message_template .mes_buttons .extraMesButtons');
    if (buttons.length && !buttons.find(`.${BUTTON_CLASS}`).length) {
        buttons.prepend(`<div title="SmartTavern: refine" class="mes_button ${BUTTON_CLASS} fa-solid fa-wand-magic-sparkles"></div>`);
    }
    window.SmartTavern = Object.assign(window.SmartTavern ?? {}, {
        refineMessage: (messageId) => pickAndRefine(messageId),
        refinePassNames: () => manualRefinementPassNames(getSettings()),
        guideMessage: (messageId, text) => (text ? runGuidedRefinement(messageId, text) : guideAndRefine(messageId)),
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

/** Pass list shared by the per-message picker and the reply picker: { names, options } (options empty without passes). */
function loadPassChoices() {
    const names = manualRefinementPassNames(getSettings());
    if (!names.length) return { names, options: [] };
    const triggers = new Map(effectiveRefinementSteps(getSettings()).map(s => [s.name || 'Unnamed pass', refinementPassTrigger(s)]));
    return { names, options: passOptions(names, triggers) };
}

const GUIDE_PLACEHOLDER = 'e.g. She would never apologize here, make her deflect with a joke. Paragraph 3 repeats "smirk".';

/** Guided refinement: a text box for what to fix, then one surgical pass applies it to `messageId`. */
export async function guideAndRefine(messageId) {
    const context = getContext();
    const popup = new context.Popup('<h3>SmartTavern: guided refinement</h3><p>Describe what should change in this reply. Everything else stays as it is.</p>',
        context.POPUP_TYPE.INPUT, '', { rows: 6, okButton: 'Refine', cancelButton: 'Cancel' });
    popup.mainInput?.setAttribute?.('placeholder', GUIDE_PLACEHOLDER);
    const text = await popup.show();
    if (typeof text !== 'string' || !text.trim()) return null;
    return await runGuidedRefinement(messageId, text);
}

/** Menu: "Guided…", "All enabled passes" plus each enabled pass; runs the choice on `messageId`. */
export async function pickAndRefine(messageId) {
    const context = getContext();
    const choices = loadPassChoices();
    const content = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = 'SmartTavern: refine this message';
    content.append(title);
    const customButtons = [
        { text: 'Guided…', result: GUIDED_RESULT, appendAtEnd: false },
        ...choices.options.map((opt, i) => ({ text: opt.label, result: ALL_RESULT + i, appendAtEnd: false })),
    ];
    const popup = new context.Popup(content, context.POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: 'Cancel', customButtons });
    const result = await popup.show();
    if (result === GUIDED_RESULT) return await guideAndRefine(messageId);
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
    const content = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = 'SmartTavern: refine a reply';
    const guideBox = document.createElement('textarea');
    guideBox.className = 'text_pole';
    guideBox.rows = 4;
    guideBox.placeholder = GUIDE_PLACEHOLDER;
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
    content.append(title, ...label('Reply', replySelect), ...label('What to fix (guided; leave empty to run the pass below)', guideBox));
    if (choices.options.length) content.append(...label('Refinement', passSelect));
    const popup = new context.Popup(content, context.POPUP_TYPE.TEXT, '', { okButton: 'Refine', cancelButton: 'Cancel' });
    const result = await popup.show();
    if (!result) return null;
    const guide = guideBox.value.trim();
    if (guide) return await runGuidedRefinement(Number(replySelect.value), guide);
    if (!choices.options.length) {
        toastr.warning('No refinement passes are enabled. Type what to fix to run a guided refinement.', 'SmartTavern');
        return null;
    }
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

/** /smarttavern-guide <what to fix>: guided refinement of the last character message. */
export async function runGuideCommand(arg) {
    const arr = getContext().chat ?? [];
    const target = findLastCharacterMessage(arr);
    if (!target) {
        toastr.warning('There is no character message to refine.', 'SmartTavern');
        return null;
    }
    const text = String(arg ?? '').trim();
    return text ? await runGuidedRefinement(arr.indexOf(target), text) : await guideAndRefine(arr.indexOf(target));
}
