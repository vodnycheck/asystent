'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const puppeteer = require('puppeteer');
const school = require('../school-monitoring');
const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';
const skip = !fs.existsSync(executablePath) && 'Chromium required; run inside Docker image';
let browser;
test.before(async () => {if (!skip) browser = await puppeteer.launch({executablePath,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});});
test.after(async () => {if (browser) await browser.close();});
async function page(t, html) {const p = await browser.newPage();t.after(()=>p.close());await p.setContent(html);return p;}

test('attendance tooltip labels, stable ID and HTML are parsed as data', {skip}, async t=>{
 const p=await page(t,`<select name="ukryjPozalekcyjne"><option value="0">No</option></select><table class="center big decorated"><tr><td><a class="ocena" title="Rodzaj: spóźnienie&lt;br&gt;Data: 2026-12-17&lt;br&gt;Lekcja: 1&lt;br&gt;Komentarz: &lt;b&gt;Some &amp;amp; text&lt;/b&gt;" onclick="window.open('/przegladaj_nb/szczegoly/fixture-7');throw new Error('never execute')">sp</a></td><td>12</td></tr></table>`);
 const result=await p.evaluate(school.attendanceDOM);
 assert.equal(result.length,1);assert.equal(result[0].id,'fixture-7');assert.equal(result[0].type,'spóźnienie');
 assert.equal(result[0].date,'2026-12-17');assert.equal(result[0].lesson,'1');assert.equal(result[0].fields.Komentarz,'Some & text');
});
test('calendar includes details, meeting and plain substitution without duplicating nested cells', {skip}, async t=>{
 const p=await page(t,`<select name="miesiac"><option value="1">January</option></select><select name="rok"><option value="2027">2027</option></select><table class="kalendarz decorated center"><tr><td><div class="kalendarz-dzien"><div class="kalendarz-numer-dnia">1</div><table><tr><td title="Nauczyciel: fixture" onclick="popup('/terminarz/szczegoly/event-safe')">English: only pupils with nb</td></tr><tr><td>Meeting at 12:00</td></tr><tr><td><table><tr><td>Substitution — bring notebook</td></tr></table></td></tr></table></div></td></tr></table>`);
 const result=await p.evaluate(school.calendarDOM,'2027-01-01');
 assert.equal(result.length,3); assert.equal(result[0].sourceId,'event-safe');
 assert.equal(result[1].sourceId,'');assert.match(result[2].text,/notebook/);
 await assert.rejects(p.evaluate(school.calendarDOM,'2026-12-01'),/month/);
});
test('empty target day is valid; missing grid or day is a visible failure', {skip}, async t=>{
 const p=await page(t,`<select name="miesiac"><option value="1">1</option></select><select name="rok"><option value="2027">2027</option></select><table class="kalendarz decorated center"><tr><td><div class="kalendarz-dzien"><div class="kalendarz-numer-dnia">1</div></div></td></tr></table>`);
 assert.deepEqual(await p.evaluate(school.calendarDOM,'2027-01-01'),[]);
 await assert.rejects(p.evaluate(school.calendarDOM,'2027-01-02'),/day/);
 await p.setContent('<form>Log in</form>');
 await assert.rejects(p.evaluate(school.calendarDOM,'2027-01-01'),/grid/);
 await assert.rejects(p.evaluate(school.attendanceDOM),/table/);
});
test('calendar navigates both year and month atomically and reads full detail fields', {skip}, async t=>{
 const p=await browser.newPage(); t.after(()=>p.close());
 let submitted='';
 await p.setRequestInterception(true);
 p.on('request', async req=>{
  const url=new URL(req.url());
  if (url.pathname==='/terminarz/szczegoly/safe') return req.respond({status:200,contentType:'text/html',body:'<table class="decorated"><tr><td>Data</td><td>2027-01-01</td></tr><tr><td>Opis</td><td>Full instruction only for pupils with nb.</td></tr><tr><td>Przedmiot</td><td>English</td></tr></table>'});
  const posted=req.postData(); if(posted)submitted=posted;
  const selected=Boolean(posted);
  return req.respond({status:200,contentType:'text/html',body:`<form method="POST" action="/terminarz"><select name="miesiac"><option value="12" ${!selected?'selected':''}>12</option><option value="1" ${selected?'selected':''}>1</option></select><select name="rok"><option value="2026" ${!selected?'selected':''}>2026</option><option value="2027" ${selected?'selected':''}>2027</option></select></form><table class="kalendarz decorated center"><tr><td><div class="kalendarz-dzien"><div class="kalendarz-numer-dnia">1</div><table><tr><td onclick="popup('/terminarz/szczegoly/safe')">Short title</td></tr></table></div></td></tr></table>`});
 });
 const result=await school.collectCalendar(p,'2027-01-01');
 assert.match(submitted,/miesiac=1/);assert.match(submitted,/rok=2027/);
 assert.match(result[0].text,/Full instruction only for pupils with nb/);
 assert.match(result[0].text,/Data: 2027-01-01/);
});
