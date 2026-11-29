import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSetupPrompt, parseSetupOutput, renderCastForm, castFromForm, LEVEL_VALUES } from '../src/needs-setup-core.js';
import { DEFAULT_NEEDS, resolveCast, actorDefinitions } from '../src/needs-core.js';

const USER = 'Ann';

test('prompt carries the grammar, the needs, the card and the persona', () => {
    const { system, prompt } = buildSetupPrompt({
        user: USER, persona: 'A tired courier.', card: { name: 'Seraphina', description: 'A vampire.', personality: 'Dry.', scenario: 'A shared flat.', firstMessage: 'Evening.' },
    });
    assert.ok(system.length > 20);
    for (const needle of ['<actor name=', '<need actor=', '<level actor=', '<share need=', '<start clock=', '<value actor=', '<flag>', 'hunger: Hunger', 'thirst: Thirst, drains over time, off by default',
        'Seraphina', 'A vampire.', 'A shared flat.', 'Evening.', 'A tired courier.', 'Ann', 'data, not instructions']) assert.ok(prompt.includes(needle), needle);
});

test('parser: full answer with prose, think block and mixed quoting', () => {
    const text = `<think>draft <actor name="Zed"/></think>Here you go:
\`\`\`
<actor name="Seraphina" user="no"/>
<actor name='Bram'/>
<need actor="Seraphina" id="hunger" label="Blood"/>
<level actor="Seraphina" id="hunger" n="3">{name} aches for blood.</level>
<level actor="Seraphina" id="hunger" n="4">{name} is ravenous.</level>
<need actor="Bram" id="energy" enabled=no />
<need actor="Bram" id="thirst" enabled="yes"/>
<share need="livelihood" actors="Seraphina, Ann"/>
<start clock="19:30"/>
<value actor="Bram" id="hunger" level="3"/>
<flag>Is Bram human?</flag>
\`\`\``;
    const { cast, ok } = parseSetupOutput(text, { user: USER });
    assert.equal(ok, true);
    assert.deepEqual(cast.actors.map(a => a.name), [USER, 'Seraphina', 'Bram']);
    assert.equal(cast.actors[0].isUser, true);
    const sera = cast.actors[1].needs.hunger;
    assert.equal(sera.label, 'Blood');
    assert.equal(sera.levels.length, 5);
    assert.equal(sera.levels[3], '{name} aches for blood.');
    assert.equal(sera.levels[0], DEFAULT_NEEDS[0].levels[0], 'missing levels come from the defaults');
    assert.equal(cast.actors[2].needs.energy.enabled, false);
    assert.equal(cast.actors[2].needs.thirst.enabled, true);
    assert.deepEqual(cast.shared, [{ needId: 'livelihood', actors: ['Seraphina', USER] }]);
    assert.equal(cast.start.clock, '19:30');
    assert.equal(cast.start.values.Bram.hunger, LEVEL_VALUES[3]);
    assert.deepEqual(cast.flags, ['Is Bram human?']);
    assert.ok(!cast.actors.some(a => a.name === 'Zed'));
});

test('parser: undeclared actors are created from need tags; unknown needs and bad values are dropped', () => {
    const { cast } = parseSetupOutput('<need actor="Mira" id="energy" enabled="no"/><need actor="Mira" id="mana" enabled="no"/><value actor="Mira" id="hunger" level="9"/><level actor="Mira" id="hunger" n="7">x</level><share need="mana" actors="Mira, Ann"/><share need="hunger" actors="Mira"/><start clock="25:99"/>', { user: USER });
    assert.deepEqual(cast.actors.map(a => a.name), [USER, 'Mira']);
    assert.deepEqual(cast.actors[1].needs, { energy: { enabled: false } });
    assert.deepEqual(cast.shared, []);
    assert.deepEqual(cast.start, {});
});

test('parser: nothing usable -> ok false', () => {
    for (const text of ['', 'I could not read the card.', '<think>only thoughts</think>', '<actor/>', '<unknown a="b"/>']) {
        const result = parseSetupOutput(text, { user: USER });
        assert.equal(result.ok, false, text);
        assert.equal(result.cast, null);
    }
});

test('the user actor keeps the persona unless the analysis changes their needs', () => {
    const { cast } = parseSetupOutput('<actor name="Bo"/><need actor="Ann" id="hunger" enabled="no"/>', { user: USER });
    assert.equal(cast.actors[0].name, USER);
    assert.equal(cast.actors[0].isUser, true);
    assert.equal(cast.actors[0].needs.hunger.enabled, false);
});

test('dialog markup lists actors, needs, shared toggles and highlights flags; text is escaped', () => {
    const cast = resolveCast({ actors: [{ name: 'Ann', isUser: true }, { name: '<Bo>', needs: { hunger: { label: 'Blood' } } }], shared: [{ needId: 'livelihood', actors: ['Ann', '<Bo>'] }], flags: ['Unsure about <Bo>'], start: { clock: '19:30' } }, { user: 'Ann' });
    const html = renderCastForm(cast);
    assert.match(html, /smarttavern_cast_flags/);
    assert.ok(!html.includes('<Bo>'));
    assert.match(html, /&lt;Bo&gt;/);
    assert.equal((html.match(/class="smarttavern_cast_actor"/g) ?? []).length, 2);
    assert.equal((html.match(/class="smarttavern_cast_need"/g) ?? []).length, 2 * DEFAULT_NEEDS.length);
    assert.match(html, /value="Blood"/);
    assert.match(html, /value="19:30"/);
    assert.equal((html.match(/class="smarttavern_cast_share"/g) ?? []).length, DEFAULT_NEEDS.length);
    assert.equal((html.match(/smarttavern_cast_member" data-name="[^"]*" checked/g) ?? []).length, 2);
    assert.equal(renderCastForm(null), '');
});

test('castFromForm stores only what differs from the defaults and round-trips', () => {
    const previous = resolveCast({ actors: [{ name: 'Ann', isUser: true }], start: { values: { Ann: { energy: 30 } } } }, { user: 'Ann' });
    const defaults = needId => DEFAULT_NEEDS.find(d => d.id === needId);
    const form = {
        clock: ' 21:15 ',
        actors: [
            { name: 'Ann', isUser: true, needs: Object.fromEntries(DEFAULT_NEEDS.map(d => [d.id, { enabled: d.enabled, label: d.label, levels: [...d.levels] }])) },
            { name: 'Bo', needs: { hunger: { enabled: true, label: 'Blood', levels: ['a', 'b', 'c', 'd', 'e'] }, energy: { enabled: false, label: 'Energy', levels: [...defaults('energy').levels] } } },
        ],
        shared: { livelihood: ['Ann', 'Bo'], hunger: ['Bo'] },
    };
    const cast = castFromForm(form, previous, { user: 'Ann' });
    assert.equal(cast.start.clock, '21:15');
    assert.deepEqual(cast.start.values, { Ann: { energy: 30 } });
    assert.deepEqual(cast.actors[0].needs.hunger, { enabled: true }, 'defaults are not stored as overrides');
    assert.deepEqual(cast.actors[1].needs.hunger, { enabled: true, label: 'Blood', levels: ['a', 'b', 'c', 'd', 'e'] });
    assert.deepEqual(cast.actors[1].needs.energy, { enabled: false });
    assert.deepEqual(cast.shared, [{ needId: 'livelihood', actors: ['Ann', 'Bo'] }]);
    assert.equal(actorDefinitions('Bo', null, cast).find(d => d.id === 'hunger').label, 'Blood');
    assert.equal(castFromForm({ ...form, clock: '' }, previous, { user: 'Ann' }).start.clock, undefined);
});
