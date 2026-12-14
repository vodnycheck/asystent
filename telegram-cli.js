#!/usr/bin/env node
'use strict';

const path = require('node:path');
const Database = require('better-sqlite3');
const telegram = require('./telegram');

async function main() {
  const command = process.argv[2] || 'status';
  if (['bot-info', 'discover-chat', 'verify'].includes(command)) {
    const request = telegram.createClient(process.env.TELEGRAM_BOT_TOKEN);
    const bot = await request('getMe');
    console.log(JSON.stringify({ bot: bot.username, name: bot.first_name }));
    if (command === 'discover-chat') {
      const webhook = await request('getWebhookInfo');
      if (webhook.url) throw new Error('This bot already has a webhook. Use a dedicated bot; no webhook was changed');
      const updates = await request('getUpdates', { timeout: 0, limit: 100 });
      const chats = new Map();
      for (const update of updates) {
        const chat = update.message?.chat;
        if (chat?.type === 'private') chats.set(String(chat.id), { chatId: String(chat.id), username: chat.username || null, firstName: chat.first_name || null });
      }
      console.log(JSON.stringify({ privateChats: [...chats.values()] }, null, 2));
    } else if (command === 'verify') {
      const config = telegram.configFromEnv();
      if (!config) throw new Error('Telegram delivery is disabled or not configured');
      const chat = await request('getChat', { chat_id: config.chatId });
      console.log(JSON.stringify({ chatId: String(chat.id), type: chat.type, title: chat.title || chat.first_name || null }));
    }
    return;
  }
  const db = new Database(process.env.LIBRUS_DB_PATH || path.join(__dirname, 'librus.db'));
  try {
    telegram.initialize(db);
    if (['status', 'preview', 'deliver'].includes(command)) telegram.backfill(db);
    switch (command) {
      case 'status':
        console.log(JSON.stringify({
          configured: !!process.env.TELEGRAM_BOT_TOKEN && !!process.env.TELEGRAM_CHAT_ID,
          enabled: process.env.TELEGRAM_ENABLED !== 'false',
          queued: db.prepare('SELECT kind,count(*) count FROM telegram_notifications WHERE delivered_at IS NULL GROUP BY kind').all(),
          parts: db.prepare('SELECT status,count(*) count FROM telegram_parts GROUP BY status').all(),
        }, null, 2));
        break;
      case 'preview':
        console.log(JSON.stringify(db.prepare('SELECT id,kind,text FROM telegram_notifications WHERE delivered_at IS NULL ORDER BY rowid').all(), null, 2));
        break;
      case 'deliver': {
        const result = await telegram.deliver(db, { log: message => console.error(`[LibrusWatcher] ${message}`) });
        if (!result.enabled) throw new Error('Telegram delivery is disabled or not configured');
        console.log(JSON.stringify(result));
        break;
      }
      case 'retry-uncertain':
      case 'confirm-received': {
        const id = process.argv[3];
        if (!id) throw new Error('Specify one notification ID after reviewing whether Telegram already received it');
        const received = command === 'confirm-received';
        const changed = telegram.resolveUncertain(db, id, received);
        console.log(JSON.stringify({ resolvedParts: changed, action: received ? 'confirmed received' : 'retry requested' }));
        break;
      }
      default:
        throw new Error('Commands: status, preview, bot-info, discover-chat, verify, deliver, retry-uncertain <notification-id>, confirm-received <notification-id>');
    }
  } finally {
    db.close();
  }
}

main().catch(error => {
  console.error(`[LibrusWatcher] ${error.message}`);
  process.exitCode = 1;
});
