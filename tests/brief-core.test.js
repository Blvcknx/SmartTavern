import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildBriefPrompt, parseBrief, trimBrief, renderBrief, formatBrief, briefHeader, wordTrim, wordCount,
    briefWordLimit, briefKeepLimit, briefSpotlightLimit, formatBriefDetailed, MAX_THREADS,
} from '../src/brief-core.js';

const full = `<now>Tavern, dusk, Bob and Alice</now>
<state>Alice is tired and wary</state>
<threads>
- the missing key
2. the stranger at the bar
* a debt owed
- a fourth thread
</threads>
<turn>Alice answers Bob and reveals the key</turn>
<avoid>repeating the greeting</avoid>`;

test('parseBrief reads every section and caps threads', () => {
    const brief = parseBrief(full);
    assert.equal(brief.ok, true);
    assert.equal(brief.now, 'Tavern, dusk, Bob and Alice');
    assert.equal(brief.state, 'Alice is tired and wary');
    assert.deepEqual(brief.threads, ['the missing key', 'the stranger at the bar', 'a debt owed']);
    assert.equal(brief.threads.length, MAX_THREADS);
    assert.equal(brief.avoid, 'repeating the greeting');
});

test('parseBrief tolerates missing tags, prose, case, fences, think blocks and unclosed tags', () => {
    assert.equal(parseBrief('').ok, false);
    assert.equal(parseBrief('Sure! Here is a brief with no tags.').ok, false);
    const partial = parseBrief('Here you go:\n<TURN>Do the thing</TURN>\nHope that helps!');
    assert.equal(partial.ok, true);
    assert.equal(partial.turn, 'Do the thing');
    assert.equal(partial.now, '');
    assert.deepEqual(partial.threads, []);
    const fenced = parseBrief('```xml\n<now>Here</now>\n```');
    assert.equal(fenced.now, 'Here');
    const thought = parseBrief('<think><now>Wrong</now></think><now>Right</now>');
    assert.equal(thought.now, 'Right');
    const unclosed = parseBrief('<now>Cellar\n<state>Calm\n<turn>Go');
    assert.deepEqual([unclosed.now, unclosed.state, unclosed.turn], ['Cellar', 'Calm', 'Go']);
    assert.equal(parseBrief('<now></now><turn>   </turn>').ok, false);
    assert.equal(parseBrief('<now>First</now><now>Second</now>').now, 'First');
});

test('renderBrief uses short labels in a fixed order and skips empty sections', () => {
    assert.equal(renderBrief(parseBrief(full)), [
        'Now: Tavern, dusk, Bob and Alice',
        'State: Alice is tired and wary',
        'Threads: the missing key | the stranger at the bar | a debt owed',
        'This turn: Alice answers Bob and reveals the key',
        'Avoid: repeating the greeting',
    ].join('\n'));
    assert.equal(renderBrief(parseBrief('<turn>Only this</turn>')), 'This turn: Only this');
    assert.equal(renderBrief(null), '');
});

test('word trim helpers', () => {
    assert.equal(wordTrim('a b c d', 2), 'a b');
    assert.equal(wordTrim('a b', 5), 'a b');
    assert.equal(wordTrim('', 5), '');
    assert.equal(wordCount(' a  b '), 2);
});

test('trimBrief enforces the total, shedding avoid, threads, state, now and then turn', () => {
    const words = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${i}`).join(' ');
    const long = { now: words('n', 40), state: words('s', 40), threads: [words('t', 30), words('u', 30)], turn: words('x', 40), avoid: words('a', 40), ok: true };
    const total = brief => wordCount(brief.now) + wordCount(brief.state) + brief.threads.reduce((sum, line) => sum + wordCount(line), 0) + wordCount(brief.turn) + wordCount(brief.avoid);
    assert.equal(total(long), 220);
    const trimmed = trimBrief(long, 180);
    assert.equal(total(trimmed), 180);
    assert.equal(trimmed.avoid, '');
    assert.equal(wordCount(trimmed.turn), 40);
    assert.equal(total(trimBrief(long, 100)), 100);
    assert.equal(trimBrief(long, 100).threads.length, 0);
    assert.equal(wordCount(trimBrief(long, 60).turn), 40, 'the turn section is shed last');
    assert.equal(total(trimBrief(long, 60)), 60);
    assert.equal(total(long), 220, 'the input is not mutated');
    assert.deepEqual(trimBrief(parseBrief(full), 600), parseBrief(full));
});

test('formatBrief parses, trims and renders; unusable output gives an empty string', () => {
    const text = formatBrief(`<turn>${Array.from({ length: 300 }, () => 'w').join(' ')}</turn>`, 100);
    assert.equal(wordCount(text.replace('This turn: ', '')), 100);
    assert.equal(formatBrief('no tags here', 100), '');
    assert.equal(formatBrief(undefined), '');
});

test('word limits are clamped', () => {
    assert.equal(briefWordLimit(10), 60);
    assert.equal(briefWordLimit(9999), 600);
    assert.equal(briefWordLimit('x'), 180);
    assert.equal(briefKeepLimit(0), 2);
    assert.equal(briefKeepLimit(100), 40);
    assert.equal(briefKeepLimit(undefined), 6);
});

test('buildBriefPrompt includes the inputs that exist and the grammar rules', () => {
    const { system, prompt } = buildBriefPrompt({
        char: 'Alice', user: 'Bob', steps: [{ name: 'Body', text: 'Alice is tired' }], scene: 'location: tavern',
        story: 'Beat: the stranger arrives', gm: 'Clock: 2/6', chat: 'Bob: hi', maxWords: 150,
    });
    assert.match(system, /continuity editor/);
    for (const tag of ['<now>', '<state>', '<threads>', '<turn>', '<avoid>']) assert.ok(prompt.includes(tag));
    assert.match(prompt, /under 150 words/);
    assert.match(prompt, /facts only, no prose, no invented events/i);
    assert.match(prompt, /\[Body\]\nAlice is tired/);
    assert.match(prompt, /\[Scene facts\]\nlocation: tavern/);
    assert.match(prompt, /\[Story Director directive\]\nBeat: the stranger arrives/);
    assert.match(prompt, /\[GM \/ agent brief\]\nClock: 2\/6/);
    assert.match(prompt, /\[Recent chat\]\nBob: hi/);
    const bare = buildBriefPrompt({ chat: 'Bob: hi' }).prompt;
    assert.doesNotMatch(bare, /Scene facts|Story Director directive|GM \/ agent|Expansion notes/);
    assert.match(bare, /under 180 words/);
});

test('briefHeader names the character', () => {
    assert.match(briefHeader('Alice'), /Alice's upcoming reply/);
    assert.match(briefHeader(''), /the character's upcoming reply/);
});

// ---- Keep in mind spotlight ----

const withKeep = `<now>Tavern</now><state>Alice is tired</state>
<keep>
- fears fire after the barn burned
2. calls Bob "sir" when angry
* never drinks wine
- fourth fact
</keep><threads>- key</threads><turn>Greet</turn>`;

test('parseBrief reads <keep> facts, capped at three', () => {
    const parsed = parseBrief(withKeep);
    assert.deepEqual(parsed.keep, ['fears fire after the barn burned', 'calls Bob "sir" when angry', 'never drinks wine']);
    assert.deepEqual(parseBrief('<now>x</now>').keep, []);
    assert.equal(parseBrief('<keep>only this</keep>').ok, true);
});

test('keep is trimmed to its own budget, independent of briefMaxWords', () => {
    const parsed = parseBrief(`<now>${'w '.repeat(70)}</now><keep>- one two three four\n- five six seven eight</keep>`);
    const trimmed = trimBrief(parsed, 60, 6);
    assert.equal(wordCount(trimmed.now), 60, 'main cap does not eat the keep words');
    assert.deepEqual(trimmed.keep, ['one two three four', 'five six']);
    assert.deepEqual(trimBrief(parsed, 60, 0).keep, []);
    assert.equal(briefSpotlightLimit(undefined), 60);
    assert.equal(briefSpotlightLimit(0), 0);
    assert.equal(briefSpotlightLimit(999), 200);
    assert.equal(briefSpotlightLimit(-5), 0);
});

test('keep renders after State and before Threads; 0 disables it', () => {
    const lines = formatBrief(withKeep, 180, 60).split('\n');
    assert.deepEqual(lines.map(line => line.split(':')[0].replace(/ \(.*/, '')), ['Now', 'State', 'Keep in mind', 'Threads', 'This turn']);
    assert.match(lines[2], /^Keep in mind \(background for consistency; do not mention it unless the moment calls for it\): fears fire after the barn burned; calls Bob "sir" when angry; never drinks wine$/);
    assert.doesNotMatch(formatBrief(withKeep, 180, 0), /Keep in mind/);
    const detailed = formatBriefDetailed(withKeep, 180, 60);
    assert.equal(detailed.keep, 'fears fire after the barn burned; calls Bob "sir" when angry; never drinks wine');
    assert.equal(formatBriefDetailed(withKeep, 180, 0).keep, '');
});

test('buildBriefPrompt: keep instructions, profile and recent spotlights; none when disabled', () => {
    const on = buildBriefPrompt({ char: 'Alice', profile: '## Fears\nFire', recentSpotlights: ['hates fire', 'likes tea'], spotlightWords: 40 }).prompt;
    assert.match(on, /<keep>/);
    assert.match(on, /at most 40 words/);
    assert.match(on, /never invent/);
    assert.match(on, /\[Character profile\]\n## Fears\nFire/);
    assert.match(on, /Recently spotlighted \(do not repeat unless this moment truly needs it again\)\]\n- hates fire\n- likes tea/);
    assert.ok(on.indexOf('<keep>') > on.indexOf('<state>') && on.indexOf('<keep>') < on.indexOf('<threads>'));
    const off = buildBriefPrompt({ char: 'Alice', profile: '## Fears\nFire', recentSpotlights: ['hates fire'], spotlightWords: 0 }).prompt;
    assert.doesNotMatch(off, /keep|Character profile|Recently spotlighted/i);
    assert.doesNotMatch(buildBriefPrompt({ char: 'Alice' }).prompt, /Recently spotlighted/);
});

import {
    buildExpansionRecord, pickExpansionRecord, expansionOutput, formatExpansionBlocks, attachExpansionRecord,
    EXPANSION_KEY, EXPANSION_OUTPUT_CAP, NO_EXPANSIONS,
} from '../src/brief-core.js';

test('expansion record keeps enabled non-empty outputs, capped', () => {
    const steps = [{ name: 'A' }, { name: 'B', enabled: false }, { name: 'C' }, { name: 'D' }];
    const record = buildExpansionRecord({ stepsList: steps, stepOutputs: { A: ' one ', B: 'off', C: '', D: 'x'.repeat(9000) }, compactBrief: ' brief ', chatId: 'c1' });
    assert.deepEqual(Object.keys(record.stepOutputs), ['A', 'D']);
    assert.equal(record.stepOutputs.A, 'one');
    assert.equal(record.stepOutputs.D.length, EXPANSION_OUTPUT_CAP);
    assert.equal(record.compactBrief, 'brief');
    assert.equal(buildExpansionRecord({ stepsList: steps, stepOutputs: {} }), null);
    assert.equal(buildExpansionRecord({ stepsList: [], stepOutputs: {}, compactBrief: 'only' }).compactBrief, 'only');
});

test('expansion lookup is case-insensitive and blocks follow configured order', () => {
    const record = { stepOutputs: { Zed: 'z', Alpha: 'a', Extra: 'e' }, compactBrief: '' };
    assert.equal(expansionOutput(record, ' alpha '), 'a');
    assert.equal(expansionOutput(record, 'nope'), '');
    assert.equal(expansionOutput(null, 'alpha'), '');
    assert.equal(formatExpansionBlocks(record, [{ name: 'Alpha' }, { name: 'Zed' }]), '[Alpha]\na\n\n[Zed]\nz\n\n[Extra]\ne');
    assert.equal(formatExpansionBlocks(null, []), NO_EXPANSIONS);
    assert.equal(formatExpansionBlocks({ stepOutputs: {} }, []), NO_EXPANSIONS);
});

test('pickExpansionRecord prefers the active swipe and attach writes both places', () => {
    const rec = n => ({ stepOutputs: { A: n }, compactBrief: '' });
    const message = { swipe_id: 1, extra: { [EXPANSION_KEY]: rec('shared') }, swipe_info: [{ extra: { [EXPANSION_KEY]: rec('s0') } }, { extra: {} }] };
    assert.equal(pickExpansionRecord(message).stepOutputs.A, 'shared');
    message.swipe_info[1].extra[EXPANSION_KEY] = rec('s1');
    assert.equal(pickExpansionRecord(message).stepOutputs.A, 's1');
    message.swipe_id = 0;
    assert.equal(pickExpansionRecord(message).stepOutputs.A, 's0');
    assert.equal(pickExpansionRecord({ extra: { [EXPANSION_KEY]: 'junk' } }), null);
    const fresh = { swipe_id: 0, swipe_info: [{}] };
    attachExpansionRecord(fresh, rec('n'));
    assert.equal(fresh.extra[EXPANSION_KEY].stepOutputs.A, 'n');
    assert.equal(fresh.swipe_info[0].extra[EXPANSION_KEY].stepOutputs.A, 'n');
    assert.notEqual(fresh.extra[EXPANSION_KEY], fresh.swipe_info[0].extra[EXPANSION_KEY]);
});
