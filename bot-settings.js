'use strict';

const MODES = ['auto', 'local', 'cloud'];

function initialize(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS bot_preferences (
    chat_id TEXT PRIMARY KEY, summary_backend TEXT NOT NULL CHECK(summary_backend IN ('auto','local','cloud')),
    updated_at TEXT DEFAULT (datetime('now'))
  )`);
}

function get(db, chatId) {
  return db.prepare('SELECT summary_backend FROM bot_preferences WHERE chat_id=?').get(String(chatId))?.summary_backend || null;
}

function set(db, chatId, mode) {
  if (mode === 'default') db.prepare('DELETE FROM bot_preferences WHERE chat_id=?').run(String(chatId));
  else {
    if (!MODES.includes(mode)) throw new Error('Unsupported model mode');
    db.prepare(`INSERT INTO bot_preferences(chat_id,summary_backend) VALUES (?,?)
      ON CONFLICT(chat_id) DO UPDATE SET summary_backend=excluded.summary_backend,updated_at=datetime('now')`).run(String(chatId), mode);
  }
}

function effectiveEnv(db, env = process.env) {
  const saved = env.TELEGRAM_CHAT_ID ? get(db, env.TELEGRAM_CHAT_ID) : null;
  return { ...env, SUMMARY_BACKEND: saved || env.SUMMARY_BACKEND || 'auto' };
}

module.exports = { initialize, get, set, effectiveEnv };
