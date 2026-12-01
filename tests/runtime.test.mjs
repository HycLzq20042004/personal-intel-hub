import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { IntelligenceService } from '../src/service.mjs';
import { stopServer } from '../scripts/stop-server.mjs';
import { startServer } from '../server.mjs';
import { collect } from '../src/collectors.mjs';
import { checkRobots, clearRobotsCache } from '../src/robots.mjs';

async function temp(cleanup) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pic-runtime-'));
  cleanup.defer(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('connection tests and manual checks share three slots and release them on completion', async t => {
  const store = new Store(':memory:', { seed: false });
  t.after(() => store.close());
  const sources = ['one', 'two', 'three', 'four'].map(name => store.saveSource({
    name, url: `https://github.com/fixture/${name}`, kind: 'github', category: 'AI 开发',
  }));
  const gate = Promise.withResolvers();
  let calls = 0;
  const service = new IntelligenceService(store, { fetcher: async () => {
    calls++;
    await gate.promise;
    return { status: 200, headers: {}, text: '[]' };
  } });
  const pending = [service.test(sources[0]), ...sources.slice(1, 3).map(s => service.check(s.id))];
  const fourth = service.check(sources[3].id);
  const rejected = assert.rejects(fourth, { status: 429 });
  gate.resolve();
  await Promise.all([...pending, rejected]);
  assert.equal(calls, 3);
  assert.equal(service.inFlightCount(), 0);
  await service.check(sources[3].id);
  assert.equal(calls, 4);
});

test('checking recovery prefers success, then failure history, then untested and logs once', async t => {
  await using cleanup = new AsyncDisposableStack();
  const file = path.join(await temp(cleanup), 'app.sqlite');
  let store = new Store(file);
  cleanup.defer(() => store.close());
  const ids = store.sources().slice(0, 3).map(s => s.id);
  for (const id of ids) store.db.prepare("UPDATE sources SET status='checking' WHERE id=?").run(id);
  store.db.prepare('UPDATE sources SET last_success=?,failures=1 WHERE id=?').run(new Date().toISOString(), ids[0]);
  store.log(ids[1], 'failed', '历史失败');
  store.close();
  store = new Store(file);
  assert.deepEqual(ids.map(id => store.source(id).status), ['ok','failed','untested']);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM checks WHERE detail LIKE '启动自愈%'").get().n, 3);
  store.close();
  store = new Store(file);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM checks').get().n, 4);
});

test('unversioned seed migrates only original settings and restart preserves user edits', async t => {
  await using cleanup = new AsyncDisposableStack();
  const file = path.join(await temp(cleanup), 'app.sqlite');
  let store = new Store(file);
  cleanup.defer(() => store.close());
  store.db.exec("DELETE FROM meta WHERE key='migration_version'; UPDATE sources SET interval=60,notify=0 WHERE name LIKE 'HK%';");
  const edited = store.sources().find(s => s.name === 'HKSTP Talent Pool');
  store.saveSource({ ...edited, interval: 120 }, edited.id);
  const renamed = store.sources().find(s => s.name === 'HKU TEC');
  store.saveSource({ ...renamed, name: '我的活动' }, renamed.id);
  store.close();
  store = new Store(file);
  assert.equal(store.db.prepare("SELECT value FROM meta WHERE key='migration_version'").get().value, '1');
  const legacy = store.sources().find(s => s.name === 'HKPC Careers');
  assert.equal(legacy.interval, 180);
  assert.equal(legacy.notify, true);
  assert.equal(store.source(edited.id).interval, 120);
  assert.equal(store.source(edited.id).notify, false);
  assert.equal(store.source(renamed.id).interval, 60);
  const first = store.sources();
  store.close();
  store = new Store(file);
  assert.deepEqual(store.sources(), first);
});

test('HKU TEC banner and card produce one activity with its documented deadline', async () => {
  const url = 'https://tec.hku.hk/';
  const text = await readFile(new URL('./fixtures/hku-tec.html', import.meta.url), 'utf8');
  const result = await collect({ kind: 'site', url }, {
    fetcher: async () => ({ status: 200, url, text, headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(result.items.length, 1);
  assert.match(result.items[0].content, /programme requirements/);
  assert.ok(result.items[0].deadline);
  assert.match(result.items[0].url, /\/event\/deeptech/);
});

test('robots 4xx HTML permits collection, 200 HTML refuses and explains manual options', async t => {
  let status = 404;
  let type = 'text/html';
  const server = http.createServer((req, res) => {
    res.writeHead(status, { 'content-type': type });
    res.end('<!doctype html><html>fallback</html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const fetcher = async url => {
    const r = await fetch(url);
    return { status: r.status, headers: Object.fromEntries(r.headers), text: await r.text() };
  };
  const url = `http://127.0.0.1:${server.address().port}/article`;
  for (status of [404, 403, 429]) {
    clearRobotsCache();
    await checkRobots(url, fetcher);
  }
  clearRobotsCache();
  status = 200;
  for (type of ['text/html','text/plain']) {
    await assert.rejects(checkRobots(url, fetcher), e => e.code === 'ROBOTS_HTML' && /200 HTML.*WAF.*浏览器.*手动/.test(e.message));
  }
});

test('shutdown drains an active check once and runs both WAL checkpoints', async t => {
  await using cleanup = new AsyncDisposableStack();
  const modes = [];
  const original = Store.prototype.checkpoint;
  t.mock.method(Store.prototype, 'checkpoint', function(mode) {
    const row = original.call(this, mode);
    assert.equal(row.busy, 0);
    modes.push(mode);
    return row;
  });
  let finish;
  const app = await startServer({ port: 0, dataDir: await temp(cleanup), schedule: false,
    fetcher: () => new Promise(resolve => { finish = resolve; }) });
  cleanup.defer(app.close);
  const source = app.store.sources().find(s => s.kind === 'github');
  const check = app.service.check(source.id);
  const closed = app.close();
  assert.equal(app.close(), closed);
  await assert.rejects(app.service.check(source.id), /关闭/);
  assert.equal(app.store.db.isOpen, true);
  finish({ status: 200, text: '[]', headers: {} });
  await check;
  await closed;
  assert.deepEqual(modes, ['PASSIVE', 'TRUNCATE']);
  assert.equal(app.store.db.isOpen, false);
});

test('shutdown API rejects missing/wrong token and cross-origin; local script drains and handles absent server', async () => {
  await using cleanup = new AsyncDisposableStack();
  const app = await startServer({ port: 0, dataDir: await temp(cleanup), schedule: false, seed: false });
  cleanup.defer(app.close);
  const base = `http://127.0.0.1:${app.port}/api`;
  const { token } = await (await fetch(base + '/bootstrap')).json();
  for (const headers of [{}, { 'X-Local-Token': 'wrong' }, { 'X-Local-Token': token, Origin: 'https://example.org' }]) {
    const response = await fetch(base + '/shutdown', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
    assert.equal(response.status, 403);
    assert.equal(app.store.db.isOpen, true);
  }
  assert.match(await stopServer(app.port), /接受停服/);
  await app.close();
  assert.equal(app.store.db.isOpen, false);
  assert.match(await stopServer(app.port), /未运行/);
});

test('stop script leaves unrelated HTTP service running', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await assert.rejects(stopServer(server.address().port), /停服标识/);
  assert.deepEqual(requests, ['GET /api/bootstrap']);
  await assert.rejects(stopServer(5189), /保留/);
});

test('grace deadline bounds a stuck fetch and late completion never writes to closed SQLite', async () => {
  await using cleanup = new AsyncDisposableStack();
  let finish;
  const app = await startServer({ port: 0, dataDir: await temp(cleanup), schedule: false, shutdownTimeout: 20,
    fetcher: () => new Promise(resolve => { finish = resolve; }) });
  cleanup.defer(app.close);
  const pending = app.service.check(app.store.sources().find(s => s.kind === 'github').id);
  await app.close();
  assert.equal(app.store.db.isOpen, false);
  finish({ status: 200, text: '[]', headers: {} });
  assert.equal((await pending).cancelled, true);
});

test('an occupied port cannot reset a running instance checking its source', async () => {
  await using cleanup = new AsyncDisposableStack();
  const dir = await temp(cleanup);
  let finish;
  const app = await startServer({ port: 0, dataDir: dir, schedule: false,
    fetcher: () => new Promise(resolve => { finish = resolve; }) });
  cleanup.defer(app.close);
  const src = app.store.sources().find(s => s.kind === 'github');
  const pending = app.service.check(src.id);
  try {
    await assert.rejects(startServer({ port: app.port, dataDir: dir, schedule: false }), { code: 'EADDRINUSE' });
    assert.equal(app.store.source(src.id).status, 'checking');
  } finally {
    finish({ status: 200, text: '[]', headers: {} });
    await pending;
  }
});
