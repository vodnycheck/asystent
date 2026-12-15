'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const loadTime = require('../load-time');
const originals = require('../originals');
const telegram = require('../telegram');
const commands = require('../bot-commands');

const config = { token: '123:FAKE_DATE_TEST_TOKEN', chatId: '456' };
const stateKey = 'load-date-test';
const env = { ANNOUNCEMENT_MODE: 'llm', TELEGRAM_CHAT_ID: '456', STUDENT_GRADE: '2' };

function fixture(t, { sources = true, initialize = true } = {}) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  if (sources) db.exec(`
    CREATE TABLE messages(id TEXT PRIMARY KEY,body TEXT,scraped_at TEXT,delivered INTEGER DEFAULT 0);
    CREATE TABLE announcements(id TEXT PRIMARY KEY,title TEXT,content TEXT,date TEXT,author TEXT,audience TEXT,link TEXT,scraped_at TEXT,delivered INTEGER DEFAULT 0);
    CREATE TABLE grades(id TEXT PRIMARY KEY,subject TEXT,values_json TEXT,fingerprint TEXT,observed_at TEXT,delivered INTEGER DEFAULT 0);
  `);
  if (initialize) telegram.initialize(db);
  return db;
}

function add(db, id, loadedAt, { content = 'Polski oryginał ' + id, publication = '2020-01-01' } = {}) {
  db.prepare('INSERT INTO announcements(id,title,content,date,author,audience,link,loaded_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, 'Tytuł ' + id, content, publication, 'Dyrekcja', 'Rodzice', 'https://example.test/' + id, loadedAt);
  return db.prepare('SELECT * FROM announcements WHERE id=?').get(id);
}

function command(db, text, updateId = 1) {
  const result = commands.acceptUpdate(db, { update_id: updateId, message: { text,
    chat: { id: 456, type: 'private' }, from: { id: 456, is_bot: false } } }, { config, env, stateKey });
  return { ...result, notification: result.notificationId ? db.prepare('SELECT * FROM telegram_notifications WHERE id=?').get(result.notificationId) : null };
}

test('load dates: migrations populate all three source types from known legacy timestamps only', t => {
  const db = fixture(t, { initialize: false });
  db.prepare('INSERT INTO messages(id,body,scraped_at) VALUES (?,?,?)').run('m', 'Oryginalna wiadomość', '2026-12-13T23:10:22.789Z');
  db.prepare('INSERT INTO announcements(id,title,content,scraped_at) VALUES (?,?,?,?)').run('a', 'Oryginał', 'Pełny tekst', '2026-12-14T01:10:22+02:00');
  db.prepare('INSERT INTO grades(id,subject,values_json,observed_at) VALUES (?,?,?,?)').run('g', 'Math', '{"grades":["A"]}', '2026-12-14 08:30:00');
  db.prepare('INSERT INTO messages(id,scraped_at) VALUES (?,?)').run('unknown', 'invalid date');
  db.prepare('INSERT INTO announcements(id,scraped_at) VALUES (?,NULL)').run('missing');
  loadTime.initialize(db);
  assert.equal(db.prepare("SELECT loaded_at FROM messages WHERE id='m'").get().loaded_at, '2026-12-13 23:10:22');
  assert.equal(db.prepare("SELECT loaded_at FROM announcements WHERE id='a'").get().loaded_at, '2026-12-13 23:10:22');
  assert.equal(db.prepare('SELECT loaded_at FROM grades').get().loaded_at, '2026-12-14 08:30:00');
  assert.equal(db.prepare("SELECT loaded_at FROM messages WHERE id='unknown'").get().loaded_at, null);
  assert.equal(db.prepare("SELECT loaded_at FROM announcements WHERE id='missing'").get().loaded_at, null);
  assert.equal(db.prepare("SELECT body FROM messages WHERE id='m'").get().body, 'Oryginalna wiadomość');
  assert.equal(db.prepare("SELECT content FROM announcements WHERE id='a'").get().content, 'Pełny tekst');
  assert.equal(db.prepare('SELECT values_json FROM grades').get().values_json, '{"grades":["A"]}');
});

test('load dates: migrations are idempotent and preserve an existing authoritative load timestamp', t => {
  const db = fixture(t);
  db.prepare('INSERT INTO messages(id,scraped_at,loaded_at) VALUES (?,?,?)').run('m', '2026-12-14 15:00:00', '2026-12-13 15:00:00');
  const before = db.prepare("SELECT name,sql FROM sqlite_master WHERE type IN ('trigger','index') ORDER BY name").all();
  loadTime.initialize(db); loadTime.initialize(db);
  assert.equal(db.prepare('SELECT loaded_at FROM messages').get().loaded_at, '2026-12-13 15:00:00');
  assert.deepEqual(db.prepare("SELECT name,sql FROM sqlite_master WHERE type IN ('trigger','index') ORDER BY name").all(), before);
  for (const table of ['messages','announcements','grades']) assert.equal(db.prepare('PRAGMA table_info(' + table + ')').all().filter(column => column.name === 'loaded_at').length, 1);
});

test('load dates: absent tables and schemas without legacy timestamp columns migrate safely', t => {
  const db = fixture(t, { sources: false, initialize: false });
  assert.doesNotThrow(() => loadTime.initialize(db));
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get().n, 0);
  db.exec('CREATE TABLE messages(id TEXT PRIMARY KEY); INSERT INTO messages(id) VALUES (\'old\')');
  loadTime.initialize(db);
  assert.equal(db.prepare("SELECT loaded_at FROM messages WHERE id='old'").get().loaded_at, null);
  db.prepare('INSERT INTO messages(id) VALUES (?)').run('new');
  const stamp = db.prepare("SELECT loaded_at FROM messages WHERE id='new'").get().loaded_at;
  assert.equal(loadTime.normalizeTimestamp(stamp), stamp);
});

test('load dates: insert fallback records legacy time or current UTC time when older importers omit loaded_at', t => {
  const db = fixture(t); const before = Date.now();
  db.prepare('INSERT INTO messages(id,scraped_at) VALUES (?,?)').run('legacy', '2026-12-13 23:59:59');
  db.prepare('INSERT INTO announcements(id,title) VALUES (?,?)').run('now', 'Nowy oryginał');
  db.prepare('INSERT INTO grades(id,observed_at,loaded_at) VALUES (?,?,?)').run('explicit', '2026-12-14 11:00:00', '2026-12-13 11:00:00');
  assert.equal(db.prepare('SELECT loaded_at FROM messages').get().loaded_at, '2026-12-13 23:59:59');
  const stamp = db.prepare('SELECT loaded_at FROM announcements').get().loaded_at;
  const milliseconds = Date.parse(stamp.replace(' ', 'T') + 'Z');
  assert.ok(milliseconds >= Math.floor(before / 1000) * 1000 && milliseconds <= Date.now());
  assert.equal(db.prepare('SELECT loaded_at FROM grades').get().loaded_at, '2026-12-13 11:00:00');
});

test('load dates: legacy insert triggers normalize explicit timezone offsets for all three entity types', t => {
  const db = fixture(t);
  db.prepare('INSERT INTO messages(id,scraped_at) VALUES (?,?)').run('offset-message', '2026-12-14T01:10:22.789+02:00');
  db.prepare('INSERT INTO announcements(id,scraped_at) VALUES (?,?)').run('offset-announcement', '2026-12-14T01:10:22+02:00');
  db.prepare('INSERT INTO grades(id,observed_at) VALUES (?,?)').run('offset-grade', '2026-12-13T18:10:22-05:00');
  for (const table of ['messages','announcements','grades']) {
    assert.equal(db.prepare('SELECT loaded_at FROM ' + table).get().loaded_at, '2026-12-13 23:10:22');
  }
});

test('load dates: timestamp normalization handles UTC, milliseconds and explicit offsets without host-timezone assumptions', () => {
  for (const [value, expected] of [
    ['2026-12-14 00:01:02', '2026-12-14 00:01:02'],
    ['2026-12-14T00:01:02.345Z', '2026-12-14 00:01:02'],
    ['2026-12-14T00:01:02+01:00', '2026-12-13 23:01:02'],
    ['2026-07-14T00:01:02+02:00', '2026-07-13 22:01:02'],
    ['2026-12-14T00:01:02-05:00', '2026-12-14 05:01:02'],
  ]) assert.equal(loadTime.normalizeTimestamp(value), expected);
  for (const value of [null, 123, '', '2026-02-29 12:00:00', '2026-12-14', '2026-12-14 24:00:00', '2026-12-14 12:60:00', '2026-12-14 12:00:60', '2026-12-14T12:00:00+24:00']) {
    assert.equal(loadTime.normalizeTimestamp(value), null);
    assert.equal(loadTime.dateInWarsaw(value), null);
  }
  const current = loadTime.now();
  assert.equal(loadTime.normalizeTimestamp(current), current);
});

test('load dates: ISO date validation rejects invalid and rolled-over calendar dates including leap years', () => {
  for (const date of ['2026-12-14','2024-02-29','2000-02-29','0001-01-01','9999-12-31']) assert.equal(loadTime.validDate(date), true, date);
  for (const date of ['2026-02-29','1900-02-29','2026-04-31','2026-00-01','2026-13-01','2026-12-00','2026-12-32','2026-1-01','14-12-2026','0000-01-01',' 2026-12-14',null,20261214]) assert.equal(loadTime.validDate(date), false, String(date));
});

test('load dates: Warsaw midnight boundaries use winter and summer UTC offsets', () => {
  for (const [stamp, expected] of [
    ['2026-12-13 22:59:59','2026-12-13'], ['2026-12-13 23:00:00','2026-12-14'],
    ['2026-12-14 22:59:59','2026-12-14'], ['2026-12-14 23:00:00','2026-12-15'],
    ['2026-07-13 21:59:59','2026-07-13'], ['2026-07-13 22:00:00','2026-07-14'],
    ['2026-07-14 21:59:59','2026-07-14'], ['2026-07-14 22:00:00','2026-07-15'],
  ]) assert.equal(loadTime.dateInWarsaw(stamp), expected, stamp);
});

test('load dates: Warsaw DST transition days have correct 23-hour and 25-hour calendar boundaries', () => {
  for (const [stamp, expected] of [
    ['2026-03-28 22:59:59','2026-03-28'], ['2026-03-28 23:00:00','2026-03-29'],
    ['2026-03-29 00:59:59','2026-03-29'], ['2026-03-29 01:00:00','2026-03-29'],
    ['2026-03-29 21:59:59','2026-03-29'], ['2026-03-29 22:00:00','2026-03-30'],
    ['2026-10-24 21:59:59','2026-10-24'], ['2026-10-24 22:00:00','2026-10-25'],
    ['2026-10-25 00:59:59','2026-10-25'], ['2026-10-25 01:00:00','2026-10-25'],
    ['2026-10-25 22:59:59','2026-10-25'], ['2026-10-25 23:00:00','2026-10-26'],
  ]) assert.equal(loadTime.dateInWarsaw(stamp), expected, stamp);
});

test('load dates: stampChanges clones arrays and sources, honors stored times on backfill and stamps all entity types', t => {
  const db = fixture(t);
  db.prepare('INSERT INTO messages(id,loaded_at) VALUES (?,?)').run('stored', '2026-12-13 10:00:00');
  const changes = { messages: [{ id: 'stored', loaded_at: '2026-12-14 10:00:00' }, { id: 'item-time', loaded_at: '2026-12-14T10:00:00+01:00' }],
    announcements: [{ id: 'legacy-time', scraped_at: '2026-12-12 10:00:00' }, { id: 'new' }], grades: [{ id: 'grade', observed_at: '2026-12-11 10:00:00' }], other: 'unchanged' };
  const before = JSON.parse(JSON.stringify(changes));
  const stamped = loadTime.stampChanges(db, changes, { at: '2026-12-14 15:00:00' });
  assert.deepEqual(changes, before);
  assert.notEqual(stamped.messages, changes.messages);
  assert.notEqual(stamped.messages[0], changes.messages[0]);
  assert.equal(stamped.messages[0].loaded_at, '2026-12-13 10:00:00');
  assert.equal(stamped.messages[1].loaded_at, '2026-12-14 09:00:00');
  assert.equal(stamped.announcements[0].loaded_at, '2026-12-12 10:00:00');
  assert.equal(stamped.announcements[1].loaded_at, '2026-12-14 15:00:00');
  assert.equal(stamped.grades[0].loaded_at, '2026-12-11 10:00:00');
  assert.equal(stamped.other, 'unchanged');
  assert.throws(() => loadTime.stampChanges(db, {}, { at: 'not a timestamp' }), /Invalid load timestamp/);
});

test('load dates: Telegram capture and LLM queue receive the same stamped source without mutating caller data', t => {
  const db = fixture(t);
  const item = { id: 'capture', title: 'Komunikat', content: 'Oryginał', scraped_at: '2026-12-13 23:30:00' };
  telegram.enqueue(db, { announcements: [item] }, { env: { ...env, TELEGRAM_ORIGINALS_ENABLED: 'true' } });
  assert.equal(Object.hasOwn(item, 'loaded_at'), false);
  const captured = JSON.parse(db.prepare('SELECT source_json FROM announcement_collection_sources').get().source_json);
  const job = JSON.parse(db.prepare('SELECT source_json FROM announcement_jobs').get().source_json);
  assert.equal(captured.loaded_at, '2026-12-13 23:30:00');
  assert.deepEqual(captured, job);
});

test('load dates: production grade upserts record each changed observation and backfill preserves the latest load time', t => {
  const db = fixture(t);
  db.exec('ALTER TABLE grades ADD COLUMN user_id TEXT; ALTER TABLE grades ADD COLUMN subject_id TEXT');
  // Read only the prepared SQL, without importing or starting the browser worker.
  const worker = fs.readFileSync(path.join(__dirname, '..', 'browser_worker.js'), 'utf8');
  const query = worker.match(/gradeUpsert: db\.prepare\(`([\s\S]*?)`\)/);
  assert.ok(query, 'The production grade upsert must remain identifiable for this regression');
  const upsert = db.prepare(query[1]);
  upsert.run('grade', 'student', 'subject', 'Math', '{"grades":["A"]}', 'A', 0, '2026-12-14 08:00:00');
  assert.equal(db.prepare('SELECT loaded_at FROM grades').get().loaded_at, '2026-12-14 08:00:00');
  upsert.run('grade', 'student', 'subject', 'Math', '{"grades":["A","B"]}', 'B', 0, '2026-12-15 08:00:00');
  const saved = db.prepare('SELECT * FROM grades').get();
  assert.equal(saved.loaded_at, '2026-12-15 08:00:00');
  assert.equal(saved.observed_at, '2026-12-15 08:00:00');
  assert.equal(saved.fingerprint, 'B');
  const changes = loadTime.stampChanges(db, { grades: [{ id: 'grade', fingerprint: 'B', subject: 'Math', values: { grades: ['A','B'] } }] },
    { at: '2026-12-16 08:00:00' });
  assert.equal(changes.grades[0].loaded_at, '2026-12-15 08:00:00');
});

test('load dates: daily originals include historical sources, several checks and every filter status in one TXT', t => {
  const db = fixture(t, { initialize: false });
  db.prepare('INSERT INTO announcements(id,title,content,date,scraped_at) VALUES (?,?,?,?,?)')
    .run('historical', 'Historia', 'Oryginał sprzed funkcji archiwum.', '2020-01-01', '2026-12-13 23:20:00');
  telegram.initialize(db);
  const ready = add(db, 'ready', '2026-12-14 08:00:00');
  const excluded = add(db, 'excluded', '2026-12-14 08:00:00');
  const review = add(db, 'review', '2026-12-14 16:00:00');
  const failed = add(db, 'error', '2026-12-14 16:00:00');
  originals.capture(db, [ready, excluded]); originals.capture(db, [review, failed]);
  for (const item of [ready, excluded, review, failed]) db.prepare('INSERT INTO announcement_jobs(source_id,source_json,source_hash,status) VALUES (?,?,?,?)')
    .run(item.id, JSON.stringify(item), item.id, item.id);
  add(db, 'previous-day', '2026-12-13 22:59:59');
  add(db, 'next-day', '2026-12-14 23:00:00');
  const before = db.prepare('SELECT count(*) n FROM announcement_collections').get().n;
  const text = originals.exportDateText(db, '2026-12-14');
  assert.ok(text.includes('Дата загрузки: 2026-12-14'));
  assert.ok(text.includes('Europe/Warsaw'));
  assert.ok(text.includes('Всего: 5'));
  assert.ok(text.includes('Oryginał sprzed funkcji archiwum.'));
  for (const item of [ready, excluded, review, failed]) assert.ok(text.includes(item.content));
  assert.ok(!text.includes('Polski oryginał previous-day'));
  assert.ok(!text.includes('Polski oryginał next-day'));
  assert.ok(text.includes('2026-12-13 23:20:00 UTC'));
  assert.equal((text.match(/Data pobrania:/g) || []).length, 5);
  assert.equal(db.prepare('SELECT count(*) n FROM announcement_collections').get().n, before);
  assert.deepEqual(db.prepare('SELECT status FROM announcement_jobs ORDER BY rowid').all().map(row => row.status), ['ready','excluded','review','error']);
});

test('load dates: daily SQL exports include exactly the complete Warsaw calendar day across both DST transitions', t => {
  for (const [date, before, first, last, after] of [
    ['2026-03-29','2026-03-28 22:59:59','2026-03-28 23:00:00','2026-03-29 21:59:59','2026-03-29 22:00:00'],
    ['2026-10-25','2026-10-24 21:59:59','2026-10-24 22:00:00','2026-10-25 22:59:59','2026-10-25 23:00:00'],
  ]) {
    const db = fixture(t);
    add(db, 'before', before); add(db, 'first', first); add(db, 'last', last); add(db, 'after', after);
    const text = originals.exportDateText(db, date);
    assert.ok(text.includes('Всего: 2'), date);
    assert.ok(text.includes('Polski oryginał first'), date);
    assert.ok(text.includes('Polski oryginał last'), date);
    assert.ok(!text.includes('Polski oryginał before'), date);
    assert.ok(!text.includes('Polski oryginał after'), date);
  }
});

test('load dates: daily exports preserve archived originals but use authoritative live load dates and include orphan snapshots', t => {
  const db = fixture(t);
  const live = add(db, 'live', '2026-12-14 08:00:00', { content: 'Niezmienny oryginał' });
  originals.capture(db, [live]);
  db.prepare('UPDATE announcements SET loaded_at=?,content=? WHERE id=?').run('2026-12-15 08:00:00', 'Późniejszy tekst', 'live');
  const [orphanCollection] = originals.capture(db, [{ id: 'orphan', title: 'Archiwum', content: 'Oryginał z usuniętego wiersza', loaded_at: '2026-12-14 09:00:00' }]);
  assert.ok(orphanCollection);
  const first = originals.exportDateText(db, '2026-12-14');
  assert.ok(first.includes('Oryginał z usuniętego wiersza'));
  assert.ok(!first.includes('Niezmienny oryginał'));
  const second = originals.exportDateText(db, '2026-12-15');
  assert.ok(second.includes('Niezmienny oryginał'));
  assert.ok(!second.includes('Późniejszy tekst'));
  assert.ok(second.includes('Всего: 1'));
});

test('load dates: daily export works without source tables, returns null on no matches and rejects invalid dates', t => {
  const db = fixture(t, { sources: false });
  originals.capture(db, [{ id: 'only-snapshot', content: 'Tylko archiwum', loaded_at: '2024-02-28 23:30:00' }]);
  assert.ok(originals.exportDateText(db, '2024-02-29').includes('Tylko archiwum'));
  assert.equal(originals.exportDateText(db, '2024-03-01'), null);
  assert.throws(() => originals.exportDateText(db, '2026-02-29'), /Invalid load date/);
});

test('load dates: date command creates one daily export and deduplicates replayed updates and pending requests', t => {
  const db = fixture(t); add(db, 'daily', '2026-12-14 08:00:00');
  const first = command(db, '/originals 2026-12-14');
  assert.equal(first.accepted, true);
  assert.equal(first.notification.kind, 'announcement_originals');
  assert.equal(first.notification.source_id, 'date:2026-12-14');
  assert.ok(first.notification.text.includes('Polski oryginał daily'));
  assert.equal(command(db, '/originals 2026-12-14').duplicate, true);
  const repeated = command(db, '/originals 2026-12-14', 2);
  assert.equal(repeated.notification.kind, 'bot_reply');
  assert.ok(repeated.notification.text.includes('уже принят'));
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='announcement_originals'").get().n, 1);
  assert.equal(originals.nextOffset(db, stateKey), 3);
  db.prepare('UPDATE telegram_notifications SET delivered_at=? WHERE id=?').run('2026-12-14 15:00:00', first.notificationId);
  const again = command(db, '/originals 2026-12-14', 3);
  assert.equal(again.notification.kind, 'announcement_originals');
  assert.notEqual(again.notificationId, first.notificationId);
});

test('load dates: invalid date commands and valid empty days reply clearly without exporting or changing preferences', t => {
  const db = fixture(t);
  for (const [index, date] of ['2026-02-29','2026-13-01','14-12-2026','2026-12-14 extra'].entries()) {
    const result = command(db, '/originals ' + date, index + 1);
    assert.equal(result.notification.kind, 'bot_reply');
    assert.ok(result.notification.text.includes('YYYY-MM-DD'));
  }
  const empty = command(db, '/originals 2024-02-29', 5);
  assert.equal(empty.notification.kind, 'bot_reply');
  assert.ok(empty.notification.text.includes('2024-02-29'));
  assert.ok(empty.notification.text.includes('объявлений нет'));
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='announcement_originals'").get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM bot_preferences').get().n, 0);
  assert.ok(commands.helpText().includes('/originals YYYY-MM-DD'));
});

test('load dates: the date command remains restricted to owner messages in the configured private chat', t => {
  const db = fixture(t); add(db, 'private', '2026-12-14 08:00:00');
  for (const [index, message] of [
    { chat: { id: 456, type: 'private' }, from: { id: 999 } },
    { chat: { id: 456, type: 'group' }, from: { id: 456 } },
    { chat: { id: 999, type: 'private' }, from: { id: 456 } },
  ].entries()) {
    const result = commands.acceptUpdate(db, { update_id: index + 1, message: { ...message, text: '/originals 2026-12-14' } }, { config, env, stateKey });
    assert.equal(result.accepted, false);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n, 0);
});
