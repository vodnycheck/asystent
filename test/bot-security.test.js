'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const originals = require('../originals');
const telegram = require('../telegram');
const config = { token: '123:FAKE_SECURITY_TOKEN', chatId: '456' };
const env = { ANNOUNCEMENT_MODE: 'llm', TELEGRAM_ORIGINALS_ENABLED: 'true' };

function fixture(t) {
  const db = new Database(':memory:');
  telegram.initialize(db);
  t.after(() => db.close());
  const source = { id: 'synthetic-only', title: 'Komunikat testowy', content: 'Ogłoszenie syntetyczne: szkoła zamknięta.', scraped_at: '2026-12-14 15:40:00' };
  const [collection] = originals.capture(db, [source]);
  originals.ensureCards(db);
  const card = db.prepare("SELECT id FROM telegram_notifications WHERE kind='announcement_originals_available'").get().id;
  db.prepare("UPDATE telegram_notifications SET delivered_at=datetime('now') WHERE id=?").run(card);
  db.prepare("INSERT INTO telegram_parts(notification_id,part_index,chat_id,text,status,telegram_message_id) VALUES (?,0,?,'Synthetic button','sent',100)").run(card, config.chatId);
  return { db, collection, card, source };
}
function callback(collection, { updateId = 1, callbackId = 'synthetic-callback', fromId = 456, chatId = 456, type = 'private', messageId = 100, data } = {}) {
  return { update_id: updateId, callback_query: { id: callbackId, from: { id: fromId, is_bot: false },
    data: data === undefined ? `librus_originals:${collection}` : data,
    message: { message_id: messageId, chat: { id: chatId, type } } } };
}
function exportsCount(db) { return db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='announcement_originals'").get().n; }

test('originals security: private configured chat AND sender AND known sent message are required', t => {
  for (const changed of [{ fromId: 999 }, { chatId: 999 }, { type: 'group' }, { messageId: 999 }]) {
    const { db, collection } = fixture(t);
    const result = originals.acceptUpdate(db, callback(collection, changed), { config });
    assert.equal(result.accepted, false);
    assert.equal(exportsCount(db), 0);
  }
});

test('originals security: callback token must be exactly the lowercase opaque token', t => {
  for (const transform of [s => s.slice(0, -1), s => s + '0', s => ' ' + s, s => s + '\n', s => s.toUpperCase(), s => 'librus_originals:' + '0'.repeat(32)]) {
    const { db, collection } = fixture(t);
    const result = originals.acceptUpdate(db, callback(collection, { data: transform('librus_originals:' + collection) }), { config });
    assert.equal(result.accepted, false);
    assert.equal(exportsCount(db), 0);
  }
});

test('originals security: accepted callback, receipt, next offset and export queue commit atomically', t => {
  const { db, collection } = fixture(t);
  db.exec("CREATE TRIGGER test_fail_receipt BEFORE INSERT ON telegram_callback_receipts BEGIN SELECT RAISE(ABORT,'synthetic persistence fault'); END");
  assert.throws(() => originals.acceptUpdate(db, callback(collection), { config }), /synthetic persistence fault/);
  assert.equal(originals.nextOffset(db, 'default'), 0);
  assert.equal(exportsCount(db), 0);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_callback_receipts').get().n, 0);
  db.exec('DROP TRIGGER test_fail_receipt');
  const accepted = originals.acceptUpdate(db, callback(collection), { config });
  assert.equal(accepted.accepted, true);
  assert.equal(originals.nextOffset(db, 'default'), 2);
  assert.equal(exportsCount(db), 1);
});

test('originals security: replayed update and replayed callback do not queue another export', t => {
  const { db, collection } = fixture(t);
  const first = originals.acceptUpdate(db, callback(collection), { config });
  const repeatedUpdate = originals.acceptUpdate(db, callback(collection), { config });
  const repeatedCallback = originals.acceptUpdate(db, callback(collection, { updateId: 2 }), { config });
  assert.equal(first.accepted, true);
  assert.equal(repeatedUpdate.duplicate, true);
  assert.equal(repeatedCallback.duplicate, true);
  assert.equal(exportsCount(db), 1);
  assert.equal(originals.nextOffset(db, 'default'), 3);
});

test('originals security: preceding sent multipart message without button is rejected', t => {
  const { db, collection, card } = fixture(t);
  db.prepare("INSERT INTO telegram_parts(notification_id,part_index,chat_id,text,status,telegram_message_id) VALUES (?,1,?,'Actual final button','sent',101)").run(card, config.chatId);
  assert.equal(originals.acceptUpdate(db, callback(collection), { config }).accepted, false);
  assert.equal(originals.acceptUpdate(db, callback(collection, { updateId: 2, messageId: 101 }), { config }).accepted, true);
});

test('originals security: uncertain document is held and repeated presses reuse pending export', async t => {
  const { db, collection } = fixture(t);
  const first = originals.acceptUpdate(db, callback(collection), { config });
  let requests = 0;
  const request = async method => { assert.equal(method, 'sendDocument'); requests++; throw new telegram.TelegramError('Synthetic timeout', { uncertain: true }); };
  await assert.rejects(telegram.deliver(db, { config, env, request, sleep: async () => {}, processAnnouncements: false, kinds: ['announcement_originals'] }), /outcome unknown/);
  const next = originals.acceptUpdate(db, callback(collection, { updateId: 2, callbackId: 'second-press' }), { config });
  assert.equal(next.notificationId, first.notificationId);
  assert.match(next.answer, /требует проверки/);
  await assert.rejects(telegram.deliver(db, { config, env, request, sleep: async () => {}, processAnnouncements: false, kinds: ['announcement_originals'] }), /need delivery review/);
  assert.equal(requests, 1);
  assert.equal(exportsCount(db), 1);
});

test('originals security: captured source snapshot is immutable and export does not include unrelated history', t => {
  const { db, collection, source } = fixture(t);
  source.content = 'Changed later source';
  originals.capture(db, [source]);
  originals.capture(db, [{ id: 'other-check', title: 'Other check', content: 'UNRELATED_HISTORY', scraped_at: '2026-12-15 15:40:00' }]);
  const exported = originals.exportText(db, collection);
  assert.match(exported, /szkoła zamknięta/);
  assert.doesNotMatch(exported, /Changed later|UNRELATED_HISTORY/);
});

test('originals security: document uses multipart UTF8 attachment and confirmed response', async () => {
  const content = 'Zażółć gęślą jaźń — синтетический текст 🦀';
  const api = telegram.createClient(config.token, async (url, request) => {
    assert.equal(url, `https://api.telegram.org/bot${config.token}/sendDocument`);
    assert.equal(request.redirect, 'error');
    assert.ok(request.body instanceof FormData);
    assert.equal(request.body.get('chat_id'), config.chatId);
    const file = request.body.get('document');
    assert.equal(file.name, 'synthetic.txt');
    assert.equal(await file.text(), content);
    assert.equal(file.type, 'text/plain;charset=utf-8');
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 123 } }) };
  });
  assert.equal((await api('sendDocument', { chat_id: config.chatId, documentText: content, filename: 'synthetic.txt' })).message_id, 123);
});

test('originals security: network errors and Telegram errors never reveal token or provider body', async () => {
  const secretError = `https://api.telegram.org/bot${config.token}/sendDocument LEAKED_PROVIDER_BODY`;
  for (const fetchImpl of [async () => { throw new Error(secretError); }, async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error_code: 500, description: secretError }) })]) {
    const api = telegram.createClient(config.token, fetchImpl);
    await assert.rejects(api('sendDocument', { chat_id: config.chatId, documentText: 'synthetic', filename: 'synthetic.txt' }), error => {
      assert.equal(error.uncertain, true);
      assert.doesNotMatch(error.message, /FAKE_SECURITY_TOKEN|LEAKED_PROVIDER_BODY|api.telegram.org/);
      return true;
    });
  }
});

const commands = require('../bot-commands');
const settings = require('../bot-settings');
function commandUpdate(text, { updateId = 1, fromId = 456, chatId = 456, type = 'private', isBot = false } = {}) {
  return { update_id: updateId, message: { message_id: updateId, text, from: { id: fromId, is_bot: isBot }, chat: { id: chatId, type } } };
}

test('bot commands security: owner sender AND configured private chat required before changing preference', t => {
  for (const changed of [{ fromId: 999 }, { chatId: 999 }, { type: 'group' }, { isBot: true }]) {
    const { db } = fixture(t);
    assert.equal(commands.acceptUpdate(db, commandUpdate('/model local', changed), { config, env }).accepted, false);
    assert.equal(settings.get(db, config.chatId), null);
    assert.equal(db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='bot_reply'").get().n, 0);
  }
});

test('bot commands security: free text, unknown command and other bot mentions are ignored', t => {
  for (const text of ['hello synthetic bot', '/unknown', '/model@other_bot local', '/model local\n/model cloud']) {
    const { db } = fixture(t);
    assert.equal(commands.acceptUpdate(db, commandUpdate(text), { config, env, username: 'configured_bot' }).accepted, false);
    assert.equal(settings.get(db, config.chatId), null);
    assert.equal(originals.nextOffset(db, 'default'), 2);
    assert.equal(db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='bot_reply'").get().n, 0);
  }
});

test('bot commands security: saved model preference is scoped to owner and default removes override', t => {
  const { db } = fixture(t);
  const options = { config, env: { ...env, SUMMARY_BACKEND: 'local' }, username: 'configured_bot' };
  assert.equal(commands.acceptUpdate(db, commandUpdate('/model@CONFIGURED_BOT openrouter'), options).accepted, true);
  assert.equal(settings.get(db, config.chatId), 'cloud');
  assert.equal(settings.get(db, '999'), null);
  assert.equal(settings.effectiveEnv(db, { TELEGRAM_CHAT_ID: '456', SUMMARY_BACKEND: 'local' }).SUMMARY_BACKEND, 'cloud');
  assert.equal(settings.effectiveEnv(db, { TELEGRAM_CHAT_ID: '999', SUMMARY_BACKEND: 'local' }).SUMMARY_BACKEND, 'local');
  commands.acceptUpdate(db, commandUpdate('/model default', { updateId: 2 }), options);
  assert.equal(settings.get(db, config.chatId), null);
  assert.equal(settings.effectiveEnv(db, { TELEGRAM_CHAT_ID: '456', SUMMARY_BACKEND: 'local' }).SUMMARY_BACKEND, 'local');
});

test('bot commands security: preference, reply and next offset roll back together on persistence failure', t => {
  const { db } = fixture(t);
  db.exec("CREATE TRIGGER test_fail_command_reply BEFORE INSERT ON telegram_notifications WHEN NEW.kind='bot_reply' BEGIN SELECT RAISE(ABORT,'synthetic reply persistence fault'); END");
  assert.throws(() => commands.acceptUpdate(db, commandUpdate('/model local'), { config, env }), /synthetic reply persistence fault/);
  assert.equal(settings.get(db, config.chatId), null);
  assert.equal(originals.nextOffset(db, 'default'), 0);
  db.exec('DROP TRIGGER test_fail_command_reply');
  assert.equal(commands.acceptUpdate(db, commandUpdate('/model local'), { config, env }).accepted, true);
  assert.equal(settings.get(db, config.chatId), 'local');
  assert.equal(originals.nextOffset(db, 'default'), 2);
});

test('bot commands security: replayed command cannot reverse a later model preference', t => {
  const { db } = fixture(t);
  commands.acceptUpdate(db, commandUpdate('/model local'), { config, env });
  commands.acceptUpdate(db, commandUpdate('/model openrouter', { updateId: 2 }), { config, env });
  const replay = commands.acceptUpdate(db, commandUpdate('/model local'), { config, env });
  assert.equal(replay.duplicate, true);
  assert.equal(settings.get(db, config.chatId), 'cloud');
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='bot_reply'").get().n, 2);
});

test('bot commands security: acknowledging help never marks a school source as delivered', async t => {
  const { db } = fixture(t);
  db.exec('CREATE TABLE announcements(id TEXT PRIMARY KEY,delivered INTEGER DEFAULT 0)');
  db.prepare("INSERT INTO announcements(id) VALUES ('1')").run();
  commands.acceptUpdate(db, commandUpdate('/help'), { config, env });
  await telegram.deliver(db, { config, env, processAnnouncements: false, kinds: ['bot_reply'], sleep: async () => {}, request: async method => { assert.equal(method, 'sendMessage'); return { message_id: 987 }; } });
  assert.equal(db.prepare("SELECT delivered FROM announcements WHERE id='1'").get().delivered, 0);
  assert.ok(db.prepare("SELECT delivered_at FROM telegram_notifications WHERE kind='bot_reply'").get().delivered_at);
});
