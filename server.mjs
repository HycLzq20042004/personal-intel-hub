import http from 'node:http';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { aiConfig } from './src/ai.mjs';
import { AnalysisQueue } from './src/ai-queue.mjs';
import { markdownBrief } from './src/brief.mjs';
import manifest from './package.json' with { type: 'json' };
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { restoreBackup } from './src/backup.mjs';
import { Store } from './src/store.mjs';
import { IntelligenceService } from './src/service.mjs';
import { PublicError, detectKind, configureNetwork, getNetworkConfig } from './src/network.mjs';
import { CATEGORIES } from './src/defaults.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#24684b"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#fff" font-family="Georgia,serif" font-style="italic" font-size="40">i.</text></svg>`;

export async function loadAppConfig(baseDir = root) {
  let base = {};
  try {
    base = JSON.parse(await readFile(path.join(baseDir, 'config.json'), 'utf8'));
  } catch {
    base = {};
  }
  let local = {};
  try {
    local = JSON.parse(await readFile(path.join(baseDir, 'config.local.json'), 'utf8'));
  } catch {
    local = {};
  }
  return { ...base, ...local, ai: aiConfig({}, local.ai) };
}

function saveLocalConfig(patch, baseDir, currentAI) {
  let local = {};
  try {
    local = JSON.parse(readFileSync(path.join(baseDir, 'config.local.json'), 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw new PublicError('本地配置无法读取，未保存。',500);
  }
  if ('ai' in patch) local.ai = aiConfig(currentAI, patch.ai);
  if (typeof patch.encryptedDnsFallback === 'boolean') {
    local.encryptedDnsFallback = patch.encryptedDnsFallback;
  }
  if (typeof patch.githubToken === 'string') {
    const trimmed = patch.githubToken.trim();
    if (trimmed) local.githubToken = trimmed;
    else delete local.githubToken;
  }
  const file = path.join(baseDir, 'config.local.json');
  const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  writeFileSync(temporary, JSON.stringify(local, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, file);
  return local;
}

async function readBody(request, limit = 128 * 1024) {
  let size = 0;
  const parts = [];
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > limit) {
      request.resume();
      throw new PublicError('提交内容过大。', 413);
    }
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
  } catch {
    throw new PublicError('提交的 JSON 无效。');
  }
}

function tokenMatches(received, expected) {
  const rb = Buffer.from(String(received || ''), 'utf8');
  const eb = Buffer.from(expected, 'utf8');
  return rb.length === eb.length && timingSafeEqual(rb, eb);
}

export async function startServer({
  port = 8765,
  dataDir = path.join(root, 'data'),
  configDir = dataDir === path.join(root, 'data') ? root : dataDir,
  seed = true,
  schedule = true,
  fetcher,
  shutdownTimeout = 15000,
  onClosed,
} = {}) {
  if (port === 5189) throw new Error('端口 5189 已保留。');
  const config = await loadAppConfig(configDir);
  configureNetwork(config);
  let store;
  let service;
  let ai;
  const settings = () => ({ ...getNetworkConfig(), ai: ai.stats() });
  const requests = new Set();
  const token = randomBytes(32).toString('hex');
  const startedAt = Date.now();
  let actualPort = port;
  let closing;

  const server = http.createServer(async (req, res) => {
    const allowedHosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');

    const send = (status, payload, extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
      res.end(JSON.stringify(payload));
    };

    try {
      if (!allowedHosts.includes(req.headers.host)) {
        throw new PublicError('非法 Host，已拒绝。', 403);
      }
      if (req.headers.origin && !allowedHosts.some(h => req.headers.origin === `http://${h}`)) {
        throw new PublicError('不允许跨站访问。', 403);
      }

      if (closing) return send(503, { error: '服务正在关闭。' }, { Connection: 'close' });
      if (!service) return send(503, { error: '服务正在初始化。' });
      const finished = Promise.withResolvers();
      requests.add(finished.promise);
      res.once('close', () => {
        requests.delete(finished.promise);
        finished.resolve();
      });

      const url = new URL(req.url, `http://${req.headers.host}`);
      const pathname = url.pathname;

      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        if (pathname === '/favicon.ico') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (pathname === '/favicon.svg') {
          res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
          res.end(FAVICON_SVG);
          return;
        }
        const files = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
        const file = files[pathname];
        if (!file) throw new PublicError('页面不存在。', 404);
        const bytes = await readFile(path.join(root, 'public', file));
        const contentType = file.endsWith('.html')
          ? 'text/html; charset=utf-8'
          : file.endsWith('.js')
            ? 'text/javascript; charset=utf-8'
            : 'text/css; charset=utf-8';
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(bytes);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bootstrap') {
        send(200, {
          application: 'personal-intelligence-center',
          token,
          categories: CATEGORIES,
          sources: store.sources(),
          counts: store.counts(),
          stats: store.stats(),
          network: getNetworkConfig(),
          ai: ai.stats(),
          version: manifest.version,
          monitoring: '仅此本地服务运行期间检查；不随浏览器标签关闭而停止，服务退出后停止。无系统常驻任务。',
        });
        return;
      }

      if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) {
        throw new PublicError('不支持此操作。', 405);
      }

      if (req.method !== 'GET') {
        if (!tokenMatches(req.headers['x-local-token'], token)) {
          throw new PublicError('会话已失效，请刷新页面后再操作。', 403, 'TOKEN_EXPIRED');
        }
        if (req.method !== 'DELETE' && !String(req.headers['content-type'] || '').startsWith('application/json')) {
          throw new PublicError('仅接受 JSON 提交。', 415);
        }
      }

      const input = req.method === 'POST' || req.method === 'PATCH' ? await readBody(req, pathname === '/api/import' ? 32 * 1024 * 1024 : undefined) : {};

      if (closing) throw new PublicError('服务正在关闭。', 503);
      if (req.method === 'GET' && pathname === '/api/sources/recommended-diff') return send(200, store.recommendedDiff());
      if (req.method === 'POST' && pathname === '/api/sources/apply-recommended') return send(200, store.applyRecommended(input));
      if (req.method === 'GET' && pathname === '/api/items/export-markdown') {
        const brief = markdownBrief(store, Object.fromEntries(url.searchParams));
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': 'attachment; filename="intelligence-brief.md"' });
        return res.end(brief);
      }
      if (req.method === 'GET' && pathname === '/api/sources') return send(200, store.sources());
      if (req.method === 'POST' && pathname === '/api/sources') return send(201, store.saveSource(input));
      if (req.method === 'POST' && pathname === '/api/sources/test') return send(200, await service.test(input));
      if (req.method === 'POST' && pathname === '/api/sources/detect') return send(200, { kind: detectKind(input.url) });
      if (req.method === 'POST' && pathname === '/api/sources/check-all') return send(200, await service.checkAll());
      if (req.method === 'POST' && pathname === '/api/sources/enable-defaults') {
        return send(200, store.enableRecommendedDefaults());
      }
      if (req.method === 'GET' && pathname === '/api/settings') return send(200, settings());
      if (req.method === 'PATCH' && pathname === '/api/settings') {
        const local = saveLocalConfig(input, configDir, ai.config);
        if ('ai' in input) ai.config = local.ai;
        configureNetwork({ ...config, ...local });
        return send(200, settings());
      }

      const sm = pathname.match(/^\/api\/sources\/([a-f\d-]+)(\/check)?$/);
      if (sm) {
        if (req.method === 'POST' && sm[2]) {
          return send(200, await service.check(sm[1], { force: input.force === true }));
        }
        if (req.method === 'PATCH' && !sm[2]) return send(200, store.saveSource(input, sm[1]));
        if (req.method === 'DELETE' && !sm[2]) {
          store.deleteSource(sm[1]);
          return send(200, { deleted: true });
        }
      }

      if (req.method === 'GET' && pathname === '/api/items') {
        return send(200, store.items(Object.fromEntries(url.searchParams)));
      }
      if (req.method === 'POST' && pathname === '/api/items') return send(201, store.manual(input));
      if (req.method === 'POST' && pathname === '/api/items/batch') return send(200, store.batchItems(input));
      if (req.method === 'POST' && pathname === '/api/items/read-all') {
        return send(200, store.markAllRead(input));
      }

      if (req.method === 'POST' && pathname === '/api/ai/test') {
        const cfg = aiConfig(ai.config, input.ai ?? {});
        return send(200, await ai.submit([],cfg,true));
      }
      if (req.method === 'POST' && pathname === '/api/items/analyze-batch') {
        const ids = store.analysisTargets(input);
        return send(200, await ai.submit(ids));
      }
      const aiItem = pathname.match(/^\/api\/items\/([a-f\d-]+)\/(analyze|apply-ai-priority)$/);
      if (req.method === 'POST' && aiItem) {
        const item = store.item(aiItem[1]);
        if (!item) throw new PublicError('情报不存在。',404);
        if (aiItem[2] === 'analyze') return send(200, await ai.submit([item.id]));
        if (item.ai_status !== 'done') throw new PublicError('请先完成 AI 分析。');
        if (input.tags === true) {
          return send(200, store.patchItem(item.id,{ tags: [...new Set([...item.tags,...item.ai_tags])].slice(0,30) }));
        }
        if (item.ai_priority !== 'P0') throw new PublicError('当前没有 P0 建议。');
        return send(200, store.patchItem(item.id,{ priority: 'P0' }));
      }
      const im = pathname.match(/^\/api\/items\/([a-f\d-]+)$/);
      if (im && req.method === 'GET') {
        const item = store.item(im[1]);
        if (!item) throw new PublicError('信息不存在。', 404);
        return send(200, item);
      }
      if (im && req.method === 'PATCH') return send(200, store.patchItem(im[1], input));

      if (req.method === 'GET' && pathname === '/api/notifications') return send(200, store.notifications());
      const nm = pathname.match(/^\/api\/notifications\/([a-f\d-]+|all)$/);
      if (nm && req.method === 'PATCH') {
        store.patchNotification(nm[1], input);
        return send(200, { ok: true });
      }

      if (req.method === 'GET' && pathname === '/api/counts') return send(200, store.counts());

      if (req.method === 'POST' && pathname === '/api/shutdown') {
        res.once('finish', () => { void close(); });
        return send(202, { accepted: true });
      }
      if (req.method === 'POST' && pathname === '/api/import') return send(200, restoreBackup(store, input));

      if (req.method === 'GET' && pathname === '/api/export') {
        const stamp = new Date().toISOString().slice(0, 10);
        return send(200, store.exportData(), {
          'Content-Disposition': `attachment; filename="personal-intelligence-backup-${stamp}.json"`,
        });
      }

      if (req.method === 'GET' && pathname === '/api/diagnostics') {
        return send(200, {
          checks: store.db
            .prepare('SELECT c.*,s.name FROM checks c LEFT JOIN sources s ON c.source_id=s.id ORDER BY c.id DESC LIMIT 100')
            .all(),
          sources: store.sources(),
          stats: store.stats(),
          network: getNetworkConfig(),
          scheduler: !!service.timer,
          ai: ai.stats(),
          storage: '独立本地 SQLite；不访问 AgentScope 数据',
          checksInFlight: service.inFlightCount(),
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        });
      }

      throw new PublicError('接口不存在。', 404);
    } catch (error) {
      if (!res.headersSent) {
        send(error instanceof PublicError ? error.status : 500, {
          error: error instanceof PublicError ? error.message : '服务处理失败，原有数据不会清空。',
          code: error.code || 'INTERNAL',
        });
      } else {
        res.end();
      }
    }
  });

  server.requestTimeout = 25000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  actualPort = server.address().port;
  // Claim the port before migration or stale-check recovery can touch an existing instance's database.
  try {
    await mkdir(dataDir, { recursive: true });
    store = new Store(path.join(dataDir, 'intelligence.sqlite'), { seed });
    ai = new AnalysisQueue(store, config.ai);
    store.onArrivals = ids => ai.auto(ids);
    service = new IntelligenceService(store, { fetcher });
    if (schedule) service.start();
  } catch (error) {
    await new Promise(resolve => server.close(resolve));
    store?.close();
    throw error;
  }

  function close() {
    closing ??= (async () => {
      let timer;
      const deadline = new Promise(resolve => { timer = setTimeout(resolve, shutdownTimeout); });
      try {
        await Promise.race([Promise.all([service.stop(), ai.stop(), ...requests]), deadline]);
        const disconnected = new Promise(resolve => server.close(resolve));
        await Promise.race([disconnected, deadline]);
        server.closeAllConnections();
        await disconnected;
      } finally {
        clearTimeout(timer);
        store.close();
        onClosed?.();
      }
    })();
    return closing;
  }
  return { server, store, service, ai, port: actualPort, close };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PIC_PORT || 8765);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 5189) {
    throw new Error('请选择有效且非 5189 的本地端口。');
  }
  const app = await startServer({
    port,
    onClosed: () => process.exit(0),
    dataDir: process.env.PIC_DATA_DIR ? path.resolve(process.env.PIC_DATA_DIR) : undefined,
    configDir: process.env.PIC_CONFIG_DIR || undefined,
    seed: process.env.PIC_SEED !== '0',
    schedule: process.env.PIC_SCHEDULE !== '0',
  });
  console.log(`个人情报中心 http://127.0.0.1:${app.port} — 独立本地应用；Ctrl+C 停止。`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, app.close);
}
