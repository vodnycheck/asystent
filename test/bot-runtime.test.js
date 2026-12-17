'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const telegram = require('../telegram');
const originals = require('../originals');
const runtime = require('../bot-runtime');
const config = { token: '123:FAKE_RUNTIME_TOKEN', chatId: '456' };
const env = { ANNOUNCEMENT_MODE: 'llm', TELEGRAM_ORIGINALS_ENABLED: 'true' };
function fixture(t) {
  const db = new Database(':memory:'); telegram.initialize(db); t.after(() => db.close()); return db;
}
function callbackFixture(t) {
  const db = fixture(t);
  const [collection] = originals.capture(db, [{ id: 'synthetic-only', title: 'Synthetic title', content: 'Synthetic original only', scraped_at: '2026-12-14 15:40:00' }]);
  originals.ensureCards(db);
  const notification = db.prepare('SELECT id FROM telegram_notifications').get().id;
  db.prepare("UPDATE telegram_notifications SET delivered_at=datetime('now')").run();
  db.prepare("INSERT INTO telegram_parts(notification_id,part_index,chat_id,text,status,telegram_message_id) VALUES (?,0,?,'Synthetic button','sent',100)").run(notification, config.chatId);
  return { db, update: { update_id: 7, callback_query: { id: 'synthetic-callback-runtime', data: 'librus_originals:' + collection,
    from: { id: 456, is_bot: false }, message: { message_id: 100, chat: { id: 456, type: 'private' } } } } };
}
function activeSender(db) { db.prepare('INSERT INTO telegram_delivery_lock(id,owner,expires_at) VALUES (1,?,?)').run('synthetic-active-sender', Date.now() + 120000); }

test('bot runtime: poll requests persisted offset and only callbacks/messages, even without explicit stateKey', async t => {
  const db = fixture(t);
  db.prepare('INSERT INTO telegram_receiver_state(id,next_offset) VALUES (?,?)').run('default', 123);
  await runtime.pollOnce(db, { config, env, api: async (method, payload) => {
    assert.equal(method, 'getUpdates'); assert.equal(payload.offset, 123); assert.equal(payload.timeout, 25);
    assert.deepEqual([...payload.allowed_updates].sort(), ['callback_query', 'message']); return [];
  } });
});

test('bot runtime: callback receipt, export and offset exist before callback acknowledgement', async t => {
  const { db, update } = callbackFixture(t); activeSender(db);
  const calls = []; const logs = [];
  await runtime.pollOnce(db, { config, env, stateKey: 'synthetic-state', log: value => logs.push(value), api: async method => {
    calls.push(method);
    if (method === 'getUpdates') return [update];
    assert.equal(method, 'answerCallbackQuery');
    assert.equal(originals.nextOffset(db, 'synthetic-state'), 8);
    assert.equal(db.prepare('SELECT count(*) n FROM telegram_callback_receipts').get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='announcement_originals'").get().n, 1);
    return true;
  } });
  assert.deepEqual(calls, ['getUpdates', 'answerCallbackQuery']);
  assert.ok(logs.some(value => /active sender/.test(value)));
});

test('bot runtime: failed callback acknowledgement keeps durable request and active sender defers sending', async t => {
  const { db, update } = callbackFixture(t); activeSender(db);
  const logs = [];
  await runtime.pollOnce(db, { config, env, stateKey: 'synthetic-state', log: value => logs.push(value), api: async method => {
    if (method === 'getUpdates') return [update];
    assert.equal(method, 'answerCallbackQuery'); throw new Error('Synthetic acknowledgement failure');
  } });
  assert.equal(originals.nextOffset(db, 'synthetic-state'), 8);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='announcement_originals'").get().n, 1);
  assert.ok(logs.some(value => /acknowledgement unavailable/.test(value)));
});

test('bot runtime: reply drain restricts kinds and never enables announcement processing', async t => {
  const db = fixture(t); const original = telegram.deliver; t.after(() => { telegram.deliver = original; });
  let drains = 0;
  telegram.deliver = async (receivedDb, options) => {
    assert.equal(receivedDb, db); assert.equal(options.processAnnouncements, false);
    assert.deepEqual(options.kinds, ['announcement_originals', 'announcement_originals_available', 'bot_reply',
      'school_attendance','school_calendar','collection_summary']); drains++;
  };
  await runtime.pollOnce(db, { config, env, stateKey: 'synthetic-state', api: async method => { assert.equal(method, 'getUpdates'); return []; } });
  assert.equal(drains, 1);
});

test('bot runtime: queued school alerts and reports drain without invoking models', async t => {
  const db = fixture(t);
  for (const kind of ['school_attendance','school_calendar','collection_summary']) {
    db.prepare('INSERT INTO telegram_notifications(id,kind,source_id,text) VALUES (?,?,?,?)')
      .run(kind,kind,'synthetic-only','Synthetic retry');
  }
  let sent = 0;
  const options = {config,env,api:async method => method === 'getUpdates' ? [] : {message_id:++sent}};
  await runtime.pollOnce(db,options);
  await runtime.pollOnce(db,options);
  assert.equal(sent,3);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications WHERE delivered_at IS NULL').get().n,0);
});

test('bot runtime: uncertain sendDocument keeps offset committed and never resends automatically', async t => {
  const { db, update } = callbackFixture(t); let sent = 0; let polls = 0;
  const api = async method => {
    if (method === 'getUpdates') return polls++ ? [] : [update];
    if (method === 'answerCallbackQuery') return true;
    assert.equal(method, 'sendDocument'); sent++; throw new telegram.TelegramError('Synthetic timeout', { uncertain: true });
  };
  const options = { config, env, stateKey: 'synthetic-state', api };
  await assert.rejects(runtime.pollOnce(db, options), /outcome unknown/);
  assert.equal(originals.nextOffset(db, 'synthetic-state'), 8);
  assert.equal(db.prepare("SELECT status FROM telegram_parts WHERE notification_id LIKE 'originals:%'").get().status, 'uncertain');
  await assert.rejects(runtime.pollOnce(db, options), /need delivery review/);
  assert.equal(sent, 1);
});

function mainFixture(t, fakeApi) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librus-synthetic-runtime-'));
  const dbPath = path.join(directory, 'synthetic.sqlite');
  const variables = { TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: config.token, TELEGRAM_CHAT_ID: config.chatId, LIBRUS_DB_PATH: dbPath, ANNOUNCEMENT_MODE: 'llm' };
  const previous = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
  Object.assign(process.env, variables);
  const createClient = telegram.createClient; telegram.createClient = () => fakeApi;
  t.after(() => {
    telegram.createClient = createClient;
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return dbPath;
}

test('bot runtime: configured webhook stops startup without modifying it or publishing commands', async t => {
  const methods = [];
  const dbPath = mainFixture(t, async method => { methods.push(method); assert.equal(method, 'getWebhookInfo'); return { url: 'https://synthetic.invalid/webhook' }; });
  await assert.rejects(runtime.main(), /webhook already configured/);
  assert.deepEqual(methods, ['getWebhookInfo']);
  const db = new Database(dbPath); t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_receiver_lock').get().n, 0);
});

test('bot runtime: commands are scoped to verified owner chat and receiver lease is released on shutdown', async t => {
  const calls = [];
  const preexistingStops = new Set(process.listeners('SIGTERM'));
  const dbPath = mainFixture(t, async (method, payload) => {
    calls.push(method);
    if (method === 'getWebhookInfo') return { url: '' };
    if (method === 'getMe') return { username: 'synthetic_bot' };
    if (method === 'getChat') return { id: 456, type: 'private' };
    if (method === 'setMyCommands') { assert.deepEqual(payload.scope, { type: 'chat', chat_id: '456' }); assert.ok(payload.commands.some(item => item.command === 'help')); return true; }
    assert.equal(method, 'getUpdates');
    const stop = process.listeners('SIGTERM').find(listener => !preexistingStops.has(listener));
    assert.equal(typeof stop, 'function'); stop(); return [];
  });
  await runtime.main();
  assert.deepEqual(calls, ['getWebhookInfo', 'getMe', 'getChat', 'setMyCommands', 'getUpdates']);
  const db = new Database(dbPath); t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_receiver_lock').get().n, 0);
});

test('bot runtime: active receiver lease refuses second listener before contacting Telegram', async t => {
  let requests = 0;
  const dbPath = mainFixture(t, async () => { requests++; return {}; });
  const db = new Database(dbPath); telegram.initialize(db);
  db.prepare('INSERT INTO telegram_receiver_lock(id,owner,expires_at) VALUES (1,?,?)').run('existing-synthetic-owner', Date.now() + 90000); db.close();
  await assert.rejects(runtime.main(), /Another Telegram listener is active/);
  assert.equal(requests, 0);
});

test('bot runtime: heartbeat detects lost lease and cleanup cannot delete the replacement owner lease', async t => {
  const interval = global.setInterval; let heartbeat;
  global.setInterval = fn => { if (!heartbeat) heartbeat = fn; return { unref() {} }; };
  t.after(() => { global.setInterval = interval; });
  let dbPath;
  dbPath = mainFixture(t, async method => {
    if (method === 'getWebhookInfo') return { url: '' };
    if (method === 'getMe') return { username: 'synthetic_bot' };
    if (method === 'getChat') return { id: 456, type: 'private' };
    if (method === 'setMyCommands') return true;
    assert.equal(method, 'getUpdates');
    const db = new Database(dbPath); db.prepare('UPDATE telegram_receiver_lock SET owner=?').run('replacement-synthetic-owner'); db.close();
    heartbeat(); return [];
  });
  await assert.rejects(runtime.main(), /listener lease lost/);
  const db = new Database(dbPath); t.after(() => db.close());
  assert.equal(db.prepare('SELECT owner FROM telegram_receiver_lock').get().owner, 'replacement-synthetic-owner');
});
