'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const school = require('../school-monitoring');

function fixture(t) {
 const db = new Database(':memory:');
 db.exec('CREATE TABLE telegram_notifications (id TEXT PRIMARY KEY,kind TEXT,source_id TEXT,fingerprint TEXT,text TEXT, delivered_at TEXT)');
 school.initialize(db); t.after(()=>db.close()); return db;
}
const attendance = (extra={}) => ({id:'safe-fixture',date:'2026-12-17',type:'spóźnienie',mark:'sp',lesson:'1',subject:'Math',text:'Rodzaj: spóźnienie\nData: 2026-12-17\nLekcja: 1',fields:{},link:'https://synergia.librus.pl/przegladaj_nb/szczegoly/safe-fixture',...extra});
const event = (extra={}) => ({sourceId:'safe-calendar',date:'2026-12-18',text:'Test only for pupils with nb',metadata:'',link:'',...extra});

test('Warsaw tomorrow handles UTC midnight, DST and month/year boundaries',()=>{
 assert.equal(school.tomorrow('2026-12-31T23:30:00Z'),'2027-01-02');
 assert.equal(school.tomorrow('2026-12-31T10:00:00Z'),'2027-01-01');
 assert.equal(school.tomorrow('2026-03-28T23:30:00Z'),'2026-03-30');
 assert.equal(school.tomorrow('2026-10-24T22:30:00Z'),'2026-10-26');
 assert.throws(()=>school.tomorrow('bad'));
});
test('attendance establishes own baseline with durable original text and UTC first-load date',t=>{
 const db=fixture(t); const at='2026-12-17 10:00:00';
 const first=school.saveAttendance(db,[attendance()],at);
 assert.equal(first.status,'baseline'); assert.equal(first.total,1);
 assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n,0);
 const row=db.prepare('SELECT * FROM school_attendance').get();
 assert.equal(row.loaded_at,at); assert.equal(row.original_text,attendance().text);
 assert.equal(school.saveAttendance(db,[attendance()],'2026-12-17 11:00:00').changed,0);
 assert.equal(db.prepare('SELECT count(*) n FROM school_attendance_versions').get().n,1);
});
test('new attendance, corrections and A-B-A retain immutable versions and notify once per observed change',t=>{
 const db=fixture(t); school.saveAttendance(db,[]);
 assert.equal(school.saveAttendance(db,[attendance()],'2026-12-17 10:00:00').notified,1);
 const excused=attendance({type:'nieobecność usprawiedliwiona',mark:'u',text:'Rodzaj: nieobecność usprawiedliwiona\nData: 2026-12-17'});
 assert.equal(school.saveAttendance(db,[excused],'2026-12-17 11:00:00').changed,1);
 assert.equal(school.saveAttendance(db,[excused]).changed,0);
 assert.equal(school.saveAttendance(db,[attendance()]).changed,1);
 assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n,3);
 assert.equal(db.prepare('SELECT loaded_at FROM school_attendance').get().loaded_at,'2026-12-17 10:00:00');
 assert.equal(db.prepare('SELECT count(*) n FROM school_attendance_versions').get().n,3);
});
test('attendance exemption baseline is quiet but correction from absence remains visible',t=>{
 const db=fixture(t); school.saveAttendance(db,[attendance()]);
 assert.equal(school.saveAttendance(db,[attendance({type:'zwolnienie',mark:'zw',text:'Rodzaj: zwolnienie\nData: 2026-12-17'})]).notified,1);
 assert.equal(school.saveAttendance(db,[attendance({id:'exemption',type:'zwolnienie',mark:'zw',text:'Rodzaj: zwolnienie\nData: 2026-12-17'})]).notified,0);
});
test('calendar reminders dedupe per target date + full content including plain entries',t=>{
 const db=fixture(t); const plain=event({sourceId:'',text:'Plain substitution with conditions'});
 assert.equal(school.saveCalendar(db,[event(),plain],'2026-12-18','2026-12-17 10:00:00').new,2);
 assert.equal(school.saveCalendar(db,[event(),plain],'2026-12-18').new,0);
 assert.equal(school.saveCalendar(db,[event({text:'Edited condition only for nb'}),plain],'2026-12-18').new,1);
 const next=event({date:'2026-12-19'});
 assert.equal(school.saveCalendar(db,[next],'2026-12-19').new,1);
 assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n,3);
 assert.ok(db.prepare("SELECT text FROM telegram_notifications WHERE text LIKE '%only for pupils%'").get());
});
test('identical separate calendar rows retained, repeated scrape remains idempotent',t=>{
 const db=fixture(t);
 assert.equal(school.saveCalendar(db,[event(),event()],'2026-12-18').new,2);
 assert.equal(school.saveCalendar(db,[event(),event()],'2026-12-18').new,0);
});
test('invalid section data rolls back source and queue atomically',t=>{
 const db=fixture(t); school.saveAttendance(db,[]);
 assert.throws(()=>school.saveAttendance(db,[attendance(),attendance({id:'broken',date:''})]));
 assert.equal(db.prepare('SELECT count(*) n FROM school_attendance').get().n,0);
 assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n,0);
 assert.throws(()=>school.saveCalendar(db,[event(),event({date:'wrong'})],'2026-12-18'));
 assert.equal(db.prepare('SELECT count(*) n FROM school_calendar').get().n,0);
});
test('missing sections report error, do not establish baseline or invent zero-success',async t=>{
 const db=fixture(t); const page={goto:async()=>{},$:async()=>null};
 const result=await school.collect(page,db,{at:'2026-12-17 10:00:00'});
 assert.equal(result.attendance.status,'error'); assert.equal(result.calendar.status,'error');
 assert.equal(db.prepare('SELECT count(*) n FROM school_sections').get().n,0);
});
test('attendance baseline, immutable versions and calendar pending reminders survive database reopen',t=>{
 const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'librus-school-test-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'state.db');
 let db=new Database(file);
 db.exec('CREATE TABLE telegram_notifications (id TEXT PRIMARY KEY,kind TEXT,source_id TEXT,fingerprint TEXT,text TEXT, delivered_at TEXT)');
 school.initialize(db);school.saveAttendance(db,[attendance()],'2026-12-17 10:00:00');
 school.saveCalendar(db,[event()],'2026-12-18','2026-12-17 10:00:00');db.close();
 db=new Database(file);t.after(()=>db.close());school.initialize(db);
 assert.equal(school.saveAttendance(db,[attendance()]).status,'ok');
 assert.equal(school.saveCalendar(db,[event()],'2026-12-18').new,0);
 assert.equal(db.prepare('SELECT loaded_at FROM school_attendance').get().loaded_at,'2026-12-17 10:00:00');
 assert.equal(db.prepare('SELECT count(*) n FROM school_attendance_versions').get().n,1);
 assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications WHERE delivered_at IS NULL').get().n,1);
 assert.equal(db.pragma('integrity_check',{simple:true}),'ok');
});
