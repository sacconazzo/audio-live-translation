import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IDLE_SPLIT_MS, MAX_SEGMENT_CHARS, Transcript } from '../public/transcript.js';

function make() {
  const clock = { t: 1_000_000 };
  const changes = [];
  const tr = new Transcript({ now: () => clock.t, onChange: (seg, removed) => changes.push({ seg, removed: Boolean(removed) }) });
  return { tr, clock, changes };
}

describe('Transcript', () => {
  it('accumulates input, output and interim text; input clears interim', () => {
    const { tr } = make();
    tr.add('others', 1, 'input', 'Hello', { lang: 'en' });
    tr.add('others', 1, 'input', ' world');
    tr.add('others', 1, 'interim', 'next');
    tr.add('others', 1, 'output', 'Ciao', { lang: 'it' });
    tr.add('others', 1, 'output', ' mondo');
    assert.equal(tr.segments.length, 1);
    const [seg] = tr.segments;
    assert.equal(seg.original, 'Hello world');
    assert.equal(seg.translation, 'Ciao mondo');
    assert.equal(seg.interim, 'next');
    assert.equal(seg.srcLang, 'en');
    assert.equal(seg.dstLang, 'it');
    assert.equal(seg.final, false);
    tr.add('others', 1, 'input', ' next');
    assert.equal(seg.interim, '');
    assert.equal(seg.original, 'Hello world next');
  });

  it('ignores empty text', () => {
    const { tr, changes } = make();
    assert.equal(tr.add('others', 1, 'input', ''), null);
    assert.equal(tr.segments.length, 0);
    assert.equal(changes.length, 0);
  });

  it('end() finalizes the open segment and the next text opens a new one', () => {
    const { tr } = make();
    tr.add('others', 1, 'input', 'one');
    tr.end('others', 1);
    assert.equal(tr.segments[0].final, true);
    assert.equal(tr.open.size, 0);
    tr.add('others', 1, 'input', 'two');
    assert.equal(tr.segments.length, 2);
    assert.equal(tr.segments[1].original, 'two');
    tr.end('others', 99); // unknown key: no-op
  });

  it('splits after IDLE_SPLIT_MS of silence using the injected clock', () => {
    const { tr, clock } = make();
    tr.add('others', 1, 'input', 'a');
    clock.t += IDLE_SPLIT_MS; // exactly the limit: still same segment
    tr.add('others', 1, 'input', 'b');
    assert.equal(tr.segments.length, 1);
    clock.t += IDLE_SPLIT_MS + 1;
    tr.add('others', 1, 'input', 'c');
    assert.equal(tr.segments.length, 2);
    assert.equal(tr.segments[0].final, true);
    assert.equal(tr.segments[0].original, 'ab');
    assert.equal(tr.segments[1].original, 'c');
  });

  it('sweep() closes only idle segments', () => {
    const { tr, clock } = make();
    tr.add('others', 1, 'input', 'old');
    clock.t += IDLE_SPLIT_MS + 1;
    tr.add('me', 1, 'input', 'fresh');
    tr.sweep();
    assert.equal(tr.segments[0].final, true);
    assert.equal(tr.segments[1].final, false);
    assert.deepEqual([...tr.open.keys()], ['me:1']);
  });

  it('removes empty segments on finalize and reports removed=true', () => {
    const { tr, changes } = make();
    const seg = tr.add('others', 1, 'interim', 'only interim');
    tr.end('others', 1);
    assert.equal(tr.segments.length, 0);
    const last = changes.at(-1);
    assert.equal(last.seg, seg);
    assert.equal(last.removed, true);
    // whitespace-only is also empty
    tr.add('others', 1, 'input', '   ');
    tr.end('others', 1);
    assert.equal(tr.segments.length, 0);
    assert.equal(changes.at(-1).removed, true);
  });

  it('does not report removal for a normal finalize', () => {
    const { tr, changes } = make();
    tr.add('others', 1, 'input', 'x');
    tr.end('others', 1);
    assert.equal(changes.at(-1).removed, false);
    assert.equal(changes.at(-1).seg.final, true);
  });

  it('splits long translations only at a sentence end', () => {
    const { tr } = make();
    const long = 'a'.repeat(MAX_SEGMENT_CHARS + 10);
    tr.add('others', 1, 'output', long);
    assert.equal(tr.segments[0].final, false, 'no sentence end yet');
    tr.add('others', 1, 'output', ' still going');
    assert.equal(tr.segments[0].final, false);
    tr.add('others', 1, 'output', ' end.');
    assert.equal(tr.segments[0].final, true);
    tr.add('others', 1, 'output', 'next');
    assert.equal(tr.segments.length, 2);
  });

  it('does not split short sentences, nor on input text', () => {
    const { tr } = make();
    tr.add('others', 1, 'output', 'Short sentence.');
    assert.equal(tr.segments[0].final, false);
    tr.add('others', 1, 'input', 'b'.repeat(MAX_SEGMENT_CHARS + 5) + '.');
    assert.equal(tr.segments[0].final, false);
  });

  it('splits at a closing quote after the sentence end', () => {
    const { tr } = make();
    tr.add('others', 1, 'output', 'a'.repeat(MAX_SEGMENT_CHARS) + '."');
    assert.equal(tr.segments[0].final, true);
  });

  it('keeps separate segments per speaker and per connection', () => {
    const { tr } = make();
    tr.add('others', 1, 'input', 'a');
    tr.add('me', 1, 'input', 'b');
    tr.add('others', 2, 'input', 'c');
    tr.add('others', 1, 'input', 'd');
    assert.equal(tr.segments.length, 3);
    assert.deepEqual(tr.segments.map((s) => s.original), ['ad', 'b', 'c']);
    assert.deepEqual(tr.segments.map((s) => s.speaker), ['others', 'me', 'others']);
    assert.equal(new Set(tr.segments.map((s) => s.id)).size, 3);
    tr.end('others', 1);
    assert.equal(tr.segments[2].final, false);
  });

  it('toJSON drops empty segments and open state', () => {
    const { tr } = make();
    tr.add('others', 1, 'input', 'kept');
    tr.add('others', 1, 'interim', 'pending');
    tr.add('me', 1, 'interim', 'only interim'); // empty: no original/translation
    const json = tr.toJSON();
    assert.equal(json.length, 1);
    assert.equal(json[0].original, 'kept');
    assert.equal(json[0].interim, '');
    assert.equal(json[0].final, true);
    assert.equal(tr.segments[0].final, false, 'live segment untouched');
    assert.equal(tr.segments[0].interim, 'pending');
  });

  it('load() keeps only valid entries and resets open segments', () => {
    const { tr } = make();
    tr.add('others', 1, 'input', 'x');
    const good = { id: 'a', speaker: 'me', original: 'o', translation: 't' };
    tr.load([good, null, 5, { id: 1, original: '', translation: '' }, { id: 'b', original: 'o' }, { id: 'c', translation: 't' }]);
    assert.deepEqual(tr.segments, [good]);
    assert.equal(tr.open.size, 0);
    tr.load('nope');
    assert.deepEqual(tr.segments, [good]);
  });

  it('clear() empties everything', () => {
    const { tr } = make();
    tr.add('others', 1, 'input', 'x');
    tr.clear();
    assert.equal(tr.segments.length, 0);
    assert.equal(tr.open.size, 0);
  });

  it('toMarkdown includes the translation and the quoted original', () => {
    const { tr } = make();
    tr.add('others', 1, 'input', 'Hello there', { lang: 'en' });
    tr.add('others', 1, 'output', 'Ciao a te', { lang: 'it' });
    tr.add('me', 2, 'input', 'Solo originale');
    const md = tr.toMarkdown({ others: 'Altri' }, new Date(2026, 0, 2, 10, 30));
    assert.match(md, /^# Trascrizione del /);
    assert.match(md, /\*\*[^*]*· Altri\*\* \(en → it\)/);
    assert.match(md, /^Ciao a te$/m);
    assert.match(md, /^> Hello there$/m);
    assert.match(md, /· me\*\*/, 'falls back to the speaker key');
    assert.match(md, /^Solo originale$/m);
    assert.doesNotMatch(md, /> Solo originale/, 'no quote when there is no translation');
  });
});
