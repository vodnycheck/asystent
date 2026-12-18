'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const telegram = require('../telegram');
const originals = require('../originals');
const commands = require('../bot-commands');
const settings = require('../bot-settings');
const pipeline = require('../announcement-pipeline');

const config = { token: '123:TEST_TOKEN', chatId: '456' };
const env = { TELEGRAM_CHAT_ID: config.chatId, SUMMARY_BACKEND: 'cloud', ANNOUNCEMENT_VERIFY_BACKEND: 'cloud',
  OLLAMA_SUMMARY_MODEL: 'test-local', OPENROUTER_SUMMARY_MODEL: 'test-cloud', OPENROUTER_API_KEY: 'FAKE_SECRET_KEY' };
const stateKey = 'bot-command-test';

function fixture(t, filename = ':memory:') {
  const db = new Database(filename);
  t.after(() => { if (db.open) db.close(); });
  telegram.initialize(db);
  return db;
}

function update(text, updateId = 1, changes = {}) {
  return { update_id: updateId, message: { message_id: updateId, text, from: { id: Number(config.chatId), is_bot: false },
    chat: { id: Number(config.chatId), type: 'private' }, ...changes } };
}

function accept(db, text, updateId = 1, changes = {}) {
  return commands.acceptUpdate(db, update(text, updateId, changes), { config, env, stateKey, username: 'test_bot' });
}

function reply(db, result) { return db.prepare('SELECT * FROM telegram_notifications WHERE id=?').get(result.notificationId); }

test('help and start describe available commands without revealing environment secrets', t => {
  const db = fixture(t);
  for (const [index, command] of ['/help', '/start', '/help@test_bot'].entries()) {
    const result = accept(db, command, index + 1);
    assert.equal(result.accepted, true);
    const notification = reply(db, result);
    assert.equal(notification.kind, 'bot_reply');
    for (const text of ['/model local', '/model openrouter', '/model default', '/originals']) assert.ok(notification.text.includes(text));
    assert.ok(notification.text.includes('Сообщения и оценки приходят без LLM'));
    assert.ok(!notification.text.includes(env.OPENROUTER_API_KEY));
    assert.ok(!notification.text.includes(config.token));
  }
  assert.deepEqual(commands.menu.map(item => item.command), ['help','model','originals']);
});

test('model commands select local or OpenRouter, while default restores explicit environment mode', t => {
  const db = fixture(t);
  assert.equal(settings.get(db, config.chatId), null);
  assert.ok(reply(db, accept(db, '/model')).text.includes('OpenRouter'));
  const modes = [['local','local'], ['openrouter','cloud']];
  for (const [index, [command, expected]] of modes.entries()) {
    const result = accept(db, '/model ' + command, index + 2);
    assert.equal(result.accepted, true);
    assert.equal(settings.get(db, config.chatId), expected);
    assert.equal(settings.effectiveEnv(db, env).SUMMARY_BACKEND, expected);
    assert.ok(reply(db, result).text.includes('Выбор сохранён'));
  }
  accept(db, '/model local', 5);
  const reset = commands.acceptUpdate(db, update('/model default', 6), { config, env: { ...env, SUMMARY_BACKEND: 'cloud' }, stateKey });
  assert.equal(settings.get(db, config.chatId), null);
  assert.ok(reply(db, reset).text.includes('OpenRouter'));
  assert.equal(settings.effectiveEnv(db, { ...env, SUMMARY_BACKEND: 'cloud' }).SUMMARY_BACKEND, 'cloud');
});

test('model preferences survive SQLite close/reopen and apply only to the configured owner', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librus-bot-commands-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'test.db');
  const first = fixture(t, filename);
  accept(first, '/model local');
  first.close();
  const reopened = fixture(t, filename);
  assert.equal(settings.get(reopened, config.chatId), 'local');
  assert.equal(settings.effectiveEnv(reopened, env).SUMMARY_BACKEND, 'local');
  assert.equal(settings.effectiveEnv(reopened, { ...env, TELEGRAM_CHAT_ID: '999' }).SUMMARY_BACKEND, 'cloud');
  assert.equal(settings.effectiveEnv(reopened, { SUMMARY_BACKEND: 'cloud' }).SUMMARY_BACKEND, 'cloud');
  assert.equal(originals.nextOffset(reopened, stateKey), 2);
  assert.equal(accept(reopened, '/model auto').duplicate, true);
  assert.equal(settings.get(reopened, config.chatId), 'local');
});

test('the next processing client uses only the saved explicit mode', t => {
  const db = fixture(t);
  const originalEnv = { ...env };
  accept(db, '/model local');
  const effective = settings.effectiveEnv(db, env);
  const local = pipeline.createClients(db, { env: effective });
  assert.equal(local.client.config.mode, 'local');
  accept(db, '/model openrouter', 2);
  const cloud = pipeline.createClients(db, { env: settings.effectiveEnv(db, env) });
  assert.equal(cloud.client.config.mode, 'cloud');
  assert.deepEqual(env, originalEnv);
});

test('prepare reloads the saved mode for the next processing run instead of a stale environment value', async t => {
  const db = fixture(t);
  const processingEnv = { ...env, ANNOUNCEMENT_MODE: 'llm', STUDENT_GRADE: '2', SUMMARY_BACKEND: 'stale-invalid-value' };
  accept(db, '/model local');
  const result = await pipeline.prepare(db, { env: processingEnv });
  assert.equal(result.failures, 0);
  accept(db, '/model default', 2);
  await assert.rejects(pipeline.prepare(db, { env: processingEnv }), /SUMMARY_BACKEND must be/);
});

test('an explicit local backend wins over a saved cloud preference for every processing stage', async t => {
  const db = fixture(t); settings.set(db, config.chatId, 'cloud');
  pipeline.queue(db, { id: 'synthetic', title: 'Komunikat', content: 'Szkoła nieczynna. Dotyczy wszystkich rodziców.' });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url);
    assert.equal(url, 'http://test-ollama.invalid/api/chat');
    const payload = JSON.parse(options.body), fields = payload.format.properties;
    const result = fields.decision ? { decision: 'include', reason_pl: 'Cała szkoła' } :
      fields.title_pl ? { title_pl: 'Szkoła nieczynna', summary_pl: 'Szkoła nieczynna. Dotyczy wszystkich rodziców.' } :
      { title_ru: 'Школа закрыта', summary_ru: 'Школа закрыта для всех родителей.' };
    return { ok: true, json: async () => ({ model: 'test-local', done: true, done_reason: 'stop',
      prompt_eval_count: 10, eval_count: 10, message: { content: JSON.stringify(result) } }) };
  });
  const processingEnv = { ...env, ANNOUNCEMENT_MODE: 'llm', STUDENT_GRADE: '2', OLLAMA_URL: 'http://test-ollama.invalid' };
  const result = await pipeline.prepare(db, { env: processingEnv, backendOverride: 'local' });
  assert.equal(result.failures, 0);
  assert.ok(result.digest);
  assert.equal(requests.length, 3);
  assert.equal(settings.get(db, config.chatId), 'cloud');
  assert.equal(processingEnv.SUMMARY_BACKEND, 'cloud');
  assert.deepEqual(db.prepare('SELECT DISTINCT provider FROM llm_attempts').all(), [{ provider: 'ollama' }]);
  await assert.rejects(pipeline.prepare(db, { env: processingEnv, backendOverride: 'invalid' }), /Invalid explicit backend/);
});

test('automatic selection is rejected without changing a saved preference', t => {
  const db = fixture(t); accept(db, '/model local');
  const result = accept(db, '/model auto', 2);
  assert.match(reply(db, result).text, /Автоматический режим удалён/);
  assert.equal(settings.get(db, config.chatId), 'local');
  assert.throws(() => settings.set(db, config.chatId, 'auto'), /Unsupported model mode/);
  assert.throws(() => settings.effectiveEnv(db, { SUMMARY_BACKEND: 'auto' }), /automatic mode/);
});

test('legacy automatic preferences migrate once to cloud without losing explicit choices', t => {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE bot_preferences(chat_id TEXT PRIMARY KEY,summary_backend TEXT NOT NULL CHECK(summary_backend IN ('auto','local','cloud')),updated_at TEXT);
    INSERT INTO bot_preferences VALUES ('1','auto','2026-01-01'),('2','local','2026-01-02'),('3','cloud','2026-01-03');`);
  settings.initialize(db); settings.initialize(db);
  assert.deepEqual(db.prepare('SELECT * FROM bot_preferences ORDER BY chat_id').all(), [
    { chat_id: '1', summary_backend: 'cloud', updated_at: '2026-01-01' },
    { chat_id: '2', summary_backend: 'local', updated_at: '2026-01-02' },
    { chat_id: '3', summary_backend: 'cloud', updated_at: '2026-01-03' },
  ]);
  assert.throws(() => db.prepare('UPDATE bot_preferences SET summary_backend=?').run('auto'), /CHECK constraint/);
});

test('unknown model arguments give usage without changing a preference', t => {
  const db = fixture(t); accept(db, '/model local');
  for (const [index, text] of ['/model unknown', '/model local extra', '/model https://untrusted.test'].entries()) {
    const result = accept(db, text, index + 2);
    assert.equal(result.accepted, true);
    assert.ok(reply(db, result).text.includes('Используй /model local'));
    assert.equal(settings.get(db, config.chatId), 'local');
  }
  assert.throws(() => settings.set(db, config.chatId, 'unknown'), /Unsupported model mode/);
});

test('commands accept only owner messages in the configured private chat and correct bot mentions', t => {
  const db = fixture(t);
  const invalid = [
    { from: { id: 999, is_bot: false } }, { from: { id: Number(config.chatId), is_bot: true } }, { from: undefined },
    { chat: { id: 999, type: 'private' } }, { chat: { id: Number(config.chatId), type: 'group' } },
    { text: '/model@other_bot local' }, { text: '/unknown' }, { text: 'model local' },
    { text: '/model local\n/help' }, { text: '/help ' + 'x'.repeat(256) }, { text: undefined },
  ];
  for (const [index, changes] of invalid.entries()) assert.equal(accept(db, '/model local', index + 1, changes).accepted, false);
  assert.equal(settings.get(db, config.chatId), null);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n, 0);
  assert.equal(originals.nextOffset(db, stateKey), invalid.length + 1);
  const valid = accept(db, '/model@TEST_BOT LOCAL', invalid.length + 1);
  assert.equal(valid.accepted, true);
  assert.equal(settings.get(db, config.chatId), 'local');
});

test('preference changes and reply creation roll back together when storage fails', t => {
  const db = fixture(t);
  db.exec("CREATE TRIGGER reject_reply BEFORE INSERT ON telegram_notifications BEGIN SELECT RAISE(FAIL,'Injected write failure'); END");
  assert.throws(() => accept(db, '/model local'), /Injected write failure/);
  assert.equal(settings.get(db, config.chatId), null);
  assert.equal(originals.nextOffset(db, stateKey), 0);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n, 0);
});

test('originals command exports only the latest check and reuses an existing pending export', t => {
  const db = fixture(t);
  const empty = accept(db, '/originals');
  assert.equal(reply(db, empty).kind, 'bot_reply');
  assert.ok(reply(db, empty).text.includes('Пока нет сохранённой проверки'));
  originals.capture(db, [{ id: 'old', title: 'Stary', content: 'Stary oryginał.' }], { createdAt: '2026-12-13 14:40:00' });
  const [latest] = originals.capture(db, [{ id: 'new', title: 'Nowy', content: 'Najnowszy polski oryginał.' },
    { id: 'excluded', title: 'Odfiltrowany', content: 'Odfiltrowany polski oryginał.' }], { createdAt: '2026-12-14 14:40:00' });
  const result = accept(db, '/originals', 2); const document = reply(db, result);
  assert.equal(document.kind, 'announcement_originals');
  assert.equal(document.source_id, latest);
  assert.ok(document.text.includes('Najnowszy polski oryginał.'));
  assert.ok(document.text.includes('Odfiltrowany polski oryginał.'));
  assert.ok(!document.text.includes('Stary oryginał.'));
  const repeated = accept(db, '/originals', 3);
  assert.equal(reply(db, repeated).kind, 'bot_reply');
  assert.ok(reply(db, repeated).text.includes('уже принят'));
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='announcement_originals'").get().n, 1);
});

test('help replies are delivered through the outbox and never rewrite school source state', async t => {
  const db = fixture(t); const result = accept(db, '/help'); const sent = [];
  const options = { config, env, processAnnouncements: false, kinds: ['bot_reply'], sleep: async () => {},
    request: async (method, payload) => { sent.push({ method, payload }); return { message_id: sent.length }; } };
  await telegram.deliver(db, options);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'sendMessage');
  assert.equal(sent[0].payload.text, reply(db, result).text);
  assert.ok(reply(db, result).delivered_at);
  await telegram.deliver(db, options);
  assert.equal(sent.length, 1);
});
