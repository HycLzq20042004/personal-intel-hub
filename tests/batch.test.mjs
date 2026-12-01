import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { startServer } from '../server.mjs';

function populate(s, count) {
  const source = s.saveSource({ name: 'Fixture', url: 'https://example.org/', kind: 'manual', category: '科研技术', notify: true });
  const entries = Array.from({ length: count }, (_, i) => ({
    title: `期刊 ${i}`, content: i % 2 ? '软件' : '硬件', url: `https://example.org/${i}`, mode: 'manual',
  }));
  s.ingest(source, entries);
}

test('filter batch covers all pages with list semantics, snapshots unread targets before notice updates', t => {
  const s = new Store(':memory:', { seed: false });
  t.after(() => s.close());
  populate(s, 210);
  const filter = { q: '硬件', category: '科研技术', filter: 'unread' };
  assert.equal(s.items(filter).total, 105);
  const result = s.batchItems({ action: 'mark_read', filter });
  assert.deepEqual(result, { matched: 105, updated: 105, notificationsUpdated: 105, counts: { unread: 105, notifications: 105 } });
  assert.equal(s.batchItems({ action: 'mark_read', filter }).matched, 0);
  assert.equal(s.items({ ...filter, q: '软件' }).total, 105);
});

test('explicit selection deduplicates IDs, preserves favorites on ignore, and rolls back notification failures', t => {
  const s = new Store(':memory:', { seed: false });
  t.after(() => s.close());
  populate(s, 3);
  const id = s.items().items[0].id;
  const ids = [id, id];
  assert.equal(s.batchItems({ action: 'favorite', ids }).updated, 1);
  assert.equal(s.batchItems({ action: 'favorite', ids }).updated, 0);
  assert.equal(s.counts().notifications, 3);
  s.db.exec("CREATE TRIGGER fail_sync BEFORE UPDATE ON notifications BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
  assert.throws(() => s.batchItems({ action: 'ignore', ids }), /fixture rollback/);
  assert.equal(s.item(id).ignored, false);
  s.db.exec('DROP TRIGGER fail_sync');
  assert.deepEqual(s.batchItems({ action: 'ignore', ids }), { matched: 1, updated: 1, notificationsUpdated: 1,
    counts: { unread: 2, notifications: 2 } });
  assert.equal(s.item(id).favorite, true);
  assert.equal(s.batchItems({ action: 'unfavorite', filter: { filter: 'ignored' } }).updated, 1);
});

test('batch API authenticates and rejects ambiguous/invalid targets without broadening scope', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pic-batch-'));
  let app;
  try {
    app = await startServer({ port: 0, dataDir: dir, seed: false, schedule: false });
    populate(app.store, 3);
    const base = `http://127.0.0.1:${app.port}/api`;
    const { token } = await (await fetch(base + '/bootstrap')).json();
    const post = (body, auth = token) => fetch(base + '/items/batch', {
      method: 'POST', headers: { 'X-Local-Token': auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await post({ action: 'ignore', filter: {} }, '')).status, 403);
    for (const target of [{}, { ids: [] }, { ids: ['invalid'] }, { filter: null }, { filter: { category: 'unknown' } },
      { ids: [], filter: {} }, { filter: { term: 'misspelt' } }, { filter: { filter: 'bad' } }]) {
      assert.equal((await post({ action: 'ignore', ...target })).status, 400);
    }
    assert.equal(app.store.items().total, 3);
    assert.equal((await (await post({ action: 'favorite', filter: {} })).json()).updated, 3);
  } finally {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
