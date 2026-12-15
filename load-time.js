'use strict';

const TIME_ZONE = 'Europe/Warsaw';
const SOURCES = { messages: 'scraped_at', announcements: 'scraped_at', grades: 'observed_at' };

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '0001-01-01') return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function normalizeTimestamp(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match || !validDate(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return null;
  const date = new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}${match[5] || ''}${match[6] || 'Z'}`);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 19).replace('T', ' ') : null;
}

function now() { return normalizeTimestamp(new Date().toISOString()); }

function dateInWarsaw(value) {
  const stamp = normalizeTimestamp(value);
  if (!stamp) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(stamp.replace(' ', 'T') + 'Z'));
  const get = type => parts.find(part => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function initialize(db) {
  db.transaction(() => {
    for (const [table, legacy] of Object.entries(SOURCES)) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
      if (!columns.length) continue;
      if (!columns.includes('loaded_at')) db.exec(`ALTER TABLE ${table} ADD COLUMN loaded_at TEXT`);
      if (columns.includes(legacy)) {
        const rows = db.prepare(`SELECT id,${legacy} stamp FROM ${table} WHERE loaded_at IS NULL`).all();
        const update = db.prepare(`UPDATE ${table} SET loaded_at=? WHERE id=? AND loaded_at IS NULL`);
        for (const row of rows) {
          const stamp = normalizeTimestamp(row.stamp);
          if (stamp) update.run(stamp, row.id);
        }
      }
      // Older importers may omit the new column. Preserve their known timestamp.
      const fallback = columns.includes(legacy) ? `COALESCE(datetime(NEW.${legacy}),datetime('now'))` : "datetime('now')";
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_loaded_at_insert AFTER INSERT ON ${table}
        WHEN NEW.loaded_at IS NULL BEGIN
          UPDATE ${table} SET loaded_at=${fallback} WHERE id=NEW.id;
        END;
        CREATE INDEX IF NOT EXISTS ${table}_loaded_at_index ON ${table}(loaded_at);`);
    }
  })();
}

function stampChanges(db, changes, { at = now() } = {}) {
  const fallback = normalizeTimestamp(at);
  if (!fallback) throw new Error('Invalid load timestamp');
  const result = { ...changes };
  for (const [table, legacy] of Object.entries(SOURCES)) {
    if (!changes[table]) continue;
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
    const find = columns.includes('loaded_at') ? db.prepare(`SELECT loaded_at FROM ${table} WHERE id=?`) : null;
    result[table] = changes[table].map(item => ({ ...item, loaded_at:
      normalizeTimestamp(find?.get(item.id)?.loaded_at) || normalizeTimestamp(item.loaded_at) || normalizeTimestamp(item[legacy]) || fallback }));
  }
  return result;
}

module.exports = { TIME_ZONE, validDate, normalizeTimestamp, dateInWarsaw, now, initialize, stampChanges };
