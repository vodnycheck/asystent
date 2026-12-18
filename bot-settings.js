'use strict';

const MODES = ['local', 'cloud'];

function initialize(db) {
  const previous = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='bot_preferences'").get();
  // Migrate old automatic preferences once, preserving explicit choices and timestamps.
  if (previous?.sql.includes("'auto'")) {
    db.transaction(() => {
      db.exec(`ALTER TABLE bot_preferences RENAME TO bot_preferences_legacy;
        CREATE TABLE bot_preferences (
          chat_id TEXT PRIMARY KEY, summary_backend TEXT NOT NULL CHECK(summary_backend IN ('local','cloud')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO bot_preferences SELECT chat_id,CASE WHEN summary_backend='auto' THEN 'cloud' ELSE summary_backend END,updated_at FROM bot_preferences_legacy;
        DROP TABLE bot_preferences_legacy;`);
    })();
  }
  db.exec(`CREATE TABLE IF NOT EXISTS bot_preferences (
    chat_id TEXT PRIMARY KEY, summary_backend TEXT NOT NULL CHECK(summary_backend IN ('local','cloud')),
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
  const mode = saved || env.SUMMARY_BACKEND || 'cloud';
  if (!['local', 'cloud', 'openrouter'].includes(mode)) throw new Error('SUMMARY_BACKEND must be local or cloud (OpenRouter); automatic mode is no longer supported');
  return { ...env, SUMMARY_BACKEND: mode === 'openrouter' ? 'cloud' : mode };
}

module.exports = { initialize, get, set, effectiveEnv };
