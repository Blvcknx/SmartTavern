// Run: node --experimental-vm-modules --test tests/pipeline.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { SourceTextModule, createContext } from 'node:vm';

async function harness(settings = {}, respond = async () => ({ content: 'GENERATED ASSESSMENT' }), { veiled = false, onPopup = () => 0, clock = null } = {}) {
    const requests = [];
    const savedChat = [{ is_user: true, name: 'User', mes: 'Hello' }];
    const listeners = new Map();
    const context = {
        POPUP_TYPE: { CONFIRM: 1, TEXT: 2, INPUT: 3 }, POPUP_RESULT: { AFFIRMATIVE: 1, CANCELLED: 0, CUSTOM1: 1001 },
        Popup: class {
            constructor(content, _type, _input, options) { this.content = content; this.options = options; }
            show() { return new Promise(resolve => { this.resolve = resolve; Promise.resolve(onPopup(this)).then(result => { if (result !== undefined) this.complete(result); }); }); }
            complete(result) { this.result = result; this.resolve?.(this.value ?? result); }
        },
        event_types: { GENERATION_STOPPED: 'stop', CHAT_CHANGED: 'chat', MESSAGE_RECEIVED: 'received', CHARACTER_MESSAGE_RENDERED: 'rendered' },
        eventSource: {
            on(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
            removeListener(type, fn) { listeners.get(type)?.delete(fn); },
            emit(type, ...args) { for (const fn of [...(listeners.get(type) ?? [])]) fn(...args); },
        },
        extensionSettings: { smarttavern: { genRetries: 0, bootstrapOnFirstMessage: false, ...settings }, connectionManager: { profiles: [{ id: 'model', mode: 'cc' }] } },
        chat: savedChat, chatMetadata: {}, characterId: 0, chatId: 'test-chat', activityEntries: [], activityEnds: [], activityStatuses: [], veilStatuses: [],
        characters: [{ name: 'Alice', avatar: 'alice.png' }], name1: 'User', name2: 'Alice',
        saveSettingsDebounced() {}, substituteParams: text => text,
        saveMetadata() {}, saveMetadataDebounced() {}, saveChat: async () => {}, updateMessageBlock() {}, addOneMessage(message) { context.renderedMessage = message; },
        mainApi: 'openai', chatCompletionSettings: { chat_completion_source: 'openai' }, getChatCompletionModel: () => 'active-model',
        ChatCompletionService: { async processRequest(payload, options, extract, signal) {
            return { content: await context.generateRaw({ prompt: payload.messages, responseLength: payload.max_tokens, signal }) };
        } },
        ConnectionManagerRequestService: { async sendRequest(id, messages, _maxTokens, custom, overrides) {
            requests.push({ id, messages, maxTokens: _maxTokens, signal: custom?.signal, custom, overrides });
            return respond(messages, requests.length);
        } },
        generateRaw: async options => { requests.push(options); return 'ACTIVE OUTPUT'; },
    };
    const sandbox = createContext({ context, AbortController, DOMException, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, console: { log() {}, warn() {} }, toastr: { warning() {}, info() {}, success() {} },
        ...(clock ? { Date: class extends Date { static now() { return clock.now; } } } : {}),
        document: { dispatchEvent(event) { (context.dispatched ??= []).push(event); }, createElement(tagName) { return {
            tagName, children: [], handlers: {}, attributes: {},
            append(...children) { this.children.push(...children); },
            setAttribute(name, value) { this.attributes[name] = value; },
            addEventListener(type, handler) { this.handlers[type] = handler; },
        }; } }, CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    });
    const modules = new Map();
    const sources = {
        extensions: 'export const getContext = () => context;',
        progress: 'export const activityStart = () => {}; export const activityStatus = status => { context.activityStatuses.push(status); }; export const activityEntry = entry => { context.activityEntries.push(entry); }; export const activityFail = () => {}; export const activityEnd = options => { context.activityEnds.push(options); }; export const activitySteps = () => {}; export const activityStepState = () => {}; export const activityRefinementControls = () => {};',
        veil: `export const applyVeil = () => { context.veilApplied = (context.veilApplied ?? 0) + 1; return ${veiled}; }; export const setVeilStep = () => {}; export const setVeilStatus = (_id, status) => { context.veilStatuses.push(status); }; export const revealVeil = () => {}; export const dismissVeil = () => {}; export const dismissAllVeils = () => {}; export const disarmPreVeil = () => {}; export const armPreVeil = () => { context.preVeilArmed = (context.preVeilArmed ?? 0) + 1; };`,
    };
    for (const name of ['pipeline', 'state', 'gen', 'description', 'profiles', 'refinement-checks', 'refinement-edits', 'lean-core', 'triage-core']) {
        sources[name] = await readFile(new URL(`../src/${name}.js`, import.meta.url), 'utf8');
    }
    for (const [name, source] of Object.entries(sources)) {
        modules.set(name, new SourceTextModule(source, { context: sandbox }));
    }
    const link = specifier => modules.get(specifier.split('/').at(-1).replace('.js', ''));
    for (const name of ['pipeline', 'description']) {
        await modules.get(name).link(link);
        await modules.get(name).evaluate();
    }
    const state = modules.get('state').namespace;
    state.loadSettings();
    return { description: modules.get('description').namespace, pipeline: modules.get('pipeline').namespace, checks: modules.get('refinement-checks').namespace, edits: modules.get('refinement-edits').namespace, profiles: modules.get('profiles').namespace, gen: modules.get('gen').namespace, state, context, requests, savedChat };
}

const step = (name, prompt, role = 'assistant') => ({ name, prompt, role, profileId: 'model', enabled: true });

test('reasoning retries rejected maximum on the same profile and remembers high per model', async () => {
    const h = await harness({}, async () => {
        if (h.requests.at(-1).overrides.reasoning_effort === 'max') {
            throw new Error('API request failed', { cause: new Error('Invalid reasoning_effort max; supported values: low, medium, high') });
        }
        return { content: 'Edited' };
    });
    const options = { profileId: 'model', prompt: 'Edit', sampling: {}, reasoning: true };
    await h.gen.generateVia(options);
    await h.gen.generateVia(options);
    assert.deepEqual(h.requests.map(request => request.overrides.reasoning_effort), ['max', 'high', 'high']);
    assert.ok(h.requests.every(request => request.id === 'model' && request.overrides.include_reasoning === true));
    h.context.extensionSettings.connectionManager.profiles[0].model = 'different-model';
    await h.gen.generateVia(options);
    assert.deepEqual(h.requests.slice(-2).map(request => request.overrides.reasoning_effort), ['max', 'high']);
});

test('reasoning maximum is not retried for auth errors or cancellation', async () => {
    for (const error of [new Error('Unauthorized API key'), new DOMException('Stopped', 'AbortError')]) {
        const h = await harness({}, async () => { throw error; });
        h.context.ChatCompletionService.processRequest = async () => { throw error; };
        await assert.rejects(h.gen.generateVia({ profileId: 'model', prompt: 'Edit', sampling: {}, reasoning: true }));
        assert.equal(h.requests.length, 1);
    }
});

test('rejected reasoning off stays off and surfaces without fallback or generation retries', async () => {
    const h = await harness({ genRetries: 3 }, async () => { throw new Error('reasoning_effort none is not supported by this model'); });
    h.context.ChatCompletionService.processRequest = async () => { throw new Error('Unexpected fallback'); };
    await assert.rejects(h.gen.generateWithRetry({ profileId: 'model', prompt: 'Edit', sampling: {}, reasoning: false }), /Reasoning Off was rejected/);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].overrides.reasoning_effort, 'none');
});

test('provider adapters receive actual disable commands, not only hidden-thought flags', async () => {
    for (const [source, model, expected] of [ ['openai', 'gpt-5.4', 'none'], ['openrouter', 'vendor/model', 'none'],
        ['claude', 'claude-sonnet-4-5', 'auto'], ['makersuite', 'gemini-2.5-flash', 'min'] ]) {
        const h = await harness();
        h.context.CONNECT_API_MAP = { provider: { source } };
        Object.assign(h.context.extensionSettings.connectionManager.profiles[0], { api: 'provider', model });
        await h.gen.generateVia({ profileId: 'model', prompt: 'Edit', sampling: {}, reasoning: false });
        assert.equal(h.requests[0].overrides.reasoning_effort, expected);
        assert.equal(h.requests[0].overrides.include_reasoning, false);
    }
});

test('custom active connections explicitly forward effort and retain it on max-to-high retry', async () => {
    const h = await harness();
    h.context.chatCompletionSettings.chat_completion_source = 'custom';
    const payloads = [];
    h.context.ChatCompletionService.processRequest = async payload => {
        payloads.push(payload);
        assert.equal(JSON.parse(payload.custom_include_body).reasoning_effort, payload.reasoning_effort);
        if (payload.reasoning_effort === 'max') throw new Error('Invalid reasoning_effort; max is unsupported');
        return { content: 'Edited' };
    };
    await h.gen.generateVia({ prompt: 'Edit', sampling: {}, reasoning: true });
    assert.deepEqual(payloads.map(payload => payload.reasoning_effort), ['max', 'high']);
    await h.gen.generateVia({ prompt: 'Edit', sampling: {}, reasoning: false });
    assert.equal(payloads.at(-1).reasoning_effort, 'none');
});

test('known adapters that cannot turn reasoning off fail explicitly rather than substituting low', async () => {
    for (const [source, model] of [['makersuite', 'gemini-2.5-pro'], ['claude', 'claude-opus-4-6'], ['openai', 'gpt-6.1-sol']]) {
        const h = await harness();
        h.context.CONNECT_API_MAP = { provider: { source } };
        Object.assign(h.context.extensionSettings.connectionManager.profiles[0], { api: 'provider', model });
        await assert.rejects(h.gen.generateVia({ profileId: 'model', sampling: {}, reasoning: false }), error => error.reasoningControl === true);
        assert.equal(h.requests.length, 0);
    }
});

test('isolated fallback copies only active routing and keeps the step sampling', async () => {
    const h = await harness({}, async () => { throw new Error('Pinned connection offline'); });
    h.context.chatCompletionSettings = { chat_completion_source: 'openai', custom_url: 'https://example.invalid',
        temperature: 1.9, top_p: 0.01, reasoning_effort: 'high', assistant_prefill: 'Unwanted prefill', prompts: ['Unwanted instructions'] };
    let payload;
    h.context.ChatCompletionService.processRequest = async (data, options) => {
        payload = data;
        assert.deepEqual(Object.keys(options), []);
        return { content: 'Edited' };
    };
    const result = await h.gen.generateVia({ profileId: 'model', systemPrompt: 'Editor', prompt: 'Draft', sampling: { temperature: 0.2 } });
    assert.equal(result.content, 'Edited');
    assert.equal(payload.model, 'active-model');
    assert.equal(payload.custom_url, 'https://example.invalid');
    assert.equal(payload.temperature, 0.2);
    for (const key of ['top_p', 'reasoning_effort', 'assistant_prefill', 'prompts', 'repetition_penalty']) assert.equal(key in payload, false);
    assert.deepEqual(Array.from(payload.messages, message => ({ ...message })), [{ role: 'system', content: 'Editor' }, { role: 'user', content: 'Draft' }]);
});

test('text-completion steps map penalties and normalize malformed sampling without importing presets', async () => {
    const h = await harness();
    h.context.extensionSettings.connectionManager.profiles[0].mode = 'tc';
    await h.gen.generateVia({ profileId: 'model', prompt: 'Task', sampling: { temperature: NaN, repetition_penalty: 1.2, presence_penalty: -99, frequency_penalty: 'bad' } });
    const request = h.requests[0];
    assert.equal(request.custom.includePreset, false);
    assert.deepEqual({ ...request.overrides }, { temperature: 0.7, repetition_penalty: 1.2, presence_penalty: -2, frequency_penalty: 0, rep_pen: 1.2, repeat_penalty: 1.2 });
});

test('active text completion uses connection routing and step sampling without global settings', async () => {
    const h = await harness();
    h.context.mainApi = 'textgenerationwebui';
    h.context.textCompletionSettings = { type: 'ooba', server_urls: { ooba: 'http://localhost:5000' }, temp: 1.8, top_k: 12, grammar_string: 'unwanted' };
    h.context.getTextGenModel = () => 'text-model';
    h.context.TextCompletionService = { async processRequest(payload, options) {
        assert.deepEqual(Object.keys(options), []);
        assert.equal(payload.api_type, 'ooba');
        assert.equal(payload.api_server, 'http://localhost:5000');
        assert.equal(payload.model, 'text-model');
        assert.equal(payload.temperature, 0.4);
        assert.equal(payload.prompt, 'Editor\n\nDraft');
        assert.equal('grammar_string' in payload, false);
        assert.equal('top_k' in payload, false);
        return { content: 'Revised' };
    } };
    const result = await h.gen.generateVia({ systemPrompt: 'Editor', prompt: 'Draft', sampling: { temperature: 0.4 } });
    assert.equal(result.content, 'Revised');
});

// The refinement contract (see the pass editor placeholder and the default presets):
// a revision arrives wrapped in <revised_reply>…</revised_reply>, or the pass answers
// <audit>PASS</audit> to keep the draft. Bare prose is a skip — the pipeline never
// adopts untagged output as the reply — so revision fixtures are wrapped.
const tagged = text => `<revised_reply>${text}</revised_reply>`;

// Surgical passes (editMode 'surgical'): the draft is sent as numbered paragraphs
// and the model returns only the paragraphs it changes, as <edit>/<delete>/<insert>.
const surgicalStep = (name, prompt) => ({ ...step(name, prompt), editMode: 'surgical' });

const multiDraft = [
    'Alice stood beside the open window, listening to the rain.',
    'She turned toward the door and quietly asked whether he would stay for dinner.',
    'The room smelled of fresh bread and wood smoke, and a small lamp glowed on the table.',
].join('\n\n');

test('paragraph splitting keeps fenced blocks atomic, trims, and falls back to lines', async () => {
    const { edits } = await harness();
    // JSON round-trips: the vm realm builds the arrays, deepEqual compares prototypes.
    const split = JSON.stringify(edits.splitParagraphs('A\n\nB\n\nC'));
    assert.equal(split, JSON.stringify({ paragraphs: ['A', 'B', 'C'], separators: ['\n\n', '\n\n'] }));
    assert.equal(JSON.stringify(edits.splitParagraphs('one\ntwo\nthree')), JSON.stringify({ paragraphs: ['one', 'two', 'three'], separators: ['\n', '\n'] }));
    assert.equal(JSON.stringify(edits.splitParagraphs('A\n\n\n\nB').separators), JSON.stringify(['\n\n']));
    assert.equal(JSON.stringify(edits.splitParagraphs('single paragraph')), JSON.stringify({ paragraphs: ['single paragraph'], separators: [] }));
    const fenced = edits.splitParagraphs('Intro\n\n```js\n\nconst x = 1;\n\n```\n\nOutro');
    assert.equal(JSON.stringify(fenced), JSON.stringify({ paragraphs: ['Intro', '```js\n\nconst x = 1;\n\n```', 'Outro'], separators: ['\n\n', '\n\n'] }));
    assert.equal(edits.numberedDraft('A\n\nB'), '<p id="1">A</p>\n\n<p id="2">B</p>');
});

test('edits, deletes and inserts apply with separators and breaks preserved', async () => {
    const { edits } = await harness();
    const blocks = edits.paragraphBlocks('A\n\nB\n\nC');
    const patch = edits.parseDraftEdits('<edit id="2">B2</edit>');
    assert.equal(edits.editIssues(patch, blocks).length, 0);
    assert.equal(edits.applyDraftEdits(patch, blocks), 'A\n\nB2\n\nC');
    const all = edits.parseDraftEdits('<edit id="1">A2</edit><delete id="2"/><insert after="3">D</insert>');
    assert.equal(edits.applyDraftEdits(all, blocks), 'A2\n\nC\n\nD');
    const front = edits.parseDraftEdits('<insert before="1">Start</insert>');
    assert.equal(edits.applyDraftEdits(front, blocks), 'Start\n\nA\n\nB\n\nC');
    const tail = edits.parseDraftEdits('<insert after="end">End</insert>');
    assert.equal(edits.applyDraftEdits(tail, blocks), 'A\n\nB\n\nC\n\nEnd');
    const junction = edits.parseDraftEdits('<delete id="1"/>');
    assert.equal(edits.applyDraftEdits(junction, blocks), 'B\n\nC');
    const lined = edits.paragraphBlocks('one\ntwo');
    const linePatch = edits.parseDraftEdits('<edit id="2">deux</edit>');
    assert.equal(edits.applyDraftEdits(linePatch, lined), 'one\ndeux');
});

test('the patch parser tolerates quoting, prose, fences and unclosed tags', async () => {
    const { edits } = await harness();
    const blocks = edits.paragraphBlocks('A\n\nB\n\nC');
    const quoted = edits.parseDraftEdits("prose preamble\n<edit id=1>\nX\n</edit>\ntail prose");
    assert.equal(edits.applyDraftEdits(quoted, blocks), 'X\n\nB\n\nC');
    const unclosed = edits.parseDraftEdits('<audit>reasoning</audit><edit id="3">C2</edit>');
    assert.equal(edits.applyDraftEdits(unclosed, blocks), 'A\n\nB\n\nC2');
    const fenced = edits.parseDraftEdits('```xml\n<delete id="1"></delete>\n```');
    assert.equal(edits.applyDraftEdits(fenced, blocks), 'B\n\nC');
    const thinking = edits.parseDraftEdits('<think>internal reasoning about ids</think><edit id="2">B2</edit>');
    assert.equal(edits.applyDraftEdits(thinking, blocks), 'A\n\nB2\n\nC');
});

test('echoed numbered drafts are repaired into edits in every shape', async () => {
    const { edits } = await harness();
    const blocks = edits.paragraphBlocks('A\n\nB\n\nC');
    const echoed = edits.parseDraftEdits('<p id="1">A</p>\n\n<p id="2">B!</p>\n\n<p id="3">C</p>');
    assert.equal(echoed.kind, 'ops');
    assert.equal(edits.applyDraftEdits(echoed, blocks), 'A\n\nB!\n\nC');
    const nested = edits.parseDraftEdits('<edit id="1"><p id="2">B2</p><p id="3">C2</p></edit>');
    assert.equal(edits.applyDraftEdits(nested, blocks), 'A\n\nB2\n\nC2');
    const wrapped = edits.parseDraftEdits('<revised_reply><p id="1">A</p><p id="2">B2</p><p id="3">C</p></revised_reply>');
    assert.equal(edits.applyDraftEdits(wrapped, blocks), 'A\n\nB2\n\nC');
    assert.equal(edits.parseDraftEdits('<audit>PASS</audit>').kind, 'pass');
});

test('invalid patches are rejected with actionable issues', async () => {
    const { edits } = await harness();
    const blocks = edits.paragraphBlocks('A\n\nB\n\nC');
    for (const [raw, fragment] of [
        ['<edit id="9">X</edit>', '9 is out of range'],
        ['<edit id="0">X</edit>', '0 is out of range'],
        ['<edit id="1">X</edit><delete id="1"/>', 'more than once'],
        ['<insert after="12">X</insert>', 'out of range'],
        ['<edit id="1"></edit>', /empty/i],
    ]) {
        const patch = edits.parseDraftEdits(raw);
        const issues = edits.editIssues(patch, blocks);
        assert.ok(issues.length, raw);
        if (typeof fragment === 'string') assert.ok(issues.join(' ').includes(fragment), `${raw} → ${issues}`);
        else assert.match(issues.join(' '), fragment);
    }
});

test('surgical passes send a numbered draft and apply only paragraph edits', async () => {
    const h = await harness({ savePassesAsSwipes: true, refinementSteps: [surgicalStep('Edit', 'Refine: {{draft}}')] },
        async () => ({ content: '<audit>check</audit>\n<edit id="2">She turned toward the door and softly asked whether he would stay for dinner.</edit>' }));
    const message = { name: 'Alice', mes: multiDraft, swipes: [multiDraft], swipe_id: 0 };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    const prompt = h.requests[0].messages.at(-1).content;
    assert.ok(prompt.includes('<p id="1">Alice stood beside the open window'));
    assert.ok(prompt.includes('<p id="3">The room smelled'));
    assert.equal(h.requests[0].messages[0].role, 'system');
    assert.match(h.requests[0].messages[0].content, /surgical prose editor/);
    assert.equal(result.changed, 1);
    assert.equal(message.mes, multiDraft.replace('quietly', 'softly'));
    assert.equal(message.swipes.length, 2);
    assert.equal(message.swipes[1], message.mes);
});

test('a surgical pass that changes nothing keeps the draft and records a skip', async () => {
    const h = await harness({ refinementSteps: [surgicalStep('Check', '{{draft}}')] }, async () => ({ content: '<audit>PASS</audit>' }));
    const message = { name: 'Alice', mes: multiDraft };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(result.changed, 0);
    assert.equal(message.mes, multiDraft);
    assert.equal(result.stepStats[0].skipped, true);
});

test('text replacements preserve surrounding prose and use original offsets in either order', async () => {
    const { edits } = await harness();
    const draft = 'Keep *this*. She stood.  He waited.\n\nUntouched.';
    const blocks = edits.paragraphBlocks(draft);
    for (const ops of [
        '<replace id="1"><find>She stood.</find><with>She sat.</with></replace><replace id="1"><find>He waited.</find><with>She stood.</with></replace>',
        '<replace id="1"><find>He waited.</find><with>She stood.</with></replace><replace id="1"><find>She stood.</find><with>She sat.</with></replace>',
    ]) {
        const patch = edits.parseDraftEdits(ops);
        assert.equal(edits.editIssues(patch, blocks).length, 0);
        assert.equal(edits.applyDraftEdits(patch, blocks), 'Keep *this*. She sat.  She stood.\n\nUntouched.');
    }
    const deletion = edits.parseDraftEdits('<replace id="1"><find>  He waited.</find><with></with></replace>');
    assert.equal(edits.applyDraftEdits(deletion, blocks), 'Keep *this*. She stood.\n\nUntouched.');
    const literal = edits.parseDraftEdits('<replace id="1"><find>*this*</find><with> $& <em>that</em> </with></replace>');
    assert.equal(edits.applyDraftEdits(literal, blocks), 'Keep  $& <em>that</em> . She stood.  He waited.\n\nUntouched.');
});

test('unsafe text replacements are rejected atomically', async () => {
    const { edits } = await harness();
    const blocks = edits.paragraphBlocks('One. One. Two.');
    const replace = (find, body = 'Changed.') => `<replace id="1"><find>${find}</find><with>${body}</with></replace>`;
    for (const [raw, issue] of [
        [replace('Absent.'), /not found/],
        [replace('One.'), /ambiguous/],
        [replace(''), /non-empty/],
        ['<replace id="1"><find>Two.</find></replace>', /<with>/],
        ['<replace><find>Two.</find><with>Three.</with></replace>', /out of range/],
        [replace('Two.') + replace('Two.'), /overlap/],
        [replace('One. One.') + replace('One. Two.'), /overlap/],
        [replace('Two.') + '<edit id="1">Rewritten.</edit>', /more than once/],
        ['<delete id="1"/>' + replace('Two.'), /mixes/],
    ]) {
        const patch = edits.parseDraftEdits(raw);
        assert.match(edits.editIssues(patch, blocks).join(' '), issue, raw);
        assert.equal(edits.applyDraftEdits(patch, blocks), null, raw);
    }
});

test('surgical pipeline saves exact text replacements and passes the updated draft onward', async () => {
    const h = await harness({ savePassesAsSwipes: true, refinementSteps: [surgicalStep('Edit', '{{draft}}'), surgicalStep('Check', '{{draft}}')] },
        async (_messages, index) => ({ content: index === 1
            ? '<replace id="2"><find>quietly</find><with>softly</with></replace>'
            : '<audit>PASS</audit>' }));
    const message = { name: 'Alice', mes: multiDraft, swipes: [multiDraft], swipe_id: 0 };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.match(h.requests[0].messages[0].content, /<replace id="N">/);
    assert.ok(h.requests[1].messages.at(-1).content.includes('softly'));
    assert.equal(result.changed, 1);
    assert.equal(message.mes, multiDraft.replace('quietly', 'softly'));
    assert.equal(message.swipes[1], message.mes);
});

test('surgical passes accept a full revised_reply as an escape hatch', async () => {
    const h = await harness({ refinementSteps: [surgicalStep('Edit', '{{draft}}')] },
        async () => ({ content: tagged(multiDraft.replace('open window', 'half-open window')) }));
    const message = { name: 'Alice', mes: multiDraft };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(result.changed, 1);
    assert.ok(message.mes.includes('half-open window'));
    assert.ok(!message.mes.includes('<p id='));
});

test('an out-of-range surgical patch is rejected, reviewed and can recover', async () => {
    let popups = 0;
    const h = await harness({ refinementSteps: [surgicalStep('Edit', '{{draft}}')] },
        async (_messages, index) => ({ content: index === 1 ? '<edit id="9">Text.</edit>' : '<edit id="1">Fixed.</edit>' }),
        { onPopup(popup) {
            popups++;
            assert.ok(popup.content.children[1].textContent.includes('9'));
            return 1;
        } });
    const message = { name: 'Alice', mes: 'One paragraph only.' };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(popups, 1);
    assert.equal(result.stepStats[0].attempts, 2);
    assert.equal(message.mes, 'Fixed.');
});

test('later passes build on the patched draft and full passes see plain text', async () => {
    const h = await harness({ refinementSteps: [surgicalStep('S', '{{draft}}'), step('F', '{{draft}}')] },
        async (_messages, index) => ({ content: index === 1
            ? '<insert after="end">A new final line.</insert>'
            : tagged('FULL REWRITE OF THE PATCHED DRAFT') }));
    const message = { name: 'Alice', mes: 'First.\n\nSecond.' };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.ok(h.requests[0].messages.at(-1).content.includes('<p id="1">First.'));
    const secondPrompt = h.requests[1].messages.at(-1).content;
    assert.ok(secondPrompt.includes('A new final line.'));
    assert.ok(!secondPrompt.includes('<p id='));
    assert.equal(result.workingDraft, 'FULL REWRITE OF THE PATCHED DRAFT');
});

test('legacy default refinement prompts migrate to surgical; custom prompts stay full', async () => {
    const custom = { name: 'My Custom Pass', enabled: true, role: 'assistant', profileId: '', lookback: null, prompt: 'My own contract for {{draft}}.' };
    const probe = await harness();
    const legacySteps = probe.state.LEGACY_REFINEMENT_STEPS.map(s => ({ ...s, enabled: true, role: 'assistant', profileId: '', lookback: null }));
    const h = await harness({ refinementSteps: [...legacySteps, custom] });
    const steps = h.state.getSettings().refinementSteps;
    for (const migrated of steps.slice(0, 3)) {
        assert.equal(migrated.editMode, 'surgical');
        assert.ok(migrated.prompt.includes('<edit id='));
    }
    assert.equal(steps[3].editMode, 'full');
    assert.equal(steps[3].prompt, custom.prompt);
    assert.equal(h.state.getSettings().refinementContractVersion, 2);
});

test('saved paragraph presets upgrade to text replacements while custom prompts and routing survive', async () => {
    const probe = await harness();
    const saved = probe.state.LEGACY_SURGICAL_REFINEMENT_STEPS.map(s => ({ ...s, profileId: 'editor', lookback: 2 }));
    const custom = { ...saved[0], prompt: saved[0].prompt + '\nMy custom rule.' };
    const h = await harness({ refinementContractVersion: 2, refinementSteps: [...saved, custom] });
    const settings = h.state.getSettings();
    for (const step of settings.refinementSteps.slice(0, 3)) {
        assert.ok(step.prompt.includes('<replace id="N">'));
        assert.ok(!step.prompt.includes('First reason briefly'));
        assert.equal(step.profileId, 'editor');
        assert.equal(step.lookback, 2);
    }
    assert.equal(settings.refinementSteps[3].prompt, custom.prompt);
    assert.equal(settings.refinementTextEditsVersion, 1);
});

test('dry run surgical passes validate patches without mutating chat', async () => {
    const h = await harness({ refinementSteps: [surgicalStep('Edit', '{{draft}}')] },
        async () => ({ content: '<edit id="1">Revised.</edit>' }));
    const message = { name: 'Alice', mes: 'Original one.\n\nOriginal two.' };
    h.savedChat.push(message);
    const result = await h.pipeline.runRefinementPipeline(1, { dryRun: true });
    assert.equal(result.workingDraft, 'Revised.\n\nOriginal two.');
    assert.equal(message.mes, 'Original one.\n\nOriginal two.');
    assert.equal(message.extra, undefined);
});

const proseDraft = 'Alice stood beside the open window, listening to the rain. She turned toward the door and quietly asked whether he would stay for dinner. The room smelled of fresh bread and wood smoke, and a small lamp glowed on the table.';

test('refinement checks only require non-empty output or an explicit audit PASS', async () => {
    const { checks } = await harness();
    for (const raw of ['', '   ', '<revised_reply> </revised_reply>', '<final_reply></final_reply>', '<audit>FAIL</audit>']) {
        assert.ok(checks.refinementIssues(raw).length, raw);
    }
    for (const raw of ['...', '[unchanged]', '<revised_reply>Missing closing tag', proseDraft.slice(0, 20), proseDraft.repeat(3), 'Completely different scene.', '<audit>PASS</audit>']) {
        assert.equal(checks.refinementIssues(raw).length, 0, raw);
    }
});

test('a rejected refinement retries the same pass without changing the draft or its swipes', async () => {
    let popups = 0;
    const revised = proseDraft.replace('quietly', 'softly');
    const h = await harness({ savePassesAsSwipes: true, refinementSteps: [step('Edit', '{{draft}}')] },
        async (_messages, index) => ({ content: index === 1 ? '<revised_reply></revised_reply>' : tagged(revised) }),
        { onPopup(popup) {
            popups++;
            assert.equal(message.mes, proseDraft);
            assert.deepEqual(message.swipes, [proseDraft]);
            assert.equal(popup.options.okButton, 'Retry pass');
            assert.ok(popup.content.children[1].textContent.includes('empty'));
            return 1;
        } });
    const message = { name: 'Alice', mes: proseDraft, swipes: [proseDraft], swipe_id: 0 };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(popups, 1);
    assert.equal(h.requests.length, 2);
    assert.deepEqual(h.requests[0].messages, h.requests[1].messages);
    assert.equal(message.mes, revised);
    assert.equal(message.swipes.length, 2);
    assert.equal(result.stepStats[0].attempts, 2);
});

test('declining retry skips the rejected pass and the next pass receives the accepted draft', async () => {
    const h = await harness({ refinementSteps: [step('Bad', '{{draft}}'), step('Next', '{{draft}} {{step:Bad}}')] },
        async (_messages, index) => ({ content: index === 1 ? '<revised_reply></revised_reply>' : '<audit>PASS</audit>' }));
    h.savedChat.push({ name: 'Alice', mes: proseDraft });
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(result.workingDraft, proseDraft);
    assert.equal(result.stepStats[0].skipped, true);
    assert.equal(result.stepOutputs.Bad, undefined);
    assert.equal(h.requests[1].messages.at(-1).content.trim(), proseDraft);
});

for (const decision of ['accept', 'retry', 'skip']) {
    test(`reviewing a failed pass supports ${decision} without applying it prematurely`, async () => {
        const failed = '<audit>FAIL: <img src=x onerror=alert(1)></audit>';
        const revised = proseDraft.replace('quietly', 'softly');
        let popups = 0;
        const h = await harness({ savePassesAsSwipes: true, refinementSteps: [step('Edit', '{{draft}}')] },
            async (_messages, index) => ({ content: index === 1 ? failed : tagged(revised) }),
            { onPopup(popup) {
                popups++;
                assert.equal(message.mes, proseDraft);
                assert.deepEqual(message.swipes, [proseDraft]);
                if (popups === 1) {
                    assert.equal(popup.options.customButtons[0].text, 'Review');
                    return 1001;
                }
                assert.equal(popup.options.okButton, 'Accept');
                assert.equal(popup.options.cancelButton, 'Skip Pass');
                assert.equal(popup.options.customButtons[0].text, 'Retry');
                assert.equal(popup.content.children[2].textContent, failed);
                return { accept: 1, retry: 1001, skip: 0 }[decision];
            } });
        const message = { name: 'Alice', mes: proseDraft, swipes: [proseDraft], swipe_id: 0 };
        h.savedChat.push(message);
        h.pipeline.markFreshGeneration();
        const result = await h.pipeline.runRefinementPipeline(1);
        assert.equal(popups, 2);
        assert.equal(h.requests.length, decision === 'retry' ? 2 : 1);
        assert.equal(message.mes, decision === 'retry' ? revised : proseDraft);
        if (decision === 'skip') assert.equal(result.stepStats[0].skipped, true);
        else if (decision === 'retry') assert.equal(result.stepOutputs.Edit, tagged(revised));
        // Accept keeps the last accepted draft; the audit-only failure carries no
        // revised payload, so the pass records as skipped with empty output.
        else assert.equal(result.stepOutputs.Edit, '');
    });
}

for (const action of ['stop', 'chat', 'skip', 'enough']) {
    test(`a pending review window is dismissed by ${action}`, async () => {
        const opened = deferred();
        let popups = 0;
        const h = await harness({ refinementSteps: [step('Bad', '{{draft}}')] },
            async () => ({ content: '<revised_reply></revised_reply>' }),
            { onPopup() {
                if (++popups === 1) return 1001;
                opened.resolve();
                return undefined;
            } });
        h.savedChat.push({ name: 'Alice', mes: proseDraft });
        h.pipeline.markFreshGeneration();
        const run = h.pipeline.runRefinementPipeline(1);
        await opened.promise;
        if (action === 'skip') h.pipeline.skipRefinementStep();
        else if (action === 'enough') h.pipeline.stopRefinement();
        else h.context.eventSource.emit(action);
        const result = await run;
        assert.equal(h.savedChat[1].mes, proseDraft);
        assert.equal(h.pipeline.isRefinementBusy(), false);
        if (action === 'skip') assert.equal(result.stepStats[0].skipped, true);
        else if (action === 'enough') assert.equal(result.stopped, true);
        else assert.equal(result, null);
    });
}

test('empty provider output is reviewed without automatic fallback or retries', async () => {
    let popups = 0;
    const h = await harness({ genRetries: 2, refinementSteps: [step('Edit', '{{draft}}')] },
        async () => ({ content: '' }), { onPopup(popup) {
            if (++popups === 1) return 1001;
            assert.equal(popup.content.children[2].textContent, '(No output returned)');
            return 1;
        } });
    h.savedChat.push({ name: 'Alice', mes: proseDraft });
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(h.requests.length, 1);
    assert.equal(popups, 2);
    assert.equal(result.workingDraft, proseDraft);
});

test('refinement accepts repeated non-empty output without generic degeneration filters', async () => {
    const output = '!'.repeat(500);
    const h = await harness({ refinementSteps: [step('Edit', '{{draft}}')] }, async () => ({ content: tagged(output) }),
        { onPopup() { assert.fail('Non-empty output must not be rejected'); } });
    h.savedChat.push({ name: 'Alice', mes: proseDraft });
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(result.workingDraft, output);
    assert.equal(h.requests.length, 1);
});

test('refinement streams observable phases to both displays on saved and active connections', async () => {
    for (const profileId of ['model', '']) {
        const respond = async () => async function* () {
            yield { text: '', state: { reasoning: 'Checking continuity' } };
            yield { text: '<audit>Change needed</audit>', state: { reasoning: 'Checking continuity' } };
            yield { text: '<audit>Change needed</audit><revised_reply>Edited reply</revised_reply>' };
        };
        const h = await harness({ refinementSteps: [{ ...step('Edit', '{{draft}}'), profileId, reasoning: true }] }, respond, { veiled: true });
        h.context.ChatCompletionService.processRequest = async payload => {
            h.requests.push({ payload });
            return respond();
        };
        h.savedChat.push({ name: 'Alice', mes: proseDraft });
        h.pipeline.markFreshGeneration();
        const result = await h.pipeline.runRefinementPipeline(1);
        assert.equal(result.workingDraft, 'Edited reply');
        const expected = ['Waiting for the provider', 'Reasoning', 'Audit', 'Rewriting reply']
            .map(phase => `Pass 1/1 · Edit · ${phase}`);
        assert.deepEqual(h.context.veilStatuses, expected);
        for (const status of expected) assert.ok(h.context.activityStatuses.includes(status));
        assert.equal(profileId ? h.requests[0].custom.stream : h.requests[0].payload.stream, true);
    }
});

test('buffered refinement responses do not invent reasoning or audit progress', async () => {
    const h = await harness({ refinementSteps: [step('Edit', '{{draft}}')] }, async () => ({ content: '<audit>PASS</audit>', reasoning: 'Hidden until complete' }));
    h.savedChat.push({ name: 'Alice', mes: proseDraft });
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(result.workingDraft, proseDraft);
    assert.deepEqual(h.context.veilStatuses, ['Pass 1/1 · Edit · Waiting for the provider']);
});

test('cancelled streams cannot report late progress', async () => {
    const streaming = deferred(), finish = deferred();
    const h = await harness({}, async () => async function* () {
        yield { text: '', state: { reasoning: 'Thinking' } };
        streaming.resolve();
        await finish.promise;
        yield { text: '<revised_reply>Late reply</revised_reply>' };
    });
    const controller = new AbortController();
    const snapshots = [];
    const run = h.gen.generateVia({ profileId: 'model', signal: controller.signal, onProgress: snapshot => snapshots.push(snapshot) });
    await streaming.promise;
    controller.abort(new DOMException('Stopped', 'AbortError'));
    await assert.rejects(run, { name: 'AbortError' });
    finish.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(snapshots.length, 2);
});

test('a retried pass waits for the full streamed reply before checking partial output', async () => {
    const streaming = deferred(), finish = deferred();
    const revised = proseDraft.replace('quietly', 'softly');
    let popups = 0;
    const h = await harness({ refinementSteps: [step('Edit', '{{draft}}')] },
        async (_messages, index) => {
            if (index === 1) return { content: '<revised_reply></revised_reply>' };
            return async function* () {
                yield { text: '<revised_reply>', state: { reasoning: 'Checking the scene.' } };
                streaming.resolve();
                await finish.promise;
                yield { text: `<revised_reply>${revised}</revised_reply>` };
            };
        }, { onPopup() { popups++; return 1; } });
    const message = { name: 'Alice', mes: proseDraft };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    let completed = false;
    const run = h.pipeline.runRefinementPipeline(1).then(result => { completed = true; return result; });
    await streaming.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, false);
    assert.equal(popups, 1);
    assert.equal(h.requests.length, 2);
    assert.equal(message.mes, proseDraft);
    finish.resolve();
    const result = await run;
    assert.equal(popups, 1);
    assert.equal(message.mes, revised);
    assert.equal(result.stepStats[0].attempts, 2);
    const waiting = 'Pass 1/1 · Edit · Waiting for the provider';
    assert.equal(h.context.veilStatuses.filter(status => status === waiting).length, 2);
});

test('a streamed profiled request can be cancelled while waiting for more tokens', async () => {
    const streaming = deferred(), finish = deferred();
    const h = await harness({}, async () => (async function* () {
        yield { text: 'Partial' };
        streaming.resolve();
        await finish.promise;
        yield { text: 'Completed response' };
    })());
    const controller = new AbortController();
    const run = h.gen.generateWithRetry({ profileId: 'model', signal: controller.signal });
    await streaming.promise;
    controller.abort(new DOMException('Stopped', 'AbortError'));
    await assert.rejects(run, { name: 'AbortError' });
    finish.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.requests.length, 1);
});

test('exhausted generation errors offer a manual retry of the same refinement pass', async () => {
    let popups = 0;
    const h = await harness({ refinementSteps: [step('Edit', '{{draft}}')] }, async (_messages, index) => {
        if (index === 1) throw new Error('Provider unavailable');
        return { content: '<audit>PASS</audit>' };
    }, { onPopup(popup) {
        popups++;
        assert.ok(popup.content.children[1].textContent.includes('Generation failed'));
        return 1;
    } });
    h.context.generateRaw = async () => { throw new Error('Fallback unavailable'); };
    h.savedChat.push({ name: 'Alice', mes: proseDraft });
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(popups, 1);
    assert.equal(result.workingDraft, proseDraft);
    assert.equal(result.stepStats[0].attempts, 2);
});

test('dry runs validate replies without mutating chat, and multilingual punctuation edits pass', async () => {
    const h = await harness({ refinementSteps: [step('Edit', '{{draft}}')] }, async () => ({ content: '<revised_reply></revised_reply>' }));
    const message = { name: 'Alice', mes: proseDraft };
    h.savedChat.push(message);
    const result = await h.pipeline.runRefinementPipeline(1, { dryRun: true });
    assert.equal(result.stepStats[0].skipped, true);
    assert.equal(message.mes, proseDraft);
    assert.equal(message.extra, undefined);
    const chinese = '她站在窗边听着细雨，转过头来轻声问他是否愿意留下来一起吃晚饭。房间里飘着面包的香气，桌上的小灯散发着温柔的光芒。'.repeat(4);
    const edited = chinese.replaceAll('，', '。');
    assert.equal(h.checks.refinementIssues(edited, edited, chinese, chinese).length, 0);
    const cased = proseDraft.toUpperCase().replaceAll(' ', '\n\n');
    assert.equal(h.checks.refinementIssues(cased, cased, proseDraft, proseDraft).length, 0);
});

for (const veiled of [true, false]) {
    test(`skipping an in-flight pass continues and discards late output (veiled: ${veiled})`, async () => {
        const started = deferred(), response = deferred();
        const h = await harness({ refinementSteps: [step('Slow', '{{draft}}'), step('Next', '{{draft}}')] },
            async (_messages, index) => { if (index === 1) { started.resolve(); return response.promise; } return { content: '<audit>PASS</audit>' }; }, { veiled });
        const message = { name: 'Alice', mes: proseDraft };
        h.savedChat.push(message);
        h.pipeline.markFreshGeneration();
        const run = h.pipeline.runRefinementPipeline(1);
        await started.promise;
        assert.equal(h.pipeline.skipRefinementStep(), true);
        const result = await run;
        assert.equal(result.stepStats[0].skipped, true);
        assert.equal(result.stopped, false);
        assert.equal(h.requests.length, 2);
        assert.equal(h.requests[0].signal.aborted, true);
        response.resolve({ content: 'Late garbage' });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(message.mes, proseDraft);
        assert.equal(h.pipeline.skipRefinementStep(), false);
    });
}

for (const action of ['stop', 'chat', 'skip', 'enough']) {
    test(`a pending rejection popup is dismissed by ${action}`, async () => {
        const opened = deferred();
        const h = await harness({ refinementSteps: [step('Bad', '{{draft}}')] }, async () => ({ content: '<revised_reply></revised_reply>' }),
            { onPopup() { opened.resolve(); return undefined; } });
        h.savedChat.push({ name: 'Alice', mes: proseDraft });
        h.pipeline.markFreshGeneration();
        const run = h.pipeline.runRefinementPipeline(1);
        await opened.promise;
        if (action === 'skip') h.pipeline.skipRefinementStep();
        else if (action === 'enough') h.pipeline.stopRefinement();
        else h.context.eventSource.emit(action);
        const result = await run;
        assert.equal(h.savedChat[1].mes, proseDraft);
        assert.equal(h.pipeline.isRefinementBusy(), false);
        if (action === 'skip') assert.equal(result.stepStats[0].skipped, true);
        else if (action === 'enough') assert.equal(result.stopped, true);
        else assert.equal(result, null);
    });
}

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

test('internal model calls cannot mark a reply fresh or clear refinement metadata', async () => {
    const h = await harness();
    const message = { name: 'Alice', mes: 'Reply', extra: { smarttavernRefined: true } };
    h.savedChat.push(message);
    await h.gen.withInternalGeneration(() => h.pipeline.smarttavernInterceptor(h.savedChat));
    assert.equal(h.pipeline.hasFreshReply(), false);
    assert.equal(message.extra.smarttavernRefined, true);
    assert.equal(h.requests.length, 0);
});

test('cancelled generations and invalid render events do not refine old messages', async () => {
    const h = await harness({ refinementSteps: [step('Edit', '{{draft}}')] });
    h.savedChat.push({ name: 'Alice', mes: 'Draft' });
    h.pipeline.markFreshGeneration();
    assert.equal(await h.pipeline.runRefinementPipeline(0), null);
    assert.equal(h.pipeline.hasFreshReply(), true);
    h.pipeline.cancelFreshReply();
    assert.equal(await h.pipeline.runRefinementPipeline(1), null);
    assert.equal(h.requests.length, 0);
});

for (const change of ['chat', 'edit', 'swipe', 'delete', 'stop', 'disable']) {
    test(`refinement discards an in-flight result after ${change}`, async () => {
        const started = deferred();
        const response = deferred();
        const h = await harness({ refinementSteps: [step('Edit', '{{draft}}')] }, () => {
            started.resolve();
            return response.promise;
        });
        const message = { name: 'Alice', mes: 'Draft', swipe_id: 0, swipes: ['Draft', 'Other'] };
        h.savedChat.push(message);
        let saves = 0;
        h.context.saveChat = async () => { saves++; };
        h.pipeline.markFreshGeneration();
        const run = h.pipeline.runRefinementPipeline(1);
        await started.promise;
        if (change === 'chat') { h.context.chat = []; h.context.chatMetadata = {}; }
        if (change === 'edit') message.mes = 'Manual edit';
        if (change === 'swipe') message.swipe_id = 1;
        if (change === 'delete') h.savedChat.splice(1, 1);
        if (change === 'stop') h.pipeline.cancelFreshReply();
        if (change === 'disable') h.state.getSettings().enabled = false;
        response.resolve({ content: 'Stale revision' });
        assert.equal(await run, null);
        assert.equal(message.mes, change === 'edit' ? 'Manual edit' : 'Draft');
        assert.equal(saves, 0);
        assert.equal(h.pipeline.isRefinementBusy(), false);
    });
}

test('refinement persists edits in the selected swipe without adding revisions', async () => {
    const h = await harness({ savePassesAsSwipes: false, refinementSteps: [step('Edit', '{{draft}}')] }, async () => ({ content: tagged('Revised') }));
    const message = { name: 'Alice', mes: 'Draft', swipe_id: 1, swipes: ['Earlier', 'Draft'] };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(result.changed, 1);
    assert.equal(message.mes, 'Revised');
    assert.deepEqual(message.swipes, ['Earlier', 'Revised']);
});

for (const veiled of [true, false]) {
    test(`refinement preserves existing swipes and aligns metadata (veiled: ${veiled})`, async () => {
        const h = await harness({ savePassesAsSwipes: true, refinementSteps: [step('A', '{{draft}}'), step('B', '{{draft}}')] },
            async (_messages, index) => ({ content: tagged(`Revision ${index}`) }), { veiled });
        const message = { name: 'Alice', mes: 'Draft', swipe_id: 0, swipes: ['Draft', 'Alternative'],
            swipe_info: [{ extra: { marker: 'first' } }, { extra: { marker: 'second' } }] };
        h.savedChat.push(message);
        h.pipeline.markFreshGeneration();
        await h.pipeline.runRefinementPipeline(1);
        assert.equal(message.mes, 'Revision 2');
        assert.equal(message.swipes[message.swipe_id], 'Revision 2');
        assert.deepEqual(message.swipes.slice(0, 2), ['Draft', 'Alternative']);
        assert.equal(message.swipes.length, veiled ? 3 : 4);
        assert.equal(message.swipe_info.length, message.swipes.length);
        assert.equal(message.swipe_info[1].extra.marker, 'second');
    });
}

test('valid profile writes still persist and a later update merges missing fields', async () => {
    const h = await harness({ fields: [{ name: 'Summary' }, { name: 'Values' }], profileUpdateProfileId: 'model' },
        async (_messages, index) => ({ content: index === 1 ? '{"Summary":"Original","Values":"Stable"}' : '{"Summary":"Updated"}' }));
    await h.profiles.bootstrapProfile(h.context.characters[0], { notify: false });
    const record = await h.profiles.updateProfile(h.context.characters[0], { notify: false });
    assert.equal(record.fields.Summary, 'Updated');
    assert.equal(record.fields.Values, 'Stable');
    assert.equal(h.state.getStoredProfile('alice.png'), record);
});

for (const operation of ['bootstrap', 'update']) {
    for (const change of ['chat', 'edit', 'reset']) {
        test(`${operation} discards a stale profile after ${change}`, async () => {
            const started = deferred();
            const response = deferred();
            const h = await harness({ fields: [{ name: 'Summary' }], profileUpdateProfileId: 'model' }, () => {
                started.resolve();
                return response.promise;
            });
            const record = { fields: { Summary: 'Original' }, updatedAt: 0 };
            h.state.setStoredProfile('alice.png', record);
            const run = operation === 'bootstrap'
                ? h.profiles.bootstrapProfile(h.context.characters[0], { notify: false })
                : h.profiles.updateProfile(h.context.characters[0], { notify: false });
            await started.promise;
            if (change === 'chat') { h.context.chat = []; h.context.chatMetadata = {}; }
            if (change === 'edit') record.fields.Summary = 'Manual';
            if (change === 'reset') h.profiles.resetProfile('alice.png');
            response.resolve({ content: '{"Summary":"Stale"}' });
            assert.equal(await run, null);
            assert.equal(h.state.getStoredProfile('alice.png'), change === 'edit' ? record : null);
            assert.equal(record.fields.Summary, change === 'edit' ? 'Manual' : 'Original');
        });
    }
}

test('active fallback requests serialize shared generateRaw state', async () => {
    const h = await harness({ steps: [step('A', 'A'), step('B', 'B')] });
    for (const item of h.state.getSettings().steps) item.profileId = '';
    let running = 0;
    let maximum = 0;
    h.context.generateRaw = async () => {
        maximum = Math.max(maximum, ++running);
        await Promise.resolve();
        running--;
        return 'ACTIVE OUTPUT';
    };
    await Promise.all([h.gen.generateVia({ prompt: 'A' }), h.gen.generateVia({ prompt: 'B' })]);
    assert.equal(maximum, 1);
    assert.equal(h.requests.length, 0);
});

test('wrapped abort errors never fall back or retry', async () => {
    const h = await harness({ genRetries: 2 }, async () => { throw new Error('API request failed', { cause: new DOMException('Stopped', 'AbortError') }); });
    let active = 0;
    h.context.generateRaw = async () => { active++; return 'Unexpected fallback'; };
    await assert.rejects(h.gen.generateWithRetry({ profileId: 'model', prompt: 'test' }));
    assert.equal(h.requests.length, 1);
    assert.equal(active, 0);
});

for (const savePassesAsSwipes of [true, false]) {
    test(`That's enough accepts the completed veiled pass immediately (save swipes: ${savePassesAsSwipes})`, async () => {
        const started = deferred(), response = deferred();
        const h = await harness({ genRetries: 2, savePassesAsSwipes, refinementSteps: [step('A', '{{draft}}'), step('B', '{{draft}}'), step('C', '{{draft}}')] },
            async (_messages, index) => { if (index === 1) return { content: tagged('First revision') }; started.resolve(); return response.promise; }, { veiled: true });
        const message = { name: 'Alice', mes: 'Original', swipes: ['Original', 'Alternative'], swipe_id: 0 };
        h.savedChat.push(message);
        h.pipeline.markFreshGeneration();
        const run = h.pipeline.runRefinementPipeline(1);
        await started.promise;
        assert.equal(message.swipes[message.swipe_id], 'First revision');
        assert.equal(h.pipeline.stopRefinement(), true);
        const result = await run;
        assert.equal(result.stopped, true);
        assert.equal(result.workingDraft, 'First revision');
        assert.equal(message.mes, 'First revision');
        assert.equal(message.swipes[message.swipe_id], message.mes);
        assert.equal(h.requests[1].signal.aborted, true);
        assert.equal(h.pipeline.isRefinementBusy(), false);
        assert.equal(h.context.activityEnds.at(-1).dismiss, true);
        response.resolve({ content: 'Discarded late output' });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(message.mes, 'First revision');
        assert.equal(h.requests.length, 2);
        if (savePassesAsSwipes) assert.deepEqual(message.swipes, ['Original', 'Alternative', 'First revision']);
        else assert.deepEqual(message.swipes, ['First revision', 'Alternative']);
    });
}

test("That's enough during the first pass keeps the original draft", async () => {
    const started = deferred(), response = deferred();
    const h = await harness({ refinementSteps: [step('A', '{{draft}}')] }, () => { started.resolve(); return response.promise; }, { veiled: true });
    const message = { name: 'Alice', mes: 'Original', swipes: ['Original'], swipe_id: 0 };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    const run = h.pipeline.runRefinementPipeline(1);
    await started.promise;
    h.pipeline.stopRefinement();
    assert.equal((await run).workingDraft, 'Original');
    assert.equal(message.mes, 'Original');
    assert.deepEqual(message.swipes, ['Original']);
    assert.equal(h.context.activityEnds.at(-1).dismiss, true);
    response.resolve({ content: 'Discarded' });
});

test('global Stop preserves swipe consistency after a completed veiled pass', async () => {
    const started = deferred(), response = deferred();
    const h = await harness({ savePassesAsSwipes: true, refinementSteps: [step('A', '{{draft}}'), step('B', '{{draft}}')] },
        async (_messages, index) => { if (index === 1) return { content: tagged('First revision') }; started.resolve(); return response.promise; }, { veiled: true });
    const message = { name: 'Alice', mes: 'Original', swipes: ['Original'], swipe_id: 0 };
    h.savedChat.push(message);
    h.pipeline.markFreshGeneration();
    const run = h.pipeline.runRefinementPipeline(1);
    await started.promise;
    h.pipeline.cancelFreshReply();
    h.context.eventSource.emit('stop');
    assert.equal(await run, null);
    assert.equal(message.mes, 'First revision');
    assert.equal(message.swipes[message.swipe_id], message.mes);
    response.resolve({ content: 'Discarded' });
});

test('chip state updates retain the base class and keep targeting the same step indices', async () => {
    const module = new SourceTextModule(await readFile(new URL('../src/chips.js', import.meta.url), 'utf8'));
    await module.link(() => {});
    await module.evaluate();
    const chips = Array.from({ length: 3 }, () => ({ className: 'smarttavern_chip', icon: '' }));
    const wrap = chip => ({
        length: chip ? 1 : 0,
        attr(_name, value) { chip.className = value; },
        find() { return { attr(_name, value) { chip.icon = value; } }; },
    });
    const container = { length: 1, find() { return { eq(index) {
        return wrap(chips.filter(chip => chip.className.split(/\s+/).includes('smarttavern_chip'))[index]);
    } }; } };
    chips.forEach((_chip, index) => {
        module.namespace.setChipState(container, index, 'running');
        module.namespace.setChipState(container, index, 'done');
    });
    assert.ok(chips.every(chip => chip.className === 'smarttavern_chip is-done'));
    assert.ok(chips.every(chip => chip.icon === 'fa-solid fa-check'));
});

test('cancellation interrupts retry backoff without another provider request', async () => {
    const h = await harness({ genRetries: 2, genRetryDelayMs: 30000 }, async () => ({ content: 'Unusable profile' }));
    const controller = new AbortController();
    const run = h.gen.generateWithRetry({ profileId: 'model', prompt: 'test', signal: controller.signal, validate: () => false });
    await new Promise(resolve => setImmediate(resolve));
    controller.abort(new DOMException('Stopped', 'AbortError'));
    await assert.rejects(run, { name: 'AbortError' });
    assert.equal(h.requests.length, 1);
});

test('validation feedback supports message-array prompts without mutating caller options', async () => {
    const h = await harness({ genRetries: 1, genRetryDelayMs: 0 }, async (_messages, index) => ({ content: index === 1 ? 'bad JSON' : '{"ok":true}' }));
    const prompt = [{ role: 'user', content: 'Original task' }];
    await h.gen.generateWithRetry({ profileId: 'model', prompt, validationIssues: result => result.content.startsWith('{') ? [] : ['Invalid JSON'] });
    assert.equal(prompt.length, 1);
    assert.ok(JSON.stringify(h.requests[1].messages).includes('Invalid JSON'));
});

test('group chat refinements queue instead of dropping and survive the next member\'s generation', async () => {
    const first = deferred();
    const h = await harness({ refinementSteps: [step('Edit', '{{draft}}')] }, async (_messages, index) => {
        if (index === 1) { await first.promise; return { content: tagged('Alice revised') }; }
        return { content: tagged('Bob revised') };
    });
    h.context.groupId = 'g1';
    h.context.groups = [{ id: 'g1', members: ['alice.png', 'bob.png'] }];
    h.context.characters.push({ name: 'Bob', avatar: 'bob.png' });
    const alice = { name: 'Alice', mes: 'Alice draft' };
    const bob = { name: 'Bob', mes: 'Bob draft' };
    h.savedChat.push(alice);
    h.pipeline.markFreshGeneration();
    const run1 = h.pipeline.runRefinementPipeline(1);
    // The next member generates and renders while Alice is still being refined.
    h.savedChat.push(bob);
    h.pipeline.markFreshGeneration();
    const run2 = h.pipeline.runRefinementPipeline(2);
    assert.equal(h.pipeline.isRefinementBusy(), true);
    first.resolve();
    assert.ok(await run1);
    assert.ok(await run2);
    assert.equal(alice.mes, 'Alice revised');
    assert.equal(bob.mes, 'Bob revised');
    assert.equal(h.requests.length, 2);
    assert.equal(h.pipeline.isRefinementBusy(), false);
});

test('a refinement requested without a fresh reply is dropped without consuming a later mark', async () => {
    const h = await harness({ refinementSteps: [step('Edit', '{{draft}}')] }, async () => ({ content: tagged('Revised') }));
    h.savedChat.push({ name: 'Alice', mes: 'Draft' });
    assert.equal(await h.pipeline.runRefinementPipeline(1), null);
    assert.equal(h.requests.length, 0);
    assert.equal(h.pipeline.isRefinementBusy(), false);
});

const leanFields = [
    { name: 'Brief Summary', description: 'x', inject: 'always' },
    { name: 'Appearance', description: 'x', inject: 'relevant' },
    { name: 'Fears', description: 'x', inject: 'relevant', keywords: 'sea' },
    { name: 'Background', description: 'x', inject: 'never' },
];
const fieldNames = list => list.map(field => field.name);

const revise = text => async () => ({ content: `<revised_reply>${text}</revised_reply>` });

test('automatic refinement runs only auto passes and skips manual ones', async () => {
    const h = await harness({ refinementSteps: [step('Auto', '{{draft}}'), { ...step('Hand', '{{draft}}'), trigger: 'manual' }] }, revise('Auto edit'), { veiled: true });
    h.savedChat.push({ name: 'Alice', mes: 'Draft' });
    h.pipeline.markFreshGeneration();
    await h.pipeline.runRefinementPipeline(1);
    assert.equal(h.requests.length, 1);
    assert.equal(h.savedChat[1].mes, 'Auto edit');
    assert.deepEqual(JSON.parse(JSON.stringify(h.pipeline.autoRefinementSteps(h.state.getSettings()).map(s => s.name))), ['Auto']);
});

test('manual run executes only the named pass on an older message without a fresh reply', async () => {
    const h = await harness({ refinementSteps: [step('Auto', '{{draft}}'), { ...step('Hand', '{{draft}}'), trigger: 'manual' }] }, revise('Hand edit'));
    h.savedChat.push({ name: 'Alice', mes: 'Old draft', extra: { smarttavernRefined: true } }, { is_user: true, name: 'User', mes: 'Later' }, { name: 'Alice', mes: 'Newest' });
    assert.equal(h.pipeline.hasFreshReply(), false);
    const result = await h.pipeline.runRefinementPipeline(1, { passes: ['hand'] });
    assert.equal(h.requests.length, 1);
    assert.equal(result.changed, 1);
    assert.deepEqual(Object.keys(result.stepOutputs), ['Hand']);
    assert.equal(h.savedChat[1].mes, 'Hand edit');
    assert.equal(h.savedChat[3].mes, 'Newest');
    assert.equal(await h.pipeline.runRefinementPipeline(1, { passes: ['Nope'] }), null);
    assert.equal(h.requests.length, 1);
});

test('without auto passes nothing is veiled, armed or consumed by the interceptor and run', async () => {
    const h = await harness({ refinementSteps: [{ ...step('Hand', '{{draft}}'), trigger: 'manual' }], refinementDisplay: 'veiled' }, revise('X'), { veiled: true });
    assert.equal(h.pipeline.hasAutoRefinementPasses(h.state.getSettings()), false);
    await h.pipeline.smarttavernInterceptor(h.savedChat, 10000, () => {}, 'normal');
    assert.equal(h.context.preVeilArmed ?? 0, 0);
    h.savedChat.push({ name: 'Alice', mes: 'Draft' });
    assert.equal(await h.pipeline.runRefinementPipeline(1), null);
    assert.equal(h.requests.length, 0);
    assert.equal(h.context.veilApplied ?? 0, 0);
    assert.deepEqual(h.pipeline.manualRefinementPassNames(h.state.getSettings()), ['Hand']);
});

test('reasoning switch is per pass and defaults to off', async () => {
    const h = await harness({ refinementSteps: [{ ...step('Think', '{{draft}}'), reasoning: true }, step('Edit', '{{draft}}')] },
        async () => ({ content: '<audit>PASS</audit>' }));
    h.savedChat.push({ name: 'Alice', mes: 'Draft' });
    h.pipeline.markFreshGeneration();
    await h.pipeline.runRefinementPipeline(1);
    assert.equal(h.requests[0].overrides.reasoning_effort, 'max');
    assert.equal(h.requests[1].overrides.reasoning_effort, 'none');
});

test('refinement passes send their own sampling without importing profile presets or instruct settings', async () => {
    const first = { ...step('Edit', '{{draft}}'), sampling: { temperature: 0.25, repetition_penalty: 1.15, presence_penalty: -0.3, frequency_penalty: 0.4 } };
    const second = { ...step('Polish', '{{draft}}'), sampling: { temperature: 0.1 } };
    const h = await harness({ refinementSteps: [first, second] }, async () => ({ content: '<audit>PASS</audit>' }));
    h.savedChat.push({ name: 'Alice', mes: 'The draft.' });
    h.pipeline.markFreshGeneration();
    await h.pipeline.runRefinementPipeline(1);
    assert.equal(h.requests.length, 2);
    for (const request of h.requests) {
        assert.equal(request.custom.includePreset, false);
        assert.equal(request.custom.includeInstruct, false);
    }
    assert.deepEqual({ ...h.requests[0].overrides }, { ...first.sampling, include_reasoning: false, reasoning_effort: 'none' });
    assert.deepEqual({ ...h.requests[1].overrides }, { temperature: 0.1, repetition_penalty: 1, presence_penalty: 0, frequency_penalty: 0, include_reasoning: false, reasoning_effort: 'none' });
    // Non-pass calls preserve their existing preset behavior.
    await h.gen.generateVia({ profileId: 'model', prompt: 'Maintenance' });
    assert.equal(h.requests[2].custom.includePreset, true);
});

test('a background profile request does not suppress foreground refinement tracking', async () => {
    const started = deferred();
    const response = deferred();
    const h = await harness({ fields: [{ name: 'Summary' }], profileUpdateProfileId: 'model', refinementSteps: [step('Edit', '{{draft}}')] },
        async (_messages, index) => { if (index === 1) { started.resolve(); return response.promise; } return { content: '<audit>PASS</audit>' }; });
    h.state.setStoredProfile('alice.png', { fields: { Summary: 'Original' } });
    const update = h.profiles.updateProfile(h.context.characters[0], { notify: false });
    await started.promise;
    const core = [...h.savedChat];
    await h.pipeline.smarttavernInterceptor(core, 10000, () => {}, 'normal');
    assert.equal(h.pipeline.hasFreshReply(), true);
    // The interceptor never injects anything into the prompt any more.
    assert.equal(core.length, h.savedChat.length);
    response.resolve({ content: '{"Summary":"Updated"}' });
    await update;
});

test('reply fields follow inject modes and keywords', async () => {
    const h = await harness({ fields: leanFields });
    assert.deepEqual(fieldNames(h.description.replyFields()), ['Brief Summary', 'Appearance']);
    h.savedChat.push({ name: 'Alice', mes: 'Waves lap at the SEA wall.' });
    assert.deepEqual(fieldNames(h.description.replyFields()), ['Brief Summary', 'Appearance', 'Fears']);
});

test('removed macros of deleted features stay intact for SillyTavern', async () => {
    const h = await harness();
    const resolve = h.pipeline.makeMacroResolver({ char: h.context.characters[0], profile: null, chat: h.savedChat, stepOutputs: {}, settings: h.state.getSettings() });
    for (const macro of ['scene', 'story', 'must', 'style', 'needs', 'expansions', 'previous']) {
        assert.equal(resolve(macro), null);
    }
    assert.equal(h.pipeline.expandMacros('{{char}} / {{scene}}', resolve), 'Alice / {{scene}}');
});

test('saved settings of removed features are left untouched', async () => {
    const steps = [{ name: 'Old expansion', prompt: 'KEEP ME' }];
    const h = await harness({ steps, storyEnabled: true, agentEngine: 'gm', needsEnabled: true });
    const settings = h.state.getSettings();
    assert.equal(settings.steps[0].prompt, 'KEEP ME');
    assert.equal(settings.agentEngine, 'gm');
    assert.equal(settings.needsEnabled, true);
    assert.ok(Array.isArray(settings.refinementSteps) && settings.refinementSteps.length > 0);
});

const auto = (name, prompt, extra = {}) => ({ ...step(name, prompt), trigger: 'auto', ...extra });

test('triage runs first and only flagged passes run, each with its findings', async () => {
    const h = await harness({
        triageEnabled: true, triageProfileId: 'model',
        refinementSteps: [auto('Truth', 'T {{findings}} {{draft}}', { focus: 'logic' }), auto('Craft', 'C {{draft}}'), auto('Polish', 'P {{draft}}', { trigger: 'always' })],
    }, async (_messages, n) => n === 1
        ? { content: '<finding pass="Truth" p="1">she cannot see the door</finding>' }
        : { content: `<revised_reply>Edit ${n}</revised_reply>` });
    h.savedChat.push({ name: 'Alice', mes: 'Draft' });
    h.pipeline.markFreshGeneration();
    const result = await h.pipeline.runRefinementPipeline(1);
    assert.equal(h.requests.length, 3);
    const triagePrompt = JSON.stringify(h.requests[0].messages);
    assert.match(triagePrompt, /- Truth: logic/);
    assert.match(triagePrompt, /- Craft/);
    assert.doesNotMatch(triagePrompt, /- Polish/);
    assert.match(JSON.stringify(h.requests[1].messages), /T - \(p1\) she cannot see the door/);
    assert.match(JSON.stringify(h.requests[2].messages), /^(?!.*Triage findings).*P /s);
    assert.deepEqual(Object.keys(result.stepOutputs), ['Triage', 'Truth', 'Polish']);
    assert.equal(h.savedChat[1].mes, 'Edit 3');
});

test('triage PASS skips auto passes; an unusable triage runs every automatic pass', async () => {
    const pass = await harness({ triageEnabled: true, triageProfileId: 'model', refinementSteps: [auto('Truth', '{{draft}}'), auto('Craft', '{{draft}}')] },
        async () => ({ content: '<audit>PASS</audit>' }));
    pass.savedChat.push({ name: 'Alice', mes: 'Draft' });
    pass.pipeline.markFreshGeneration();
    const r1 = await pass.pipeline.runRefinementPipeline(1);
    assert.equal(pass.requests.length, 1);
    assert.equal(r1.changed, 0);
    assert.equal(pass.pipeline.getLastRunResults().refinement.stepStats.filter(s => s.skipped).length, 2);

    const junk = await harness({ triageEnabled: true, triageProfileId: 'model', refinementSteps: [auto('Truth', 'T {{draft}}'), auto('Craft', 'C {{draft}}')] },
        async (_m, n) => (n === 1 ? { content: 'Looks okay overall.' } : { content: `<revised_reply>Edit ${n}</revised_reply>` }));
    junk.savedChat.push({ name: 'Alice', mes: 'Draft' });
    junk.pipeline.markFreshGeneration();
    await junk.pipeline.runRefinementPipeline(1);
    assert.equal(junk.requests.length, 3);
    assert.equal(junk.savedChat[1].mes, 'Edit 3');
    assert.match(junk.pipeline.getLastRunResults().refinement.notices.join(' '), /Every automatic pass ran/);
});

test('manual runs never triage', async () => {
    const h = await harness({ triageEnabled: true, refinementSteps: [auto('Truth', '{{draft}}')] }, revise('Manual'));
    h.savedChat.push({ name: 'Alice', mes: 'Draft' });
    await h.pipeline.runRefinementPipeline(1, { passes: ['Truth'] });
    assert.equal(h.requests.length, 1);
    assert.equal(h.savedChat[1].mes, 'Manual');
});

test('guided refinement applies typed instructions as one surgical pass on any reply', async () => {
    const h = await harness({ triageEnabled: true, guidedLookback: 0, refinementSteps: [{ ...auto('Truth', '{{draft}}'), profileId: 'model' }] },
        async () => ({ content: '<replace id="1"><find>smiles</find><with>scowls</with></replace>' }));
    h.savedChat.push({ name: 'Alice', mes: 'She smiles.', extra: { smarttavernRefined: true } }, { is_user: true, name: 'User', mes: 'Later' });
    const result = await h.pipeline.runGuidedRefinement(1, '  She is angry, no smiling.  ');
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].id, 'model');
    const prompt = JSON.stringify(h.requests[0].messages);
    assert.match(prompt, /The author wants these changes:\\nShe is angry, no smiling\./);
    assert.match(prompt, /<p id=\\"1\\">She smiles\.<\/p>/);
    assert.deepEqual(Object.keys(result.stepOutputs), ['Guided']);
    assert.equal(h.savedChat[1].mes, 'She scowls.');
    assert.equal(await h.pipeline.runRefinementPipeline(1, { guide: '   ' }), null);
});
