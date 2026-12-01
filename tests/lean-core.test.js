import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    parseKeywords, keywordsMatch, scanText, selectReplyFields,
} from '../src/lean-core.js';

test('keywords: substrings are case-insensitive, /regex/flags entries are regexes, bad regexes are dropped', () => {
    assert.equal(parseKeywords('rain, /sto+rm/i\n  \n/a,b/\nfog,').length, 4);
    assert.equal(parseKeywords('/(/').length, 0);
    assert.equal(keywordsMatch('Rain', 'heavy rAIN'), true);
    assert.equal(keywordsMatch('/sto+rm/i', 'A STOOORM'), true);
    assert.equal(keywordsMatch('/^storm/', 'a storm'), false);
    assert.equal(keywordsMatch('/storm/gi', 'storm'), true);
    assert.equal(keywordsMatch('/storm/gi', 'storm'), true); // g/y ignored: no lastIndex state
    assert.equal(keywordsMatch('', 'anything'), false);
    assert.equal(keywordsMatch('/a,b/', 'a,b'), true);
});

test('scanText takes the last N non-system, non-injected messages', () => {
    const chat = [{ mes: 'one' }, { mes: 'sys', is_system: true }, { mes: 'two' }, { mes: 'tail', extra: { isSmartTavern: true } },
        { mes: '  ' }, { mes: 'three' }];
    assert.equal(scanText(chat, 2), 'two\nthree');
    assert.equal(scanText(chat, 99), 'one\ntwo\nthree');
    assert.equal(scanText(null, 2), '');
});

test('selectReplyFields: always / never / relevant with keywords and fail-open', () => {
    const fields = [{ name: 'A' }, { name: 'B', inject: 'never' }, { name: 'C', inject: 'relevant' },
        { name: 'D', inject: 'relevant', keywords: 'sea' }, { name: 'E', inject: 'relevant', keywords: '/^never$/' }];
    const names = options => selectReplyFields(fields, options).map(field => field.name);
    // Keyword-less relevant fields stay (fail open); keywords decide the others.
    assert.deepEqual(names({ recentText: 'x' }), ['A', 'C']);
    assert.deepEqual(names({ recentText: 'the SEA' }), ['A', 'C', 'D']);
    assert.deepEqual(selectReplyFields([{ name: 'Legacy' }]).map(field => field.name), ['Legacy']);
});
