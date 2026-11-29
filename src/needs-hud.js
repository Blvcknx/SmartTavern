// SmartTavern — life sim HUD: a slim strip under the user's latest message showing the clock
// and the user's own needs (character needs stay hidden). Render is idempotent and driven by
// ST events, so a theme or ST re-render of the message list is simply repaired by the next
// event. Markup comes from needs-core.js hudHtml (pure, unit tested).
import { getContext } from '../../../../extensions.js';
import { getSettings, warn } from './state.js';
import { needsActive, getNeedsState, needsActorNames, coreOptions } from './needs.js';
import { hudModel, hudHtml } from './needs-core.js';
import { runNeedsCommand } from './needs-ui.js';

const EVENTS = ['CHAT_CHANGED', 'MESSAGE_SENT', 'USER_MESSAGE_RENDERED', 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED',
    'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED'];
let open = false;
let timer = null;

function removeAll() {
    document.querySelectorAll('.smarttavern_needs_hud').forEach(node => node.remove());
}

/** Draws (or removes) the strip. Safe to call at any time and as often as needed. */
export function renderNeedsHud() {
    try {
        const settings = getSettings();
        if (!needsActive(settings) || settings.needsHud === false) return removeAll();
        const context = getContext();
        const chat = context.chat ?? [];
        let index = -1;
        for (let i = chat.length - 1; i >= 0; i--) if (chat[i]?.is_user && !chat[i].is_system) { index = i; break; }
        const host = index >= 0 ? document.querySelector(`#chat .mes[mesid="${index}"] .mes_block`) : null;
        if (!host) return removeAll();
        const { user } = needsActorNames(settings);
        const model = hudModel(getNeedsState(chat), { userName: user, secondPerson: settings.replyPerspective === 'second', ...coreOptions(settings) });
        if (!model) return removeAll();
        const html = hudHtml(model, { open });
        let node = [...host.children].find(child => child.classList?.contains('smarttavern_needs_hud'));
        document.querySelectorAll('.smarttavern_needs_hud').forEach(other => { if (other !== node) other.remove(); });
        if (!node) {
            node = document.createElement('div');
            node.className = 'smarttavern_needs_hud';
            const text = host.querySelector(':scope > .mes_text');
            if (text) text.after(node); else host.append(node);
        }
        if (node.dataset.sig !== html) {
            node.innerHTML = html;
            node.dataset.sig = html;
        }
    } catch (error) {
        warn('needs HUD render failed', error);
    }
}

function scheduleRender() {
    clearTimeout(timer);
    // ST finishes its own DOM work for the message just after the event.
    timer = setTimeout(renderNeedsHud, 60);
}

export function initNeedsHud() {
    const context = getContext();
    const events = context.event_types ?? context.eventTypes ?? {};
    for (const name of EVENTS) if (events[name]) context.eventSource.on(events[name], scheduleRender);
    document.addEventListener('smarttavern:needs-updated', scheduleRender);
    $(document).on('click', '.smarttavern_needs_hud .smarttavern_hud_toggle', () => {
        open = !open;
        renderNeedsHud();
    });
    $(document).on('click', '.smarttavern_needs_hud .smarttavern_hud_action', async function () {
        const act = String(this.dataset.act ?? '');
        await runNeedsCommand(act, act === 'wait' ? '1h' : '');
    });
    scheduleRender();
}
