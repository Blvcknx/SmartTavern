import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_NEEDS, resolveDefinitions, levelOf, parseStartTime, partOfDay, clockLabel, clockText, parseDuration, formatMinutes,
    initialState, ensureActors, applyTurn, describeNeeds, needsSection, personalize, buildNeedsPrompt, parseNeedsOutput,
    pickNeedsSnapshot, attachNeedsSnapshot, resolveNeedsState, needsOverview, actionMinutes, NEEDS_KEY,
    resolveCast, castNames, actorDefinitions, appendManual, pickManualList, applyManuals, MANUAL_KEY, hudModel, hudHtml, hudBar, HUD_ACTIONS,
} from '../src/needs-core.js';

const A = 'Ann';
const B = 'Bo';
const fresh = (value = 100) => initialState({ actors: [A, B], value });
const run = (state, turn) => applyTurn(state, { actors: [A, B], ...turn });
const near = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) < eps, `${actual} !== ${expected}`);

test('defaults: six needs, five levels each, thirst off, build kind only for arousal', () => {
    assert.deepEqual(DEFAULT_NEEDS.map(n => n.id), ['hunger', 'energy', 'hygiene', 'arousal', 'thirst', 'livelihood']);
    for (const need of DEFAULT_NEEDS) {
        assert.equal(need.levels.length, 5);
        assert.ok(need.levels.every(text => text.includes('{name}') && text.split(/\s+/).length <= 25), need.id);
    }
    assert.equal(DEFAULT_NEEDS.find(n => n.id === 'thirst').enabled, false);
    assert.equal(DEFAULT_NEEDS.find(n => n.kind === 'build').id, 'arousal');
});

test('resolveDefinitions merges overrides by id and ignores malformed ones', () => {
    const defs = resolveDefinitions([
        { id: 'hunger', ratePerHour: 10, enabled: false, levels: ['a', 'b', 'c', 'd', 'e'], kind: 'build' },
        { id: 'energy', ratePerHour: -3, levels: ['too few'] },
        { id: 'bogus', ratePerHour: 1 }, null, 'x',
    ]);
    assert.equal(defs.length, 6);
    const hunger = defs.find(d => d.id === 'hunger');
    assert.equal(hunger.ratePerHour, 10);
    assert.equal(hunger.enabled, false);
    assert.equal(hunger.kind, 'drain');
    assert.deepEqual(hunger.levels, ['a', 'b', 'c', 'd', 'e']);
    const energy = defs.find(d => d.id === 'energy');
    assert.equal(energy.ratePerHour, 5);
    assert.equal(energy.levels.length, 5);
    assert.deepEqual(resolveDefinitions(undefined).map(d => d.id), DEFAULT_NEEDS.map(d => d.id));
});

test('level boundaries (lower bound inclusive)', () => {
    const cases = [[100, 0], [80, 0], [79.9, 1], [60, 1], [59.9, 2], [40, 2], [39.9, 3], [20, 3], [19.9, 4], [0, 4], [NaN, 0]];
    for (const [value, level] of cases) assert.equal(levelOf(value), level, String(value));
});

test('clock: start time, day rollover, part of day', () => {
    assert.equal(parseStartTime('08:00'), 480);
    assert.equal(parseStartTime('7:05'), 425);
    assert.equal(parseStartTime('25:00'), 480);
    assert.equal(parseStartTime('nope'), 480);
    assert.equal(clockLabel(480), 'Day 1, 08:00');
    assert.equal(clockLabel(480 + 16 * 60 + 40), 'Day 2, 00:40');
    assert.equal(clockText(1440 + 23 * 60 + 40), 'Day 2, 23:40 (night)');
    assert.deepEqual([6, 12, 17, 21, 22, 3].map(h => partOfDay(h * 60)), ['morning', 'afternoon', 'evening', 'evening', 'night', 'night']);
    assert.equal(formatMinutes(90), '1h 30m');
    assert.equal(formatMinutes(45), '45m');
});

test('parseDuration', () => {
    assert.equal(parseDuration('2h'), 120);
    assert.equal(parseDuration('30m'), 30);
    assert.equal(parseDuration('1h30m'), 90);
    assert.equal(parseDuration('1.5h'), 90);
    assert.equal(parseDuration('1d'), 1440);
    assert.equal(parseDuration('90'), 90);
    assert.equal(parseDuration('2 hours 15 min'), 135);
    assert.equal(parseDuration('soon'), null);
    assert.equal(parseDuration(''), null);
    assert.equal(parseDuration('0h'), null);
});

test('passive drain: per hour, by elapsed time, clock advances', () => {
    const { state, elapsed } = run(fresh(), { elapsedMinutes: 120 });
    assert.equal(elapsed, 120);
    assert.equal(state.clock, 600);
    near(state.actors[A].hunger, 100 - 9);
    near(state.actors[A].energy, 100 - 10);
    near(state.actors[A].hygiene, 100 - 4);
    near(state.actors[A].arousal, 100 - 5);
    near(state.actors[A].livelihood, 100 - 1.4);
    assert.equal(state.actors[A].thirst, 100, 'disabled needs do not drain');
    const half = run(fresh(), { elapsedMinutes: 30 }).state;
    near(half.actors[A].hunger, 100 - 2.25);
});

test('the clock starts where the state says and advances by the turn', () => {
    const start = initialState({ actors: [A], startMinutes: parseStartTime('08:00') });
    assert.equal(start.clock, 480);
    const next = applyTurn(start, { actors: [A], elapsedMinutes: 90 }).state;
    assert.equal(clockLabel(next.clock), 'Day 1, 09:30');
});

test('sleep: half-rate drain for hunger/hygiene, none for energy, energy +12.5/h', () => {
    const base = fresh(50);
    const { state } = run(base, { elapsedMinutes: 480, actions: [{ who: A, do: 'sleep', hours: 8 }] });
    near(state.actors[A].hunger, 50 - 4.5 * 8 * 0.5);
    near(state.actors[A].hygiene, 50 - 2 * 8 * 0.5);
    near(state.actors[A].energy, 100, 1e-9); // 50 + 100 clamps at 100
    near(state.actors[B].energy, 50 - 5 * 8);
    const short = run(fresh(10), { elapsedMinutes: 240, actions: [{ who: A, do: 'sleep', hours: 4 }] }).state;
    near(short.actors[A].energy, 10 + 50);
    // a long sleep with a short stated elapsed still advances the clock by the sleep
    const forced = run(fresh(), { elapsedMinutes: 20, actions: [{ who: A, do: 'sleep', hours: 7 }] });
    assert.equal(forced.elapsed, 420);
    // awake time around a nap drains at the full rate
    const mixed = run(fresh(), { elapsedMinutes: 180, actions: [{ who: A, do: 'sleep', hours: 1 }] }).state;
    near(mixed.actors[A].hunger, 100 - 4.5 * (2 + 0.5));
    const nap = run(fresh(50), { elapsedMinutes: 180, actions: [{ who: A, do: 'sleep', hours: 1 }] }).state;
    near(nap.actors[A].energy, 50 - 5 * 2 + 12.5);
});

test('eat sizes, drink, rest, wash, bathe', () => {
    const low = fresh(20);
    const hungry = size => run(low, { elapsedMinutes: 0, actions: [{ who: A, do: 'eat', size }] }).state.actors[A].hunger;
    near(hungry('snack'), 35 - 4.5 * (10 / 60));
    near(hungry('meal'), 65 - 4.5 * (30 / 60));
    near(hungry('feast'), 95 - 4.5);
    near(hungry('bogus'), 65 - 4.5 * 0.5);
    const thirsty = fresh(10);
    const drunk = applyTurn(thirsty, { actors: [A], definitions: [{ id: 'thirst', enabled: true }], actions: [{ who: A, do: 'drink' }] }).state;
    near(drunk.actors[A].thirst, 10 + 50 - 9 * 5 / 60);
    const rest = run(fresh(30), { elapsedMinutes: 60, actions: [{ who: A, do: 'rest', minutes: 60 }] }).state;
    near(rest.actors[A].energy, 30 - 5 + 4);
    const wash = run(fresh(10), { elapsedMinutes: 20, actions: [{ who: A, do: 'wash' }] }).state;
    near(wash.actors[A].hygiene, 70 - 2 * 20 / 60);
    const bathe = run(fresh(10), { elapsedMinutes: 45, actions: [{ who: A, do: 'bathe' }] }).state;
    assert.equal(bathe.actors[A].hygiene, 100);
});

test('work: livelihood +4/h and extra energy -2/h; intimacy; exert; unaffected actors keep draining', () => {
    const work = run(fresh(50), { elapsedMinutes: 480, actions: [{ who: A, do: 'work', hours: 8 }] }).state;
    near(work.actors[A].livelihood, 50 - 0.7 * 8 + 32);
    near(work.actors[A].energy, 50 - 5 * 8 - 16 < 0 ? 0 : 50 - 5 * 8 - 16);
    const love = run(fresh(40), { elapsedMinutes: 30, actions: [{ who: A, do: 'intimacy' }] }).state;
    assert.equal(love.actors[A].arousal, 95);
    near(love.actors[A].energy, 40 - 2.5 - 10);
    near(love.actors[A].hygiene, 40 - 1 - 15);
    const light = run(fresh(), { elapsedMinutes: 0, actions: [{ who: A, do: 'exert', level: 'light' }] }).state;
    assert.deepEqual([light.actors[A].energy, light.actors[A].hygiene, light.actors[A].hunger], [92, 92, 95]);
    const hard = run(fresh(), { elapsedMinutes: 0, actions: [{ who: A, do: 'exert', level: 'hard' }] }).state;
    assert.deepEqual([hard.actors[A].energy, hard.actors[A].hygiene, hard.actors[A].hunger], [80, 80, 90]);
    assert.equal(hard.actors[B].energy, 100);
    assert.equal(actionMinutes({ do: 'exert' }), 0);
});

test('build kind: arousal is stored as satisfaction and falls (urge rises); levels invert naturally', () => {
    let state = fresh();
    state = run(state, { elapsedMinutes: 60 * 12 }).state; // 30 points of urge
    near(state.actors[A].arousal, 70);
    assert.equal(levelOf(state.actors[A].arousal), 1);
    state = run(state, { elapsedMinutes: 60 * 8 }).state;
    near(state.actors[A].arousal, 50);
    assert.equal(levelOf(state.actors[A].arousal), 2);
    const lone = fresh();
    lone.actors[A].arousal = 50;
    assert.match(describeNeeds(lone, { actors: [A], threshold: 2 }), /aroused/);
});

test('gift: +10, capped at 15 per in-story day', () => {
    let state = fresh(10);
    const gift = turn => { const r = applyTurn(state, { actors: [A], definitions: [{ id: 'livelihood', ratePerHour: 0 }], ...turn }); state = r.state; return state.actors[A].livelihood; };
    assert.equal(gift({ actions: [{ who: A, do: 'gift' }] }), 20);
    assert.equal(gift({ actions: [{ who: A, do: 'gift' }] }), 25);
    assert.equal(gift({ actions: [{ who: A, do: 'gift' }] }), 25);
    assert.equal(gift({ elapsedMinutes: 24 * 60, actions: [{ who: A, do: 'gift' }] }), 35, 'new day resets the cap');
});

test('clamps to 0..100 and ignores unknown actors / actions', () => {
    const low = run(fresh(1), { elapsedMinutes: 600 }).state;
    assert.equal(low.actors[A].hunger, 0);
    const high = run(fresh(95), { actions: [{ who: A, do: 'eat', size: 'feast' }, { who: 'Nobody', do: 'eat' }, { who: A, do: 'fly' }] }).state;
    assert.equal(high.actors[A].hunger, 100);
    assert.ok(!('Nobody' in high.actors));
    const negative = run(fresh(), { elapsedMinutes: -50 });
    assert.equal(negative.elapsed, 0);
});

test('changes report level crossings only', () => {
    const state = fresh(81);
    const result = run(state, { elapsedMinutes: 60 });
    const hunger = result.changes.find(c => c.actor === A && c.need === 'hunger');
    assert.deepEqual(hunger, { actor: A, need: 'hunger', fromLevel: 0, toLevel: 1 });
    assert.ok(!result.changes.some(c => c.need === 'livelihood'));
    const none = run(fresh(), { elapsedMinutes: 1 });
    assert.deepEqual(none.changes, []);
});

test('applyTurn does not mutate its input', () => {
    const state = fresh();
    const copy = JSON.parse(JSON.stringify(state));
    run(state, { elapsedMinutes: 100, actions: [{ who: A, do: 'sleep', hours: 2 }] });
    assert.deepEqual(state, copy);
});

test('describeNeeds: threshold, worst first, max two per actor, names and second person', () => {
    const state = fresh();
    state.actors[A].hunger = 10; state.actors[A].energy = 30; state.actors[A].hygiene = 45; state.actors[A].livelihood = 50;
    state.actors[B].hunger = 70;
    const line = describeNeeds(state, { actors: [A, B], threshold: 2 });
    assert.ok(line.startsWith('Needs — Ann: '));
    assert.ok(line.indexOf('starving') < line.indexOf('exhausted'), 'worst first');
    assert.ok(!line.includes('grubby') && !line.includes('tight'), 'only two per actor');
    assert.ok(!line.includes('Bo'), 'level 1 is silent by default');
    assert.equal(describeNeeds(state, { actors: [B], threshold: 2 }), '');
    assert.match(describeNeeds(state, { actors: [B], threshold: 1 }), /^Needs — Bo: Bo could eat/);
    const second = describeNeeds(state, { actors: [A, B], userName: A, secondPerson: true });
    assert.match(second, /^Needs — You: You are starving/);
    assert.doesNotMatch(second, /\{name\}/);
    assert.equal(describeNeeds(null), '');
    // numbers never reach the model
    assert.doesNotMatch(line, /\d/);
});

test('personalize conjugates second person', () => {
    assert.equal(personalize('{name} is tired. {name}\'s legs ache.', 'Ann', true), 'You are tired. Your legs ache.');
    assert.equal(personalize('{name} feels weak; {name} has little left.', 'Ann', true), 'You feel weak; you have little left.');
    assert.equal(personalize('{name} is tired.', 'Ann', false), 'Ann is tired.');
    for (const need of DEFAULT_NEEDS) for (const text of need.levels) assert.doesNotMatch(personalize(text, 'Ann', true), /\b(you|You) (is|has|feels|finds|struggles)\b/, text);
});

test('needsSection always has the time line; needs line only when something is noticeable', () => {
    const state = fresh();
    state.clock = 1440 + 23 * 60 + 40;
    assert.equal(needsSection(state, { actors: [A, B] }), 'Time: Day 2, 23:40 (night)');
    state.actors[B].energy = 25;
    assert.match(needsSection(state, { actors: [A, B] }), /^Time: Day 2, 23:40 \(night\)\nNeeds — Bo: /);
});

test('buildNeedsPrompt carries the grammar, rules, clock and exchange', () => {
    const { system, prompt } = buildNeedsPrompt({ user: A, char: B, actors: [A, B], clockText: 'Day 1, 08:00 (morning)', lastUser: 'I cook.', reply: 'Bo eats the stew.', maxMinutes: 90 });
    assert.ok(system.length > 10);
    for (const needle of ['<act who="Name" do="eat"', '<elapsed minutes=', '<skip/>', 'not plans', 'Day 1, 08:00 (morning)', 'I cook.', 'Bo eats the stew.', '90 minutes', 'Ann, Bo']) assert.ok(prompt.includes(needle), needle);
});

test('parseNeedsOutput: the grammar, with prose, fences and think blocks around it', () => {
    const text = '<think>hmm <act who="Ann" do="sleep" hours="9"/></think>Sure!\n```\n<act who="ann" do="eat" size="Feast"/>\n<act who=\'Bo\' do=work hours=3 />\n<elapsed minutes="40"/>\n```\nDone.';
    const parsed = parseNeedsOutput(text, { actors: [A, B] });
    assert.deepEqual(parsed.actions, [{ who: A, do: 'eat', size: 'feast' }, { who: B, do: 'work', hours: 3 }]);
    assert.equal(parsed.elapsedMinutes, 180, 'raised to the work it implies, above the default cap');
    assert.equal(parsed.ok, true);
});

test('parseNeedsOutput: missing attributes use defaults, bad numbers are ignored', () => {
    const parsed = parseNeedsOutput('<act who="Ann" do="eat"/><act who="Ann" do="sleep"/><act who="Bo" do="sleep" hours="-3"/><act who="Bo" do="work" hours="abc"/><act who="Bo" do="exert"/><act who="Bo" do="rest" minutes="NaN"/><elapsed minutes="-5"/>', { actors: [A, B] });
    assert.deepEqual(parsed.actions, [
        { who: A, do: 'eat', size: 'meal' }, { who: A, do: 'sleep', hours: 7 }, { who: B, do: 'exert', level: 'light' },
    ]);
    assert.equal(parsed.hasElapsed, false);
    assert.equal(parsed.elapsedMinutes, 420);
    const empty = parseNeedsOutput('I think nothing happened.');
    assert.deepEqual([empty.actions, empty.elapsedMinutes, empty.ok, empty.skip], [[], 5, false, false]);
});

test('parseNeedsOutput: unknown actors and actions dropped; aliases map to user and char', () => {
    const parsed = parseNeedsOutput('<act who="Zed" do="eat"/><act who="Ann" do="levitate"/><act who="user" do="wash"/><act who="CHAR" do="drink"/><act do="eat"/>', { actors: [A, B], user: A, char: B });
    assert.deepEqual(parsed.actions, [{ who: A, do: 'wash' }, { who: B, do: 'drink' }]);
});

test('parseNeedsOutput: elapsed clamp, skip and long acts', () => {
    assert.equal(parseNeedsOutput('<elapsed minutes="600"/>', { maxMinutes: 120 }).elapsedMinutes, 120);
    assert.equal(parseNeedsOutput('<elapsed minutes="600"/>', { maxMinutes: 720 }).elapsedMinutes, 600);
    assert.equal(parseNeedsOutput('<elapsed minutes="600"/><skip/>', { maxMinutes: 120 }).elapsedMinutes, 600);
    assert.equal(parseNeedsOutput('<elapsed minutes="9999"/><skip/>', { maxMinutes: 120 }).elapsedMinutes, 1440);
    assert.equal(parseNeedsOutput('<elapsed minutes="10"/><act who="Ann" do="sleep" hours="8"/>', { maxMinutes: 120 }).elapsedMinutes, 480);
    assert.equal(parseNeedsOutput('<act who="Ann" do="sleep" hours="40"/>', { actors: [A] }).actions[0].hours, 24);
    assert.equal(parseNeedsOutput('<elapsed hours="1.5"/>').elapsedMinutes, 90);
    assert.equal(parseNeedsOutput('<ELAPSED Minutes="25"/>').elapsedMinutes, 25);
    assert.equal(parseNeedsOutput('<elapsed minutes="45m"/>').elapsedMinutes, 45);
});

test('snapshots: per-swipe storage, no borrowing across swipes, walk back', () => {
    const snap = (clock, tag) => ({ version: 1, clock, actors: { [A]: { hunger: 50 } }, tag });
    const message = { mes: 'x', swipe_id: 1, swipe_info: [{ extra: {} }, { extra: {} }] };
    assert.equal(pickNeedsSnapshot(message), null);
    attachNeedsSnapshot(message, snap(10, 'b'));
    assert.equal(pickNeedsSnapshot(message).tag, 'b');
    assert.equal(message.extra[NEEDS_KEY].tag, 'b');
    // another swipe becomes active without its own snapshot: must not reuse swipe 1's
    message.swipe_id = 0;
    assert.equal(pickNeedsSnapshot(message), null);
    attachNeedsSnapshot(message, snap(20, 'a'));
    message.swipe_id = 1;
    assert.equal(pickNeedsSnapshot(message).tag, 'b');
    // single-swipe / no swipe_info: message.extra is authoritative
    const plain = { mes: 'y' };
    attachNeedsSnapshot(plain, snap(5, 'p'));
    assert.equal(pickNeedsSnapshot(plain).tag, 'p');
    attachNeedsSnapshot(plain, { nonsense: true });
    assert.equal(pickNeedsSnapshot(plain).tag, 'p');
    // stored data is a copy
    const source = snap(1, 's');
    const holder = {};
    attachNeedsSnapshot(holder, source);
    source.clock = 999;
    assert.equal(holder.extra[NEEDS_KEY].clock, 1);
});

test('resolveNeedsState: walks back, falls back to the initial state, recomputes a swipe from the previous snapshot', () => {
    const opts = { actors: [A, B], startMinutes: 480 };
    const chat = [{ mes: 'greeting' }, { is_user: true, mes: 'u1' }, { mes: 'r1' }, { is_user: true, mes: 'u2' }, { mes: 'r2' }];
    const start = resolveNeedsState(chat, opts);
    assert.equal(start.clock, 480);
    assert.equal(start.actors[A].hunger, 85);
    // reply 1 classified from the state before it
    const r1 = applyTurn(resolveNeedsState(chat, { ...opts, before: 2 }), { actors: [A, B], elapsedMinutes: 60 }).state;
    attachNeedsSnapshot(chat[2], r1);
    // reply 2 from the state before it (r1's snapshot)
    const before2 = resolveNeedsState(chat, { ...opts, before: 4 });
    assert.equal(before2.clock, 540);
    const r2 = applyTurn(before2, { actors: [A, B], elapsedMinutes: 60 }).state;
    attachNeedsSnapshot(chat[4], r2);
    assert.equal(resolveNeedsState(chat, opts).clock, 600);
    // swipe of r2: recompute from the snapshot BEFORE it, not stacked on the old swipe
    const swiped = applyTurn(resolveNeedsState(chat, { ...opts, before: 4 }), { actors: [A, B], elapsedMinutes: 10 }).state;
    assert.equal(swiped.clock, 550);
    attachNeedsSnapshot(chat[4], swiped);
    assert.equal(resolveNeedsState(chat, opts).clock, 550);
    // deleting the last reply falls back to r1's snapshot; deleting everything to the initial state
    assert.equal(resolveNeedsState(chat.slice(0, 4), opts).clock, 540);
    assert.equal(resolveNeedsState(chat.slice(0, 2), opts).clock, 480);
    // new actors appear at the default value
    const wider = resolveNeedsState(chat, { ...opts, actors: [A, B, 'Cy'] });
    assert.equal(wider.actors.Cy.hunger, 85);
});

test('needsOverview lists enabled needs with level words', () => {
    const state = fresh(30);
    const rows = needsOverview(state, { actors: [A] });
    assert.equal(rows.length, 1);
    assert.ok(!rows[0].needs.some(n => n.id === 'thirst'));
    assert.deepEqual(rows[0].needs[0], { id: 'hunger', label: 'Hunger', level: 3, levelWord: 'strong', value: 30, template: DEFAULT_NEEDS[0].levels[3], shared: false });
});

const castOf = raw => resolveCast(raw, { user: A });
const sharedCast = () => castOf({ actors: [{ name: A, isUser: true }, { name: B }], shared: [{ needId: 'livelihood', actors: [A, B] }, { needId: 'hunger', actors: [A, B] }] });

test('resolveCast: the user always exists and carries the current name; junk is dropped', () => {
    const cast = resolveCast({
        actors: [{ name: 'Old Persona', isUser: true, needs: { hunger: { label: 'Blood', enabled: true, levels: ['a', 'b', 'c', 'd', 'e'] }, bogus: { enabled: false }, energy: { levels: ['too few'] } } }, { name: 'Bo' }, { name: 'bo' }, { name: '__proto__' }, 'x'],
        shared: [{ needId: 'livelihood', actors: ['Old Persona', 'Bo'] }, { needId: 'livelihood', actors: ['Bo', 'Zed'] }, { needId: 'nope', actors: ['Bo', 'Old Persona'] }],
        start: { clock: '19:30', values: { Bo: { hunger: 20, nope: 5 }, 'Old Persona': { energy: 300 } } }, flags: ['  check this ', '', 3],
    }, { user: A });
    assert.deepEqual(cast.actors.map(a => a.name), [A, B]);
    assert.equal(cast.actors[0].isUser, true);
    assert.deepEqual(cast.actors[0].needs.hunger, { enabled: true, label: 'Blood', levels: ['a', 'b', 'c', 'd', 'e'] });
    assert.deepEqual(cast.actors[0].needs.energy, {});
    assert.deepEqual(cast.shared, [{ needId: 'livelihood', actors: [A, B] }]);
    assert.deepEqual(cast.start, { clock: '19:30', values: { Bo: { hunger: 20 }, Ann: { energy: 100 } } });
    assert.deepEqual(cast.flags, ['check this']);
    assert.equal(resolveCast(null), null);
    assert.deepEqual(castNames(resolveCast({ actors: [{ name: 'Bo' }] }, { user: A })), [A, B]);
    assert.deepEqual(castNames(cast, 'user'), [A]);
    assert.deepEqual(castNames(cast, 'char'), [B]);
});

test('cast: disabled needs never drain or show; labels and level texts are per actor', () => {
    const cast = castOf({ actors: [{ name: A, isUser: true }, { name: B, needs: { hunger: { label: 'Blood', levels: ['f', 'g', 'h', '{name} craves blood.', '{name} is ravenous.'] }, energy: { enabled: false }, hygiene: { enabled: false } } }] });
    const state = initialState({ actors: [A, B], cast, value: 100 });
    const { state: next } = applyTurn(state, { actors: [A, B], elapsedMinutes: 600, cast });
    assert.equal(next.actors[B].energy, 100);
    assert.ok(next.actors[A].energy < 60);
    near(next.actors[B].hunger, 100 - 45);
    next.actors[B].hunger = 25;
    next.actors[B].energy = 5;
    next.actors[A].hunger = 25;
    const line = describeNeeds(next, { cast, threshold: 2, userName: A });
    assert.match(line, /Bo: Bo craves blood\./);
    assert.doesNotMatch(line, /Bo: .*(exhausted|collapse)/, 'a disabled need never shows');
    assert.match(line, /Ann: Ann is very hungry/);
    assert.equal(actorDefinitions(B, null, cast).find(d => d.id === 'hunger').label, 'Blood');
    const rows = needsOverview(next, { cast, actors: [B] })[0].needs;
    assert.ok(!rows.some(row => row.id === 'energy'));
    assert.equal(rows.find(row => row.id === 'hunger').label, 'Blood');
});

test('shared needs: one value, drained once, effects from any member apply to it', () => {
    const cast = sharedCast();
    const state = initialState({ actors: [A, B], cast, value: 90 });
    const { state: next } = applyTurn(state, { actors: [A, B], elapsedMinutes: 600, cast });
    near(next.actors[A].livelihood, 90 - 7);
    assert.equal(next.actors[A].livelihood, next.actors[B].livelihood, 'both read the same pool');
    near(next.actors[A].hunger, 90 - 45);
    near(next.actors[A].energy, 90 - 50, 1e-9);
    // Bo works 2h: the shared money rises once; Ann eats a meal: shared hunger rises once
    const worked = applyTurn(next, { actors: [A, B], elapsedMinutes: 0, cast, actions: [{ who: B, do: 'work', hours: 2 }, { who: A, do: 'eat', size: 'meal' }] });
    near(worked.state.actors[A].livelihood, 90 - 7 - 0.7 * 2 + 8);
    near(worked.state.actors[B].livelihood, worked.state.actors[A].livelihood);
    assert.equal(worked.state.actors[B].hunger, worked.state.actors[A].hunger);
    near(worked.state.actors[A].hunger, 45 - 4.5 * 2 + 45);
    // energy is NOT shared: only Bo paid the extra work cost
    assert.ok(worked.state.actors[B].energy < worked.state.actors[A].energy);
    // sleep halves a shared drain only while every member sleeps
    const oneSleeps = applyTurn(initialState({ actors: [A, B], cast, value: 100 }), { actors: [A, B], cast, elapsedMinutes: 480, actions: [{ who: A, do: 'sleep', hours: 8 }] }).state;
    near(oneSleeps.actors[A].hunger, 100 - 4.5 * 8);
    const bothSleep = applyTurn(initialState({ actors: [A, B], cast, value: 100 }), { actors: [A, B], cast, elapsedMinutes: 480, actions: [{ who: A, do: 'sleep', hours: 8 }, { who: B, do: 'sleep', hours: 8 }] }).state;
    near(bothSleep.actors[A].hunger, 100 - 4.5 * 8 * 0.5);
    // a gift to either member counts against ONE daily cap
    let money = initialState({ actors: [A, B], cast, value: 10 });
    for (let i = 0; i < 3; i++) money = applyTurn(money, { actors: [A, B], cast, definitions: [{ id: 'livelihood', ratePerHour: 0 }], actions: [{ who: i % 2 ? A : B, do: 'gift' }] }).state;
    assert.equal(money.actors[A].livelihood, 25);
});

test('shared needs render once; a shared need tracked for one member only still works', () => {
    const cast = sharedCast();
    const state = initialState({ actors: [A, B], cast, value: 100 });
    state.actors[A].livelihood = state.actors[B].livelihood = 30;
    const line = describeNeeds(state, { cast, userName: A, threshold: 3 });
    assert.equal(line.split('money').length - 1, 1);
    assert.match(line, /^Needs — Bo?|^Needs — Ann/);
    const solo = applyTurn(initialState({ actors: [A], cast, value: 100 }), { actors: [A], cast, elapsedMinutes: 60 }).state;
    near(solo.actors[A].livelihood, 100 - 0.7);
    assert.ok(needsOverview(state, { cast, actors: [B] })[0].needs.find(n => n.id === 'livelihood').shared);
});

test('cast start: clock and starting levels; shared starting values agree', () => {
    const cast = castOf({ actors: [{ name: A, isUser: true }, { name: B }], shared: [{ needId: 'hunger', actors: [A, B] }], start: { clock: '19:30', values: { Bo: { energy: 20 }, Ann: { hunger: 30 } } } });
    const state = initialState({ actors: [A, B], cast, startMinutes: 480 });
    assert.equal(state.clock, 19 * 60 + 30);
    assert.equal(state.actors[B].energy, 20);
    assert.equal(state.actors[A].hunger, 30);
    assert.equal(state.actors[B].hunger, 30);
    assert.equal(resolveNeedsState([], { actors: [A, B], cast }).clock, 19 * 60 + 30);
});

test('manual adjustments live apart from the classifier snapshot and are re-applied over it, in order', () => {
    const opts = { actors: [A, B], startMinutes: 480 };
    const chat = [{ is_user: true, mes: 'u' }, { mes: 'r', swipe_id: 0, swipe_info: [{ extra: {} }] }];
    // a manual action while the classifier has not stored anything yet: builds on the prior state
    appendManual(chat[1], { actions: [{ who: A, do: 'sleep', hours: 8 }], minutes: 480, at: 1 });
    assert.equal(chat[1].extra[MANUAL_KEY].length, 1);
    assert.equal(chat[1].swipe_info[0].extra[MANUAL_KEY].length, 1);
    assert.equal(resolveNeedsState(chat, opts).clock, 480 + 480);
    // the classifier result then lands: manual adjustments still count, on top of it
    const classified = applyTurn(resolveNeedsState(chat, { ...opts, before: 1 }), { actors: [A, B], elapsedMinutes: 30 }).state;
    attachNeedsSnapshot(chat[1], classified);
    const effective = resolveNeedsState(chat, opts);
    assert.equal(effective.clock, 480 + 30 + 480);
    assert.equal(effective.actors[A].energy, 100);
    assert.equal(pickNeedsSnapshot(chat[1]).clock, 510, 'the stored classifier snapshot itself is untouched');
    // order matters and is preserved
    appendManual(chat[1], { actions: [{ who: A, do: 'exert', level: 'hard' }], minutes: 0, at: 2 });
    assert.equal(resolveNeedsState(chat, opts).actors[A].energy, 80);
    assert.equal(pickManualList(chat[1]).length, 2);
    // a new swipe has no manual adjustments and never borrows the old swipe's
    chat[1].swipe_id = 1; chat[1].swipe_info.push({ extra: {} });
    assert.deepEqual(pickManualList(chat[1]), []);
    assert.equal(resolveNeedsState(chat, opts).clock, 480);
    chat[1].swipe_id = 0;
    assert.equal(pickManualList(chat[1]).length, 2);
    // direct use
    assert.equal(applyManuals(classified, [{ actions: [], minutes: 60 }], { actors: [A, B] }).clock, 570);
    assert.equal(pickManualList({ extra: { [MANUAL_KEY]: [{ nope: 1 }, { actions: [], minutes: 5 }] } }).length, 1);
});

test('hud: a pure model of the user needs only, bars by level, escaped markup, quick actions', () => {
    const cast = castOf({ actors: [{ name: A, isUser: true, needs: { thirst: { enabled: true }, energy: { enabled: false } } }, { name: B }], shared: [{ needId: 'livelihood', actors: [A, B] }] });
    const state = initialState({ actors: [A, B], cast, value: 100 });
    state.clock = 1440 + 23 * 60 + 40;
    state.actors[A].hunger = 45;
    state.actors[B].hunger = 5;
    const model = hudModel(state, { userName: A, cast });
    assert.equal(model.clock, 'Day 2 · 23:40 night');
    assert.deepEqual(model.bars.map(bar => bar.id), ['hunger', 'hygiene', 'arousal', 'thirst', 'livelihood']);
    const hunger = model.bars[0];
    assert.deepEqual([hunger.level, hunger.word, hunger.bar], [2, 'noticeable', '▰▰▰▱▱']);
    assert.match(hunger.text, /Ann is getting hungry/);
    assert.equal(model.bars.find(bar => bar.id === 'livelihood').shared, true);
    assert.equal(JSON.stringify(model).includes('starving'), false, 'character needs never appear');
    assert.deepEqual([0, 1, 2, 3, 4].map(hudBar), ['▰▰▰▰▰', '▰▰▰▰▱', '▰▰▰▱▱', '▰▰▱▱▱', '▰▱▱▱▱']);
    const html = hudHtml(model);
    assert.match(html, /class="smarttavern_hud_toggle" aria-expanded="false"/);
    assert.match(html, /aria-label="Hunger: noticeable\. Ann is getting hungry/);
    assert.match(html, /smarttavern_hud_level_2/);
    assert.match(html, /<div class="smarttavern_hud_actions" hidden>/);
    for (const action of HUD_ACTIONS) assert.ok(html.includes(`data-act="${action.id}"`));
    assert.match(hudHtml(model, { open: true }), /aria-expanded="true"/);
    assert.doesNotMatch(hudHtml(model, { open: true }), /hidden>/);
    const evil = hudModel(initialState({ actors: ['<b>'] }), { userName: '<b>' });
    assert.ok(!hudHtml(evil).includes('<b>'));
    assert.equal(hudModel(state, { userName: 'Nobody' }), null);
    assert.equal(hudHtml(null), '');
    assert.match(hudModel(state, { userName: A, secondPerson: true }).bars[0].text, /^You are getting hungry/);
});
