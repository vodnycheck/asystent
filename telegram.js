'use strict';

const crypto = require('node:crypto');
const announcements = require('./announcement-pipeline');
const originals = require('./originals');
const loadTime = require('./load-time');

function initialize(db) {
  db.pragma('busy_timeout = 5000');
  loadTime.initialize(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_notifications (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, source_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL DEFAULT '', text TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), delivered_at TEXT
    );
    CREATE TABLE IF NOT EXISTS telegram_parts (
      notification_id TEXT NOT NULL, part_index INTEGER NOT NULL,
      chat_id TEXT NOT NULL, text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','uncertain')),
      telegram_message_id INTEGER, retry_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT, PRIMARY KEY(notification_id, part_index)
    );
    CREATE TABLE IF NOT EXISTS telegram_delivery_lock (
      id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
  `);
  announcements.initialize(db);
  originals.initialize(db);
}

function formatNotification(kind, item) {
  if (kind === 'message') {
    return [`📩 Сообщение Librus`, `Тема: ${item.subject || '(без темы)'}`,
      `От: ${item.sender || '—'}`, `Дата: ${item.date || '—'}`, '',
      item.body || item.snippet || '(В Librus пока доступен только заголовок сообщения.)',
      item.link ? `\n${item.link}` : ''].filter(value => value !== undefined).join('\n').trim();
  }
  if (kind === 'announcement') {
    return ['📢 Объявление Librus', item.title || '(без заголовка)',
      `Автор: ${item.author || '—'}`, `Дата: ${item.date || '—'}`, '',
      item.content || item.summary || '(без текста)', item.link ? `\n${item.link}` : ''].join('\n').trim();
  }
  const values = item.values || JSON.parse(item.values_json || item.valuesJson || '{}');
  return [item.parserRepair ? '📊 Восстановлен полный список оценок Librus' : '📊 Изменение оценок Librus',
    ...(item.parserRepair ? ['Исправлено считывание сайта. В списке могут быть ранее пропущенные оценки; это не список только новых оценок.'] : []), `Предмет: ${item.subject}`,
    `Текущие оценки: ${(values.grades || []).join(', ') || values.summary || 'нет оценок'}`].join('\n');
}

function splitText(text) {
  const chunks = [];
  let rest = text;
  while (rest.length > 3800) {
    let end = rest.lastIndexOf('\n', 3800);
    if (end < 1900) end = 3800;
    // Do not split a UTF-16 surrogate pair (emoji).
    if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end--;
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  if (rest) chunks.push(rest);
  return chunks.map((chunk, index) => chunks.length > 1 ? `Часть ${index + 1}/${chunks.length}\n${chunk}` : chunk);
}

function enqueue(db, changes, { backfill = false, env = process.env } = {}) {
  changes = loadTime.stampChanges(db, changes);
  if (originals.enabled(env)) originals.capture(db, changes.announcements);
  const insert = db.prepare('INSERT OR IGNORE INTO telegram_notifications (id,kind,source_id,fingerprint,text) VALUES (?,?,?,?,?)');
  let added = 0;
  for (const [kind, items] of [['message', changes.messages], ['announcement', changes.announcements], ['grade', changes.grades]]) {
    for (const item of items || []) {
      if (kind === 'announcement' && announcements.mode(env) !== 'raw') {
        added += announcements.queue(db, item);
        continue;
      }
      // Do not notify with a partial list-only record; later scrapes backfill it.
      if (kind === 'message' && !item.body) continue;
      const fingerprint = item.fingerprint || '';
      if (kind === 'grade' && backfill && db.prepare(
        'SELECT 1 FROM telegram_notifications WHERE kind=? AND source_id=? AND fingerprint=? AND delivered_at IS NULL'
      ).get(kind, item.id, fingerprint)) continue;
      // Each observed grade change is its own event, even an A -> B -> A cycle.
      const id = kind === 'grade' ? crypto.randomUUID() : `${kind}:${item.id}`;
      added += insert.run(id, kind, item.id, fingerprint, formatNotification(kind, item)).changes;
      if (kind === 'announcement') originals.bindForSources(db, id, [item.id]);
    }
  }
  return added;
}

function backfill(db) {
  return db.transaction(() => enqueue(db, {
    messages: db.prepare('SELECT * FROM messages WHERE delivered=0').all(),
    announcements: db.prepare('SELECT * FROM announcements WHERE delivered=0').all(),
    grades: db.prepare('SELECT * FROM grades WHERE delivered=0').all(),
  }, { backfill: true }))();
}

function configFromEnv(env = process.env) {
  if (env.TELEGRAM_ENABLED === 'false' || (!env.TELEGRAM_BOT_TOKEN && !env.TELEGRAM_CHAT_ID)) return null;
  if (!env.TELEGRAM_BOT_TOKEN || !/^-?\d+$/.test(env.TELEGRAM_CHAT_ID || '')) {
    throw new Error('Set both TELEGRAM_BOT_TOKEN and a numeric TELEGRAM_CHAT_ID in the local environment file');
  }
  return { token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID };
}

class TelegramError extends Error {
  constructor(message, { uncertain = false, retryAfter = 0, rateLimited = false } = {}) {
    super(message);
    this.uncertain = uncertain;
    this.retryAfter = retryAfter;
    this.rateLimited = rateLimited;
  }
}

function createClient(token, fetchImpl = globalThis.fetch) {
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error('Invalid TELEGRAM_BOT_TOKEN format');
  return async (method, payload = {}) => {
    if (!['getMe', 'getWebhookInfo', 'getUpdates', 'sendMessage', 'sendDocument', 'answerCallbackQuery', 'setMyCommands', 'getChat'].includes(method)) throw new Error('Unsupported Telegram method');
    let response;
    let body;
    try {
      let requestBody = JSON.stringify(payload);
      let headers = { 'content-type': 'application/json' };
      if (method === 'sendDocument') {
        requestBody = new FormData();
        requestBody.set('chat_id', String(payload.chat_id));
        requestBody.set('document', new Blob([payload.documentText], { type: 'text/plain;charset=utf-8' }), payload.filename);
        if (payload.caption) requestBody.set('caption', payload.caption);
        headers = {};
      }
      response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST', headers, body: requestBody,
        signal: AbortSignal.timeout(method === 'sendDocument' ? 60000 : method === 'getUpdates' ? 35000 : 20000), redirect: 'error',
      });
      body = await response.json();
    } catch {
      // Never log raw fetch errors: their URLs can contain the bot token.
      throw new TelegramError('Telegram network/response failure; delivery outcome is unknown', { uncertain: ['sendMessage','sendDocument'].includes(method) });
    }
    if (!response.ok || !body.ok) {
      const code = Number(body.error_code || response.status);
      throw new TelegramError(`Telegram rejected request (code ${code})`, {
        uncertain: ['sendMessage','sendDocument'].includes(method) && code >= 500,
        rateLimited: code === 429,
        retryAfter: Number(body.parameters?.retry_after) || 1,
      });
    }
    if (['sendMessage','sendDocument'].includes(method) && !Number.isInteger(body.result?.message_id)) {
      throw new TelegramError('Telegram response has no message ID; delivery outcome is unknown', { uncertain: true });
    }
    return body.result;
  };
}

function acknowledge(db, notification) {
  db.prepare("UPDATE telegram_notifications SET delivered_at=datetime('now') WHERE id=?").run(notification.id);
  if (['announcement_originals','announcement_originals_available','bot_reply'].includes(notification.kind)) {
    // Export acknowledgements never alter collection/filter/digest state.
  } else if (notification.kind === 'announcement_digest') {
    announcements.markDelivered(db, notification.id);
  } else if (notification.kind === 'grade') {
    db.prepare(`UPDATE grades SET delivered=1 WHERE id=? AND fingerprint=? AND NOT EXISTS (
      SELECT 1 FROM telegram_notifications WHERE kind='grade' AND source_id=? AND delivered_at IS NULL
    )`).run(notification.source_id, notification.fingerprint, notification.source_id);
  } else if (['message','announcement'].includes(notification.kind)) {
    const table = notification.kind === 'message' ? 'messages' : 'announcements';
    db.prepare(`UPDATE ${table} SET delivered=1 WHERE id=?`).run(notification.source_id);
  }
}

async function deliver(db, { config = configFromEnv(), request, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = () => {}, env = process.env, announcementClient, processAnnouncements = true, kinds } = {}) {
  if (!config) return { enabled: false, sent: 0 };
  let processing = { failures: 0, review: 0 };
  let processingError;
  let announcementMode;
  try { announcementMode = announcements.mode(env); }
  catch { processingError = new Error('Invalid announcement mode; direct notifications are still delivered'); }
  const api = request || createClient(config.token);
  const owner = crypto.randomUUID();
  const acquire = db.prepare(`INSERT INTO telegram_delivery_lock (id,owner,expires_at) VALUES (1,?,?)
    ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE expires_at < ?`);
  if (!acquire.run(owner, Date.now() + 120000, Date.now()).changes) throw new Error('Another Telegram sender is active');
  let sent = 0;
  let blocked = 0;
  const heartbeat = setInterval(() => {
    db.prepare('UPDATE telegram_delivery_lock SET expires_at=? WHERE id=1 AND owner=?').run(Date.now() + 120000, owner);
  }, 20000);
  heartbeat.unref();
  try {
    // A previous process may have crashed after Telegram accepted its request.
    db.prepare("UPDATE telegram_parts SET status='uncertain',last_error='Sender stopped before acknowledgement' WHERE status='sending'").run();
    // Send direct notifications before any model request, including slow failures.
    for (const phase of [0, 1]) {
      if (phase === 1 && !processingError && processAnnouncements) {
        try { processing = await announcements.prepare(db, { env, client: announcementClient, log }); }
        catch { processingError = new Error('Announcement pipeline configuration failed; direct notifications were delivered'); }
      }
      if (phase === 1 && originals.enabled(env) && announcementMode !== 'paused' && processAnnouncements) originals.ensureCards(db);
      const notifications = db.prepare(`SELECT * FROM telegram_notifications WHERE delivered_at IS NULL
        AND kind ${phase === 0 ? 'IN' : 'NOT IN'} ('message','grade','school_attendance','school_calendar') ORDER BY rowid`).all();
      for (const notification of notifications) {
        if (kinds && !kinds.includes(notification.kind)) continue;
        if ((notification.kind === 'announcement' && announcementMode !== 'raw') ||
            (notification.kind === 'announcement_digest' && announcementMode !== 'llm') ||
            (notification.kind === 'announcement_originals_available' && announcementMode === 'paused')) {
          log(`Legacy announcement held for review: ${notification.id}`);
          if (announcementMode === 'llm' && notification.kind === 'announcement') blocked++;
          continue;
        }
        db.transaction(() => {
          const parts = notification.kind === 'announcement_originals' ? originals.splitDocuments(notification.text) : splitText(notification.text);
          const insert = db.prepare('INSERT OR IGNORE INTO telegram_parts (notification_id,part_index,chat_id,text) VALUES (?,?,?,?)');
          parts.forEach((text, index) => insert.run(notification.id, index, String(config.chatId), text));
        })();
        const parts = db.prepare('SELECT * FROM telegram_parts WHERE notification_id=? ORDER BY part_index').all(notification.id);
        if (parts.some(part => part.chat_id !== String(config.chatId))) throw new Error('Pending notifications belong to another Telegram chat; review before changing the destination');
        if (parts.some(part => part.status === 'uncertain')) {
          blocked++;
          log(`Telegram delivery needs review: ${notification.id}`);
          continue;
        }
        for (const part of parts) {
          if (part.status === 'sent') continue;
          if (part.retry_at > Date.now()) throw new Error('Telegram rate limit is still active; queued records are preserved');
          for (let attempt = 0; attempt < 3; attempt++) {
            if (!db.prepare('UPDATE telegram_delivery_lock SET expires_at=? WHERE id=1 AND owner=?').run(Date.now() + 120000, owner).changes) {
              throw new Error('Telegram sender lock was lost');
            }
            db.prepare("UPDATE telegram_parts SET status='sending',last_error=NULL WHERE notification_id=? AND part_index=?").run(notification.id, part.part_index);
            let result;
            try {
              if (notification.kind === 'announcement_originals') {
                result = await api('sendDocument', { chat_id: config.chatId, documentText: part.text,
                  filename: `librus-${notification.source_id.startsWith('excluded:') ? 'excluded' : 'announcements'}-${notification.source_id.startsWith('date:') ? notification.source_id.slice(5) : notification.source_id.startsWith('excluded:') ? notification.source_id.slice(9, 21) : notification.source_id.slice(0, 12)}-${part.part_index + 1}.txt`,
                  caption: parts.length > 1 ? `Оригиналы объявлений · часть ${part.part_index + 1}/${parts.length}` :
                    notification.source_id.startsWith('date:') ? `Оригиналы объявлений за ${notification.source_id.slice(5)}` : notification.source_id.startsWith('excluded:') ? 'Исключённые объявления этой проверки с причинами' : 'Все объявления этой проверки' });
              } else {
                result = await api('sendMessage', { chat_id: config.chatId, text: part.text,
                  link_preview_options: { is_disabled: true },
                  ...(part.part_index === parts.length - 1 ? { reply_markup: originals.keyboard(db, notification.id) } : {}) });
              }
            } catch (error) {
              const uncertain = error.uncertain !== false && !error.rateLimited;
              db.prepare('UPDATE telegram_parts SET status=?,retry_at=?,last_error=? WHERE notification_id=? AND part_index=?').run(
                uncertain ? 'uncertain' : 'pending', error.rateLimited ? Date.now() + error.retryAfter * 1000 : 0,
                uncertain ? 'Delivery outcome unknown; manual review required' : 'Telegram explicitly rejected request', notification.id, part.part_index
              );
              if (error.rateLimited && error.retryAfter <= 60 && attempt < 2) {
                await sleep(error.retryAfter * 1000);
                continue;
              }
              throw new Error(uncertain ? `Telegram delivery outcome unknown for ${notification.id}; review before retrying` : 'Telegram rejected delivery; queued records are preserved');
            }
            // Persist each confirmed part immediately. A restart resumes unsent parts.
            db.prepare("UPDATE telegram_parts SET status='sent',telegram_message_id=?,retry_at=0 WHERE notification_id=? AND part_index=?").run(result.message_id, notification.id, part.part_index);
            sent++;
            await sleep(1100);
            break;
          }
        }
        db.transaction(() => {
          const remaining = db.prepare("SELECT count(*) n FROM telegram_parts WHERE notification_id=? AND status!='sent'").get(notification.id).n;
          if (!remaining) acknowledge(db, notification);
        })();
      }
    }
    if (blocked) throw new Error(`${blocked} Telegram notifications need delivery review; they were not resent`);
    log(`Telegram sent ${sent} message parts`);
    if (processingError) throw processingError;
    if (processing.failures) throw new Error(`${processing.failures} announcements could not be processed; sources and direct deliveries were preserved`);
    if (processing.review) log(`${processing.review} announcements need policy review; they were not discarded`);
    return { enabled: true, sent, processedIds: processing.processedIds || [] };
  } catch (error) {
    error.processedIds = processing.processedIds || [];
    throw error;
  } finally {
    clearInterval(heartbeat);
    db.prepare('DELETE FROM telegram_delivery_lock WHERE id=1 AND owner=?').run(owner);
  }
}

function resolveUncertain(db, id, received) {
  return db.transaction(() => {
    if (db.prepare('SELECT 1 FROM telegram_delivery_lock WHERE expires_at > ?').get(Date.now())) {
      throw new Error('Another Telegram sender is active');
    }
    const notification = db.prepare('SELECT * FROM telegram_notifications WHERE id=? AND delivered_at IS NULL').get(id);
    if (!notification) throw new Error('Pending notification not found');
    const changed = db.prepare("UPDATE telegram_parts SET status=?,last_error=?,retry_at=0 WHERE notification_id=? AND status='uncertain'").run(
      received ? 'sent' : 'pending', received ? 'Confirmed received manually' : null, id
    ).changes;
    if (changed && received && !db.prepare("SELECT 1 FROM telegram_parts WHERE notification_id=? AND status!='sent'").get(id)) {
      acknowledge(db, notification);
    }
    return changed;
  })();
}

module.exports = { initialize, enqueue, backfill, formatNotification, splitText, configFromEnv, createClient, TelegramError, deliver, resolveUncertain };
