'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const pipeline = require('../announcement-pipeline');
const telegram = require('../telegram');
const llm = require('../llm');
const originals = require('../originals');
const env = { ANNOUNCEMENT_MODE: 'llm', STUDENT_GRADE: '2', SUMMARY_BACKEND: 'local' };
const config = { token: '123:TEST_TOKEN', chatId: '456' };
const source = { id: 'a', title: 'Komunikat', content: 'Szkoła nieczynna. Dotyczy wszystkich rodziców.', date: '2026-12-14', author: 'Dyrekcja', link: 'https://example.test/a' };
const draft = { title_pl: 'Szkoła nieczynna', summary_pl: 'Szkoła nieczynna. Dotyczy wszystkich rodziców.' };
const translation = { title_ru: 'Школа закрыта', summary_ru: 'Школа закрыта. Это касается всех родителей.' };
function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE announcements(id TEXT PRIMARY KEY,title TEXT,content TEXT,date TEXT,author TEXT,link TEXT,delivered INTEGER DEFAULT 0);
    CREATE TABLE messages(id TEXT PRIMARY KEY,subject TEXT,sender TEXT,date TEXT,body TEXT,delivered INTEGER DEFAULT 0);
    CREATE TABLE grades(id TEXT PRIMARY KEY,subject TEXT,values_json TEXT,fingerprint TEXT,delivered INTEGER DEFAULT 0);`);
  telegram.initialize(db); return db;
}
function insert(db, item = source) {
  db.prepare('INSERT INTO announcements(id,title,content,date,author,link) VALUES (@id,@title,@content,@date,@author,@link)').run(item);
  telegram.enqueue(db, { announcements: [item] }, { env });
}
function model({ decisions = [], onStage = () => {} } = {}) {
  return { run: async task => {
    await onStage(task);
    if (task.stage === 'filter') return { decision: decisions.shift() || 'include', reason_pl: 'Uzasadnienie filtra' };
    if (task.stage === 'summarize') return { ...draft };
    if (task.stage === 'translate') return { ...translation };
    throw new Error('Unexpected extra stage: ' + task.stage);
  } };
}

test('profile is variable, optional class is never assumed, and inconsistent class is rejected', () => {
  assert.deepEqual(pipeline.context(env).profile, { rocznik: 2, oddzial: null });
  assert.deepEqual(pipeline.context({ STUDENT_GRADE: '5', STUDENT_CLASS: '5C' }).profile, { rocznik: 5, oddzial: '5c' });
  assert.notEqual(pipeline.context(env).recipe, pipeline.context({ STUDENT_GRADE: '5' }).recipe);
  assert.throws(() => pipeline.context({ STUDENT_GRADE: '2', STUDENT_CLASS: '5c' }));
  assert.throws(() => pipeline.context({}));
  assert.deepEqual(Object.keys(pipeline.context(env).prompts), ['filter', 'summarize', 'translate']);
});

test('single preview uses exactly three calls and translation only sees the Polish draft', async t => {
  const db = fixture(t); const stages = [];
  const item = { ...source, content: 'Żółć 😀 '.repeat(4000) };
  const client = model({ onStage: task => {
    stages.push(task.stage);
    if (['filter', 'summarize'].includes(task.stage)) assert.equal(task.input.ogloszenie.tekst, item.content);
    if (task.stage === 'filter') {
      assert.deepEqual(task.input.profil, { rocznik: 2, oddzial: null });
      assert.deepEqual(task.schema.properties.decision.enum, ['include', 'exclude']);
    }
    if (task.stage === 'translate') assert.deepEqual(task.input, draft);
  } });
  const result = await pipeline.analyze(db, item, { client, ctx: pipeline.context(env), runId: 'preview' });
  assert.equal(result.status, 'ready');
  assert.deepEqual(stages, ['filter', 'summarize', 'translate']);
  assert.deepEqual(result.summary, { ...translation, draft_pl: draft });
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n, 0);
});

test('excluded source makes one call and preserves its nonempty Polish reason', async t => {
  const db = fixture(t); insert(db); const stages = [];
  originals.capture(db, [source]);
  const result = await pipeline.prepare(db, { env, client: model({ decisions: ['exclude'], onStage: task => stages.push(task.stage) }) });
  assert.deepEqual(stages, ['filter']);
  assert.equal(result.digest, null);
  const job = db.prepare('SELECT * FROM announcement_jobs').get();
  assert.equal(job.status, 'excluded');
  assert.deepEqual(JSON.parse(job.decision_json), { decision: 'exclude', reason_pl: 'Uzasadnienie filtra' });
  assert.equal(job.summary_json, null);
  assert.equal(job.workflow_version, 2);
  assert.equal(db.prepare('SELECT content FROM announcements').get().content, source.content);
  assert.equal(db.prepare('SELECT decision_json FROM announcement_collection_decisions').get().decision_json, job.decision_json);
});

test('batch has sequential phase barriers: all filters, all shortenings, all translations', async t => {
  const db = fixture(t); for (const id of ['a','b','c']) insert(db, { ...source, id });
  const stages = []; let active = 0;
  const base = model({ decisions: ['include','exclude','include'] });
  const client = { run: async task => {
    assert.equal(++active, 1);
    try { stages.push(task.stage); await new Promise(resolve => setImmediate(resolve)); return await base.run(task); }
    finally { active--; }
  } };
  const result = await pipeline.prepare(db, { env, client });
  assert.deepEqual(stages, ['filter','filter','filter','summarize','summarize','translate','translate']);
  assert.deepEqual(result.processedIds, ['a','b','c']);
  const notification = db.prepare('SELECT * FROM telegram_notifications').get();
  assert.equal(notification.kind, 'announcement_digest');
  assert.ok(notification.text.includes('1. Школа закрыта'));
  assert.ok(notification.text.includes('2. Школа закрыта'));
  assert.ok(!notification.text.includes('3. Школа закрыта'));
  assert.deepEqual(db.prepare('SELECT source_id,status FROM announcement_jobs ORDER BY rowid').all(),
    [{ source_id: 'a', status: 'queued' }, { source_id: 'b', status: 'excluded' }, { source_id: 'c', status: 'queued' }]);
  pipeline.markDelivered(db, result.digest);
  assert.deepEqual(db.prepare('SELECT id,delivered FROM announcements ORDER BY rowid').all(),
    [{ id: 'a', delivered: 1 }, { id: 'b', delivered: 0 }, { id: 'c', delivered: 1 }]);
  const again = await pipeline.prepare(db, { env, client: { run() { throw new Error('No repeated paid calls'); } } });
  assert.deepEqual(again.processedIds, []);
});

test('only JSON structure, types and nonempty fields are validated, with no audience/content guards', async t => {
  const db = fixture(t);
  const result = await pipeline.analyze(db, { ...source, content: 'Zajęcia o nieznanym zakresie.' }, {
    client: model({ decisions: ['exclude'] }), ctx: pipeline.context(env), runId: 'binary' });
  assert.equal(result.status, 'excluded');
  // Language/content accuracy is a model instruction, not a second filter.
  const client = { run: async task => task.stage === 'filter' ? { decision: 'include', reason_pl: 'Niepewne, zachowuję.' } :
    task.stage === 'summarize' ? { title_pl: 'Dowolny tytuł', summary_pl: 'Jutro o 99.' } : { title_ru: 'Title', summary_ru: 'Text' } };
  assert.equal((await pipeline.analyze(db, source, { client, ctx: pipeline.context(env), runId: 'no-guards' })).status, 'ready');
});

test('invalid decision is an error, never a silent exclusion or a review decision', async t => {
  for (const invalid of [{ decision: 'review', reason_pl: 'Niepewne' }, { decision: 'exclude', reason_pl: '' },
    { decision: 'exclude' }, { decision: 'exclude', reason_pl: 'Powód', invented: true }]) {
    const db = fixture(t); insert(db);
    const result = await pipeline.prepare(db, { env, client: { run: async () => invalid } });
    assert.equal(result.failures, 1); assert.equal(result.digest, null);
    const job = db.prepare('SELECT * FROM announcement_jobs').get();
    assert.equal(job.status, 'error'); assert.equal(job.error_stage, 'filter'); assert.equal(job.decision_json, null);
  }
});

test('per-item stage failures do not block other sources and retry resumes at the failed phase', async t => {
  for (const failureStage of ['filter','summarize','translate']) {
    const db = fixture(t); insert(db); insert(db, { ...source, id: 'b' });
    const base = model(); let failed = false;
    const result = await pipeline.prepare(db, { env, client: { run: async task => {
      if (task.stage === failureStage && !failed) { failed = true; throw new llm.LLMError('Synthetic error'); }
      return base.run(task);
    } } });
    assert.equal(result.failures, 1); assert.ok(result.digest);
    const error = db.prepare("SELECT * FROM announcement_jobs WHERE source_id='a'").get();
    assert.equal(error.status, 'error'); assert.equal(error.error_stage, failureStage);
    assert.equal(!!error.decision_json, failureStage !== 'filter');
    assert.equal(!!error.draft_json, failureStage === 'translate');
    const calls = [];
    await pipeline.prepare(db, { env, client: model({ onStage: task => calls.push(task.stage) }) });
    const index = ['filter','summarize','translate'].indexOf(failureStage);
    assert.deepEqual(calls, ['filter','summarize','translate'].slice(index));
    assert.equal(db.prepare("SELECT status FROM announcement_jobs WHERE source_id='a'").get().status, 'queued');
  }
});

test('persisted filter and draft checkpoints resume after interrupted execution', async t => {
  const db = fixture(t); insert(db);
  const ctx = pipeline.context(env);
  db.prepare("UPDATE announcement_jobs SET status='shortened',recipe_hash=?,decision_json=?,draft_json=?")
    .run(ctx.recipe, JSON.stringify({ decision: 'include', reason_pl: 'Powód' }), JSON.stringify(draft));
  const calls = [];
  await pipeline.prepare(db, { env, client: model({ onStage: task => calls.push(task.stage) }) });
  assert.deepEqual(calls, ['translate']);
  assert.equal(db.prepare('SELECT status FROM announcement_jobs').get().status, 'queued');
});

test('changed recipe resets only unfinished new-workflow checkpoints', async t => {
  const db = fixture(t); insert(db);
  db.prepare("UPDATE announcement_jobs SET status='shortened',recipe_hash='old',decision_json=?,draft_json=?")
    .run(JSON.stringify({ decision: 'include', reason_pl: 'Powód' }), JSON.stringify(draft));
  const calls = [];
  await pipeline.prepare(db, { env, client: model({ onStage: task => calls.push(task.stage) }) });
  assert.deepEqual(calls, ['filter','summarize','translate']);
});

test('legacy review/error and already queued/sent/excluded audit records remain immutable', async t => {
  const db = fixture(t);
  for (const status of ['review','error','queued','sent','excluded']) {
    db.prepare(`INSERT INTO announcement_jobs(source_id,source_json,source_hash,status,recipe_hash,decision_json,summary_json)
      VALUES (?,?,?,?,?,?,?)`).run(status, JSON.stringify({ ...source, id: status }), 'hash', status, 'old', '{"legacy":true}', '{"legacy":true}');
  }
  const before = db.prepare('SELECT * FROM announcement_jobs ORDER BY rowid').all();
  await pipeline.prepare(db, { env, client: { run() { throw new Error('Legacy audit must not be reprocessed'); } } });
  assert.deepEqual(db.prepare('SELECT * FROM announcement_jobs ORDER BY rowid').all(), before);
});

test('schema upgrades preserve historical jobs and are idempotent', t => {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE announcement_jobs(source_id TEXT PRIMARY KEY,source_json TEXT NOT NULL,source_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',recipe_hash TEXT,decision_json TEXT,summary_json TEXT,error TEXT,digest_id TEXT,
    updated_at TEXT DEFAULT (datetime('now')));
    INSERT INTO announcement_jobs(source_id,source_json,source_hash,status,decision_json) VALUES ('old','{}','hash','review','{"original":true}');`);
  pipeline.initialize(db); pipeline.initialize(db);
  const row = db.prepare('SELECT * FROM announcement_jobs').get();
  assert.equal(row.workflow_version, 1); assert.equal(row.status, 'review'); assert.equal(row.decision_json, '{"original":true}');
  assert.equal(row.draft_json, null); assert.equal(row.error_stage, null);
});

test('fully unsent raw notifications migrate but partially sent originals retain delivery checkpoints', async t => {
  const db = fixture(t);
  db.prepare('INSERT INTO announcements(id,title,content) VALUES (?,?,?)').run(source.id,source.title,source.content);
  telegram.enqueue(db, { announcements: [source] }, { env: {} });
  await pipeline.prepare(db, { env, client: model() });
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='announcement'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM telegram_notifications WHERE kind='announcement_digest'").get().n, 1);
  const partial = { ...source, id: 'partial' };
  db.prepare('INSERT INTO announcements(id,title,content) VALUES (?,?,?)').run(partial.id,partial.title,partial.content);
  telegram.enqueue(db, { announcements: [partial] }, { env: {} });
  db.prepare("INSERT INTO telegram_parts(notification_id,part_index,chat_id,text,status) VALUES (?,0,?,'fragment','sent')").run('announcement:partial',config.chatId);
  await pipeline.prepare(db, { env, client: model() });
  assert.equal(db.prepare("SELECT count(*) n FROM announcement_jobs WHERE source_id='partial'").get().n, 0);
  assert.ok(db.prepare("SELECT 1 FROM telegram_notifications WHERE id='announcement:partial'").get());
});

test('messages and grades are sent unchanged before LLM work and survive provider failure', async t => {
  const db = fixture(t); insert(db);
  const message = { id: 'm', subject: 'Temat', body: 'Oryginalna wiadomość.' };
  const grade = { id: 'g', subject: 'Math', fingerprint: 'A', values: { grades: ['A'] } };
  db.prepare('INSERT INTO messages(id,subject,body) VALUES (?,?,?)').run(message.id,message.subject,message.body);
  db.prepare('INSERT INTO grades(id,subject,values_json,fingerprint) VALUES (?,?,?,?)').run(grade.id,grade.subject,JSON.stringify(grade.values),grade.fingerprint);
  telegram.enqueue(db, { messages: [message], grades: [grade] }, { env });
  const sent = [];
  await assert.rejects(telegram.deliver(db, { config, env, sleep: async () => {},
    request: async (method, payload) => { sent.push(payload.text); return { message_id: sent.length }; },
    announcementClient: { run: async () => { assert.equal(sent.length, 2); throw new llm.LLMError('Offline'); } },
  }), /could not be processed/);
  assert.deepEqual(sent, [telegram.formatNotification('message', message), telegram.formatNotification('grade', grade)]);
  assert.equal(db.prepare('SELECT delivered FROM messages').get().delivered, 1);
  assert.equal(db.prepare('SELECT delivered FROM grades').get().delivered, 1);
});

test('digest resumes unsent parts and confirms sources only after the final part', async t => {
  const db = fixture(t); insert(db);
  await pipeline.prepare(db, { env, client: model() });
  const notification = db.prepare('SELECT * FROM telegram_notifications').get();
  db.prepare('UPDATE telegram_notifications SET text=? WHERE id=?').run('Длинное саммари. '.repeat(700), notification.id);
  let calls = 0;
  const options = { config, env, sleep: async () => {}, request: async () => {
    calls++; if (calls === 2) throw new telegram.TelegramError('Rejected'); return { message_id: calls };
  } };
  await assert.rejects(telegram.deliver(db, options));
  assert.equal(db.prepare('SELECT delivered FROM announcements').get().delivered, 0);
  const total = db.prepare('SELECT count(*) n FROM telegram_parts').get().n;
  let resumed = 0;
  await telegram.deliver(db, { ...options, request: async () => ({ message_id: ++resumed }) });
  assert.equal(resumed, total - 1);
  assert.equal(db.prepare('SELECT delivered FROM announcements').get().delivered, 1);
});
