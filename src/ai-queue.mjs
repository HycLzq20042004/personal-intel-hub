import { analyze, visibleAI } from './ai.mjs';
import { PublicError } from './network.mjs';

function dayKey(now) {
  const d = new Date(now);
  return [d.getFullYear(),d.getMonth()+1,d.getDate()].join('-');
}

export class AnalysisQueue {
  constructor(store, config, now = Date.now) {
    this.store = store;
    this.config = config;
    this.now = now;
    this.queue = [];
    this.active = new Set();
    this.ids = new Set();
    this.controller = new AbortController();
    this.autoLimit = null;
  }

  usage() {
    const row = this.store.db.prepare("SELECT value FROM meta WHERE key='ai_daily_usage'").get();
    const day = dayKey(this.now());
    const saved = row && JSON.parse(row.value);
    return { day, used: saved?.day === day ? saved.used : 0 };
  }

  stats() {
    const byStatus = this.store.db.prepare('SELECT ai_status, count(*) AS n FROM items GROUP BY ai_status').all();
    return { ...visibleAI(this.config), ...this.usage(), queued: this.queue.length, running: this.active.size,
      autoLimit: this.autoLimit?.day === dayKey(this.now()) ? this.autoLimit : null,
      remaining: this.remaining(), counts: Object.fromEntries(byStatus.map(r => [r.ai_status,r.n])) };
  }

  remaining() {
    return Math.max(0, this.config.dailyLimit - this.usage().used - this.queue.length);
  }

  ready(cfg) { return Boolean(cfg.enabled && cfg.apiKey && cfg.baseUrl && cfg.model); }

  reserve() {
    this.store.tx(() => {
      const usage = this.usage();
      if (usage.used >= this.config.dailyLimit) throw new PublicError('今日 AI 配额已用完。',429);
      usage.used++;
      this.store.db.prepare("INSERT OR REPLACE INTO meta VALUES('ai_daily_usage',?)").run(JSON.stringify(usage));
    });
  }

  async submit(ids, cfg = this.config, probe = false) {
    if (this.controller.signal.aborted) throw new PublicError('服务正在关闭。',503);
    if (!this.ready(cfg)) return { skipped: true, message: 'AI 未启用或配置不完整。', analyzed: 0, failed: 0 };
    const work = probe ? [null] : [...new Set(ids)].filter(id => !this.ids.has(id));
    if (work.length > this.remaining()) throw new PublicError('今日剩余 AI 配额不足。',429);
    if (work.length + this.queue.length > 100) throw new PublicError('AI 队列已满。',429);
    if (!probe) this.store.tx(() => {
      for (const id of work) {
        if (!this.store.db.prepare("UPDATE items SET ai_status='pending',ai_error=NULL WHERE id=?").run(id).changes) {
          throw new PublicError('情报不存在。',404);
        }
      }
    });
    const promises = work.map(id => {
      if (id) this.ids.add(id);
      const job = { id, cfg, savedConfig: this.config, ...Promise.withResolvers() };
      this.queue.push(job);
      return job.promise;
    });
    this.pump();
    const results = await Promise.all(promises);
    if (probe && results[0]?.error) throw new PublicError(results[0].error,502);
    return { analyzed: results.filter(r => r.ok).length, failed: results.filter(r => r.error).length,
      skippedCount: ids.length - (probe ? 0 : work.length) };
  }

  auto(ids) {
    if (!this.config.autoAnalyze || !this.ready(this.config) || this.controller.signal.aborted) return;
    const remaining = this.remaining();
    if (ids.length > remaining) this.autoLimit = { day: dayKey(this.now()), status: 429, message: '自动分析达到今日配额。' };
    const accepted = ids.slice(0, Math.min(remaining, 100 - this.queue.length));
    if (accepted.length) this.submit(accepted).catch(() => {});
  }

  pump() {
    while (this.active.size < 2 && this.queue.length) {
      const job = this.queue.shift();
      const task = this.run(job);
      this.active.add(task);
      task.then(job.resolve,job.reject).finally(() => {
        this.active.delete(task);
        this.ids.delete(job.id);
        this.pump();
      });
    }
  }

  async run({ id, cfg, savedConfig }) {
    const db = this.store.db;
    try {
      if (this.controller.signal.aborted || savedConfig !== this.config) throw new PublicError('AI 配置已更改或服务已停止。');
      this.reserve();
      const item = id ? this.store.item(id) : { title: '连接测试', content: '返回一份简短中文分析。' };
      const result = await analyze(id ? cfg : { ...cfg, profilePrompt: '' }, item, this.controller.signal);
      if (id) {
        const saved = db.prepare(`UPDATE items SET ai_status='done',ai_summary=?,ai_score=?,ai_priority=?,ai_reason=?,
          ai_tags=?,ai_model=?,ai_updated_at=?,ai_error=NULL WHERE id=? AND content_hash=? AND ai_status='pending'`)
          .run(result.summary,result.score,result.priority,result.reason,JSON.stringify(result.tags),cfg.model,
            new Date(this.now()).toISOString(),id,item.content_hash);
        if (!saved.changes) return { error: '原文已更新，请重新分析。' };
      }
      return { ok: true };
    } catch (e) {
      const error = e instanceof PublicError ? e.message : 'AI 分析未完成。';
      if (id && db.isOpen) db.prepare("UPDATE items SET ai_status='failed',ai_error=? WHERE id=? AND ai_status='pending'").run(error,id);
      return { error };
    }
  }

  async stop() {
    this.controller.abort();
    await Promise.allSettled([...this.active]);
    // Aborted queued jobs will never dispatch a request.
    while (this.active.size) await Promise.allSettled([...this.active]);
  }
}
