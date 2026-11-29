// SmartTavern — extension settings drawer (thin shell): enable toggle, "Open panel" button,
// status line, slash commands and the debug dump. The floating panel itself lives in panel.js.
import { getContext } from '../../../../extensions.js';
import { getSettings, saveSettings, getChatStore, allStoredProfiles, log } from './state.js';
import {
    initPanel, openPanel, togglePanel, refreshStatus, refreshProfileSelects,
    showProfilePopup, showRunResults, runUpdateCommand, runRebuildCommand, runResetCommand,
} from './panel.js';
import { runStoryCraft, runStoryBeat, runStoryChapter, showStoryDirective } from './story-ui.js';
import { cancelGmTick } from './gm.js';
import { showGmState, armFromCommand } from './gm-ui.js';
import { parseDice, rollDice } from './agent-core.js';
import { listAgentOwnedEntries } from './agent-tools.js';
import { consultOracleManual } from './rulings.js';
import { showContentPopup, appendSection } from './panel.js';
import { initProgress } from './progress.js';
import { showSceneState, runTrackCommand } from './scene-ui.js';
import { initRefineButton, runRefineCommand } from './refine-ui.js';
import { runNeedsCommand, showNeedsState } from './needs-ui.js';
import { initNeedsHud } from './needs-hud.js';
import { openNeedsSetup, initNeedsSetupTriggers } from './needs-setup.js';

export function initUI() {
    $('#extensions_settings2').append(buildDrawerHtml());
    wireDrawer();
    initPanel();
    initProgress();
    initRefineButton();
    registerSlashCommands();
    registerDebugDump();
    initNeedsHud();
    initNeedsSetupTriggers();
    refreshStatus();
    applyDrawerFloatingVisibility();

    $(document).on('smarttavern:floating-changed', applyDrawerFloatingVisibility);

    // Mirror the live generation status into the drawer (works even with floating UI off).
    $(document).on('smarttavern:progress', (event) => {
        const detail = event.originalEvent?.detail ?? {};
        $('#smarttavern_live_status').text(detail.status ?? '').toggle(Boolean(detail.status));
    });

    // Pick up newly created connection profiles without re-rendering everything.
    // mousedown runs before the native dropdown opens (so a refresh lands before the popup);
    // focus covers keyboard opening. refreshProfileSelects only touches the DOM when the
    // option list or selection actually changed, so the second call is a no-op and never
    // re-creates the popup while it is open.
    $(document).on('mousedown focus', '.smarttavern_profile_select', () => refreshProfileSelects());

    log('UI initialized');
}

// --------------------------------------------------------------------------------------------
// Drawer
// --------------------------------------------------------------------------------------------

function buildDrawerHtml() {
    const settings = getSettings();
    return `
    <div id="smarttavern_settings" class="extension_settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>SmartTavern</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="smarttavern_hint">
                    Living per-chat character profiles plus two pipelines that run together:
                    expansion steps inject generated reasoning blocks into the upcoming reply
                    prompt, and refinement passes edit the fresh reply afterwards (optionally
                    veiled until they finish). Right-click a character's avatar in chat (long-press
                    on touch devices), use the wand menu, or press the button below to summon
                    the floating panel.
                </div>

                <label class="checkbox">
                    <input id="smarttavern_drawer_enabled" type="checkbox" ${settings.enabled ? 'checked' : ''}>
                    <span>Enable SmartTavern (pipeline injection)</span>
                </label>

                <label class="checkbox">
                    <input id="smarttavern_drawer_disableFloatingUI" type="checkbox" ${settings.disableFloatingUI ? 'checked' : ''}>
                    <span>Disable floating UI</span>
                </label>

                <a id="smarttavern_open_panel" class="menu_button">
                    <i class="fa-solid fa-up-right-from-square"></i><span>Open SmartTavern panel</span>
                </a>

                <div class="smarttavern_hint" id="smarttavern_status"></div>

                <div class="smarttavern_hint" id="smarttavern_live_status"></div>
            </div>
        </div>
    </div>`;
}

function wireDrawer() {
    $('#smarttavern_drawer_disableFloatingUI').on('change', function () {
        getSettings().disableFloatingUI = this.checked;
        saveSettings();
        document.dispatchEvent(new CustomEvent('smarttavern:floating-changed'));
    });
    const enabledEl = /** @type {HTMLInputElement} */ ($('#smarttavern_drawer_enabled').get(0));
    if (enabledEl) {
        enabledEl.addEventListener('change', () => {
            getSettings().enabled = enabledEl.checked;
            saveSettings();
            refreshStatus();
            if (!enabledEl.checked) cancelGmTick();
            // Mirror the state into the floating panel's copy (if it is currently attached).
            $('#smarttavern_panel #smarttavern_enabled').prop('checked', enabledEl.checked);
        });
    }
    $('#smarttavern_open_panel').get(0)?.addEventListener('click', () => openPanel());
}

function applyDrawerFloatingVisibility() {
    $('#smarttavern_open_panel').toggle(!Boolean(getSettings().disableFloatingUI));
    $('#smarttavern_drawer_disableFloatingUI').prop('checked', Boolean(getSettings().disableFloatingUI));
}

// --------------------------------------------------------------------------------------------
// Slash command support
// --------------------------------------------------------------------------------------------

/** /smarttavern-roll — manual, informational roll; never touches the binding turn state. */
function runManualRoll(arg) {
    const spec = String(arg ?? '').trim();
    if (!parseDice(spec)) {
        toastr.warning('SmartTavern: use a dice expression like d20, 2d6+3 (sides 2–1000, up to 20 dice).', 'SmartTavern');
        return;
    }
    const roll = rollDice(spec);
    toastr.info(`SmartTavern rolled ${roll.text} (informational — not binding).`, 'SmartTavern');
}

/** /smarttavern-memory — every agent-owned lorebook entry of this chat. */
async function listAgentMemory() {
    const entries = await listAgentOwnedEntries();
    const container = document.createElement('div');
    if (!entries.length) {
        appendSection(container, 'No agent memory yet', 'The thinking agent has not created any lorebook entries in this chat. It records durable facts (names, promises, injuries, places) via its memory tools.');
    } else {
        for (const entry of entries) {
            appendSection(container, `${entry.title} — ${entry.book} #${entry.uid} (keys: ${entry.keys.join(', ') || 'none'})`, entry.content);
        }
    }
    await showContentPopup('SmartTavern — agent memory (this chat)', container);
}

/** /smarttavern-ruling — ask the character oracle a behavioral question and save it. */
async function runManualRuling(arg) {
    const question = String(arg ?? '').trim();
    if (question.length < 4) {
        toastr.warning('SmartTavern: provide a behavioral question, e.g. /smarttavern-ruling How does she react to flattery?', 'SmartTavern');
        return;
    }
    const outcome = await consultOracleManual({ question });
    if (outcome === null) return; // busy or cancelled — the HUD already reported it
    if (outcome.error) toastr.warning(`SmartTavern: ${outcome.error}`, 'SmartTavern');
    else toastr.success(outcome.text, 'SmartTavern', { timeOut: 8000 });
}

function registerSlashCommands() {
    const context = getContext();
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = context;

    const commands = [
        { name: 'smarttavern-profile', help: 'Show the stored living profile for a character (defaults to the current target)', run: (arg) => showProfilePopup(arg) },
        { name: 'smarttavern-update', help: 'Run a profile update for a character right now', run: (arg) => runUpdateCommand(arg) },
        { name: 'smarttavern-rebuild', help: 'Fully rewrite the profile from the character card', run: (arg) => runRebuildCommand(arg) },
        { name: 'smarttavern-reset', help: 'Delete the stored profile for a character', run: (arg) => runResetCommand(arg) },
        { name: 'smarttavern-run', help: 'Dry-run every enabled pipeline (expansion steps + refinement passes) and show raw outputs', run: (_arg) => showRunResults() },
        { name: 'smarttavern-craft', help: 'Craft a Story Director bible for this chat (<seed>)', run: (arg) => runStoryCraft(arg) },
        { name: 'smarttavern-beat', help: 'Compile the next story beat (<steering note>)', run: (arg) => runStoryBeat(arg) },
        { name: 'smarttavern-chapter', help: 'Close the current chapter and write the opening beat of the next', run: () => runStoryChapter() },
        { name: 'smarttavern-story', help: 'Show the story directive the reply model will receive', run: () => showStoryDirective() },
        { name: 'smarttavern-think', help: 'Arm the selected agent engine for the next reply (one-shot; requires Armed mode). With the GM engine in Armed tick mode it arms the next GM tick', run: (_arg) => armFromCommand() },
        { name: 'smarttavern-gm', help: 'Show the GM\'s prepared brief, clocks, NPC agendas and queued question', run: (_arg) => showGmState() },
        { name: 'smarttavern-ruling', help: 'Ask the character oracle a behavioral question and save the ruling (<question>)', run: (arg) => runManualRuling(arg) },
        { name: 'smarttavern-roll', help: 'Roll dice now (informational — NOT binding, unlike the agent\'s roll_dice)', run: (arg) => runManualRoll(arg) },
        { name: 'smarttavern-memory', help: 'List the agent-owned lorebook entries of this chat', run: (_arg) => listAgentMemory() },
        { name: 'smarttavern-scene', help: 'Show the resolved scene state (established facts) of this chat', run: (_arg) => showSceneState() },
        { name: 'smarttavern-track', help: 'Run the scene tracker on the latest character reply now', run: (_arg) => runTrackCommand() },
        { name: 'smarttavern-refine', help: 'Run refinement passes on the last character message now (optional pass name; default all enabled passes)', run: (arg) => runRefineCommand(arg) },
        { name: 'smarttavern-wait', help: 'Life sim: let in-story time pass (<2h | 30m | 1h30m>); optional first word "char" or a name picks the actor', run: (arg) => runNeedsCommand('wait', arg) },
        { name: 'smarttavern-sleep', help: 'Life sim: sleep for [hours=8]; optional first word "char" or a name picks the actor', run: (arg) => runNeedsCommand('sleep', arg) },
        { name: 'smarttavern-work', help: 'Life sim: work for [hours=8]; optional first word "char" or a name picks the actor', run: (arg) => runNeedsCommand('work', arg) },
        { name: 'smarttavern-eat', help: 'Life sim: eat [snack|meal|feast]; optional first word "char" or a name picks the actor', run: (arg) => runNeedsCommand('eat', arg) },
        { name: 'smarttavern-wash', help: 'Life sim: wash up; optional "char" or a name picks the actor', run: (arg) => runNeedsCommand('wash', arg) },
        { name: 'smarttavern-needs', help: 'Life sim: show the in-story clock and everyone\'s needs', run: (_arg) => showNeedsState() },
        { name: 'smarttavern-needs-setup', help: 'Life sim: analyse the current character card and set up who has which needs (per-card cast)', run: (_arg) => openNeedsSetup() },
        { name: 'smarttavern-hud', help: 'Toggle the SmartTavern floating panel', run: (_arg) => togglePanel() },
    ];

    for (const { name, help, run } of commands) {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name,
            aliases: [name.replace('smarttavern-', 'st-')],
            callback: async (_namedArgs, unnamedArgs) => {
                await run(unnamedArgs);
                return '';
            },
            helpString: help,
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: 'Character name (optional; defaults to the current chat target)',
                    typeList: [ARGUMENT_TYPE.STRING],
                    isRequired: false,
                }),
            ],
        }));
    }
}

// --------------------------------------------------------------------------------------------
// Debug
// --------------------------------------------------------------------------------------------

function registerDebugDump() {
    const context = getContext();
    if (typeof context.registerDebugFunction !== 'function') return;
    context.registerDebugFunction(
        'smarttavern_dump',
        'SmartTavern state dump',
        'Dumps SmartTavern settings and the current chat profile store to the console.',
        () => {
            console.log('[SmartTavern] settings:', getSettings());
            console.log('[SmartTavern] chat store:', getChatStore());
            console.log('[SmartTavern] stored profiles:', allStoredProfiles());
        },
    );
}
