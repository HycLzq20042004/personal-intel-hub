import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { markdownBrief } from '../src/brief.mjs';

test('recommended settings apply to selected fields and sources only, with atomic validation', t => {
  const s = new Store(':memory:');
  t.after(() => s.close());
  const src = s.sources().find(x => x.name === 'HKPC Careers');
  s.saveSource({ ...src, interval: 60, notify: false }, src.id);
  const before = s.source(src.id);
  assert.ok(s.recommendedDiff().find(x => x.id === src.id).different);
  assert.throws(() => s.applyRecommended({ sourceIds: [src.id, 'missing'], interval: true }));
  assert.deepEqual(s.source(src.id), before);
  assert.equal(s.applyRecommended({ sourceIds: [src.id], interval: true }).updated, 1);
  assert.equal(s.source(src.id).interval, 180);
  assert.equal(s.source(src.id).notify, false);
  assert.equal(s.applyRecommended({ sourceIds: [src.id], notify: true }).updated, 1);
  assert.equal(s.recommendedDiff().find(x => x.id === src.id).different, false);
});

test('multi-word search and Markdown use the same filter and do not stop at the UI page limit', t => {
  const s = new Store(':memory:');
  t.after(() => s.close());
  const src = s.sources().find(x => x.enabled);
  for (let i = 0; i < 102; i++) s.manual({ sourceId: src.id, title: 'HKU ' + i,
    url: 'https://example.org/' + i, content: i === 101 ? 'Elsewhere' : 'hardware' });
  const params = { q: 'hKU Hardware', sort: 'latest' };
  assert.equal(s.items(params).total, 101);
  const md = markdownBrief(s, params);
  assert.equal(md.match(/^## /gm).length, 101);
  assert.doesNotMatch(md, /^## HKU 101$/m);
  assert.match(md, /官方截止　未记录/);
  assert.throws(() => s.items({ sort: 'nope' }));
});
