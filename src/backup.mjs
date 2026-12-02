import { CATEGORIES, KINDS } from './defaults.mjs';
import { PublicError, normalizeURL, validateURL } from './network.mjs';
import { contentDigest, sourceInput } from './store.mjs';

const string = (max, empty = false) => v => typeof v === 'string' && (empty || v.trim().length > 0) && v.length <= max;
const oneOf = values => v => values.includes(v);
const integer = min => v => Number.isSafeInteger(v) && v >= min;
const nullable = check => v => v === null || check(v);
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const date = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v;
const url = v => typeof v === 'string' && Boolean(validateURL(v, { preserveHash: true }));
const flag = oneOf([0, 1, false, true]);
const category = oneOf(CATEGORIES);
const priority = oneOf(['P0', 'P1']);
const tags = v => Array.isArray(v) && v.length <= 30 && v.every(string(60, true));
const header = nullable(v => string(8192, true)(v) && !/[\r\n\0]/.test(v));
const sourceFields = {
  id: uuid, name: string(100), url, kind: oneOf(KINDS), category, keywords: tags, interval: integer(60),
  enabled: flag, notify: flag, revision: integer(1),
  status: oneOf(['ok','failed','untested','checking','authorization','rate_limited','manual','cancelled']),
  detail: string(8192, true), last_attempt: nullable(date), last_success: nullable(date),
  next_check: integer(0), failures: integer(0), etag: header, modified: header, created_at: date,
};
const itemFields = {
  id: uuid, title: string(500), url, canonical: string(2080), content: string(30000), summary: string(240, true),
  content_hash: v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v), category, tags, priority,
  ai_status: oneOf(['none','pending','done','failed']), ai_summary: nullable(string(1600)),
  ai_score: nullable(v => integer(0)(v) && v <= 100), ai_priority: nullable(oneOf(['P0','P1','P2'])),
  ai_reason: nullable(string(600)), ai_tags: tags, ai_model: nullable(string(200)), ai_updated_at: nullable(date),
  ai_error: nullable(string(500)),
  reason: string(8192, true), published_at: nullable(date), discovered_at: date, updated_at: date,
  read: flag, favorite: flag, ignored: flag, deadline: nullable(date), deadline_evidence: nullable(url),
  mode: oneOf(['release','feed','structured','page','manual']), version: integer(1),
};
const noteFields = {
  id: uuid, event_key: string(256), item_id: uuid, title: string(500), body: string(8192, true),
  category, source: string(8192), priority, created_at: date, read: flag, deleted: flag,
};
const occurrenceFields = { id: uuid, name: string(100), url };
const changeFields = { at: date, old_summary: string(240, true), new_summary: string(240, true) };

function invalid(field) {
  throw new PublicError(`备份字段 ${field} 无效。`);
}

function validate(row, fields, label) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) invalid(label);
  for (const [key, check] of Object.entries(fields)) {
    if (!check(row[key])) invalid(`${label}.${key}`);
  }
}

function insertRows(db, table, fields) {
  const keys = Object.keys(fields);
  const stmt = db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`);
  return row => stmt.run(...keys.map(key => {
    const v = row[key];
    if (typeof v === 'boolean') return +v;
    return Array.isArray(v) ? JSON.stringify(v) : v;
  }));
}

// All identifiers used in SQL above come from the fixed schema. Local rows win on a duplicate.
export function restoreBackup(store, data) {
  validate(data, {
    exportedAt: date, version: oneOf(['1.0.0','1.1.0','1.1.1','1.2.0','1.3.0']),
    categories: v => Array.isArray(v) && CATEGORIES.every(c => v.includes(c)) && v.length === CATEGORIES.length,
    sources: Array.isArray, items: Array.isArray, notifications: Array.isArray,
  }, 'JSON');
  const db = store.db;
  const result = { importedSources: 0, skippedSources: 0, importedItems: 0, mergedItems: 0, skippedItems: 0,
    importedNotifications: 0, skippedNotifications: 0 };
  return store.tx(() => {
    const sourceIds = new Map();
    const itemIds = new Map();
    // Independently edited records can converge on identical content. A hash
    // may identify a cross-database duplicate only when it is unambiguous.
    const hashCounts = new Map();
    const backupCanonicals = new Set();
    for (const item of data.items) {
      backupCanonicals.add(item?.canonical);
      hashCounts.set(item?.content_hash, (hashCounts.get(item?.content_hash) || 0) + 1);
    }
    const byCanonical = db.prepare('SELECT id FROM items WHERE canonical=?');
    const byContent = db.prepare("SELECT id,canonical FROM items WHERE mode<>'page' AND content_hash=? LIMIT 2");
    const sources = new Map(store.sources().map(s => [normalizeURL(s.url), s.id]));
    const addSource = insertRows(db, 'sources', sourceFields);
    const addItem = insertRows(db, 'items', itemFields);
    const addNote = insertRows(db, 'notifications', noteFields);
    for (const [i, s] of data.sources.entries()) {
      validate(s, sourceFields, `sources[${i}]`);
      const config = sourceInput(s);
      const key = normalizeURL(config.url);
      const existing = sources.get(key);
      if (existing !== s.id && db.prepare('SELECT 1 FROM sources WHERE id=?').get(s.id)) invalid('sources.id 冲突');
      if (sourceIds.has(s.id) && sourceIds.get(s.id) !== existing) invalid('sources.id 重复');
      if (existing) result.skippedSources++;
      else {
        addSource({ ...s, ...config });
        if (s.status === 'checking') store.recoverChecks(s.id);
        sources.set(key, s.id);
        result.importedSources++;
      }
      sourceIds.set(s.id, existing || s.id);
    }
    for (const [i, raw] of data.items.entries()) {
      const item = data.version === '1.3.0' ? raw : {
        ai_status: 'none', ai_summary: null, ai_score: null, ai_priority: null, ai_reason: null,
        ai_tags: [], ai_model: null, ai_updated_at: null, ai_error: null, ...raw,
      };
      const label = `items[${i}]`;
      validate(item, { ...itemFields, sources: Array.isArray, changes: Array.isArray }, label);
      if (item.ai_status === 'done' && [item.ai_score,item.ai_priority,item.ai_summary,item.ai_reason,item.ai_model,item.ai_updated_at].includes(null)) {
        invalid(label + '.ai_status');
      }
      if (contentDigest(item.title, item.content) !== item.content_hash) invalid(label + '.content_hash');
      const base = normalizeURL(item.url, { preserveHash: item.mode !== 'page' });
      if (item.canonical !== base && !(item.canonical.startsWith(base) && !base.includes('#') &&
          /^#key=[0-9a-f]{12}$/.test(item.canonical.slice(base.length)))) invalid(label + '.canonical');
      if (Boolean(item.deadline) !== Boolean(item.deadline_evidence)) invalid(label + '.deadline_evidence');
      let match = byCanonical.get(item.canonical);
      if (!match && item.mode !== 'page' && hashCounts.get(item.content_hash) === 1) {
        const candidates = byContent.all(item.content_hash);
        if (candidates.length === 1 && !backupCanonicals.has(candidates[0].canonical)) match = candidates[0];
      }
      const id = match?.id || item.id;
      if (id !== item.id && db.prepare('SELECT 1 FROM items WHERE id=?').get(item.id)) invalid(label + '.id 冲突');
      if (!match && db.prepare('SELECT 1 FROM items WHERE id=?').get(id)) invalid(label + '.id 冲突');
      if (itemIds.has(item.id) && itemIds.get(item.id) !== id) invalid(label + '.id 重复');
      itemIds.set(item.id, id);
      if (!match) addItem(item);
      let newLinks = 0;
      for (const s of item.sources) {
        validate(s, occurrenceFields, label + '.sources');
        // Historical attribution survives deletion of its source.
        const sourceId = sourceIds.get(s.id) || s.id;
        newLinks += db.prepare('INSERT INTO occurrences VALUES(?,?,?,?) ON CONFLICT(item_id,source_id) DO NOTHING')
          .run(id, sourceId, s.name, s.url).changes;
      }
      for (const c of [...item.changes].reverse()) {
        validate(c, changeFields, label + '.changes');
        if (!match) db.prepare('INSERT INTO changes(item_id,at,old_summary,new_summary) VALUES(?,?,?,?)')
          .run(id, c.at, c.old_summary, c.new_summary);
      }
      if (!match) result.importedItems++;
      else if (newLinks) result.mergedItems++;
      else result.skippedItems++;
    }
    for (const [i, note] of data.notifications.entries()) {
      const label = `notifications[${i}]`;
      validate(note, noteFields, label);
      const itemId = itemIds.get(note.item_id);
      if (!itemId) invalid(label + '.item_id 引用缺失');
      const [kind, owner, ...tail] = note.event_key.split(':');
      const suffix = tail.join(':');
      const validEvent = (kind === 'arrival' && !tail.length) || (kind === 'deadline' && date(suffix)) ||
        (kind === 'update' && /^v[1-9]\d*$/.test(suffix));
      if (owner !== note.item_id || !validEvent) invalid(label + '.event_key');
      const key = [kind, itemId, ...tail].join(':');
      const sameId = db.prepare('SELECT event_key FROM notifications WHERE id=?').get(note.id);
      if (sameId && sameId.event_key !== key) invalid(label + '.id 冲突');
      if (db.prepare('SELECT 1 FROM notifications WHERE event_key=?').get(key)) result.skippedNotifications++;
      else {
        addNote({ ...note, item_id: itemId, event_key: key });
        result.importedNotifications++;
      }
    }
    // A restored database should retain its source list on the next normal startup.
    db.prepare("INSERT OR IGNORE INTO meta VALUES('seed-v1','1')").run();
    return result;
  });
}
