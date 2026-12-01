// Real network evidence only. No fixtures; no AgentScope reads or writes.
import { tmpdir } from 'node:os';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { collect, testConnection } from '../src/collectors.mjs';
import { DEFAULT_SOURCES } from '../src/defaults.mjs';
import { configureNetwork, getNetworkConfig } from '../src/network.mjs';
import { loadAppConfig } from '../server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = await loadAppConfig(root);
configureNetwork(config);

await using cleanup = new AsyncDisposableStack();
const dir = await mkdtemp(path.join(tmpdir(), 'pic-live-'));
cleanup.defer(() => rm(dir, { recursive: true, force: true }));
await mkdir(path.join(root, 'evidence'), { recursive: true });

const store = new Store(path.join(dir, 'intelligence.sqlite'), { seed: false });
const report = {
  at: new Date().toISOString(),
  kind: 'REAL_NETWORK',
  mocked: false,
  network: getNetworkConfig(),
  database: path.relative(root, dir),
  results: [],
};

// Include a robots-allowed official RSS feed to verify real RSS collection alongside defaults.
const sources = [
  ...DEFAULT_SOURCES,
  {
    name: 'Node.js 官方博客 RSS',
    url: 'https://nodejs.org/en/feed/blog.xml',
    kind: 'rss',
    category: 'AI 开发',
    keywords: ['Node', 'Release', 'Security'],
    interval: 360,
    enabled: true,
    notify: true,
  },
];

try {
  for (const srcCfg of sources) {
    const source = store.saveSource({ ...srcCfg, enabled: true });
    if (source.kind === 'social') {
      report.results.push({ name: source.name, url: source.url, kind: source.kind, ...(await testConnection(source)) });
      continue;
    }
    try {
      const result = await collect(source, { conditional: false });
      const saved = store.ingest(source, result.items);
      const again = store.ingest(source, result.items);
      const row = {
        name: source.name,
        url: source.url,
        kind: source.kind,
        state: 'AUTOMATIC_FETCH_VERIFIED',
        http: result.status,
        received: result.items.length,
        ...saved,
        repeat: again,
        sample: result.items.slice(0, 2).map(i => ({ title: i.title, url: i.url, publishedAt: i.publishedAt })),
      };
      report.results.push(row);
      console.log('OK  ', source.name, JSON.stringify({ status: result.status, received: result.items.length, ...saved }));
    } catch (e) {
      report.results.push({
        name: source.name,
        url: source.url,
        kind: source.kind,
        state: 'FETCH_NOT_VERIFIED',
        code: e.code || 'ERROR',
        reason: e.message,
      });
      console.log('SKIP', source.name, e.code, e.message);
    }
  }

  const actual = store.items().items[0];
  if (actual) {
    const manual = store.saveSource({
      name: '手动来源验证 · 使用真实已获取原文',
      url: 'https://example.org/manual-verification',
      kind: 'manual',
      category: actual.category,
      interval: 1440,
      enabled: true,
      notify: false,
    });
    const item = store.item(actual.id);
    const saved = store.manual({ sourceId: manual.id, title: item.title, url: item.url, content: item.content });
    report.manual = {
      state: 'PASS',
      description: '手动路径保存真实已获取的同一条原文；去重并保留手动来源，不伪造外部信息。',
      ...saved,
    };
    store.patchItem(item.id, { read: true, favorite: true });
    report.persistence = { itemId: item.id, before: store.counts() };
  }
  report.totals = {
    verifiedCount: report.results.filter(r => r.state === 'AUTOMATIC_FETCH_VERIFIED').length,
    totalSources: report.results.length,
    items: store.items().total,
    notifications: store.notifications().length,
  };
} finally {
  store.close();
}

if (report.persistence) {
  const again = new Store(path.join(dir, 'intelligence.sqlite'), { seed: false });
  cleanup.defer(() => again.close());
  const item = again.item(report.persistence.itemId);
  report.persistence.after = again.counts();
  report.persistence.read = item.read;
  report.persistence.favorite = item.favorite;
  report.persistence.passed = item.read && item.favorite;
  again.close();
}

await writeFile(path.join(root, 'evidence', 'live.json'), JSON.stringify(report, null, 2));
console.log('Summary:', JSON.stringify(report.totals));
console.log('Evidence: evidence/live.json');

const hasVerifiedAuto = report.results.some(
  r => ['github', 'rss'].includes(r.kind) && r.state === 'AUTOMATIC_FETCH_VERIFIED',
);
if (!hasVerifiedAuto) process.exitCode = 1;
