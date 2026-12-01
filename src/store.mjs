import { DatabaseSync } from 'node:sqlite';
import manifest from '../package.json' with { type: 'json' };
import { createHash, randomUUID } from 'node:crypto';
import { CATEGORIES, KINDS, DEFAULT_SOURCES } from './defaults.mjs';
import { preserveURL, normalizeURL, detectKind, githubURL, PublicError, validateURL } from './network.mjs';
import { plain } from './collectors.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
export const contentDigest = (title, content) =>
  hash(`${title.toLowerCase().replace(/\s+/g, ' ')}\n${content.toLowerCase().replace(/\s+/g, ' ')}`);
const iso = () => new Date().toISOString();
const bool = (v, fallback = false) => (v === undefined ? fallback : v === true || v === 1);

function field(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new PublicError(`${label}不能为空，且不得超过 ${max} 字。`);
  }
  return value.trim();
}

export function sourceInput(input) {
  const name = field(input.name, 100, '信息源名称');
  let url = preserveURL(field(input.url, 2048, '信息源网址'));
  const kind = input.kind === 'auto' || !input.kind ? detectKind(url) : input.kind;
  if (!KINDS.includes(kind) || !CATEGORIES.includes(input.category)) {
    throw new PublicError('信息源类型或分类无效。');
  }
  if (kind === 'github') url = githubURL(url);
  // Restricted social platforms must not become auto scrapers via the type selector.
  if (detectKind(url) === 'social' && !['social', 'manual'].includes(kind)) {
    throw new PublicError('该社交平台仅支持手动关注；不可通过普通网站类型绕过授权。');
  }
  const interval = Number(input.interval ?? 360);
  if (!Number.isInteger(interval) || interval < 60 || interval > 10080) {
    throw new PublicError('检查频率应在 60 分钟至 7 天之间。');
  }
  const keywords = Array.isArray(input.keywords)
    ? input.keywords
    : String(input.keywords || '').split(/[,，\n]/);
  if (keywords.length > 30 || keywords.some(k => typeof k !== 'string' || k.length > 60)) {
    throw new PublicError('最多 30 个关键词，每个不超过 60 字。');
  }
  return {
    name,
    url,
    kind,
    category: input.category,
    interval,
    keywords: [...new Set(keywords.map(k => k.trim()).filter(Boolean))],
    enabled: bool(input.enabled, true),
    notify: bool(input.notify),
  };
}

function itemFilter({ q = '', category = '', filter = '' }) {
  const clauses = ['1=1'];
  const values = [];
  if (filter === 'ignored') clauses.push('ignored=1');
  else clauses.push('ignored=0');
  if (category) {
    clauses.push('category=?');
    values.push(category);
  }
  if (typeof q !== 'string' || q.length > 200) throw new PublicError('搜索词最多 200 字。');
  for (const term of new Set(q.trim().split(/\s+/).filter(Boolean))) {
    clauses.push(
      '(instr(lower(title),lower(?))>0 OR instr(lower(content),lower(?))>0 OR instr(lower(tags),lower(?))>0)',
    );
    values.push(term, term, term);
  }
  if (filter === 'unread') clauses.push('read=0');
  if (filter === 'ai-high') clauses.push("ai_status='done' AND ai_score>=75");
  if (filter === 'ai-todo') clauses.push("ai_status IN ('none','failed')");
  if (filter === 'favorite') clauses.push('favorite=1');
  if (filter === 'important') clauses.push("priority='P0'");
  if (filter === 'deadline') {
    clauses.push(
      'deadline>? AND deadline<=? AND EXISTS (SELECT 1 FROM occurrences o JOIN sources s ON s.id=o.source_id WHERE o.item_id=items.id AND s.enabled=1)',
    );
    values.push(iso(), new Date(Date.now() + 72 * 3600000).toISOString());
  }
  return { where: clauses.join(' AND '), values };
}

export class Store {
  constructor(filename, { seed = true } = {}) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;

      CREATE TABLE IF NOT EXISTS sources(
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        category TEXT NOT NULL,
        keywords TEXT NOT NULL,
        interval INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        notify INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'untested',
        detail TEXT NOT NULL DEFAULT '尚未测试连接',
        last_attempt TEXT,
        last_success TEXT,
        next_check INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        etag TEXT,
        modified TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS items(
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        canonical TEXT NOT NULL UNIQUE,
        content TEXT NOT NULL,
        summary TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        category TEXT NOT NULL,
        tags TEXT NOT NULL,
        priority TEXT NOT NULL,
        reason TEXT NOT NULL,
        published_at TEXT,
        discovered_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        read INTEGER NOT NULL DEFAULT 0,
        favorite INTEGER NOT NULL DEFAULT 0,
        ignored INTEGER NOT NULL DEFAULT 0,
        deadline TEXT,
        deadline_evidence TEXT,
        mode TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS item_hash ON items(content_hash);
      CREATE INDEX IF NOT EXISTS idx_items_list ON items(ignored, priority, discovered_at DESC);
      CREATE INDEX IF NOT EXISTS idx_items_category ON items(category, ignored);
      CREATE INDEX IF NOT EXISTS idx_items_deadline ON items(deadline);

      CREATE TABLE IF NOT EXISTS occurrences(
        item_id TEXT NOT NULL REFERENCES items(id),
        source_id TEXT NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        PRIMARY KEY(item_id, source_id)
      );
      CREATE INDEX IF NOT EXISTS idx_occurrences_item ON occurrences(item_id);

      CREATE TABLE IF NOT EXISTS changes(
        id INTEGER PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id),
        at TEXT NOT NULL,
        old_summary TEXT NOT NULL,
        new_summary TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notifications(
        id TEXT PRIMARY KEY,
        event_key TEXT NOT NULL UNIQUE,
        item_id TEXT NOT NULL REFERENCES items(id),
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        priority TEXT NOT NULL,
        created_at TEXT NOT NULL,
        read INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_list ON notifications(deleted, read, created_at DESC);

      CREATE TABLE IF NOT EXISTS checks(
        id INTEGER PRIMARY KEY,
        source_id TEXT NOT NULL,
        at TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    this.checkpoint('PASSIVE');
    this.tx(() => {
      this.migrateDefaults();
      this.migrateAnalysis();
      this.recoverChecks();
    });
    if (seed && !this.db.prepare("SELECT 1 FROM meta WHERE key='seed-v1'").get()) {
      this.tx(() => {
        for (const source of DEFAULT_SOURCES) this.saveSource(source);
        this.db.prepare("INSERT INTO meta VALUES('seed-v1','1')").run();
      });
    }
  }

  migrateDefaults() {
    const current = this.db.prepare("SELECT value FROM meta WHERE key='migration_version'").get();
    if (current && current.value !== '0') return;
    // Original seeding inserted these rows in this order in one transaction.
    // Editing a source increments revision. Check its original slot and its entire configuration.
    if (this.db.prepare("SELECT 1 FROM meta WHERE key='seed-v1'").get()) {
      const legacyMinutes = [360, 360, 360, 360, 60, 60, 60, 180, 180, 180, 60, 60, 60, 360, 1440];
      for (const [index, def] of DEFAULT_SOURCES.entries()) {
        this.db.prepare(`UPDATE sources SET interval=?, notify=?
          WHERE rowid=? AND revision=1 AND name=? AND url=? AND kind=? AND category=? AND keywords=?
          AND enabled=? AND interval IN (?,?) AND notify IN (0,?)`)
          .run(def.interval, +def.notify, index + 1, def.name, sourceInput(def).url, def.kind,
            def.category, JSON.stringify(def.keywords), +def.enabled, legacyMinutes[index], def.interval, +def.notify);
      }
    }
    this.db.prepare("INSERT INTO meta VALUES ('migration_version','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  }

  migrateAnalysis() {
    const version = this.db.prepare("SELECT value FROM meta WHERE key='migration_version'").get().value;
    if (version === '1') {
      const columns = this.db.prepare('PRAGMA table_info(items)').all();
      if (!columns.some(c => c.name === 'ai_status')) this.db.exec(`
        ALTER TABLE items ADD COLUMN ai_status TEXT NOT NULL DEFAULT 'none' CHECK(ai_status IN ('none','pending','done','failed'));
        ALTER TABLE items ADD COLUMN ai_summary TEXT;
        ALTER TABLE items ADD COLUMN ai_score INTEGER CHECK(ai_score BETWEEN 0 AND 100);
        ALTER TABLE items ADD COLUMN ai_priority TEXT CHECK(ai_priority IN ('P0','P1','P2'));
        ALTER TABLE items ADD COLUMN ai_reason TEXT;
        ALTER TABLE items ADD COLUMN ai_tags TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE items ADD COLUMN ai_model TEXT;
        ALTER TABLE items ADD COLUMN ai_updated_at TEXT;
        ALTER TABLE items ADD COLUMN ai_error TEXT;
      `);
      this.db.prepare("UPDATE meta SET value='2' WHERE key='migration_version'").run();
    }
    this.db.prepare("UPDATE items SET ai_status='failed',ai_error='上次分析中断，可重新分析。' WHERE ai_status='pending'").run();
  }

  recoverChecks(sourceId = null) {
    const rows = this.db.prepare(`SELECT s.*, EXISTS (
      SELECT 1 FROM checks WHERE source_id=s.id AND status IN ('failed','authorization','manual','rate_limited')
    ) AS had_error FROM sources s WHERE status='checking' AND (? IS NULL OR s.id=?)`).all(sourceId, sourceId);
    for (const row of rows) {
      const success = Number.isFinite(Date.parse(row.last_success));
      const failed = row.failures > 0 || row.had_error || Boolean(row.last_error?.trim());
      const status = success ? 'ok' : failed ? 'failed' : 'untested';
      const reason = success ? '有历史成功记录' : failed ? '有历史失败记录' : '尚无检查结果';
      const detail = `启动自愈：上次检查中断，${reason}，已复位为 ${status}。`;
      this.db.prepare('UPDATE sources SET status=?,detail=? WHERE id=?').run(status, detail, row.id);
      this.log(row.id, status, detail);
    }
  }

  checkpoint(mode) {
    try {
      return this.db.prepare(`PRAGMA wal_checkpoint(${mode === 'TRUNCATE' ? 'TRUNCATE' : 'PASSIVE'})`).get();
    } catch (error) {
      console.warn('SQLite WAL checkpoint:', error.message);
    }
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close() {
    if (!this.db.isOpen) return;
    this.checkpoint('TRUNCATE');
    this.db.close();
  }

  source(id) {
    const row = this.db.prepare('SELECT * FROM sources WHERE id=?').get(id);
    return row ? { ...row, enabled: !!row.enabled, notify: !!row.notify, keywords: JSON.parse(row.keywords) } : null;
  }

  sources() {
    return this.db
      .prepare('SELECT id FROM sources ORDER BY created_at,name')
      .all()
      .map(r => this.source(r.id));
  }

  saveSource(input, id = null) {
    const data = sourceInput(input);
    const old = id ? this.source(id) : null;
    if (id && !old) throw new PublicError('信息源不存在。', 404);
    if (!id && input.id) throw new PublicError('新来源 ID 由系统生成，不接受外部指定。');

    const targetCanonical = normalizeURL(data.url);
    const existingRows = this.db.prepare('SELECT id,url FROM sources WHERE id<>?').all(id || '');
    if (existingRows.some(r => normalizeURL(r.url) === targetCanonical)) {
      throw new PublicError('此网址已存在，请编辑已有来源。', 409, 'DUPLICATE');
    }

    const vals = [
      data.name,
      data.url,
      data.kind,
      data.category,
      JSON.stringify(data.keywords),
      data.interval,
      +data.enabled,
      +data.notify,
    ];
    const changed = old && (normalizeURL(old.url) !== targetCanonical || old.kind !== data.kind);

    if (old) {
      this.db
        .prepare(
          `UPDATE sources SET
            name=?,url=?,kind=?,category=?,keywords=?,interval=?,enabled=?,notify=?,
            revision=revision+1,
            next_check=CASE WHEN enabled=0 AND ?=1 THEN 0 ELSE next_check END,
            status=CASE WHEN ? THEN 'untested' ELSE status END,
            detail=CASE WHEN ? THEN '地址或类型已修改，请重新测试' ELSE detail END,
            etag=CASE WHEN ? THEN NULL ELSE etag END,
            modified=CASE WHEN ? THEN NULL ELSE modified END,
            last_success=CASE WHEN ? THEN NULL ELSE last_success END
          WHERE id=?`,
        )
        .run(...vals, +data.enabled, +changed, +changed, +changed, +changed, +changed, id);
    } else {
      id = randomUUID();
      this.db
        .prepare(
          'INSERT INTO sources(id,name,url,kind,category,keywords,interval,enabled,notify,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        )
        .run(id, ...vals, iso());
    }
    if (changed) {
      this.db.prepare('UPDATE sources SET failures=0,last_attempt=NULL,next_check=0 WHERE id=?').run(id);
    }
    return this.source(id);
  }

  deleteSource(id) {
    if (!this.source(id)) throw new PublicError('来源不存在。', 404);
    this.db.prepare('DELETE FROM sources WHERE id=?').run(id);
  }

  log(id, status, detail) {
    this.db.prepare('INSERT INTO checks(source_id,at,status,detail) VALUES(?,?,?,?)').run(id, iso(), status, detail);
    this.db
      .prepare('DELETE FROM checks WHERE id NOT IN (SELECT id FROM checks ORDER BY id DESC LIMIT 500)')
      .run();
  }

  notify(item, key, source, body, priority = item.priority) {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO notifications(id,event_key,item_id,title,body,category,source,priority,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(randomUUID(), key, item.id, item.title, body, item.category, source, priority, iso());
  }

  ingest(source, entries) {
    const arrivals = [];
    const result = this.tx(() => {
      let added = 0;
      let updated = 0;
      for (const input of entries) {
        const title = plain(input.title, 500);
        const content = plain(input.content);
        const preserveHash = input.mode !== 'page';
        const canonicalBase = normalizeURL(input.url, { preserveHash });
        const canonical =
          input.entryKey && input.entryKey !== input.url && !canonicalBase.includes('#')
            ? `${canonicalBase}#key=${hash(String(input.entryKey)).slice(0, 12)}`
            : canonicalBase;
        if (!title || !content) continue;
        const digest = contentDigest(title, content);
        const existing =
          this.db.prepare('SELECT * FROM items WHERE canonical=?').get(canonical) ||
          (input.mode !== 'page'
            ? this.db.prepare("SELECT * FROM items WHERE content_hash=? AND mode<>'page'").get(digest)
            : null);

        const matchedTags = source.keywords.filter(k =>
          `${title} ${content}`.toLowerCase().includes(k.toLowerCase()),
        );
        const summary = content.replace(/\s+/g, ' ').slice(0, 240);
        const id = existing?.id || randomUUID();
        const now = iso();
        let pageChanged = false;

        if (!existing) {
          const priority = input.priority === 'P0' ? 'P0' : 'P1';
          const reason =
            priority === 'P0'
              ? '由你手动确认的重要信息；请以原始来源为准。'
              : input.deadline && input.deadlineEvidence
                ? `从官方原文提取到明确截止日期${input.deadlineVerbatim ? `（${input.deadlineVerbatim}）` : ''}；请点击原文链接核实。`
                : matchedTags.length
                  ? `命中你关注的关键词：${matchedTags.join('、')}。关键词匹配不代表岗位已匹配或账户已获得额度。`
                  : input.mode === 'page'
                    ? '这是公开网页正文快照，监测页面实质更新；请打开原文核实。'
                    : input.mode === 'structured'
                      ? '从官方公开列表结构化提取的独立条目；未调用 AI。'
                      : '来自你选择的信息源，按来源默认分类收录；未调用 AI。';
          this.db
            .prepare(
              'INSERT INTO items(id,title,url,canonical,content,summary,content_hash,category,tags,priority,reason,published_at,discovered_at,updated_at,deadline,deadline_evidence,mode) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            )
            .run(
              id,
              title,
              input.url,
              canonical,
              content,
              summary,
              digest,
              source.category,
              JSON.stringify(matchedTags),
              priority,
              reason,
              input.publishedAt || null,
              now,
              now,
              input.deadline || null,
              input.deadlineEvidence || null,
              input.mode,
            );
          added++;
          arrivals.push(id);
        } else if (existing.content_hash !== digest && existing.canonical === canonical) {
          // Ignore minor cosmetic page changes; do not turn page noise into urgent events.
          const oldWords = new Set(existing.content.toLowerCase().split(/\s+/));
          const newWords = new Set(content.toLowerCase().split(/\s+/));
          const delta =
            [...newWords].filter(w => !oldWords.has(w)).length +
            [...oldWords].filter(w => !newWords.has(w)).length;
          if (input.mode === 'page' && delta < Math.max(5, Math.max(oldWords.size, newWords.size) * 0.03)) {
            continue;
          }
          const mergedTags = [...new Set([...JSON.parse(existing.tags || '[]'), ...matchedTags])].slice(0, 30);
          this.db
            .prepare('INSERT INTO changes(item_id,at,old_summary,new_summary) VALUES(?,?,?,?)')
            .run(id, now, existing.summary, summary);
          if (input.mode === 'page') {
            // Whole-page snapshots exist to alert the user when the page meaningfully updates.
            this.db
              .prepare(
                'UPDATE items SET title=?,content=?,summary=?,content_hash=?,tags=?,updated_at=?,version=version+1,read=0 WHERE id=?',
              )
              .run(title, content, summary, digest, JSON.stringify(mergedTags), now, id);
            pageChanged = true;
          } else {
            this.db
              .prepare(
                'UPDATE items SET title=?,content=?,summary=?,content_hash=?,tags=?,updated_at=?,version=version+1 WHERE id=?',
              )
              .run(title, content, summary, digest, JSON.stringify(mergedTags), now, id);
          }
          this.db.prepare(`UPDATE items SET ai_status='none', ai_summary=NULL, ai_score=NULL, ai_priority=NULL,
            ai_reason=NULL, ai_tags='[]', ai_model=NULL, ai_updated_at=NULL, ai_error=NULL WHERE id=?`).run(id);
          updated++;
        } else if (existing && matchedTags.length) {
          // Cross-source reprint: merge newly matched keywords without duplicating the card.
          const prevTags = JSON.parse(existing.tags || '[]');
          const mergedTags = [...new Set([...prevTags, ...matchedTags])].slice(0, 30);
          if (mergedTags.length > prevTags.length) {
            this.db.prepare('UPDATE items SET tags=? WHERE id=?').run(JSON.stringify(mergedTags), id);
          }
        }

        this.db
          .prepare(
            'INSERT INTO occurrences(item_id,source_id,name,url) VALUES(?,?,?,?) ON CONFLICT(item_id,source_id) DO UPDATE SET name=excluded.name,url=excluded.url',
          )
          .run(id, source.id, source.name, input.url);

        const item = this.db.prepare('SELECT * FROM items WHERE id=?').get(id);
        // A second copy or non-page edit cannot recreate the same arrival notice.
        if (!existing && (source.notify || item.priority === 'P0')) {
          this.notify(item, `arrival:${id}`, source.name, summary);
        } else if (pageChanged && (source.notify || item.priority === 'P0')) {
          this.notify(item, `update:${id}:v${item.version}`, source.name, `监测网页发生实质更新：${summary}`);
        }
      }
      return { added, updated };
    });
    if (arrivals.length) this.onArrivals?.(arrivals);
    return result;
  }

  manual(input) {
    const source = this.source(input.sourceId);
    if (!source) throw new PublicError('请选择一个已保存的信息源。');
    if (!source.enabled) throw new PublicError('此来源已停用；请先启用再录入。', 409);
    const title = field(input.title, 500, '标题');
    const content = field(input.content, 30000, '正文');
    const url = validateURL(input.url).href;
    if (input.category && !CATEGORIES.includes(input.category)) {
      throw new PublicError('分类无效。');
    }
    let deadline = null;
    let evidence = null;
    if (input.deadline) {
      const ms = Date.parse(input.deadline);
      if (!Number.isFinite(ms)) throw new PublicError('截止时间无效。');
      deadline = new Date(ms).toISOString();
      evidence = validateURL(field(input.deadlineEvidence, 2048, '截止日期的证据链接')).href;
    }
    const result = this.ingest(
      { ...source, category: input.category || source.category },
      [
        {
          title,
          content,
          url,
          mode: 'manual',
          deadline,
          deadlineEvidence: evidence,
          priority: input.priority === 'P0' ? 'P0' : 'P1',
          publishedAt: null,
        },
      ],
    );
    this.deadlines();
    return result;
  }

  deadlines(now = Date.now()) {
    const rows = this.db
      .prepare('SELECT * FROM items WHERE deadline IS NOT NULL AND ignored=0 AND deadline>? AND deadline<=?')
      .all(new Date(now).toISOString(), new Date(now + 72 * 3600000).toISOString());
    for (const item of rows) {
      const sources = this.db
        .prepare('SELECT o.name FROM occurrences o JOIN sources s ON s.id=o.source_id WHERE o.item_id=? AND s.enabled=1')
        .all(item.id);
      if (!sources.length) continue;
      this.notify(
        item,
        `deadline:${item.id}:${item.deadline}`,
        sources.map(s => s.name).join('、'),
        '已记录的截止时间在 72 小时内，请核对原文并决定是否行动。',
        'P0',
      );
    }
  }

  item(id, historyLimit = 10) {
    const row = this.db.prepare('SELECT * FROM items WHERE id=?').get(id);
    if (!row) return null;
    return {
      ...row,
      tags: JSON.parse(row.tags),
      ai_tags: JSON.parse(row.ai_tags),
      read: !!row.read,
      favorite: !!row.favorite,
      ignored: !!row.ignored,
      sources: this.db.prepare('SELECT source_id AS id,name,url FROM occurrences WHERE item_id=?').all(id),
      changes: this.db
        .prepare('SELECT at,old_summary,new_summary FROM changes WHERE item_id=? ORDER BY id DESC LIMIT ?')
        .all(id, historyLimit),
    };
  }

  matchingItems({ q = '', category = '', filter = '', sort, limit = -1, offset = 0 } = {}) {
    const { where, values } = itemFilter({ q, category, filter });
    const latest = 'discovered_at DESC, id';
    const orders = {
      latest, score: "CASE WHEN ai_status='done' THEN ai_score END DESC NULLS LAST, " + latest,
      deadline: 'CASE WHEN deadline IS NULL THEN 2 WHEN deadline < ? THEN 1 ELSE 0 END, deadline ASC, ' + latest,
    };
    const key = sort || (filter === 'deadline' ? 'deadline' : 'latest');
    if (!Object.hasOwn(orders, key)) throw new PublicError('排序方式无效。');
    const orderBy = orders[key];
    const total = this.db.prepare(`SELECT count(*) AS n FROM items WHERE ${where}`).get(...values).n;
    const rows = this.db
      .prepare(`SELECT id FROM items WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .all(...values, ...(key === 'deadline' ? [iso()] : []), limit, offset);
    return { total, rows };
  }

  items(options = {}) {
    const { total, rows } = this.matchingItems({ ...options,
      limit: Math.min(100, Math.max(1, Number(options.limit) || 100)), offset: Math.max(0, Number(options.offset) || 0),
    });
    return {
      total,
      items: rows.map(r => {
        const { content, changes, ...item } = this.item(r.id);
        return item;
      }),
    };
  }

  patchItem(id, input) {
    const item = this.item(id);
    if (!item) throw new PublicError('信息不存在。', 404);
    let checkDeadlines = false;
    const updated = this.tx(() => {
      for (const key of ['read', 'favorite', 'ignored']) {
        if (key in input) {
          if (typeof input[key] !== 'boolean') throw new PublicError('状态应为布尔值。');
          this.db.prepare(`UPDATE items SET ${key}=? WHERE id=?`).run(+input[key], id);
        }
      }
      if (input.category) {
        if (!CATEGORIES.includes(input.category)) throw new PublicError('分类无效。');
        this.db.prepare('UPDATE items SET category=? WHERE id=?').run(input.category, id);
        this.db.prepare('UPDATE notifications SET category=? WHERE item_id=?').run(input.category, id);
      }
      if (input.priority !== undefined) {
        if (!['P0', 'P1'].includes(input.priority)) throw new PublicError('重要程度仅支持 P0 或 P1。');
        this.db.prepare('UPDATE items SET priority=? WHERE id=?').run(input.priority, id);
        this.db.prepare('UPDATE notifications SET priority=? WHERE item_id=?').run(input.priority, id);
      }
      if ('deadline' in input) {
        if (input.deadline === null || input.deadline === '') {
          this.db.prepare('UPDATE items SET deadline=NULL, deadline_evidence=NULL WHERE id=?').run(id);
        } else {
          const ms = Date.parse(input.deadline);
          if (!Number.isFinite(ms)) throw new PublicError('截止时间无效。');
          const evidence = validateURL(field(input.deadlineEvidence, 2048, '截止日期的证据链接')).href;
          this.db
            .prepare('UPDATE items SET deadline=?, deadline_evidence=? WHERE id=?')
            .run(new Date(ms).toISOString(), evidence, id);
          checkDeadlines = true;
        }
      }
      if (input.tags) {
        if (
          !Array.isArray(input.tags) ||
          input.tags.length > 30 ||
          input.tags.some(t => typeof t !== 'string' || t.length > 60)
        ) {
          throw new PublicError('标签格式无效。');
        }
        this.db
          .prepare('UPDATE items SET tags=? WHERE id=?')
          .run(JSON.stringify([...new Set(input.tags.map(t => t.trim()).filter(Boolean))]), id);
      }
      if (input.read || input.ignored) {
        this.db.prepare('UPDATE notifications SET read=1 WHERE item_id=?').run(id);
      }
      return this.item(id);
    });
    if (checkDeadlines) this.deadlines();
    return updated;
  }

  analysisTargets(input) {
    if (!input || typeof input !== 'object' || ('ids' in input) === ('filter' in input)) {
      throw new PublicError('请选择条目或筛选条件。');
    }
    if ('ids' in input) {
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 20 ||
          !input.ids.every(id => typeof id === 'string' && this.db.prepare('SELECT 1 FROM items WHERE id=?').get(id))) {
        throw new PublicError('每批需选择 1 至 20 个有效条目。');
      }
      return [...new Set(input.ids)];
    }
    const f = input.filter;
    if (!f || typeof f !== 'object' || Array.isArray(f) || Object.keys(f).some(k =>
      !['q','category','filter','sort'].includes(k) || typeof f[k] !== 'string') ||
      (f.category && !CATEGORIES.includes(f.category)) || (f.filter && !['unread','ignored','favorite','important','deadline','ai-high','ai-todo'].includes(f.filter))) {
      throw new PublicError('筛选条件无效。');
    }
    return this.matchingItems({ ...f, limit: 20 }).rows.map(r => r.id);
  }

  batchItems(input) {
    const actions = new Map([['mark_read', ['read', 1]], ['favorite', ['favorite', 1]],
      ['unfavorite', ['favorite', 0]], ['ignore', ['ignored', 1]]]);
    if (!input || !actions.has(input.action)) throw new PublicError('批量操作无效。');
    if (('ids' in input) === ('filter' in input)) throw new PublicError('请选择条目 ID 或筛选条件其中之一。');
    let query;
    let values;
    if ('ids' in input) {
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 1000 ||
          !input.ids.every(id => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))) {
        throw new PublicError('批量操作需要 1 至 1000 个有效条目 ID。');
      }
      values = [...new Set(input.ids)];
      query = `SELECT id FROM items WHERE id IN (${values.map(() => '?').join(',')})`;
    } else {
      const f = input.filter;
      if (!f || typeof f !== 'object' || Array.isArray(f) ||
          Object.keys(f).some(k => !['category','filter','q'].includes(k) || typeof f[k] !== 'string') ||
          (f.category && !CATEGORIES.includes(f.category)) || (f.q && f.q.length > 200) ||
          (f.filter && !['unread','ignored','favorite','important','deadline','ai-high','ai-todo'].includes(f.filter))) {
        throw new PublicError('列表筛选条件无效。');
      }
      const match = itemFilter(f);
      query = `SELECT id FROM items WHERE ${match.where}`;
      values = match.values;
    }
    const [column, value] = actions.get(input.action);
    return this.tx(() => {
      const targets = this.db.prepare(query).all(...values);
      const update = this.db.prepare(`UPDATE items SET ${column}=? WHERE id=? AND ${column}<>?`);
      const sync = this.db.prepare('UPDATE notifications SET read=1 WHERE item_id=? AND read=0 AND deleted=0');
      let updated = 0;
      let notificationsUpdated = 0;
      for (const { id } of targets) {
        updated += update.run(value, id, value).changes;
        if (input.action === 'mark_read' || input.action === 'ignore') notificationsUpdated += sync.run(id).changes;
      }
      return { matched: targets.length, updated, notificationsUpdated, counts: this.counts() };
    });
  }

  markAllRead({ category = '' } = {}) {
    const { updated } = this.batchItems({ action: 'mark_read', filter: { category, filter: 'unread' } });
    return { updated };
  }

  notifications() {
    return this.db
      .prepare('SELECT * FROM notifications WHERE deleted=0 ORDER BY created_at DESC LIMIT 200')
      .all();
  }

  patchNotification(id, input) {
    if (id === 'all') {
      this.db.prepare('UPDATE notifications SET read=1 WHERE deleted=0').run();
      return;
    }
    if (!this.db.prepare('SELECT id FROM notifications WHERE id=?').get(id)) {
      throw new PublicError('通知不存在。', 404);
    }
    for (const key of ['read', 'deleted']) {
      if (typeof input[key] === 'boolean') {
        this.db.prepare(`UPDATE notifications SET ${key}=? WHERE id=?`).run(+input[key], id);
      }
    }
  }

  counts() {
    return {
      unread: this.db.prepare('SELECT count(*) AS n FROM items WHERE read=0 AND ignored=0').get().n,
      notifications: this.db.prepare('SELECT count(*) AS n FROM notifications WHERE read=0 AND deleted=0').get().n,
    };
  }

  stats() {
    const sources = this.sources();
    return {
      sourcesTotal: sources.length,
      sourcesEnabled: sources.filter(s => s.enabled).length,
      sourcesFailed: sources.filter(s => s.enabled && ['failed', 'rate_limited'].includes(s.status)).length,
      itemsTotal: this.db.prepare('SELECT count(*) AS n FROM items WHERE ignored=0').get().n,
      itemsUnread: this.db.prepare('SELECT count(*) AS n FROM items WHERE read=0 AND ignored=0').get().n,
      itemsFavorite: this.db.prepare('SELECT count(*) AS n FROM items WHERE favorite=1 AND ignored=0').get().n,
      itemsImportant: this.db.prepare("SELECT count(*) AS n FROM items WHERE priority='P0' AND ignored=0").get().n,
      notificationsUnread: this.db
        .prepare('SELECT count(*) AS n FROM notifications WHERE read=0 AND deleted=0')
        .get().n,
    };
  }

  recommendedDiff() {
    const defaults = new Map(DEFAULT_SOURCES.map(s => [normalizeURL(s.url), s]));
    return this.sources().flatMap(s => {
      const recommended = defaults.get(normalizeURL(s.url));
      if (!recommended || s.kind !== recommended.kind) return [];
      const { interval, notify } = recommended;
      return [{ id: s.id, name: s.name, interval: s.interval, notify: s.notify, recommended: { interval, notify },
        different: s.interval !== interval || s.notify !== notify }];
    });
  }

  applyRecommended({ sourceIds, interval = false, notify = false }) {
    if (!Array.isArray(sourceIds) || !sourceIds.length || typeof interval !== 'boolean' ||
        typeof notify !== 'boolean' || !(interval || notify)) throw new PublicError('请选择来源与要同步的设置。');
    return this.tx(() => {
      const rows = new Map(this.recommendedDiff().map(s => [s.id, s]));
      let updated = 0;
      for (const id of new Set(sourceIds)) {
        const row = rows.get(id);
        if (!row) throw new PublicError('所选来源没有对应的推荐配置。');
        const minutes = interval ? row.recommended.interval : row.interval;
        const alert = notify ? row.recommended.notify : row.notify;
        if (minutes === row.interval && alert === row.notify) continue;
        this.db.prepare('UPDATE sources SET interval=?,notify=?,revision=revision+1 WHERE id=?').run(minutes, +alert, id);
        updated++;
      }
      return { updated };
    });
  }

  enableRecommendedDefaults() {
    const recommended = new Set(DEFAULT_SOURCES.filter(s => s.enabled).map(s => normalizeURL(s.url)));
    const codexRss = 'https://developers.openai.com/codex/changelog/rss.xml';
    let enabled = 0;
    this.tx(() => {
      const hasCodexRss = this.sources().some(s => normalizeURL(s.url) === normalizeURL(codexRss));
      for (const s of this.sources()) {
        if (!hasCodexRss && normalizeURL(s.url) === 'https://learn.chatgpt.com/docs/changelog') {
          this.db
            .prepare(
              "UPDATE sources SET name='OpenAI Codex 更新日志', url=?, kind='rss', enabled=1, notify=1, status='untested', detail='已升级至官方 Codex Changelog RSS', next_check=0, failures=0, etag=NULL, modified=NULL, revision=revision+1 WHERE id=?",
            )
            .run(codexRss, s.id);
          enabled++;
          continue;
        }
        if (!s.enabled && recommended.has(normalizeURL(s.url))) {
          this.db
            .prepare('UPDATE sources SET enabled=1, next_check=0, failures=0, revision=revision+1 WHERE id=?')
            .run(s.id);
          enabled++;
        }
      }
    });
    return { enabled };
  }

  exportData() {
    const itemIds = this.db.prepare('SELECT id FROM items ORDER BY discovered_at DESC').all();
    return {
      exportedAt: iso(),
      version: manifest.version,
      categories: CATEGORIES,
      sources: this.sources(),
      items: itemIds.map(r => this.item(r.id, -1)),
      notifications: this.db.prepare('SELECT * FROM notifications ORDER BY created_at DESC,id').all(),
    };
  }
}
