'use strict';

const crypto = require('node:crypto');
const loadTime = require('./load-time');
const BASE = 'https://synergia.librus.pl';
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function tomorrow(at = new Date().toISOString()) {
  const date = loadTime.dateInWarsaw(at);
  if (!date) throw new Error('Invalid collection timestamp');
  const next = new Date(`${date}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

// Runs inside Chromium. Never execute source onclick handlers or tooltip HTML.
function attendanceDOM() {
  const table = document.querySelector('table.center.big.decorated');
  if (!table || !document.querySelector('select[name="ukryjPozalekcyjne"]')) {
    throw new Error('Attendance table/filter missing; session expired or page layout changed');
  }
  const clean = html => {
    const node = document.createElement('div');
    node.innerHTML = html.replace(/<br\s*\/?\s*>/gi, '\n').replace(/<\/p>/gi, '\n');
    return (node.textContent || '').replace(/\u00a0/g, ' ').trim();
  };
  return [...document.querySelectorAll('table.center.big.decorated a.ocena[title][onclick]')].map(node => {
    const match = node.getAttribute('onclick').match(/\/przegladaj_nb\/szczegoly\/([\w-]+)/);
    if (!match) throw new Error('Attendance detail ID missing');
    const text = clean(node.getAttribute('title'));
    const fields = {};
    const labels = ['Rodzaj', 'Data', 'Lekcja', 'Przedmiot', 'Temat zajęć', 'Nauczyciel', 'Godzina lekcyjna', 'Dodał', 'Komentarz'];
    const pattern = new RegExp(`(${labels.join('|')}):\\s*`, 'g');
    const matches = [...text.matchAll(pattern)];
    for (let i = 0; i < matches.length; i++) fields[matches[i][1]] = text.slice(matches[i].index + matches[i][0].length, matches[i + 1]?.index ?? text.length).trim();
    if (!fields.Rodzaj || !fields.Data) throw new Error('Attendance type/date missing');
    return { id: match[1], mark: node.textContent.trim(), type: fields.Rodzaj, date: fields.Data,
      lesson: fields.Lekcja || fields['Godzina lekcyjna'] || '', subject: fields.Przedmiot || '',
      text, fields, link: `https://synergia.librus.pl/przegladaj_nb/szczegoly/${match[1]}` };
  });
}

// Calendar uses nested tables: enumerate leaf cells, including plain substitutions.
function calendarDOM(targetDate) {
  const grid = document.querySelector('table.kalendarz.decorated.center');
  const month = document.querySelector('select[name="miesiac"]');
  const year = document.querySelector('select[name="rok"]');
  if (!grid || !month || !year) throw new Error('Calendar grid/filter missing; session expired or page layout changed');
  const [y, m, d] = targetDate.split('-').map(Number);
  if (Number(month.value) !== m || Number(year.value) !== y) throw new Error('Calendar month does not match target date');
  const days = [...grid.querySelectorAll('.kalendarz-dzien')].filter(day => Number(day.querySelector(':scope > .kalendarz-numer-dnia')?.textContent.trim()) === d);
  if (days.length !== 1) throw new Error('Calendar target day missing or ambiguous');
  const day = days[0];
  const nodes = [...day.querySelectorAll('td')].filter(node => !node.querySelector('td'));
  const records = [];
  for (const node of nodes) {
    const text = (node.innerText || node.textContent || '').trim();
    if (!text || /^\d+$/.test(text)) continue;
    const onclick = node.getAttribute('onclick') || node.querySelector('[onclick]')?.getAttribute('onclick') || '';
    const match = onclick.match(/\/terminarz\/szczegoly\/([\w-]+)/);
    records.push({ sourceId: match?.[1] || '', date: targetDate, text,
      metadata: node.getAttribute('title') || '', link: match ? `https://synergia.librus.pl/terminarz/szczegoly/${match[1]}` : '' });
  }
  // Some simple calendar versions contain entries directly in the day container.
  if (!nodes.length) {
    const copy = day.cloneNode(true);
    copy.querySelector('.kalendarz-numer-dnia')?.remove();
    const text = (copy.innerText || copy.textContent || '').trim();
    if (text) records.push({ sourceId: '', date: targetDate, text, metadata: '', link: '' });
  }
  return records;
}

async function collectAttendance(page) {
  await page.goto(`${BASE}/przegladaj_nb/uczen`, { waitUntil: 'networkidle2', timeout: 30000 });
  if (!await page.$('select[name="ukryjPozalekcyjne"]')) throw new Error('Attendance filter missing');
  const hidden = await page.$eval('select[name="ukryjPozalekcyjne"]', node => node.value);
  if (hidden !== '0') {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }),
      page.select('select[name="ukryjPozalekcyjne"]', '0'),
    ]);
  }
  return page.evaluate(attendanceDOM);
}

async function collectCalendar(page, date) {
  await page.goto(`${BASE}/terminarz`, { waitUntil: 'networkidle2', timeout: 30000 });
  if (!await page.$('table.kalendarz.decorated.center')) throw new Error('Calendar grid missing');
  const [year, month] = date.split('-').map(Number);
  const selected = await page.evaluate(() => [Number(document.querySelector('select[name="rok"]')?.value), Number(document.querySelector('select[name="miesiac"]')?.value)]);
  if (selected[0] !== year || selected[1] !== month) {
    // Set both fields before submitting once: December -> January is atomic.
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }),
      page.evaluate(({year, month}) => {
        const y = document.querySelector('select[name="rok"]');
        const m = document.querySelector('select[name="miesiac"]');
        if (!y || !m || ![...y.options].some(o => Number(o.value) === year)) throw new Error('Calendar target year unavailable');
        y.value = String(year); m.value = String(month);
        m.form.submit();
      }, {year, month}),
    ]);
  }
  const records = await page.evaluate(calendarDOM, date);
  for (const record of records) {
    if (!record.link) continue;
    await page.goto(record.link, { waitUntil: 'networkidle2', timeout: 30000 });
    const detail = await page.evaluate(() => {
      const tables = [...document.querySelectorAll('table.decorated')];
      const fields = {};
      for (const table of tables) for (const row of table.querySelectorAll('tr')) {
        const cells = [...row.querySelectorAll(':scope > th, :scope > td')];
        if (cells.length !== 2) continue;
        const label = cells[0].textContent.trim().replace(/:$/, '');
        if (['Data', 'Nr lekcji', 'Nauczyciel', 'Rodzaj', 'Przedmiot', 'Opis', 'Data dodania'].includes(label)) {
          fields[label] = (cells[1].innerText || cells[1].textContent || '').trim();
        }
      }
      if (!fields.Data || !Object.hasOwn(fields, 'Opis')) throw new Error('Calendar detail fields missing');
      return fields;
    });
    const parsedDate = detail.Data.match(/(\d{4})-(\d{2})-(\d{2})/)?.[0] ||
      detail.Data.replace(/^(\d{2})[.\/](\d{2})[.\/](\d{4}).*$/, '$3-$2-$1');
    if (parsedDate !== date) throw new Error('Calendar detail date does not match target day');
    record.text = Object.entries(detail).map(([label, value]) => `${label}: ${value}`).join('\n');
    record.metadata = ''; // Full label/value detail already includes all metadata.
  }
  return records;
}

function initialize(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS school_sections (section TEXT PRIMARY KEY, initialized_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS school_attendance (
      id TEXT PRIMARY KEY, date TEXT NOT NULL, type TEXT NOT NULL, mark TEXT NOT NULL,
      lesson TEXT NOT NULL, subject TEXT NOT NULL, original_text TEXT NOT NULL, fields_json TEXT NOT NULL,
      link TEXT NOT NULL, fingerprint TEXT NOT NULL, loaded_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS school_attendance_versions (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL, fingerprint TEXT NOT NULL, original_text TEXT NOT NULL,
      record_json TEXT NOT NULL, loaded_at TEXT NOT NULL, is_baseline INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS school_calendar (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL, date TEXT NOT NULL, original_text TEXT NOT NULL,
      metadata TEXT NOT NULL, link TEXT NOT NULL, fingerprint TEXT NOT NULL, loaded_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS school_calendar_date ON school_calendar(date);`);
}

function isRelevantAttendance(item) {
  return /sp[oó]ź|nieobec|absence|lateness|spózn/i.test(item.type) || /^(sp|nb|u|nu|ns|n|us)$/i.test(item.mark);
}

function saveAttendance(db, records, at = loadTime.now()) {
  const baseline = !db.prepare("SELECT 1 FROM school_sections WHERE section='attendance'").get();
  const stats = { status: baseline ? 'baseline' : 'ok', new: 0, changed: 0, total: records.length, notified: 0 };
  const get = db.prepare('SELECT * FROM school_attendance WHERE id=?');
  const put = db.prepare(`INSERT INTO school_attendance VALUES (@id,@date,@type,@mark,@lesson,@subject,@text,@fields,@link,@fingerprint,@loaded,@at)
    ON CONFLICT(id) DO UPDATE SET date=excluded.date,type=excluded.type,mark=excluded.mark,lesson=excluded.lesson,
      subject=excluded.subject,original_text=excluded.original_text,fields_json=excluded.fields_json,
      link=excluded.link,fingerprint=excluded.fingerprint,updated_at=excluded.updated_at`);
  const queue = db.prepare('INSERT OR IGNORE INTO telegram_notifications (id,kind,source_id,fingerprint,text) VALUES (?,?,?,?,?)');
  return db.transaction(() => {
    const seen = new Set();
    for (const record of records) {
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      if (!record.id || !record.date || !record.type || !record.text) throw new Error('Invalid attendance record');
      const previous = get.get(record.id);
      const fingerprint = hash([record.date, record.type, record.mark, record.lesson, record.subject, record.text]);
      if (previous?.fingerprint === fingerprint) continue;
      const versionId = crypto.randomUUID();
      put.run({...record, fields: JSON.stringify(record.fields || {}), fingerprint, loaded: previous?.loaded_at || at, at});
      db.prepare('INSERT INTO school_attendance_versions VALUES (?,?,?,?,?,?,?)')
        .run(versionId, record.id, fingerprint, record.text, JSON.stringify(record), at, Number(baseline));
      if (previous) stats.changed++; else stats.new++;
      if (!baseline && (isRelevantAttendance(record) || previous && isRelevantAttendance(previous))) {
        const text = [previous ? '🕘 Исправление записи посещаемости Librus' : '🕘 Новая запись посещаемости Librus',
          ...(previous ? [`Было: ${previous.type} (${previous.mark})`] : []), '', record.text, record.link].filter(Boolean).join('\n');
        queue.run(`school-attendance:${versionId}`, 'school_attendance', record.id, fingerprint, text);
        stats.notified++;
      }
    }
    db.prepare("INSERT OR IGNORE INTO school_sections VALUES ('attendance',?)").run(at);
    return stats;
  })();
}

function saveCalendar(db, records, date, at = loadTime.now()) {
  const stats = {status: 'ok', date, events: 0, new: 0};
  const queue = db.prepare('INSERT OR IGNORE INTO telegram_notifications (id,kind,source_id,fingerprint,text) VALUES (?,?,?,?,?)');
  return db.transaction(() => {
    const occurrences = new Map();
    const newEvents = [];
    for (const record of records) {
      if (record.date !== date || !loadTime.validDate(date) || !record.text) throw new Error('Invalid calendar record');
      const fingerprint = hash([record.date, record.text, record.metadata || '']);
      const occurrence = (occurrences.get(fingerprint) || 0) + 1;
      occurrences.set(fingerprint, occurrence);
      const id = `calendar:${date}:${fingerprint}:${occurrence}`;
      const prior = db.prepare('SELECT 1 FROM school_calendar WHERE id=?').get(id);
      db.prepare(`INSERT INTO school_calendar VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET last_seen_at=excluded.last_seen_at`)
        .run(id, record.sourceId || '', date, record.text, record.metadata || '', record.link || '', fingerprint, at, at);
      stats.events++;
      if (!prior) {
        newEvents.push({ id, record });
        stats.new++;
      }
    }
    if (newEvents.length) {
      const fingerprint = hash(newEvents.map(item => item.id).sort());
      const id = `calendar-batch:${date}:${fingerprint}`;
      const text = [`📅 Terminarz Librus — на завтра, ${date}`,
        ...newEvents.map(({ record }, index) =>
          [`${index + 1}. ${record.text}`, record.metadata || '', record.link || ''].filter(Boolean).join('\n'))
      ].join('\n\n');
      queue.run(`school-${id}`, 'school_calendar', id, fingerprint, text);
    }
    return stats;
  })();
}

async function collect(page, db, {at = loadTime.now(), log = () => {}} = {}) {
  initialize(db);
  const result = {};
  try { result.attendance = saveAttendance(db, await collectAttendance(page), at); }
  catch (error) { result.attendance = {status: 'error', new: 0, changed: 0, total: 0, error: 'Attendance collection failed; check private logs'}; log(`Attendance collection failed: ${error.message}`); }
  const date = tomorrow(at);
  try { result.calendar = saveCalendar(db, await collectCalendar(page, date), date, at); }
  catch (error) { result.calendar = {status: 'error', date, events: 0, new: 0, error: 'Calendar collection failed; check private logs'}; log(`Calendar collection failed: ${error.message}`); }
  return result;
}

module.exports = { tomorrow, attendanceDOM, calendarDOM, collectAttendance, collectCalendar, initialize, saveAttendance, saveCalendar, isRelevantAttendance, collect };
