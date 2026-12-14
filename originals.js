'use strict';

const crypto = require('node:crypto');
const PREFIX = 'librus_originals:';

function initialize(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS announcement_collections (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS announcement_collection_sources (
      collection_id TEXT NOT NULL, source_id TEXT PRIMARY KEY, source_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS announcement_original_buttons (
      notification_id TEXT NOT NULL, collection_id TEXT NOT NULL,
      PRIMARY KEY(notification_id,collection_id)
    );
    CREATE TABLE IF NOT EXISTS telegram_callback_receipts (
      callback_id TEXT PRIMARY KEY, notification_id TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS telegram_receiver_state (
      id TEXT PRIMARY KEY, next_offset INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS telegram_receiver_lock (
      id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,expires_at INTEGER NOT NULL
    );
  `);
}

function enabled(env = process.env) { return env.TELEGRAM_ORIGINALS_ENABLED === 'true'; }

function capture(db, items, { createdAt } = {}) {
  return db.transaction(() => {
    const groups = new Map();
    for (const item of items || []) {
      if (db.prepare('SELECT 1 FROM announcement_collection_sources WHERE source_id=?').get(item.id)) continue;
      const stamp = item.scraped_at || createdAt || '';
      if (!groups.has(stamp)) groups.set(stamp, new Map());
      groups.get(stamp).set(item.id, item);
    }
    const ids = [];
    for (const [stamp, group] of groups) {
      const id = crypto.randomBytes(16).toString('hex');
      const validStamp = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:Z)?$/.test(stamp) && Number.isFinite(Date.parse(stamp));
      if (validStamp) db.prepare('INSERT INTO announcement_collections(id,created_at) VALUES (?,?)').run(id, stamp);
      else db.prepare('INSERT INTO announcement_collections(id) VALUES (?)').run(id);
      for (const item of group.values()) db.prepare('INSERT INTO announcement_collection_sources(collection_id,source_id,source_json) VALUES (?,?,?)')
        .run(id, item.id, JSON.stringify(item));
      ids.push(id);
    }
    return ids;
  })();
}

function bindForSources(db, notificationId, sourceIds) {
  for (const sourceId of sourceIds) {
    const row = db.prepare('SELECT collection_id FROM announcement_collection_sources WHERE source_id=?').get(sourceId);
    if (row) db.prepare('INSERT OR IGNORE INTO announcement_original_buttons(notification_id,collection_id) VALUES (?,?)').run(notificationId, row.collection_id);
  }
}

function timestamp(value) {
  return new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Warsaw', dateStyle: 'short', timeStyle: 'short' })
    .format(new Date(value.replace(' ', 'T').replace(/Z?$/, 'Z')));
}

function keyboard(db, notificationId) {
  const rows = db.prepare(`SELECT c.id,c.created_at FROM announcement_original_buttons b
    JOIN announcement_collections c ON c.id=b.collection_id WHERE b.notification_id=? ORDER BY c.created_at,c.id`).all(notificationId);
  if (!rows.length) return undefined;
  return { inline_keyboard: rows.map(row => [{ text: rows.length === 1 ? 'Загрузить оригиналы объявлений' : `Оригиналы проверки ${timestamp(row.created_at)}`,
    callback_data: PREFIX + row.id }]) };
}

function ensureCards(db) {
  return db.transaction(() => {
    const rows = db.prepare(`SELECT c.*,count(s.source_id) count FROM announcement_collections c
      JOIN announcement_collection_sources s ON s.collection_id=c.id
      WHERE NOT EXISTS (SELECT 1 FROM announcement_original_buttons b WHERE b.collection_id=c.id)
      GROUP BY c.id ORDER BY c.created_at,c.id`).all();
    for (const row of rows) {
      const id = `originals-available:${row.id}`;
      const text = `🗂 Объявления за проверку ${timestamp(row.created_at)}\nВсего новых объявлений: ${row.count}.\nЗдесь доступны все оригиналы, включая отфильтрованные.`;
      db.prepare('INSERT OR IGNORE INTO telegram_notifications(id,kind,source_id,text) VALUES (?,?,?,?)')
        .run(id, 'announcement_originals_available', row.id, text);
      db.prepare('INSERT OR IGNORE INTO announcement_original_buttons(notification_id,collection_id) VALUES (?,?)').run(id, row.id);
    }
    return rows.length;
  })();
}

function exportText(db, collectionId) {
  const collection = db.prepare('SELECT * FROM announcement_collections WHERE id=?').get(collectionId);
  if (!collection) throw new Error('Announcement collection is unavailable');
  const items = db.prepare('SELECT source_json FROM announcement_collection_sources WHERE collection_id=? ORDER BY rowid').all(collectionId)
    .map(row => JSON.parse(row.source_json));
  if (!items.length) throw new Error('Announcement collection is empty');
  return [`Librus — оригиналы объявлений\nПроверка: ${timestamp(collection.created_at)}\nВсего: ${items.length}`,
    ...items.map((item, index) => [`========== ${index + 1}/${items.length} ==========`, `Tytuł: ${item.title || '—'}`,
      `Data: ${item.date || '—'}`, `Autor: ${item.author || '—'}`, `Adresaci: ${item.audience || '—'}`, `Link: ${item.link || '—'}`, '',
      item.content || item.summary || '[В сохранённой записи нет текста объявления.]'].join('\n'))].join('\n\n');
}

function splitDocuments(text, limit = 8 * 1024 * 1024) {
  if (!Number.isInteger(limit) || limit < 4) throw new Error('Invalid document byte limit');
  const result = []; let chunk = ''; let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (chunk && bytes + size > limit) { result.push(chunk); chunk = ''; bytes = 0; }
    chunk += char; bytes += size;
  }
  if (chunk) result.push(chunk);
  return result;
}

function nextOffset(db, stateKey) {
  return db.prepare('SELECT next_offset FROM telegram_receiver_state WHERE id=?').get(stateKey)?.next_offset || 0;
}

function acceptUpdate(db, update, { config, stateKey = 'default' }) {
  if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new Error('Invalid Telegram update ID');
  return db.transaction(() => {
    if (update.update_id < nextOffset(db, stateKey)) return { accepted: false, duplicate: true };
    db.prepare(`INSERT INTO telegram_receiver_state(id,next_offset) VALUES (?,?) ON CONFLICT(id)
      DO UPDATE SET next_offset=max(next_offset,excluded.next_offset)`).run(stateKey, update.update_id + 1);
    const callback = update.callback_query;
    if (!callback || typeof callback.id !== 'string' || !callback.id || callback.id.length > 256) return { accepted: false };
    const reject = { accepted: false, callbackId: callback.id, answer: 'Эта кнопка недоступна.' };
    const match = typeof callback.data === 'string' && /^librus_originals:([a-f0-9]{32})$/.exec(callback.data);
    if (!match || callback.from?.is_bot || String(callback.from?.id) !== String(config.chatId) ||
        callback.message?.chat?.type !== 'private' || String(callback.message.chat.id) !== String(config.chatId)) return reject;
    const bound = db.prepare(`SELECT 1 FROM telegram_parts p JOIN announcement_original_buttons b ON b.notification_id=p.notification_id
      WHERE b.collection_id=? AND p.chat_id=? AND p.telegram_message_id=? AND p.status='sent'
      AND p.part_index=(SELECT max(last.part_index) FROM telegram_parts last WHERE last.notification_id=p.notification_id)`)
      .get(match[1], String(config.chatId), callback.message.message_id);
    if (!bound) return reject;
    const receipt = db.prepare('SELECT * FROM telegram_callback_receipts WHERE callback_id=?').get(callback.id);
    if (receipt) return { accepted: true, duplicate: true, callbackId: callback.id, notificationId: receipt.notification_id, answer: 'Запрос уже принят.' };
    const pending = db.prepare("SELECT id FROM telegram_notifications WHERE kind='announcement_originals' AND source_id=? AND delivered_at IS NULL ORDER BY rowid LIMIT 1").get(match[1]);
    const id = pending?.id || `originals:${crypto.createHash('sha256').update(callback.id).digest('hex')}`;
    if (!pending) db.prepare('INSERT INTO telegram_notifications(id,kind,source_id,text) VALUES (?,?,?,?)').run(id, 'announcement_originals', match[1], exportText(db, match[1]));
    db.prepare('INSERT INTO telegram_callback_receipts(callback_id,notification_id) VALUES (?,?)').run(callback.id, id);
    const uncertain = db.prepare("SELECT 1 FROM telegram_parts WHERE notification_id=? AND status IN ('uncertain','sending')").get(id);
    return { accepted: true, callbackId: callback.id, notificationId: id,
      answer: uncertain ? 'Отправка требует проверки. Оригиналы сохранены.' : 'Отправляю файл с оригиналами.' };
  })();
}

module.exports = { initialize, enabled, capture, bindForSources, keyboard, ensureCards, exportText, splitDocuments, nextOffset, acceptUpdate };
