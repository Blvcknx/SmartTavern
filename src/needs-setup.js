// SmartTavern — life sim per-card setup (ST-bound half; the pure logic is needs-setup-core.js).
// Analyses the active character card into a proposed cast, shows it in a dialog and stores the
// result per card (settings.needsCast[avatar]) or per chat (chatMetadata.smarttavern.needsCast).
import { getContext } from '../../../../extensions.js';
import { getSettings } from './state.js';
import { createGenerationControl, isAbortError } from './gen.js';
import { needsActive, callNeedsModel, currentAvatar, getSavedCast, getCast, saveCast } from './needs.js';
import { buildSetupPrompt, parseSetupOutput, renderCastForm, castFromForm } from './needs-setup-core.js';

/** Runs the card analysis. @returns {Promise<object>} the proposed (sanitized) cast; throws on failure. */
export async function analyzeCard() {
    const context = getContext();
    const card = context.characters?.[context.characterId];
    if (!card || context.groupId) throw new Error('Open a one-on-one chat with a character card first.');
    const settings = getSettings();
    const user = String(context.name1 ?? 'User').trim() || 'User';
    const { system, prompt } = buildSetupPrompt({
        user, persona: context.powerUserSettings?.persona_description ?? '', definitions: settings.needsDefinitions,
        card: {
            name: card.name, description: card.description ?? card.data?.description, personality: card.personality ?? card.data?.personality,
            scenario: card.scenario ?? card.data?.scenario, firstMessage: card.first_mes ?? card.data?.first_mes,
        },
    });
    const control = createGenerationControl();
    try {
        const result = await callNeedsModel({
            system, prompt, signal: control.signal, settings, maxTokens: 1800,
            validate: res => /<\s*(actor|need|share|start|value|flag)\b/i.test(String(res?.content ?? '')),
        });
        const parsed = parseSetupOutput(String(result?.content ?? ''), { user, definitions: settings.needsDefinitions });
        if (!parsed.ok) throw new Error('the analysis returned no usable tags');
        return parsed.cast;
    } finally {
        control.dispose();
    }
}

/** DOM -> form model understood by castFromForm. */
function readForm(root) {
    const actors = [...root.querySelectorAll('.smarttavern_cast_actor')].map(box => ({
        name: box.dataset.name, isUser: box.dataset.user === '1',
        needs: Object.fromEntries([...box.querySelectorAll('.smarttavern_cast_need')].map(row => [row.dataset.need, {
            enabled: row.querySelector('.smarttavern_cast_enabled')?.checked !== false,
            label: row.querySelector('.smarttavern_cast_label')?.value ?? '',
            levels: [...row.querySelectorAll('.smarttavern_cast_level')].map(area => area.value),
        }])),
    }));
    const shared = {};
    for (const row of root.querySelectorAll('.smarttavern_cast_share')) {
        shared[row.dataset.need] = [...row.querySelectorAll('.smarttavern_cast_member')].filter(box => box.checked).map(box => box.dataset.name);
    }
    return { clock: root.querySelector('.smarttavern_cast_clock')?.value ?? '', actors, shared };
}

const declined = new Set(); // avatars the user said "Not now" to (or whose analysis failed) this session
let dialogOpen = false;

/**
 * The setup dialog. With a saved cast it opens on that; otherwise (or after Re-analyze) it
 * analyses the card first. `auto` = opened by the first-run trigger: the cancel button reads
 * "Not now" and is remembered for the session.
 */
export async function openNeedsSetup({ auto = false } = {}) {
    const context = getContext();
    const avatar = currentAvatar();
    if (!avatar) {
        if (!auto) toastr.info('Life sim: the cast setup needs a one-on-one chat with a character card.', 'SmartTavern');
        return;
    }
    if (dialogOpen) return;
    dialogOpen = true;
    try {
        let cast = auto ? null : getCast();
        for (;;) {
            if (!cast) {
                toastr.info('Life sim: analysing the character card…', 'SmartTavern', { timeOut: 4000 });
                try {
                    cast = await analyzeCard();
                } catch (error) {
                    if (!isAbortError(error)) toastr.warning(`Life sim: the card analysis failed (${String(error?.message ?? error).slice(0, 160)}).`, 'SmartTavern');
                    declined.add(avatar);
                    return;
                }
            }
            const settings = getSettings();
            const content = document.createElement('div');
            content.innerHTML = renderCastForm(cast, { definitions: settings.needsDefinitions });
            const popup = new context.Popup(content, context.POPUP_TYPE.CONFIRM, '', {
                okButton: 'Save', cancelButton: auto ? 'Not now' : 'Cancel',
                customButtons: [{ text: 'Re-analyze', result: context.POPUP_RESULT.CUSTOM1 }],
                wide: true, large: true, allowVerticalScrolling: true,
            });
            const result = await popup.show();
            if (result === context.POPUP_RESULT.CUSTOM1) { cast = null; continue; }
            if (result !== context.POPUP_RESULT.AFFIRMATIVE) { declined.add(avatar); return; }
            const saved = castFromForm(readForm(content), cast, { definitions: settings.needsDefinitions, user: String(context.name1 ?? '') });
            saveCast(saved, { chatOnly: Boolean(content.querySelector('.smarttavern_cast_chat_only')?.checked) });
            toastr.success('Life sim: cast saved.', 'SmartTavern');
            return;
        }
    } finally {
        dialogOpen = false;
    }
}

/** First-run trigger: the life sim is on, a card is active and it has no saved cast (asked once per card and session). */
export function maybeAutoSetup() {
    try {
        if (!needsActive(getSettings()) || dialogOpen) return;
        const avatar = currentAvatar();
        if (!avatar || declined.has(avatar) || getSavedCast().raw) return;
        void openNeedsSetup({ auto: true });
    } catch (error) {
        console.warn('[SmartTavern] cast auto-setup failed', error);
    }
}

export function initNeedsSetupTriggers() {
    const context = getContext();
    const events = context.event_types ?? context.eventTypes ?? {};
    if (events.CHAT_CHANGED) context.eventSource.on(events.CHAT_CHANGED, () => setTimeout(maybeAutoSetup, 1500));
    document.addEventListener('smarttavern:needs-toggled', () => setTimeout(maybeAutoSetup, 300));
    setTimeout(maybeAutoSetup, 2500);
}
