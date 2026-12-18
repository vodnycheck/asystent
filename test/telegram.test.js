'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const telegram = require('../telegram');

const config = { token: '123:TEST_TOKEN', chatId: '456' };
const noSleep = async () => {};

test('parser repairs are explicitly labelled rather than presented as new grades', () => {
  const text = telegram.formatNotification('grade', { subject:'Synthetic subject', parserRepair:true, values:{grades:['+','B']} });
  assert.match(text,/Восстановлен полный список/);
  assert.match(text,/не список только новых оценок/);
  assert.match(text,/\+, B/);
});

function fixture(t) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE messages (id TEXT PRIMARY KEY,subject TEXT,sender TEXT,date TEXT,body TEXT,delivered INTEGER DEFAULT 0);
    CREATE TABLE announcements (id TEXT PRIMARY KEY,title TEXT,content TEXT,delivered INTEGER DEFAULT 0);
    CREATE TABLE grades (id TEXT PRIMARY KEY,subject TEXT,values_json TEXT,fingerprint TEXT,delivered INTEGER DEFAULT 0);
  `);
  telegram.initialize(db);
  t.after(() => db.close());
  return db;
}

function addMessage(db, id = 'm1', body = 'Test school message') {
  db.prepare('INSERT INTO messages (id,subject,sender,date,body) VALUES (?,?,?,?,?)').run(id, 'Subject', 'Teacher', '2026-12-14', body);
  telegram.backfill(db);
}

test('confirmed delivery marks only the delivered source, and reruns do not resend', async t => {
  const db = fixture(t);
  addMessage(db);
  db.prepare('INSERT INTO messages (id,delivered) VALUES (?,1)').run('baseline');
  db.prepare('INSERT INTO announcements (id,title,content) VALUES (?,?,?)').run('a1', 'School announcement', 'Announcement content');
  telegram.backfill(db);
  let requests = 0;
  const request = async () => ({ message_id: ++requests });
  await telegram.deliver(db, { config, request, sleep: noSleep });
  telegram.backfill(db);
  await telegram.deliver(db, { config, request, sleep: noSleep });
  assert.equal(requests, 2);
  assert.equal(db.prepare("SELECT delivered FROM messages WHERE id='m1'").get().delivered, 1);
  assert.equal(db.prepare("SELECT delivered FROM announcements WHERE id='a1'").get().delivered, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n, 2);
});

test('long notifications resume at the first unsent part after explicit rejection', async t => {
  const db = fixture(t);
  addMessage(db, 'long', 'Long school message '.repeat(700));
  let requests = 0;
  await assert.rejects(telegram.deliver(db, {
    config, sleep: noSleep,
    request: async () => {
      requests++;
      if (requests === 2) throw new telegram.TelegramError('Rejected');
      return { message_id: requests };
    },
  }), /rejected/);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_parts WHERE status='sent'").get().n, 1);
  assert.equal(db.prepare("SELECT delivered FROM messages WHERE id='long'").get().delivered, 0);
  const sentBeforeRetry = requests;
  const totalParts = db.prepare('SELECT count(*) n FROM telegram_parts').get().n;
  await telegram.deliver(db, { config, sleep: noSleep, request: async () => ({ message_id: ++requests }) });
  assert.equal(requests - sentBeforeRetry, totalParts - 1);
  assert.equal(db.prepare("SELECT delivered FROM messages WHERE id='long'").get().delivered, 1);
});

test('ambiguous timeout remains queued and is never automatically resent', async t => {
  const db = fixture(t);
  addMessage(db);
  let requests = 0;
  const request = async () => { requests++; throw new telegram.TelegramError('Timeout', { uncertain: true }); };
  await assert.rejects(telegram.deliver(db, { config, request, sleep: noSleep }), /outcome unknown/);
  await assert.rejects(telegram.deliver(db, { config, request, sleep: noSleep }), /need delivery review/);
  assert.equal(requests, 1);
  assert.equal(db.prepare('SELECT status FROM telegram_parts').get().status, 'uncertain');
  assert.equal(db.prepare('SELECT delivered FROM messages').get().delivered, 0);
});

test('crash between sending and acknowledgement requires review', async t => {
  const db = fixture(t);
  addMessage(db);
  const notification = db.prepare('SELECT * FROM telegram_notifications').get();
  db.prepare("INSERT INTO telegram_parts (notification_id,part_index,chat_id,text,status) VALUES (?,0,?,?,'sending')").run(notification.id, config.chatId, notification.text);
  let requests = 0;
  await assert.rejects(telegram.deliver(db, { config, sleep: noSleep, request: async () => ({ message_id: ++requests }) }), /need delivery review/);
  assert.equal(requests, 0);
  assert.equal(db.prepare('SELECT status FROM telegram_parts').get().status, 'uncertain');
});

test('manual confirmation clears an uncertain delivery without sending again', async t => {
  const db = fixture(t);
  addMessage(db);
  const notification = db.prepare('SELECT * FROM telegram_notifications').get();
  db.prepare("INSERT INTO telegram_parts (notification_id,part_index,chat_id,text,status) VALUES (?,0,?,?,'uncertain')").run(notification.id, config.chatId, notification.text);
  assert.equal(telegram.resolveUncertain(db, notification.id, true), 1);
  assert.equal(db.prepare('SELECT delivered FROM messages').get().delivered, 1);
  assert.ok(db.prepare('SELECT delivered_at FROM telegram_notifications').get().delivered_at);
  await telegram.deliver(db, { config, sleep: noSleep, request: async () => assert.fail('Must not resend') });
});

test('rate limiting respects retry_after and retries at most three times per run', async t => {
  const db = fixture(t);
  addMessage(db);
  const waits = [];
  let requests = 0;
  await assert.rejects(telegram.deliver(db, {
    config, sleep: async ms => waits.push(ms),
    request: async () => { requests++; throw new telegram.TelegramError('Rate limited', { rateLimited: true, retryAfter: 2 }); },
  }), /rejected delivery/);
  assert.equal(requests, 3);
  assert.deepEqual(waits, [2000, 2000]);
  assert.equal(db.prepare('SELECT status FROM telegram_parts').get().status, 'pending');
  assert.equal(db.prepare('SELECT delivered FROM messages').get().delivered, 0);
});

test('grade changes are immutable events, including returning to an earlier value', async t => {
  const db = fixture(t);
  const snapshots = ['A', 'B', 'A'];
  db.prepare('INSERT INTO grades (id,subject,values_json,fingerprint) VALUES (?,?,?,?)').run('g1', 'Math', '{"grades":["A"]}', 'A');
  for (const value of snapshots) {
    telegram.enqueue(db, { grades: [{ id: 'g1', subject: 'Math', fingerprint: value, values: { grades: [value] } }] });
  }
  telegram.backfill(db);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n, 3);
  let requests = 0;
  await telegram.deliver(db, {
    config, sleep: noSleep,
    request: async () => {
      assert.equal(db.prepare('SELECT delivered FROM grades').get().delivered, 0);
      return { message_id: ++requests };
    },
  });
  assert.equal(requests, 3);
  assert.equal(db.prepare('SELECT delivered FROM grades').get().delivered, 1);
});

test('disabled delivery preserves queued changes without contacting Telegram', async t => {
  const db = fixture(t);
  addMessage(db);
  const result = await telegram.deliver(db, { config: null, request: () => { throw new Error('Must not contact API'); } });
  assert.equal(result.enabled, false);
  assert.equal(db.prepare('SELECT delivered FROM messages').get().delivered, 0);
});

test('a list-only message waits for its body before becoming a notification', t => {
  const db = fixture(t);
  db.prepare('INSERT INTO messages (id,subject,body) VALUES (?,?,?)').run('partial', 'Subject', '');
  telegram.backfill(db);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n, 0);
  db.prepare('UPDATE messages SET body=? WHERE id=?').run('Full text from the detail page', 'partial');
  telegram.backfill(db);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n, 1);
});

test('splitting preserves every character, keeps emoji intact, and stays within Telegram limits', () => {
  const text = ('Test 😀🦊\n'.repeat(2000));
  const parts = telegram.splitText(text);
  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => part.length <= 4096));
  assert.equal(parts.map(part => part.replace(/^Часть \d+\/\d+\n/, '')).join(''), text);
  assert.ok(parts.every(part => !/[\uD800-\uDBFF]$/.test(part)));
});

test('API network failures never expose the token embedded in the request URL', async () => {
  const client = telegram.createClient(config.token, async url => { throw new Error(url); });
  try {
    await client('sendMessage', { chat_id: config.chatId, text: 'test' });
    assert.fail('Expected a safe error');
  } catch (error) {
    assert.equal(error.uncertain, true);
    assert.ok(!error.message.includes(config.token));
    assert.ok(!error.stack.includes(config.token));
  }
});

test('a concurrent sender cannot claim an active delivery lease', async t => {
  const db = fixture(t);
  addMessage(db);
  db.prepare('INSERT INTO telegram_delivery_lock (id,owner,expires_at) VALUES (1,?,?)').run('other-process', Date.now() + 120000);
  await assert.rejects(telegram.deliver(db, { config, sleep: noSleep, request: async () => assert.fail('Must not send') }), /Another Telegram sender/);
});
