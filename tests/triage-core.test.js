import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTriage, selectTriagedSteps, triagePassList, formatFindings, passTrigger } from '../src/triage-core.js';

const names = ['Truth', 'Craft', 'Polish'];

test('parseTriage: findings by pass (case-insensitive), paragraphs, think and fences stripped', () => {
    const raw = '<think>maybe <finding pass="Craft">x</finding></think>```xml\n<finding pass="truth" p="2">She  knows\nhis name too early.</finding>\n<finding pass=\'Polish\' p=0>"smirk" twice</finding>\n<finding pass="Nope">z</finding>\n```';
    const r = parseTriage(raw, names);
    assert.equal(r.ok, true);
    assert.equal(r.pass, false);
    assert.deepEqual(r.findings, { Truth: [{ p: 2, text: 'She knows his name too early.' }], Polish: [{ p: 0, text: '"smirk" twice' }] });
    assert.deepEqual(r.unknown, ['Nope']);
});

test('parseTriage: PASS forms, unclosed tags, and unusable answers fail open', () => {
    assert.deepEqual([parseTriage('<audit>PASS</audit>', names).ok, parseTriage('<audit>PASS</audit>', names).pass], [true, true]);
    assert.equal(parseTriage('PASS.', names).pass, true);
    const unclosed = parseTriage('<finding pass="Craft" p="1">flat<finding pass="Polish">echo', names);
    assert.deepEqual(Object.keys(unclosed.findings), ['Craft', 'Polish']);
    assert.equal(parseTriage('The draft looks fine to me.', names).ok, false);
    assert.equal(parseTriage('<finding pass="Other">x</finding>', names).ok, false);
    assert.equal(parseTriage('', names).ok, false);
});

test('selectTriagedSteps: always runs, auto only when flagged, failure runs everything', () => {
    const steps = [{ name: 'Truth' }, { name: 'Craft', trigger: 'auto' }, { name: 'Polish', trigger: 'always' }];
    const flagged = { ok: true, findings: { Craft: [{ p: 1, text: 'x' }] } };
    assert.deepEqual(selectTriagedSteps(steps, flagged).map(s => s.name), ['Craft', 'Polish']);
    assert.deepEqual(selectTriagedSteps(steps, { ok: true, pass: true, findings: {} }).map(s => s.name), ['Polish']);
    assert.deepEqual(selectTriagedSteps(steps, { ok: false }).map(s => s.name), ['Truth', 'Craft', 'Polish']);
    assert.deepEqual(selectTriagedSteps(steps, null).length, 3);
});

test('pass list, findings format and trigger fallback', () => {
    assert.equal(triagePassList([{ name: 'Truth', focus: ' logic ' }, { name: '' }]), '- Truth: logic\n- Unnamed pass');
    assert.equal(formatFindings([{ p: 3, text: 'a' }, { p: 0, text: 'b' }]), '- (p3) a\n- b');
    assert.equal(passTrigger({ trigger: 'bogus' }), 'auto');
    assert.equal(passTrigger({ trigger: 'always' }), 'always');
});
