import test from 'node:test';
import assert from 'node:assert/strict';
import { styleDirective, refinementStyleNote, lengthRange, inflatesDraft, wordCount } from '../src/style-core.js';

const names = { char: 'Alice', user: 'Bob' };

test('styleDirective is empty when both options are off or unknown', () => {
    assert.equal(styleDirective({}, names), '');
    assert.equal(styleDirective({ replyPerspective: 'off', replyLength: 'off' }, names), '');
    assert.equal(styleDirective({ replyPerspective: 'fourth', replyLength: 'huge' }, names), '');
    assert.equal(styleDirective(null), '');
});

test('perspective wording for every option', () => {
    assert.match(styleDirective({ replyPerspective: 'first' }, names), /first person: Alice narrates as "I"/);
    assert.match(styleDirective({ replyPerspective: 'second' }, names), /second person: the narration addresses Bob as "you"/);
    const third = styleDirective({ replyPerspective: 'third' }, names);
    assert.match(third, /third person: narrate Alice by name or with he\/she\/they, and Bob by name/);
    assert.doesNotMatch(third, /words/);
});

test('missing names fall back to the macros', () => {
    assert.match(styleDirective({ replyPerspective: 'first' }), /\{\{char\}\} narrates as "I"/);
    assert.match(styleDirective({ replyPerspective: 'second' }), /addresses \{\{user\}\}/);
});

test('length presets and custom range', () => {
    assert.deepEqual(lengthRange({ replyLength: 'short' }), { min: 80, max: 150 });
    assert.deepEqual(lengthRange({ replyLength: 'medium' }), { min: 150, max: 300 });
    assert.deepEqual(lengthRange({ replyLength: 'long' }), { min: 300, max: 600 });
    assert.deepEqual(lengthRange({ replyLength: 'custom', replyLengthWords: 250 }), { min: 200, max: 300 });
    assert.deepEqual(lengthRange({ replyLength: 'custom', replyLengthWords: 5 }), { min: 24, max: 36 });
    assert.deepEqual(lengthRange({ replyLength: 'custom', replyLengthWords: 99999 }), { min: 1600, max: 2400 });
    assert.deepEqual(lengthRange({ replyLength: 'custom', replyLengthWords: 'x' }), { min: 200, max: 300 });
    assert.equal(lengthRange({ replyLength: 'off' }), null);
    assert.equal(styleDirective({ replyLength: 'medium' }, names), 'Keep the reply about 150-300 words; end at a natural beat rather than padding.');
    assert.match(styleDirective({ replyLength: 'custom', replyLengthWords: 100 }, names), /about 80-120 words/);
});

test('perspective and length combine into two sentences, perspective first', () => {
    const text = styleDirective({ replyPerspective: 'third', replyLength: 'long' }, names);
    assert.ok(text.indexOf('third person') < text.indexOf('300-600'));
    assert.equal(text.split(/(?<=\.)\s/).length, 2);
});

test('refinement note adds the no-lengthening rule only when a length is set', () => {
    assert.equal(refinementStyleNote({}, names), '');
    assert.doesNotMatch(refinementStyleNote({ replyPerspective: 'first' }, names), /lengthen/);
    assert.match(refinementStyleNote({ replyLength: 'short' }, names), /Do not lengthen the draft beyond the target length\.$/);
});

test('inflatesDraft rejects only growth past 1.5x the maximum', () => {
    const words = count => Array.from({ length: count }, () => 'w').join(' ');
    const settings = { replyLength: 'short' }; // max 150 -> limit 225
    assert.equal(inflatesDraft(words(100), words(300), settings), true);
    assert.equal(inflatesDraft(words(100), words(225), settings), false);
    assert.equal(inflatesDraft(words(400), words(300), settings), false, 'a shrinking pass is never rejected');
    assert.equal(inflatesDraft(words(100), words(300), { replyLength: 'off' }), false);
    assert.equal(wordCount('  a  b\nc '), 3);
});
