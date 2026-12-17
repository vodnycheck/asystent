#!/usr/bin/env node
'use strict';

const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const puppeteerExtra = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const telegram = require('./telegram');
const loadTime = require('./load-time');
const schoolMonitoring = require('./school-monitoring');
const runSummary = require('./run-summary');
puppeteerExtra.use(StealthPlugin());

// --- Config ---
const DEBUG = process.env.DEBUG === '1';
const BASE_DIR = __dirname;
const DB_PATH = process.env.LIBRUS_DB_PATH || path.join(BASE_DIR, 'librus.db');

// Polite delays (ms) — don't hammer the server
const DELAY_BETWEEN_PAGES = 2000;      // between major page navigations
const DELAY_AFTER_LOGIN = 3000;        // let the session settle after login

const PORTAL_URL = 'https://portal.librus.pl/rodzina';
const SYNERGIA_BASE = 'https://synergia.librus.pl';
const MESSAGES_URL = 'https://wiadomosci.librus.pl/nowy/inbox';
const ANNOUNCEMENTS_URL = `${SYNERGIA_BASE}/ogloszenia`;
const GRADES_URL = `${SYNERGIA_BASE}/przegladaj_oceny/uczen`;

// --- Credentials ---
const LIBRUS_LOGIN = process.env.LIBRUS_LOGIN;
const LIBRUS_PASSWORD = process.env.LIBRUS_PASSWORD;

if (!LIBRUS_LOGIN || !LIBRUS_PASSWORD) {
  console.error('[LibrusWatcher] Missing LIBRUS_LOGIN or LIBRUS_PASSWORD env vars');
  process.exit(1);
}

// --- Database ---
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    subject TEXT NOT NULL,
    sender TEXT NOT NULL,
    snippet TEXT DEFAULT '',
    body TEXT DEFAULT '',
    link TEXT DEFAULT '',
    scraped_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS announcements (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    date TEXT NOT NULL,
    author TEXT DEFAULT '',
    summary TEXT DEFAULT '',
    content TEXT DEFAULT '',
    audience TEXT DEFAULT '',
    link TEXT DEFAULT '',
    scraped_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS grades (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    values_json TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    observed_at TEXT DEFAULT (datetime('now')),
    delivered INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// Migrations for existing DBs
try { db.exec('ALTER TABLE messages ADD COLUMN body TEXT DEFAULT ""'); } catch { /* already exists */ }
try { db.exec('ALTER TABLE messages ADD COLUMN delivered INTEGER DEFAULT 0'); } catch { /* already exists */ }
try { db.exec('ALTER TABLE announcements ADD COLUMN delivered INTEGER DEFAULT 0'); } catch { /* already exists */ }
try { db.exec('ALTER TABLE grades ADD COLUMN delivered INTEGER DEFAULT 0'); } catch { /* already exists */ }
// Migrate from old 'sent' column if it exists
try { db.exec('UPDATE messages SET delivered = sent WHERE delivered = 0 AND sent = 1'); } catch { /* sent column doesn't exist */ }
try { db.exec('UPDATE announcements SET delivered = sent WHERE delivered = 0 AND sent = 1'); } catch { /* sent column doesn't exist */ }
telegram.initialize(db);
schoolMonitoring.initialize(db);
runSummary.initialize(db);

const stmts = {
  msgExists: db.prepare('SELECT 1 FROM messages WHERE id = ?'),
  msgBodyById: db.prepare('SELECT body, link FROM messages WHERE id = ?'),
  msgUpdateBody: db.prepare("UPDATE messages SET body = ?, link = ? WHERE id = ? AND (body = '' OR body IS NULL)"),
  msgInsert: db.prepare('INSERT OR IGNORE INTO messages (id, date, subject, sender, snippet, body, link, delivered, loaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  annExists: db.prepare('SELECT 1 FROM announcements WHERE id = ?'),
  annInsert: db.prepare('INSERT OR IGNORE INTO announcements (id, title, date, author, summary, content, audience, link, delivered, loaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  gradeById: db.prepare('SELECT fingerprint FROM grades WHERE id = ?'),
  gradeUpsert: db.prepare(`INSERT INTO grades (id, user_id, subject_id, subject, values_json, fingerprint, delivered, loaded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id, subject_id = excluded.subject_id,
      subject = excluded.subject, values_json = excluded.values_json, fingerprint = excluded.fingerprint,
      observed_at = excluded.loaded_at, loaded_at = excluded.loaded_at, delivered = excluded.delivered`),
  undeliveredMessages: db.prepare('SELECT * FROM messages WHERE delivered = 0 ORDER BY date DESC'),
  undeliveredAnnouncements: db.prepare("SELECT * FROM announcements WHERE delivered = 0 AND NOT EXISTS (SELECT 1 FROM announcement_jobs WHERE source_id=announcements.id AND status='excluded') ORDER BY date DESC"),
  undeliveredGrades: db.prepare('SELECT * FROM grades WHERE delivered = 0 ORDER BY subject'),
};

// --- Helpers ---
function log(msg) {
  console.error(`[LibrusWatcher] ${msg}`);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// --- Login ---
async function login(page) {
  log('Navigating to Librus portal...');
  await page.goto(PORTAL_URL, { waitUntil: 'networkidle2', timeout: 30000 });

  // Save the portal's default cookie choice (necessary cookies only) if the
  // privacy dialog is shown. Older versions used a different button layout.
  const clickVisibleButton = async label => page.evaluate(text => {
    const button = [...document.querySelectorAll('button')].find(el =>
      el.textContent.trim() === text && el.getClientRects().length > 0
    );
    if (!button) return false;
    button.click();
    return true;
  }, label);
  if (await clickVisibleButton('Ustawienia zaawansowane')) {
    await page.waitForFunction(
      () => [...document.querySelectorAll('button')].some(el => el.textContent.trim() === 'Zapisz'),
      { timeout: 10000 }
    );
    await clickVisibleButton('Zapisz');
    await sleep(500);
  } else {
    try {
      await page.waitForSelector('.modal-button__primary', { timeout: 1500 });
      await page.click('.modal-button__primary');
      await sleep(500);
    } catch { /* no cookie modal */ }
  }

  // Open the responsive Synergia menu, then follow its current login link.
  const isVisibleMenuButton = async () => {
    const buttons = await page.$$('button');
    for (const button of buttons) {
      const matches = await button.evaluate(el => el.textContent.trim() === 'LIBRUS Synergia' && el.getClientRects().length > 0);
      if (matches) return true;
    }
    return false;
  };
  if (!(await isVisibleMenuButton())) {
    const mobileMenu = await page.$('button[aria-label="Menu"]');
    if (mobileMenu && await mobileMenu.evaluate(el => el.getClientRects().length > 0)) {
      await mobileMenu.click();
    }
  }
  await page.waitForFunction(
    () => [...document.querySelectorAll('button')].some(el => el.textContent.trim() === 'LIBRUS Synergia' && el.getClientRects().length > 0),
    { timeout: 10000 }
  );
  await clickVisibleButton('LIBRUS Synergia');
  await page.waitForSelector('a[href="/rodzina/synergia/loguj"]', { visible: true, timeout: 10000 });
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => {}),
    page.click('a[href="/rodzina/synergia/loguj"]'),
  ]);
  await page.waitForSelector('iframe', { timeout: 15000 });

  // Find the OAuth iframe from api.librus.pl
  const oauthFrame = page.frames().find(f => f.url().includes('api.librus.pl'));
  if (!oauthFrame) {
    throw new Error('OAuth iframe not found on login page');
  }

  // Fill credentials
  await oauthFrame.waitForSelector('#Login', { timeout: 10000 });
  await oauthFrame.type('#Login', LIBRUS_LOGIN, { delay: 50 });
  await oauthFrame.type('#Pass', LIBRUS_PASSWORD, { delay: 50 });

  // Submit
  await oauthFrame.click('#LoginBtn');

  // Wait for redirect to Synergia
  try {
    await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 });
  } catch {
    await page.waitForFunction(
      () => window.location.href.includes('synergia.librus.pl'),
      { timeout: 30000 }
    );
  }

  if (!page.url().includes('synergia.librus.pl')) {
    throw new Error(`Login failed — ended up at: ${page.url()}`);
  }

  log('Login successful');
  await sleep(DELAY_AFTER_LOGIN);
}

// --- Scrape Messages (list only) ---
async function scrapeMessageList(page) {
  log('Scraping message list...');
  // Follow Synergia's own messages entry first; it initializes the SSO session
  // for the newer inbox application on a separate subdomain.
  await page.goto(`${SYNERGIA_BASE}/wiadomosci3`, { waitUntil: 'networkidle2', timeout: 30000 });
  if (!page.url().startsWith(MESSAGES_URL)) {
    await page.goto(MESSAGES_URL, { waitUntil: 'networkidle2', timeout: 30000 });
  }
  if (!(await page.$('table.MuiTable-root'))) {
    const current = new URL(page.url());
    throw new Error(`Messages table was not found at ${current.origin}${current.pathname} (${await page.title()}); the session may have expired or Librus changed its page layout`);
  }
  const messages = [];
  let detailBodiesCaptured = 0;
  for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
    const pageMessages = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('table.MuiTable-root tbody tr')];
      return rows.flatMap((row, rowIndex) => {
        const cells = [...row.querySelectorAll(':scope > td')];
        if (cells.length < 5 || !row.querySelector('input[type="checkbox"]')) return [];
        const sender = (cells[1].innerText || '').trim();
        const subject = (cells[2].innerText || '').trim();
        const date = (cells[4].innerText || '').trim();
        if (!sender && !subject && !date) return [];
        const subjectLink = cells[2].querySelector('a[href]') || row.querySelector('a[href]');
        return [{ date, subject, sender, snippet: '', body: '', link: subjectLink ? subjectLink.href : '', rowIndex }];
      });
    });
    log(`Message list page ${pageNumber + 1}: ${pageMessages.length} rows`);
    for (const message of pageMessages) {
      const key = [message.date, message.sender, message.subject].join('\n').toLocaleLowerCase();
      message.id = `msg-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
    }
    messages.push(...pageMessages);

    // The current inbox uses clickable rows rather than links. Open only new
    // messages or older records whose body has not yet been saved.
    for (const message of pageMessages) {
      const saved = stmts.msgBodyById.get(message.id);
      const savedBody = saved?.body;
      if (savedBody) message.body = savedBody;
      if (saved?.link) message.link = saved.link;
      if (savedBody) continue;
      if (saved?.link) continue;
      const rowHandles = await page.$$('table.MuiTable-root tbody tr');
      let row = null;
      for (const candidate of rowHandles) {
        const matchesMessage = await candidate.evaluate((element, expected) => {
          const cells = [...element.querySelectorAll(':scope > td')];
          if (cells.length < 5) return false;
          return (cells[1].innerText || '').trim() === expected.sender &&
            (cells[2].innerText || '').trim() === expected.subject &&
            (cells[4].innerText || '').trim() === expected.date;
        }, message);
        if (matchesMessage) {
          row = candidate;
          break;
        }
      }
      if (!row) {
        const visibleRows = await page.$$eval('table.MuiTable-root tbody tr input[type="checkbox"]', elements => elements.length).catch(() => 0);
        log(`Could not find message row ${message.rowIndex}; ${visibleRows} inbox rows are currently available`);
        continue;
      }
      const inboxUrl = page.url();
      try {
        await row.click();
        await page.waitForFunction(
          previousUrl => location.href !== previousUrl,
          { timeout: 5000 },
          inboxUrl
        );
        await page.waitForFunction(
          () => Boolean(document.querySelector('.MuiDrawer-root')),
          { timeout: 5000 }
        );
        await waitForMessageDetail(page);
        const detail = await page.evaluate(() => {
          const panels = [...document.querySelectorAll('.MuiPaper-root')]
            .filter(element => element.getClientRects().length &&
              !element.classList.contains('MuiDrawer-paper') &&
              (element.innerText || '').trim().length > 60)
            .sort((a, b) => b.innerText.trim().length - a.innerText.trim().length);
          return panels.length ? panels[0].innerText.trim() : '';
        });
        if (detail) {
          message.body = detail;
          detailBodiesCaptured++;
        }
        log(`Message detail capture row ${message.rowIndex}: ${detail.length} characters`);
        if (page.url() !== inboxUrl && page.url().startsWith('https://wiadomosci.librus.pl/')) {
          message.link = page.url();
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
          await page.waitForSelector('table.MuiTable-root', { timeout: 10000 });
          await page.waitForFunction(
            () => document.querySelectorAll('table.MuiTable-root tbody tr input[type="checkbox"]').length > 0,
            { timeout: 15000 }
          );
        } else {
          await page.keyboard.press('Escape').catch(() => {});
        }
      } catch (error) {
        log(`Could not read message detail for ${message.id}: ${error.message}`);
        if (page.url() !== inboxUrl && page.url().startsWith('https://wiadomosci.librus.pl/')) {
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
          await page.waitForSelector('table.MuiTable-root', { timeout: 10000 }).catch(() => {});
          await page.waitForFunction(
            () => document.querySelectorAll('table.MuiTable-root tbody tr input[type="checkbox"]').length > 0,
            { timeout: 15000 }
          ).catch(() => {});
        }
      }
    }

    const nextPage = await page.$('button[aria-label="Następna strona"]');
    if (!nextPage || await nextPage.evaluate(button => button.disabled)) break;
    const previousPageLabel = await page.$eval('.MuiTablePagination-displayedRows', el => el.textContent).catch(() => null);
    await nextPage.click();
    if (previousPageLabel !== null) {
      await page.waitForFunction(
        previous => document.querySelector('.MuiTablePagination-displayedRows')?.textContent !== previous,
        { timeout: 10000 },
        previousPageLabel
      ).catch(() => sleep(500));
    } else {
      await sleep(500);
    }
  }

  log(`Found ${messages.length} messages in list; opened ${detailBodiesCaptured} message details`);
  return messages;
}

// Message detail content is in the central paper panel; the similarly named
// drawer is only the navigation menu. Wait for the message card to finish loading.
async function waitForMessageDetail(page) {
  await page.waitForFunction(
    () => {
      const loading = [...document.querySelectorAll('.MuiCircularProgress-root, [role="progressbar"]')]
        .some(element => element.getClientRects().length > 0);
      const content = [...document.querySelectorAll('.MuiPaper-root:not(.MuiDrawer-paper)')]
        .some(element => element.getClientRects().length > 0 && (element.innerText || '').trim().length > 60);
      return !loading && content;
    },
    { timeout: 20000 }
  );
}

// Capture full message text for all known detail links, not just newly seen
// messages. This also backfills records created by earlier list-only runs.
async function scrapeMessageBodies(page, messages) {
  let captured = 0;
  let missingLink = 0;
  for (const message of messages) {
    if (message.body) {
      captured++;
      continue;
    }
    if (!message.link || !/^https:\/\/wiadomosci\.librus\.pl\//.test(message.link)) {
      missingLink++;
      continue;
    }
    try {
      await page.goto(message.link, { waitUntil: 'domcontentloaded', timeout: 20000 });
      if (page.url().includes('/session-expired')) {
        throw new Error('Librus message session expired while opening the message');
      }
      await waitForMessageDetail(page);
      message.body = await page.evaluate(() => {
        const panels = [...document.querySelectorAll('.MuiPaper-root')]
          .filter(element => element.getClientRects().length &&
            !element.classList.contains('MuiDrawer-paper') &&
            (element.innerText || '').trim().length > 60)
          .sort((a, b) => b.innerText.trim().length - a.innerText.trim().length);
        return panels.length ? panels[0].innerText.trim() : '';
      });
      if (message.body) captured++;
      log(`Message detail capture: ${message.body.length} characters`);
    } catch (error) {
      log(`Could not open message detail for ${message.id}: ${error.message}`);
    }
  }
  if (messages.length && (captured < messages.length || missingLink > 0)) {
    log(`Message details captured for ${captured}/${messages.length}; ${missingLink} records have no direct detail link yet`);
  }
}

// --- Scrape Announcements ---
async function scrapeAnnouncements(page) {
  log('Scraping announcements...');
  await sleep(DELAY_BETWEEN_PAGES);
  await page.goto(ANNOUNCEMENTS_URL, { waitUntil: 'networkidle2', timeout: 30000 });
  if (!(await page.$('table.decorated.big.center.printable.margin-top'))) {
    throw new Error('Announcements table was not found; the session may have expired or Librus changed its page layout');
  }
  const announcements = await page.evaluate(() => {
    const results = [];
    const tables = document.querySelectorAll('table.decorated.big.center.printable.margin-top');

    for (let i = 0; i < tables.length; i++) {
      const table = tables[i];

      const titleEl = table.querySelector('thead td');
      const title = titleEl ? titleEl.textContent.trim() : '';
      if (!title) continue;

      const rows = table.querySelectorAll('tbody tr');
      let author = '', date = '', content = '';

      for (const row of rows) {
        const th = row.querySelector('th');
        const td = row.querySelector('td');
        if (!th || !td) continue;

        const label = th.textContent.trim();
        const value = td.textContent.trim();

        if (label.includes('Dodał')) author = value;
        else if (label.includes('Data')) date = value;
        else if (label.includes('Treść')) content = value;
      }

      const id = `ann-${date}-${title.substring(0, 30).replace(/\s+/g, '-').replace(/[^a-zA-Z0-9ąćęłńóśźżĄĆĘŁŃÓŚŹŻ-]/g, '')}`;

      results.push({
        id,
        title,
        date,
        summary: content.substring(0, 200),
        link: '',
        audience: '',
        content,
        author
      });
    }

    return results;
  });

  log(`Found ${announcements.length} announcements`);
  return announcements;
}

// --- Scrape grades by subject ---
async function scrapeGrades(page) {
  log('Scraping grades...');
  await sleep(DELAY_BETWEEN_PAGES);
  await page.goto(GRADES_URL, { waitUntil: 'networkidle2', timeout: 30000 });
  if (!(await page.$('table.decorated.stretch.newSchemaGradesByStudentTable'))) {
    throw new Error('Grades table was not found; the session may have expired or Librus changed its page layout');
  }
  const grades = await page.evaluate(() => {
    const table = document.querySelector('table.decorated.stretch.newSchemaGradesByStudentTable');
    if (!table) return [];

    return [...table.querySelectorAll('tbody tr.studentRow')].flatMap(row => {
      const userId = row.getAttribute('data-user_id');
      const subjectId = row.getAttribute('data-subject_id');
      const cells = [...row.querySelectorAll(':scope > td')];
      if (!userId || !subjectId || cells.length < 3) return [];

      const subject = (cells[1].innerText || '').trim();
      const gradeLinks = [...cells[2].querySelectorAll('a.ocena')];
      const gradeNodes = gradeLinks.length ? gradeLinks : [...cells[2].querySelectorAll('.grade-box')];
      const values = gradeNodes.map(node => (node.innerText || node.textContent || '').trim()).filter(Boolean);
      const summary = cells[3] ? (cells[3].innerText || '').trim() : '';
      if (!subject || (!values.length && !summary)) return [];

      return [{
        id: `grade-${userId}-${subjectId}`,
        userId,
        subjectId,
        subject,
        values: { grades: values, summary },
      }];
    });
  });

  log(`Found ${grades.length} grade summaries`);
  return grades.map(grade => ({
    ...grade,
    valuesJson: JSON.stringify(grade.values),
    fingerprint: crypto.createHash('sha256').update(JSON.stringify([grade.subject, grade.values])).digest('hex'),
  }));
}

// --- Main ---
async function main() {
  const startedAt = loadTime.now();
  const runId = crypto.randomUUID();
  const counts = { messages: null, grades: null, announcements: null, gradeSubjects: null };
  let announcementIds = [];
  let monitoring = {
    attendance: {status: 'error', new: 0, changed: 0, total: 0},
    calendar: {status: 'error', date: schoolMonitoring.tomorrow(startedAt), events: 0, new: 0},
  };
  let browser;
  try {
    browser = await puppeteerExtra.launch({
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu'
      ]
    });

    const isInitialBaseline = !db.prepare("SELECT 1 FROM metadata WHERE key = 'initialized'").get();
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });

    await login(page);

    // 1. Scrape message list
    const messages = await scrapeMessageList(page);

    // 2. Identify new messages
    const newMessages = messages.filter(m => !stmts.msgExists.get(m.id));
    log(`New messages: ${newMessages.length}`);
    await scrapeMessageBodies(page, messages);

    // 3. Scrape announcements
    await sleep(DELAY_BETWEEN_PAGES);
    const announcements = await scrapeAnnouncements(page);
    const newAnnouncements = announcements.filter(a => !stmts.annExists.get(a.id));
    log(`New announcements: ${newAnnouncements.length}`);

    // 4. Capture current grade snapshots; emit only subjects whose snapshot changed.
    const gradeSnapshots = await scrapeGrades(page);
    const changedGrades = gradeSnapshots.filter(g => stmts.gradeById.get(g.id)?.fingerprint !== g.fingerprint);
    log(`Changed grade summaries: ${changedGrades.length}`);

    // 5. Insert new items into DB first (so they're available for undelivered query)
    const loadedAt = loadTime.now();
    const insertAll = db.transaction(() => {
      for (const m of newMessages) {
        stmts.msgInsert.run(m.id, m.date, m.subject, m.sender, m.snippet, m.body, m.link, isInitialBaseline ? 1 : 0, loadedAt);
      }
      for (const m of messages) {
        if (m.body && stmts.msgExists.get(m.id)) {
          stmts.msgUpdateBody.run(m.body, m.link, m.id);
        }
      }
      for (const a of newAnnouncements) {
        stmts.annInsert.run(a.id, a.title, a.date, a.author, a.summary, a.content, a.audience, a.link, isInitialBaseline ? 1 : 0, loadedAt);
      }
      for (const g of changedGrades) {
        stmts.gradeUpsert.run(g.id, g.userId, g.subjectId, g.subject, g.valuesJson, g.fingerprint, isInitialBaseline ? 1 : 0, loadedAt);
      }
      if (!isInitialBaseline) {
        telegram.enqueue(db, { messages: newMessages, announcements: newAnnouncements, grades: changedGrades });
      }
      db.prepare("INSERT INTO metadata (key, value) VALUES ('initialized', datetime('now')) ON CONFLICT(key) DO NOTHING").run();
    });
    insertAll();
    log(`${isInitialBaseline ? 'Baseline' : 'DB updated'}: ${newMessages.length} messages, ${newAnnouncements.length} announcements, ${changedGrades.length} grade snapshots.`);

    // Attendance has its own first-run baseline; tomorrow reminders are keyed to
    // the scheduled Warsaw date and event content, independently of first load.
    Object.assign(counts, {messages: isInitialBaseline ? 0 : newMessages.length,
      grades: isInitialBaseline ? 0 : changedGrades.length,
      announcements: isInitialBaseline ? 0 : newAnnouncements.length, gradeSubjects: gradeSnapshots.length});
    announcementIds = isInitialBaseline ? [] : newAnnouncements.map(item => item.id);
    monitoring = await schoolMonitoring.collect(page, db, { at: loadedAt, log });
    log(`Attendance: ${monitoring.attendance.status}; calendar: ${monitoring.calendar.status}, ${monitoring.calendar.events} tomorrow entries`);

    // Queue older undelivered records too. Network failures cannot roll back
    // collected school data, and grade events retain their original snapshots.
    telegram.backfill(db);
    let delivery;
    let processingError;
    try { delivery = await telegram.deliver(db, { log }); }
    catch (error) { processingError = error; }
    const newlyCollectedIds = new Set(announcementIds);
    const processedIds = delivery?.processedIds || processingError?.processedIds || [];
    counts.reprocessedAnnouncements = processedIds.filter(id => !newlyCollectedIds.has(id)).length;
    announcementIds = [...new Set([...announcementIds, ...processedIds])];
    runSummary.enqueue(db, {
      runId, startedAt, completedAt: loadTime.now(),
      counts, announcementIds,
      monitoring, processingError: Boolean(processingError),
    });
    await telegram.deliver(db, { log, processAnnouncements: false,
      ...(processingError ? { kinds: ['collection_summary'] } : {}) });
    if (processingError) throw processingError;
    if (!delivery.enabled) log('Telegram is not configured or is disabled; changes remain queued locally');

    // 6. Output ALL undelivered items (includes newly scraped + previously scraped but not yet delivered)
    const undeliveredMsgs = stmts.undeliveredMessages.all();
    const undeliveredAnns = stmts.undeliveredAnnouncements.all();
    const undeliveredGradeRows = stmts.undeliveredGrades.all();
    const undeliveredGrades = undeliveredGradeRows.map(g => ({ ...g, values: JSON.parse(g.values_json) }));
    log(`Undelivered: ${undeliveredMsgs.length} messages, ${undeliveredAnns.length} announcements, ${undeliveredGrades.length} grade summaries`);

    if (undeliveredMsgs.length > 0 || undeliveredAnns.length > 0 || undeliveredGrades.length > 0) {
      const output = {};
      if (undeliveredMsgs.length > 0) output.wiadomosci = undeliveredMsgs;
      if (undeliveredAnns.length > 0) output.ogloszenia = undeliveredAnns;
      if (undeliveredGrades.length > 0) output.oceny = undeliveredGrades;
      console.log(JSON.stringify(output, null, 2));
    } else {
      console.log('No new items');
      log('No new items.');
    }

  } catch (error) {
    // The run ID makes this idempotent if the normal path already queued its
    // summary before a later delivery error. Never hide the original failure.
    try {
      runSummary.enqueue(db, {runId, startedAt, completedAt: loadTime.now(),
        counts, announcementIds, monitoring, processingError: true});
      await telegram.deliver(db, {log, processAnnouncements: false, kinds: ['collection_summary']});
    } catch (summaryError) { log(`Could not deliver failed-run summary: ${summaryError.message}`); }
    throw error;
  } finally {
    if (browser) await browser.close();
    db.close();
  }
}

module.exports = { login, main };

if (require.main === module) main().catch(err => {
  console.error(`[LibrusWatcher] Fatal: ${err.message}`);
  if (DEBUG) console.error(err.stack);
  process.exit(1);
});
