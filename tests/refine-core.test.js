import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recentReplyOptions, passOptions } from '../src/refine-core.js';

test('recentReplyOptions: newest first, character messages only, capped, labels truncated', () => {
    const chat = [{ mes: 'first' }, { is_user: true, mes: 'hi' }, { is_system: true, mes: 'sys' }, { mes: '  ' }, { mes: 'x'.repeat(100) }, { mes: 'last one' }];
    const opts = recentReplyOptions(chat);
    assert.deepEqual(opts.map(o => o.id), [5, 4, 0]);
    assert.equal(opts[0].label, '#5 last one');
    assert.equal(opts[1].label, `#4 ${'x'.repeat(60)}…`);
    assert.equal(recentReplyOptions(Array.from({ length: 30 }, () => ({ mes: 'a' }))).length, 10);
    assert.deepEqual(recentReplyOptions(null), []);
});

test('passOptions: all-first, manual passes labelled', () => {
    const opts = passOptions(['A', 'B'], new Map([['B', 'manual']]));
    assert.deepEqual(opts, [{ value: null, label: 'All enabled passes' }, { value: 'A', label: 'A' }, { value: 'B', label: 'B (manual)' }]);
});
