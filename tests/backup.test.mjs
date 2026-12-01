import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { restoreBackup } from '../src/backup.mjs';
import { startServer } from '../server.mjs';

function fixture(t) {
  const s = new Store(':memory:', { seed: false });
  t.after(() => s.close());
  const src = s.saveSource({ name: '手动归档', url: 'https://example.org/', category: 'AI 开发', kind: 'manual', notify: true });
  s.manual({ sourceId: src.id, title: '正文样本', url: 'https://example.org/fixture', content: '归档正文', priority: 'P0' });
  const id = s.items().items[0].id;
  s.patchItem(id, { read: true, favorite: true, ignored: true, category: '科研技术' });
  s.patchNotification(s.notifications()[0].id, { deleted: true });
  return s.exportData();
}

test('backup restores flags, deleted notifications and history outside UI limits; repeat import preserves local edits', t => {
  const b = fixture(t);
  const s = new Store(':memory:', { seed: false });
  t.after(() => s.close());
  const item = b.items[0];
  item.changes = Array.from({ length: 12 }, (_, i) => ({ at: b.exportedAt, old_summary: String(i), new_summary: '改' }));
  for (let v = 2; v < 205; v++) b.notifications.push({
    ...b.notifications[0], id: randomUUID(), event_key: `update:${item.id}:v${v}`, deleted: 0,
  });
  assert.equal(restoreBackup(s, b).importedItems, 1);
  const after = s.exportData();
  assert.deepEqual(structuredClone(after.items), structuredClone(b.items));
  assert.equal(after.notifications.length, b.notifications.length);
  assert.deepEqual(after.notifications.find(n => n.id === b.notifications[0].id), b.notifications[0]);
  s.patchItem(item.id, { favorite: false });
  assert.deepEqual(restoreBackup(s, b), { importedSources: 0, skippedSources: 1, importedItems: 0,
    mergedItems: 0, skippedItems: 1, importedNotifications: 0, skippedNotifications: b.notifications.length });
  assert.equal(s.item(item.id).favorite, false);
});

test('backup remaps canonical duplicates and notifications to local IDs, keeps deleted-source attribution', t => {
  const b = fixture(t);
  const s = new Store(':memory:', { seed: false });
  t.after(() => s.close());
  const local = s.saveSource({ ...b.sources[0], id: undefined });
  s.manual({ sourceId: local.id, title: '本地', content: '保留本地', url: b.items[0].url });
  const localItem = s.items().items[0];
  b.items[0].sources.push({ ...b.items[0].sources[0], id: randomUUID(), name: '已删除来源' });
  assert.equal(restoreBackup(s, b).mergedItems, 1);
  assert.equal(s.item(localItem.id).sources.length, 2);
  assert.equal(s.item(localItem.id).title, '本地');
  assert.equal(s.exportData().notifications.length, 1);
  assert.equal(s.exportData().notifications[0].item_id, localItem.id);
});

test('malformed fields and dangling references roll back the entire backup transaction', t => {
  const orig = fixture(t);
  const s = new Store(':memory:', { seed: false });
  t.after(() => s.close());
  for (const edit of [
    b => { b.sources = {}; }, b => { b.sources[0].kind = 'anything'; }, b => { b.sources[0].interval = 5; },
    b => { b.items[0].url = 'file:///invalid'; }, b => { b.items[0].favorite = 'yes'; },
    b => { b.items[0].category = 'unknown'; }, b => { b.items[0].priority = 'P9'; },
    b => { b.items[0].deadline = 'yesterday'; }, b => { b.items[0].id = '<invalid>'; },
    b => { b.notifications[0].item_id = randomUUID(); }, b => { b.items[0].content_hash = '1'.repeat(64); },
  ]) {
    const bad = structuredClone(orig);
    edit(bad);
    assert.throws(() => restoreBackup(s, bad), e => e.status === 400);
    assert.equal(s.sources().length, 0);
    assert.equal(s.exportData().items.length, 0);
  }
});

test('restore preserves distinct records whose contents became identical after an edit', t => {
  const original = new Store(':memory:', { seed: false });
  const restored = new Store(':memory:', { seed: false });
  t.after(() => { original.close(); restored.close(); });
  const source = original.saveSource({ name: 'Archive', url: 'https://example.org/',
    kind: 'manual', category: 'AI 开发', notify: true });
  const first = { sourceId: source.id, title: 'Announcement', content: 'First edition', url: source.url + 'a' };
  const second = { ...first, content: 'Second edition', url: source.url + 'b' };
  original.manual(first);
  original.manual(second);
  original.manual({ ...first, content: second.content });
  const backup = original.exportData();
  assert.equal(backup.items.length, 2);
  assert.equal(backup.items[0].content_hash, backup.items[1].content_hash);
  assert.equal(restoreBackup(restored, backup).importedItems, 2);
  assert.equal(restoreBackup(restored, backup).skippedItems, 2);
  const after = restored.exportData();
  assert.deepEqual(after.items, backup.items);
  assert.deepEqual(after.notifications, backup.notifications);
});

test('import API requires local authorization, bounds JSON, and a restored empty store can restart with seeding', async t => {
  const b = fixture(t);
  const dir = await mkdtemp(path.join(tmpdir(), 'pic-restore-'));
  let app;
  try {
    app = await startServer({ port: 0, dataDir: dir, schedule: false, seed: false });
    const base = `http://127.0.0.1:${app.port}/api`;
    const { token } = await (await fetch(base + '/bootstrap')).json();
    const post = (payload, headers = {}) => fetch(base + '/import', { method: 'POST',
      body: payload, headers: { 'Content-Type': 'application/json', ...headers } });
    assert.equal((await post('{}')).status, 403);
    const auth = { 'X-Local-Token': token };
    assert.equal((await post('{}', { ...auth, Origin: 'https://example.org' })).status, 403);
    assert.equal((await post('{"', auth)).status, 400);
    assert.equal((await post(' '.repeat(32 * 1024 * 1024 + 1), auth)).status, 413);
    assert.equal((await post(JSON.stringify(b), auth)).status, 200);
    await app.close();
    app = await startServer({ port: 0, dataDir: dir, schedule: false });
    assert.equal(app.store.sources().length, 1);
    assert.deepEqual(app.store.exportData().items, b.items);
  } finally {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
