#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const telegram = require('./telegram');
const commands = require('./bot-commands');
const originals = require('./originals');

async function pollOnce(db, { config, api, env = process.env, stateKey = 'default', username, log = () => {} }) {
  const updates = await api('getUpdates', { offset: originals.nextOffset(db, stateKey), timeout: 25, limit: 100,
    allowed_updates: ['callback_query','message'] });
  if (!Array.isArray(updates)) throw new Error('Invalid Telegram update list');
  for (const update of updates.sort((left, right) => left.update_id - right.update_id)) {
    const result = commands.acceptUpdate(db, update, { config, env, stateKey, username });
    if (result.callbackId) {
      try { await api('answerCallbackQuery', { callback_query_id: result.callbackId, text: result.answer }); }
      catch { log('Callback acknowledgement unavailable; durable request retained'); }
    }
  }
  try {
    await telegram.deliver(db, { config, request: api, env, processAnnouncements: false,
      kinds: ['announcement_originals','announcement_originals_available','bot_reply',
        'school_attendance','school_calendar','collection_summary'], log });
  } catch (error) {
    if (error.message === 'Another Telegram sender is active') log('Replies queued behind the active sender');
    else throw error;
  }
  return updates.length;
}

async function main() {
  const env = process.env;
  const readyFile = env.LIBRUS_READY_FILE;
  if (readyFile) fs.rmSync(readyFile, { force: true });
  const config = telegram.configFromEnv(env);
  if (!config) { console.log('Telegram listener disabled'); return; }
  if (!/^[1-9]\d*$/.test(config.chatId)) throw new Error('Telegram listener requires a private owner chat');
  const db = new Database(env.LIBRUS_DB_PATH || path.join(__dirname, 'librus.db'));
  telegram.initialize(db);
  const owner = crypto.randomUUID();
  const claimed = db.prepare(`INSERT INTO telegram_receiver_lock(id,owner,expires_at) VALUES (1,?,?)
    ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE expires_at < ?`)
    .run(owner, Date.now() + 90000, Date.now()).changes;
  if (!claimed) { db.close(); throw new Error('Another Telegram listener is active'); }
  let stopping = false;
  let lostLease = false;
  const stop = () => { stopping = true; };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  const heartbeat = setInterval(() => {
    if (!db.prepare('UPDATE telegram_receiver_lock SET expires_at=? WHERE id=1 AND owner=?').run(Date.now() + 90000, owner).changes) {
      lostLease = true; stopping = true;
    }
  }, 20000);
  heartbeat.unref();
  try {
    const api = telegram.createClient(config.token);
    const webhook = await api('getWebhookInfo');
    if (webhook.url) throw new Error('Telegram webhook already configured; no webhook was changed');
    const bot = await api('getMe');
    const chat = await api('getChat', { chat_id: config.chatId });
    if (chat.type !== 'private' || String(chat.id) !== config.chatId) throw new Error('Telegram owner chat verification failed');
    await api('setMyCommands', { commands: commands.menu, scope: { type: 'chat', chat_id: config.chatId } });
    const stateKey = crypto.createHash('sha256').update(config.token).digest('hex');
    if (readyFile) fs.writeFileSync(readyFile, 'ready\n', { mode: 0o600 });
    console.log('Telegram command and original-document listener started');
    while (!stopping) {
      try { await pollOnce(db, { config, api, env, stateKey, username: bot.username, log: text => console.log(text) }); }
      catch { console.error('Telegram polling or reply delivery failed; queued records retained');
        if (!stopping) await new Promise(resolve => setTimeout(resolve, 10000)); }
    }
    if (lostLease) throw new Error('Telegram listener lease lost');
  } finally {
    if (readyFile) fs.rmSync(readyFile, { force: true });
    clearInterval(heartbeat);
    process.off('SIGTERM', stop); process.off('SIGINT', stop);
    db.prepare('DELETE FROM telegram_receiver_lock WHERE id=1 AND owner=?').run(owner);
    db.close();
  }
}

if (require.main === module) main().catch(() => {
  console.error('Telegram listener stopped; check configuration, webhook and service status'); process.exitCode = 1;
});

module.exports = { main, pollOnce };
