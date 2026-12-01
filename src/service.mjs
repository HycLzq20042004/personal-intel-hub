import { collect, testConnection } from './collectors.mjs';
import { sourceInput } from './store.mjs';
import { PublicError, safeFetch } from './network.mjs';

export class IntelligenceService {
  constructor(store, { fetcher = safeFetch, now = () => Date.now() } = {}) {
    this.store = store;
    this.fetcher = fetcher;
    this.now = now;
    // Separate interactive and background concurrency pools so scheduled ticks never block user clicks.
    this.active = new Map();
    this.bgActive = new Map();
    this.tests = new Set();
    this.testTimes = new Map();
    this.timer = null;
    this.bootTimer = null;
    this.closed = false;
  }

  start() {
    this.bootTimer = setTimeout(() => this.tick(), 3000);
    this.bootTimer.unref();
    this.timer = setInterval(() => this.tick(), 30000);
    this.timer.unref();
  }

  async stop() {
    this.closed = true;
    clearTimeout(this.bootTimer);
    clearInterval(this.timer);
    await Promise.allSettled([...this.active.values(), ...this.bgActive.values(), ...this.tests]);
  }

  inFlightCount() {
    return this.active.size + this.bgActive.size + this.tests.size;
  }

  async test(input) {
    if (this.closed) throw new PublicError('服务正在关闭。', 503);
    const source = sourceInput(input);
    const now = this.now();
    if (this.tests.size + this.active.size >= 3) {
      throw new PublicError('正在执行其他手动检查，请稍后再试。', 429);
    }
    if (now - (this.testTimes.get(source.url) || 0) < 60000) {
      throw new PublicError('同一网址的测试请间隔至少 1 分钟。', 429);
    }
    // Fixed memory bound; no attacker-controlled unbounded cache.
    if (this.testTimes.size > 1000) this.testTimes.clear();
    this.testTimes.set(source.url, now);
    const pending = testConnection(source, this.fetcher);
    this.tests.add(pending);
    try {
      return await pending;
    } finally {
      this.tests.delete(pending);
    }
  }

  async check(id, { force = false, background = false } = {}) {
    if (this.closed) throw new PublicError('服务正在关闭。', 503);
    const source = this.store.source(id);
    if (!source) throw new PublicError('信息源不存在。', 404);
    if (!source.enabled) throw new PublicError('此来源已停用，不会新增信息。', 409);
    if (['manual', 'social'].includes(source.kind)) {
      throw new PublicError('此来源仅支持手动关注，未启用自动监控。', 409);
    }
    if (this.active.has(id)) return this.active.get(id);
    if (this.bgActive.has(id)) return this.bgActive.get(id);

    const pool = background ? this.bgActive : this.active;
    const limit = background ? 2 : 3;
    if (pool.size + (background ? 0 : this.tests.size) >= limit) {
      throw new PublicError('正在检查其他来源，请稍后再试。', 429);
    }

    const now = this.now();
    if (source.failures > 0 && source.next_check > now) {
      // Rate-limited sources always obey retry-after; manual force can break transient failure backoff.
      if (!force || source.status === 'rate_limited') {
        const mins = Math.max(1, Math.ceil((source.next_check - now) / 60000));
        const msg =
          source.status === 'rate_limited'
            ? `来源限流退避中，请约 ${mins} 分钟后再试。`
            : `正在冷却或退避中，请到下次检查时间再试（约 ${mins} 分钟后，或点击“立即重试”）。`;
        throw new PublicError(msg, 429, 'COOLDOWN');
      }
    }
    if (source.last_attempt && now - Date.parse(source.last_attempt) < 60000) {
      throw new PublicError('同一来源检查请间隔至少 1 分钟（冷却中）。', 429, 'COOLDOWN');
    }

    this.store.db
      .prepare('UPDATE sources SET last_attempt=?,status=?,detail=? WHERE id=?')
      .run(new Date(now).toISOString(), 'checking', '正在读取公开来源', id);

    const promise = this.run(source).finally(() => pool.delete(id));
    pool.set(id, promise);
    return promise;
  }

  async run(source) {
    try {
      const result = await collect(source, { fetcher: this.fetcher });
      if (!this.store.db.isOpen) return { cancelled: true, added: 0, updated: 0 };
      const current = this.store.source(source.id);
      if (!current || !current.enabled || current.revision !== source.revision) {
        if (current) {
          this.store.db
            .prepare("UPDATE sources SET status='cancelled',detail='检查期间来源已修改或停用，本次结果未写入' WHERE id=?")
            .run(source.id);
        }
        return { cancelled: true, added: 0, updated: 0 };
      }
      const saved = result.unchanged ? { added: 0, updated: 0 } : this.store.ingest(current, result.items);
      const detail = result.unchanged
        ? '来源返回未修改（HTTP 304）'
        : `检查成功：新增 ${saved.added} 条，更新 ${saved.updated} 条`;
      this.store.db
        .prepare(
          'UPDATE sources SET status=?,detail=?,last_success=?,next_check=?,failures=0,etag=?,modified=? WHERE id=?',
        )
        .run(
          'ok',
          detail,
          new Date(this.now()).toISOString(),
          this.now() + current.interval * 60000,
          result.headers.etag || (result.unchanged ? current.etag : null) || null,
          result.headers['last-modified'] || (result.unchanged ? current.modified : null) || null,
          source.id,
        );
      this.store.log(source.id, 'ok', detail);
      this.store.deadlines(this.now());
      return { ...saved, detail };
    } catch (error) {
      if (!this.store.db.isOpen) return { cancelled: true, added: 0, updated: 0 };
      const current = this.store.source(source.id);
      const safe =
        error instanceof PublicError
          ? error
          : new PublicError('处理来源失败；保留旧信息，请查看诊断或稍后重试。', 502, 'PROCESSING');
      if (current && current.revision === source.revision) {
        const failures = current.failures + 1;
        const wait = Math.max(
          safe.retryMs || 0,
          Math.min(86400000, Math.max(60000, current.interval * 60000) * 2 ** Math.min(failures - 1, 6)),
        );
        const status =
          safe.code === 'AUTH_REQUIRED'
            ? 'authorization'
            : ['UNSUPPORTED', 'ROBOTS_HTML'].includes(safe.code)
              ? 'manual'
              : safe.code === 'RATE_LIMIT'
                ? 'rate_limited'
                : 'failed';
        this.store.db
          .prepare('UPDATE sources SET status=?,detail=?,failures=?,next_check=? WHERE id=?')
          .run(status, safe.message, failures, this.now() + wait, source.id);
        this.store.log(source.id, status, safe.message);
      }
      throw safe;
    }
  }

  async checkAll() {
    if (this.closed) throw new PublicError('服务正在关闭。', 503);
    const eligible = this.store
      .sources()
      .filter(s => s.enabled && !['manual', 'social'].includes(s.kind));
    const results = [];
    let checked = 0;
    let skipped = 0;
    let failed = 0;
    let added = 0;
    let updated = 0;

    // Process sequentially in small batches of 2 so interactive concurrency stays bounded and polite.
    for (let i = 0; i < eligible.length; i += 2) {
      const batch = eligible.slice(i, i + 2);
      await Promise.all(
        batch.map(async source => {
          try {
            const res = await this.check(source.id, { force: true });
            checked++;
            added += res.added || 0;
            updated += res.updated || 0;
            results.push({ id: source.id, name: source.name, status: 'ok', detail: res.detail || '完成' });
          } catch (err) {
            if (err.code === 'COOLDOWN' || err.status === 429) {
              skipped++;
              results.push({ id: source.id, name: source.name, status: 'skipped', detail: err.message });
            } else {
              failed++;
              results.push({ id: source.id, name: source.name, status: 'failed', detail: err.message });
            }
          }
        }),
      );
    }

    return { total: eligible.length, checked, skipped, failed, added, updated, results };
  }

  tick() {
    if (this.closed) return;
    this.store.deadlines(this.now());
    for (const source of this.store.sources()) {
      if (this.bgActive.size >= 2) break;
      if (
        source.enabled &&
        !['manual', 'social'].includes(source.kind) &&
        source.next_check <= this.now() &&
        !this.active.has(source.id) &&
        !this.bgActive.has(source.id)
      ) {
        this.check(source.id, { background: true }).catch(() => {});
      }
    }
  }
}
