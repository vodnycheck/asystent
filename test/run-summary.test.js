'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const telegram = require('../telegram');
const summary = require('../run-summary');

function fixture(t) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE messages(id TEXT PRIMARY KEY,delivered INTEGER DEFAULT 0);
    CREATE TABLE announcements(id TEXT PRIMARY KEY,delivered INTEGER DEFAULT 0);
    CREATE TABLE grades(id TEXT PRIMARY KEY,fingerprint TEXT,delivered INTEGER DEFAULT 0);`);
  telegram.initialize(db);
  t.after(() => db.close());
  return db;
}
const report = () => ({ runId: 'run-1', startedAt: '2026-12-17 14:40:00', completedAt: '2026-12-17 14:42:00',
  counts: { messages: 0, grades: 0, gradeSubjects: 14, announcements: 2 }, announcementIds: ['a','b'],
  monitoring: { attendance: {status:'baseline',total:7}, calendar:{status:'ok',date:'2026-12-18',events:0,new:0} } });

test('summary records zero changes, Warsaw time, excluded and failed announcements with a reason', t => {
  const db = fixture(t);
  for (const [id,status] of [['a','excluded'],['b','error']]) db.prepare(
    'INSERT INTO announcement_jobs(source_id,source_json,source_hash,status,decision_json) VALUES (?,?,?,?,?)'
  ).run(id,JSON.stringify({title:`Synthetic ${id}`}),id,status,'{}');
  summary.enqueue(db, report());
  summary.enqueue(db, report());
  assert.equal(db.prepare('SELECT count(*) n FROM collection_runs').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n,1);
  const {text} = db.prepare('SELECT text FROM telegram_notifications').get();
  assert.match(text,/^⚠️/);
  assert.match(text,/15:40/);
  assert.match(text,/проверено предметов 14/);
  assert.match(text,/исключено 1, ошибок 1/);
  assert.match(text,/Synthetic b — ошибка обработки/);
  assert.match(text,/начальная база сохранена \(7 записей\)/);
  assert.match(text,/2026-12-18: событий 0/);
});

test('missing or failed sections are not represented as an empty successful result', t => {
  const db = fixture(t);
  const input = {...report(), announcementIds: [], monitoring:{}, processingError:true};
  summary.enqueue(db, input);
  const {text} = db.prepare('SELECT text FROM telegram_notifications').get();
  assert.match(text,/Посещаемость: проверить не удалось/);
  assert.match(text,/Terminarz: проверить завтра не удалось/);
  assert.match(text,/завершилась с ошибкой/);
});

test('school events and summaries use checkpoints without acknowledging unrelated announcement sources', async t => {
  const db = fixture(t);
  db.prepare('INSERT INTO announcements(id) VALUES (?)').run('collision');
  for (const kind of ['school_attendance','school_calendar','collection_summary']) db.prepare(
    'INSERT INTO telegram_notifications(id,kind,source_id,text) VALUES (?,?,?,?)'
  ).run(kind,kind,'collision','Synthetic notification');
  let requests=0;
  const options={config:{token:'test',chatId:'1'},processAnnouncements:false,
    request:async()=>({message_id:++requests})};
  await telegram.deliver(db,options);
  await telegram.deliver(db,options);
  assert.equal(requests,3);
  assert.equal(db.prepare("SELECT delivered FROM announcements WHERE id='collision'").get().delivered,0);
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications WHERE delivered_at IS NULL').get().n,0);
});

test('a failed processing run exposes its processed IDs for an accurate catch-up report', async t => {
  const db = fixture(t);
  db.prepare('INSERT INTO announcement_jobs(source_id,source_json,source_hash) VALUES (?,?,?)')
    .run('held-source', JSON.stringify({id:'held-source',title:'Synthetic only',content:'Synthetic text'}), 'hash');
  await assert.rejects(telegram.deliver(db, {
    config:{token:'test',chatId:'1'}, env:{ANNOUNCEMENT_MODE:'llm',STUDENT_GRADE:'2'},
    announcementClient:{run:async()=>{throw new Error('Synthetic failure');}},
    request:async()=>({message_id:1}),
  }), error => {
    assert.deepEqual(error.processedIds,['held-source']);
    return /could not be processed/.test(error.message);
  });
});

for (const status of ['error','pending','processing','filtered','shortened']) {
  test(`summary warns when announcement job is ${status}`, t => {
    const db = fixture(t);
    db.prepare('INSERT INTO announcement_jobs(source_id,source_json,source_hash,status) VALUES (?,?,?,?)')
      .run('a','{}','a',status);
    assert.match(summary.build(db, {...report(), announcementIds:['a']}), /^⚠️/);
  });
}

test('summary warns for missing monitoring and shows success only for completed checks', t => {
  const db = fixture(t);
  assert.match(summary.build(db, {...report(), announcementIds:[], monitoring:{}}), /^⚠️/);
  assert.match(summary.build(db, {...report(), announcementIds:[]}), /^✅/);
});
