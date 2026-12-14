'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const originals = require('../originals');
const telegram = require('../telegram');

const config = { token: '123:TEST_TOKEN', chatId: '456' };
const env = { TELEGRAM_ORIGINALS_ENABLED: 'true', ANNOUNCEMENT_MODE: 'llm', STUDENT_GRADE: '2' };
const stamp = '2026-12-14 14:40:00';
const source = { id: 'a', title: 'Komunikat Żółć 😀', content: 'Pełny polski oryginał.\nDrugi akapit bez zmian.',
  date: '2026-12-14', author: 'Dyrekcja', audience: 'Wszyscy rodzice', link: 'https://example.test/a', scraped_at: stamp };

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE announcements(id TEXT PRIMARY KEY,title TEXT,content TEXT,delivered INTEGER DEFAULT 0);
    CREATE TABLE messages(id TEXT PRIMARY KEY,subject TEXT,sender TEXT,date TEXT,body TEXT,delivered INTEGER DEFAULT 0);
    CREATE TABLE grades(id TEXT PRIMARY KEY,subject TEXT,values_json TEXT,fingerprint TEXT,delivered INTEGER DEFAULT 0);`);
  telegram.initialize(db);
  return db;
}

function boundCollection(db, items = [source]) {
  const [collectionId] = originals.capture(db, items);
  const notificationId = 'digest:' + collectionId;
  db.prepare('INSERT INTO telegram_notifications(id,kind,source_id,text,delivered_at) VALUES (?,?,?,?,?)')
    .run(notificationId, 'announcement_digest', collectionId, 'Русское саммари.', stamp);
  originals.bindForSources(db, notificationId, [items[0].id]);
  db.prepare(`INSERT INTO telegram_parts(notification_id,part_index,chat_id,text,status,telegram_message_id)
    VALUES (?,0,?,'Русское саммари.','sent',100)`).run(notificationId, config.chatId);
  return { collectionId, notificationId };
}

function callback(collectionId, { updateId = 1, callbackId = 'callback-1', ...changes } = {}) {
  return { update_id: updateId, callback_query: { id: callbackId, data: 'librus_originals:' + collectionId,
    from: { id: Number(config.chatId), is_bot: false },
    message: { message_id: 100, chat: { id: Number(config.chatId), type: 'private' } }, ...changes } };
}

function accept(db, update) { return originals.acceptUpdate(db, update, { config, stateKey: 'test-receiver' }); }
function countExports(db) { return db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='announcement_originals'").get().n; }
const delivery = { config, env, processAnnouncements: false, kinds: ['announcement_originals'], sleep: async () => {} };

test('original capture is opt-in and disabled mode does not create collections', t => {
  const db = fixture(t);
  assert.equal(originals.enabled({}), false);
  assert.equal(originals.enabled({ TELEGRAM_ORIGINALS_ENABLED: 'false' }), false);
  assert.equal(originals.enabled(env), true);
  telegram.enqueue(db, { announcements: [source] }, { env: { ANNOUNCEMENT_MODE: 'llm' } });
  assert.equal(db.prepare('SELECT count(*) n FROM announcement_collections').get().n, 0);
  telegram.enqueue(db, { announcements: [source] }, { env });
  assert.equal(db.prepare('SELECT count(*) n FROM announcement_collection_sources').get().n, 1);
});

test('collections keep complete immutable snapshots, deduplicate sources, and separate checks', t => {
  const db = fixture(t);
  const [first] = originals.capture(db, [source, { ...source, id: 'b' }]);
  assert.deepEqual(originals.capture(db, [{ ...source, content: 'Changed later' }]), []);
  const [second] = originals.capture(db, [{ ...source, id: 'later', scraped_at: '2026-12-15 14:40:00' }]);
  assert.notEqual(first, second);
  const stored = JSON.parse(db.prepare('SELECT source_json FROM announcement_collection_sources WHERE source_id=?').get(source.id).source_json);
  assert.deepEqual(stored, source);
  assert.equal(db.prepare('SELECT count(*) n FROM announcement_collections').get().n, 2);
  assert.ok(originals.exportText(db, first).includes(source.content));
  assert.ok(!originals.exportText(db, first).includes('Changed later'));
  assert.ok(!originals.exportText(db, second).includes('========== 2/'));
});

test('capture groups mixed scrape timestamps and deduplicates repeated IDs in a check', t => {
  const db = fixture(t);
  const ids = originals.capture(db, [source, source, { ...source, id: 'later', scraped_at: '2026-12-15 14:40:00' }]);
  assert.equal(ids.length, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM announcement_collection_sources').get().n, 2);
  assert.equal(originals.capture(db, []).length, 0);
  assert.equal(originals.capture(db).length, 0);
});

test('a digest button exports all originals from its check including excluded, review and error sources', t => {
  const db = fixture(t);
  const items = ['ready', 'excluded', 'review', 'error'].map((status, index) => ({ ...source,
    id: 'source-' + index, title: 'Oryginał ' + status, content: 'Pełny tekst statusu ' + status }));
  const { collectionId, notificationId } = boundCollection(db, items);
  for (const [index, item] of items.entries()) db.prepare('INSERT INTO announcement_jobs(source_id,source_json,source_hash,status) VALUES (?,?,?,?)')
    .run(item.id, JSON.stringify(item), item.id, ['ready', 'excluded', 'review', 'error'][index]);
  originals.capture(db, [{ ...source, id: 'another-check', title: 'Niepowiązana kontrola', scraped_at: '2026-12-15 14:40:00' }]);
  const keyboard = originals.keyboard(db, notificationId);
  assert.equal(keyboard.inline_keyboard.length, 1);
  assert.equal(keyboard.inline_keyboard[0][0].text, 'Загрузить оригиналы объявлений');
  assert.ok(Buffer.byteLength(keyboard.inline_keyboard[0][0].callback_data) <= 64);
  const accepted = accept(db, callback(collectionId));
  assert.equal(accepted.accepted, true);
  const exportRow = db.prepare('SELECT * FROM telegram_notifications WHERE id=?').get(accepted.notificationId);
  assert.equal(exportRow.kind, 'announcement_originals');
  for (const item of items) assert.ok(exportRow.text.includes(item.content));
  assert.ok(!exportRow.text.includes('Niepowiązana kontrola'));
  assert.deepEqual(db.prepare('SELECT status FROM announcement_jobs ORDER BY rowid').all().map(row => row.status), ['ready','excluded','review','error']);
});

test('all-filtered checks still get an idempotent originals card and bound checks do not get extra cards', t => {
  const db = fixture(t);
  const [unbound] = originals.capture(db, [source]);
  const { collectionId: bound } = boundCollection(db, [{ ...source, id: 'b', scraped_at: '2026-12-15 14:40:00' }]);
  assert.equal(originals.ensureCards(db), 1);
  assert.equal(originals.ensureCards(db), 0);
  const card = db.prepare("SELECT * FROM telegram_notifications WHERE kind='announcement_originals_available'").get();
  assert.equal(card.source_id, unbound);
  assert.notEqual(card.source_id, bound);
  assert.ok(card.text.includes('Всего новых объявлений: 1'));
  assert.equal(originals.keyboard(db, card.id).inline_keyboard.length, 1);
  assert.equal(originals.keyboard(db, 'unknown'), undefined);
});

test('multiple checks have distinct buttons and cannot expose unrelated collections', t => {
  const db = fixture(t);
  const [first] = originals.capture(db, [source]);
  const [second] = originals.capture(db, [{ ...source, id: 'later', scraped_at: '2026-12-15 14:40:00' }]);
  originals.bindForSources(db, 'one-digest', ['a', 'later', 'missing', 'a']);
  const buttons = originals.keyboard(db, 'one-digest').inline_keyboard.flat();
  assert.equal(buttons.length, 2);
  assert.deepEqual(new Set(buttons.map(button => button.callback_data)), new Set(['librus_originals:' + first, 'librus_originals:' + second]));
  assert.ok(buttons.every(button => button.text.startsWith('Оригиналы проверки ')));
});

test('export preserves full Polish Unicode text and metadata without LLM transformations', t => {
  const db = fixture(t); const [id] = originals.capture(db, [source]);
  const text = originals.exportText(db, id);
  for (const value of [source.title, source.content, source.date, source.author, source.audience, source.link]) assert.ok(text.includes(value));
  assert.throws(() => originals.exportText(db, 'unknown'), /unavailable/);
  const [fallback] = originals.capture(db, [{ id: 'fallback', summary: 'Zachowany tekst skrótu.' }], { createdAt: stamp });
  assert.ok(originals.exportText(db, fallback).includes('Zachowany tekst skrótu.'));
  const [missing] = originals.capture(db, [{ id: 'missing' }], { createdAt: stamp });
  assert.ok(originals.exportText(db, missing).includes('[В сохранённой записи нет текста объявления.]'));
});

test('document splitting preserves every Unicode character and obeys byte limits', () => {
  const text = 'Żółć 😀\n'.repeat(100);
  const parts = originals.splitDocuments(text, 29);
  assert.equal(parts.join(''), text);
  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => Buffer.byteLength(part) <= 29 && !part.includes('\uFFFD')));
  assert.deepEqual(originals.splitDocuments(''), []);
  for (const limit of [0, 3, 4.5, NaN]) assert.throws(() => originals.splitDocuments(text, limit));
});

test('callbacks require the owner, private destination and a known confirmed message binding', t => {
  const db = fixture(t); const { collectionId } = boundCollection(db);
  const invalid = [
    { from: { id: 999, is_bot: false } },
    { from: { id: Number(config.chatId), is_bot: true } },
    { from: undefined },
    { message: { message_id: 100, chat: { id: 999, type: 'private' } } },
    { message: { message_id: 100, chat: { id: Number(config.chatId), type: 'group' } } },
    { message: { message_id: 999, chat: { id: Number(config.chatId), type: 'private' } } },
    { message: undefined },
    { data: 'librus_originals:' + '0'.repeat(32) },
    { data: 'librus_originals:../../secrets' },
    { data: 'unrelated-action' },
  ];
  for (const [index, changes] of invalid.entries()) {
    const result = accept(db, callback(collectionId, { updateId: index + 1, callbackId: 'invalid-' + index, ...changes }));
    assert.equal(result.accepted, false);
    assert.equal(countExports(db), 0);
  }
  db.prepare("UPDATE telegram_parts SET status='uncertain'").run();
  assert.equal(accept(db, callback(collectionId, { updateId: 20 })).accepted, false);
  assert.equal(countExports(db), 0);
  assert.equal(originals.nextOffset(db, 'test-receiver'), 21);
});

test('callbacks and updates are deduplicated durably, and repeated clicks share one pending export', t => {
  const db = fixture(t); const { collectionId } = boundCollection(db);
  const first = accept(db, callback(collectionId));
  assert.equal(first.accepted, true);
  assert.equal(accept(db, callback(collectionId)).duplicate, true);
  originals.initialize(db);
  const repeatedReceipt = accept(db, callback(collectionId, { updateId: 2 }));
  assert.equal(repeatedReceipt.duplicate, true);
  assert.equal(repeatedReceipt.notificationId, first.notificationId);
  const anotherClick = accept(db, callback(collectionId, { updateId: 3, callbackId: 'callback-2' }));
  assert.equal(anotherClick.notificationId, first.notificationId);
  assert.equal(countExports(db), 1);
  assert.equal(originals.nextOffset(db, 'test-receiver'), 4);
  db.prepare('UPDATE telegram_notifications SET delivered_at=? WHERE id=?').run(stamp, first.notificationId);
  const afterDelivery = accept(db, callback(collectionId, { updateId: 4, callbackId: 'callback-3' }));
  assert.notEqual(afterDelivery.notificationId, first.notificationId);
  assert.equal(countExports(db), 2);
});

test('a failed export rolls back the update offset and callback receipt atomically', t => {
  const db = fixture(t); const { collectionId } = boundCollection(db);
  db.prepare('DELETE FROM announcement_collection_sources WHERE collection_id=?').run(collectionId);
  assert.throws(() => accept(db, callback(collectionId)), /empty/);
  assert.equal(originals.nextOffset(db, 'test-receiver'), 0);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_callback_receipts').get().n, 0);
  assert.equal(countExports(db), 0);
});

test('unrelated updates advance only their receiver offset and invalid update IDs are rejected', t => {
  const db = fixture(t);
  assert.equal(accept(db, { update_id: 5, message: { text: 'Not a callback' } }).accepted, false);
  assert.equal(originals.nextOffset(db, 'test-receiver'), 6);
  assert.equal(originals.nextOffset(db, 'another-receiver'), 0);
  assert.equal(accept(db, { update_id: 4 }).duplicate, true);
  for (const update_id of [-1, 1.5, '7', undefined]) assert.throws(() => accept(db, { update_id }), /Invalid Telegram update ID/);
  assert.equal(originals.nextOffset(db, 'test-receiver'), 6);
});

test('confirmed TXT delivery uses sendDocument, preserves all originals and never alters filter states', async t => {
  const db = fixture(t); const { collectionId } = boundCollection(db);
  db.prepare('INSERT INTO announcements(id,title,content) VALUES (?,?,?)').run(source.id, source.title, source.content);
  db.prepare('INSERT INTO announcement_jobs(source_id,source_json,source_hash,status) VALUES (?,?,?,?)').run(source.id, JSON.stringify(source), 'hash', 'excluded');
  const accepted = accept(db, callback(collectionId)); const requests = [];
  await telegram.deliver(db, { ...delivery, request: async (method, payload) => {
    requests.push({ method, payload }); return { message_id: 200 };
  } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'sendDocument');
  assert.equal(requests[0].payload.chat_id, config.chatId);
  assert.equal(requests[0].payload.documentText, originals.exportText(db, collectionId));
  assert.match(requests[0].payload.filename, /^librus-announcements-[a-f0-9]+-1\.txt$/);
  assert.ok(db.prepare('SELECT delivered_at FROM telegram_notifications WHERE id=?').get(accepted.notificationId).delivered_at);
  assert.equal(db.prepare('SELECT delivered FROM announcements').get().delivered, 0);
  assert.equal(db.prepare('SELECT status FROM announcement_jobs').get().status, 'excluded');
  await telegram.deliver(db, { ...delivery, request: async () => assert.fail('Confirmed document must not resend') });
});

test('document delivery resumes confirmed parts and acknowledges only after the final part', async t => {
  const db = fixture(t); const { collectionId } = boundCollection(db);
  const accepted = accept(db, callback(collectionId));
  const exported = db.prepare('SELECT text FROM telegram_notifications WHERE id=?').get(accepted.notificationId).text;
  const parts = originals.splitDocuments(exported, 150);
  for (const [index, text] of parts.entries()) db.prepare('INSERT INTO telegram_parts(notification_id,part_index,chat_id,text) VALUES (?,?,?,?)')
    .run(accepted.notificationId, index, config.chatId, text);
  let calls = 0;
  await assert.rejects(telegram.deliver(db, { ...delivery, request: async () => {
    if (++calls === 2) throw new telegram.TelegramError('Rejected');
    return { message_id: 200 + calls };
  } }), /rejected/);
  assert.equal(db.prepare('SELECT delivered_at FROM telegram_notifications WHERE id=?').get(accepted.notificationId).delivered_at, null);
  const remaining = [];
  await telegram.deliver(db, { ...delivery, request: async (method, payload) => {
    assert.equal(method, 'sendDocument'); remaining.push(payload.documentText); return { message_id: 300 + remaining.length };
  } });
  assert.deepEqual(remaining, parts.slice(1));
  assert.ok(db.prepare('SELECT delivered_at FROM telegram_notifications WHERE id=?').get(accepted.notificationId).delivered_at);
});

test('uncertain document outcomes are held without automatic resend or duplicate exports', async t => {
  const db = fixture(t); const { collectionId } = boundCollection(db);
  const accepted = accept(db, callback(collectionId)); let calls = 0;
  const request = async () => { calls++; throw new telegram.TelegramError('Timeout', { uncertain: true }); };
  await assert.rejects(telegram.deliver(db, { ...delivery, request }), /outcome unknown/);
  const again = accept(db, callback(collectionId, { updateId: 2, callbackId: 'callback-2' }));
  assert.equal(again.notificationId, accepted.notificationId);
  assert.match(again.answer, /требует проверки/);
  await assert.rejects(telegram.deliver(db, { ...delivery, request }), /need delivery review/);
  assert.equal(calls, 1);
  assert.equal(countExports(db), 1);
});

test('Telegram client creates a UTF-8 multipart TXT upload without exposing the token in failures', async () => {
  let uploaded;
  const client = telegram.createClient(config.token, async (_url, options) => {
    assert.ok(options.body instanceof FormData);
    assert.deepEqual(options.headers, {});
    assert.equal(options.body.get('chat_id'), config.chatId);
    assert.equal(options.body.get('caption'), 'Оригиналы');
    const document = options.body.get('document');
    assert.equal(document.name, 'originals.txt');
    assert.equal(document.type, 'text/plain;charset=utf-8');
    uploaded = await document.text();
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  });
  await client('sendDocument', { chat_id: config.chatId, documentText: source.content, filename: 'originals.txt', caption: 'Оригиналы' });
  assert.equal(uploaded, source.content);
  const failed = telegram.createClient(config.token, async () => { throw new Error('URL contains ' + config.token); });
  await assert.rejects(failed('sendDocument', { chat_id: config.chatId, documentText: 'Test', filename: 'originals.txt' }), error =>
    error.uncertain === true && !error.message.includes(config.token));
});
