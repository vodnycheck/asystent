'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const pipeline = require('../announcement-pipeline');
const telegram = require('../telegram');
const llm = require('../llm');
const env = { ANNOUNCEMENT_MODE: 'llm', STUDENT_GRADE: '2', SUMMARY_BACKEND: 'local' };
const config = { token: '123:TEST_TOKEN', chatId: '456' };
const source = { id: 'a', title: 'Komunikat', content: 'Szkoła nieczynna. Dotyczy wszystkich rodziców.', date: '2026-12-14', author: 'Dyrekcja', link: 'https://example.test/a' };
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
function model({ decision = 'include', verify = true, onStage = () => {}, invented = false, item = source } = {}) {
  return { run: async task => {
    onStage(task);
    const ids = task.input.cytaty?.filter(quote => quote.tekst.includes(item.content)).map(quote => quote.id) || [];
    const result = task.stage === 'extract' ? { quote_ids: invented ? ['invented-id'] : task.input.cytaty.map(quote => quote.id) } :
      task.stage === 'filter' ? { decision, audience_scope: decision === 'exclude' ? 'other_only' : 'all',
        audience_quote_ids: ids, reason_pl: 'Reguła odbiorców', evidence_quote_ids: ids } :
      task.stage === 'summarize' ? { title_pl: 'Szkoła nieczynna', summary_pl: 'Szkoła nieczynna. Dotyczy wszystkich rodziców.', evidence_quote_ids: ids } :
      task.stage === 'translate' ? { title_ru: 'Школа закрыта', summary_ru: 'Школа закрыта. Это касается всех родителей.' } :
      { decision_supported: verify, draft_supported: verify, summary_supported: verify, issues_pl: verify ? [] : ['Niepotwierdzona informacja'] };
    llm.validateSchema(task.schema, result); task.validate?.(result); return result;
  } };
}

test('profile is variable, optional class is never assumed, and inconsistent class is rejected', () => {
  assert.deepEqual(pipeline.context(env).profile, { rocznik: 2, oddzial: null });
  assert.deepEqual(pipeline.context({ STUDENT_GRADE: '5', STUDENT_CLASS: '5C' }).profile, { rocznik: 5, oddzial: '5c' });
  assert.notEqual(pipeline.context(env).recipe, pipeline.context({ STUDENT_GRADE: '5' }).recipe);
  assert.throws(() => pipeline.context({ STUDENT_GRADE: '2', STUDENT_CLASS: '5c' }));
  assert.throws(() => pipeline.context({}));
});

test('chunks cover all UTF-8 text without truncating or splitting characters', () => {
  const text = 'Żółć 😀'.repeat(4000); const chunks = pipeline.splitBytes(text);
  assert.equal(chunks.join(''), text); assert.ok(chunks.every(value => Buffer.byteLength(value) <= 6000));
});

test('every source chunk reaches extraction and verification receives the complete original', async t => {
  const db = fixture(t); const item = { ...source, content: 'Ogłoszenie dla wszystkich rodziców.\n' + 'Dalsza treść żółć 😀. '.repeat(1300) };
  let extracted = ''; let wholeSource; let audienceId;
  const client = { run: async task => {
    let result;
    if (task.stage === 'extract') {
      extracted += task.input.cytaty.map(quote => quote.tekst).join('');
      audienceId ||= task.input.cytaty.find(quote => quote.tekst.includes('wszystkich rodziców'))?.id;
      result = { quote_ids: task.input.cytaty.map(quote => quote.id) };
    } else if (task.stage === 'filter') result = { decision: 'include', audience_scope: 'all', audience_quote_ids: [audienceId], evidence_quote_ids: [audienceId], reason_pl: 'Cała szkoła' };
    else if (task.stage === 'summarize') result = { title_pl: 'Szkoła', summary_pl: 'Ogłoszenie dla wszystkich rodziców.', evidence_quote_ids: [audienceId] };
    else if (task.stage === 'translate') result = { title_ru: 'Школа', summary_ru: 'Объявление для всех родителей.' };
    else { wholeSource = task.input.tekst_zrodlowy; result = { decision_supported: true, draft_supported: true, summary_supported: true, issues_pl: [] }; }
    llm.validateSchema(task.schema, result); task.validate?.(result); return result;
  } };
  const result = await pipeline.analyze(db, item, { client, ctx: pipeline.context(env), runId: 'long-source' });
  assert.equal(result.status, 'ready');
  assert.equal(extracted, item.title + '\n' + item.content);
  assert.equal(wholeSource, extracted);
});

test('Polish shortening and Russian translation have separate schemas and evidence stays controlled by code', async t => {
  const db = fixture(t);
  const item = { ...source, content: source.content + '\nDodatkowy akapit źródła, którego nie ma w skrócie.' };
  const stages = [];
  let draft;
  const client = model({ item: { ...item, content: source.content + '\n' }, onStage: task => {
    stages.push(task.stage);
    if (task.stage === 'summarize') {
      assert.deepEqual(Object.keys(task.schema.properties).sort(), ['evidence_quote_ids','summary_pl','title_pl']);
      assert.ok(task.input.cytaty.some(quote => quote.tekst.includes('Dodatkowy akapit')));
    }
    if (task.stage === 'translate') {
      assert.deepEqual(Object.keys(task.schema.properties).sort(), ['summary_ru','title_ru']);
      assert.equal(task.schema.additionalProperties, false);
      assert.deepEqual(task.input, { title_pl: 'Szkoła nieczynna', summary_pl: 'Szkoła nieczynna. Dotyczy wszystkich rodziców.' });
      assert.ok(!JSON.stringify(task.input).includes('Dodatkowy akapit'));
      assert.throws(() => llm.validateSchema(task.schema, { title_ru: 'Школа', summary_ru: 'Закрыта.', evidence_quote_ids: ['invented-id'] }));
    }
    if (task.stage === 'verify') {
      draft = task.input.skrot_pl;
      assert.equal(task.input.tekst_zrodlowy, item.title + '\n' + item.content);
      assert.deepEqual(Object.keys(task.input.summary).sort(), ['summary_ru','title_ru']);
    }
  } });
  const result = await pipeline.analyze(db, item, { client, ctx: pipeline.context(env), runId: 'separate-stages' });
  assert.equal(result.status, 'ready');
  assert.deepEqual(stages, ['extract','filter','summarize','translate','verify']);
  assert.deepEqual(result.summary.draft_pl, draft);
  assert.deepEqual(result.summary.evidence_quote_ids, draft.evidence_quote_ids);
  assert.deepEqual(result.summary.evidence_quotes, [source.content + '\n']);
});

test('excluded or uncertain announcements never reach shortening or translation', async t => {
  for (const decision of ['exclude', 'review']) {
    const db = fixture(t); const stages = [];
    const item = decision === 'exclude' ? { ...source, content: 'Zajęcia klas 6A są odwołane.' } : source;
    const result = await pipeline.analyze(db, item, { client: model({ decision, item, onStage: task => stages.push(task.stage) }),
      ctx: pipeline.context(env), runId: 'no-translation-' + decision });
    assert.equal(result.status, decision === 'exclude' ? 'excluded' : 'review');
    assert.equal(result.summary, null);
    assert.ok(!stages.includes('summarize'));
    assert.ok(!stages.includes('translate'));
  }
});

test('invalid Polish drafts or Russian translations fail closed before verification and delivery', async t => {
  for (const stage of ['summarize', 'translate']) {
    const db = fixture(t); insert(db); const base = model(); let verified = false;
    const client = { run: async task => {
      if (task.stage === 'verify') verified = true;
      if (task.stage !== stage) return base.run(task);
      const result = stage === 'summarize' ? { title_pl: 'Школа', summary_pl: 'Школа закрыта.', evidence_quote_ids: ['q2'] } :
        { title_ru: 'Szkoła', summary_ru: 'Szkoła nieczynna.' };
      llm.validateSchema(task.schema, result); task.validate?.(result); return result;
    } };
    const result = await pipeline.prepare(db, { env, client });
    assert.equal(result.failures, 1);
    assert.equal(verified, false);
    assert.equal(result.digest, null);
    assert.equal(db.prepare('SELECT status FROM announcement_jobs').get().status, 'error');
    assert.equal(db.prepare('SELECT content FROM announcements').get().content, source.content);
  }
});

test('stages preserve original source, aggregate all included announcements, and acknowledge only digest members', async t => {
  const db = fixture(t); insert(db); insert(db, { ...source, id: 'b' });
  const stages = [];
  const result = await pipeline.prepare(db, { env, client: model({ onStage: task => stages.push(task.stage) }) });
  assert.deepEqual(stages, ['extract','filter','summarize','translate','verify','extract','filter','summarize','translate','verify']);
  assert.ok(result.digest); assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n, 1);
  const notification = db.prepare('SELECT * FROM telegram_notifications').get();
  assert.equal(notification.kind, 'announcement_digest'); assert.ok(notification.text.includes('1. Школа закрыта'));
  assert.ok(notification.text.includes('2. Школа закрыта')); assert.ok(notification.text.includes(source.date));
  assert.equal(db.prepare("SELECT content FROM announcements WHERE id='a'").get().content, source.content);
  const saved = JSON.parse(db.prepare("SELECT summary_json FROM announcement_jobs WHERE source_id='a'").get().summary_json);
  assert.equal(saved.draft_pl.summary_pl, 'Szkoła nieczynna. Dotyczy wszystkich rodziców.');
  assert.deepEqual(saved.evidence_quote_ids, saved.draft_pl.evidence_quote_ids);
  insert(db, { ...source, id: 'later' });
  // Do not process the later source while confirming the already immutable digest.
  await telegram.deliver(db, { config, env: { ANNOUNCEMENT_MODE: 'llm' }, sleep: async () => {}, request: async () => ({ message_id: 1 }) }).catch(() => {});
  assert.equal(db.prepare("SELECT delivered FROM announcements WHERE id='a'").get().delivered, 1);
  assert.equal(db.prepare("SELECT delivered FROM announcements WHERE id='b'").get().delivered, 1);
  assert.equal(db.prepare("SELECT delivered FROM announcements WHERE id='later'").get().delivered, 0);
});

test('excluded sources are retained with evidence and produce no empty digest', async t => {
  const db = fixture(t); const item = { ...source, content: 'Zajęcia klas 6A są odwołane.' }; insert(db, item);
  const result = await pipeline.prepare(db, { env, client: model({ decision: 'exclude', item }) });
  assert.equal(result.digest, null);
  assert.equal(db.prepare('SELECT status FROM announcement_jobs').get().status, 'excluded');
  assert.equal(db.prepare('SELECT count(*) n FROM announcements').get().n, 1);
});

test('uncertain or unsupported outputs are held for review, never sent or silently dropped', async t => {
  for (const options of [{ decision: 'review' }, { verify: false }]) {
    const db = fixture(t); insert(db);
    const result = await pipeline.prepare(db, { env, client: model(options) });
    assert.equal(result.review, 1); assert.equal(result.digest, null);
    assert.equal(db.prepare('SELECT delivered FROM announcements').get().delivered, 0);
  }
});

test('invented quotations fail closed and retain the original in a retryable job', async t => {
  const db = fixture(t); insert(db);
  const result = await pipeline.prepare(db, { env, client: model({ invented: true }) });
  assert.equal(result.failures, 1);
  assert.equal(db.prepare('SELECT status FROM announcement_jobs').get().status, 'error');
  assert.equal(db.prepare('SELECT count(*) n FROM telegram_notifications').get().n, 0);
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

test('fully unsent legacy announcements migrate; partially sent originals wait for review', async t => {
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

test('exclusion guard rejects assumed audiences, mere mentions, and target grades inside ranges', () => {
  const decision = quote => ({ audience_scope: 'other_only', audience_quotes: [quote] });
  const profile = { rocznik: 2, oddzial: null };
  assert.equal(pipeline.exclusionHasScope(decision('Pływanie synchroniczne jest odwołane.'), profile), false);
  assert.equal(pipeline.exclusionHasScope(decision('Uczniowi z klasy 7C zaginął plecak.'), profile), false);
  assert.equal(pipeline.exclusionHasScope(decision('Na prośbę rodzica: uczniowi z klasy 7C zaginął plecak. Znalazcę prosimy o kontakt.'), profile), false);
  assert.equal(pipeline.exclusionHasScope(decision('Zajęcia dla klas 1–3 są odwołane.'), profile), false);
  assert.equal(pipeline.exclusionHasScope(decision('Zajęcia dla klas 6A i 6C są odwołane.'), profile), true);
  assert.equal(pipeline.exclusionHasScope(decision('Ogłoszenie wyłącznie dla rodziców uczniów klasy 3. Zajęcia dodatkowe tej klasy 18 grudnia są odwołane.'), profile), true);
  assert.equal(pipeline.exclusionHasScope(decision('Ogłoszenie dla klasy 2b.'), profile), false);
  assert.equal(pipeline.exclusionHasScope(decision('Ogłoszenie dla klasy 2b.'), { rocznik: 2, oddzial: '2a' }), true);
});

test('a model cannot exclude an activity by inventing its recipient class', async t => {
  const db = fixture(t); const item = { ...source, content: 'Pływanie synchroniczne jest odwołane.' }; insert(db,item);
  const result = await pipeline.prepare(db, { env, client: model({ decision: 'exclude', item }) });
  assert.equal(result.review, 1); assert.equal(result.digest, null);
});

test('a model cannot include an activity by inventing a schoolwide audience', async t => {
  const db = fixture(t); const item = { ...source, content: 'Pływanie synchroniczne jest odwołane.' }; insert(db,item);
  const result = await pipeline.prepare(db, { env, client: model({ item }) });
  assert.equal(result.review, 1); assert.equal(result.digest, null);
});

test('included audiences require source scope, and grade-restricted notices are not schoolwide', () => {
  const profile = { rocznik: 2, oddzial: null };
  assert.equal(pipeline.inclusionHasScope({ audience_scope: 'all', audience_quotes: ['Odwołanie zajęć'] }, profile), false);
  assert.equal(pipeline.inclusionHasScope({ audience_scope: 'all', audience_quotes: ['Dla wszystkich rodziców uczniów klasy 7.'] }, profile), false);
  assert.equal(pipeline.inclusionHasScope({ audience_scope: 'all', audience_quotes: ['Ogłoszenie dla wszystkich rodziców.'] }, profile), true);
  const decision = { audience_scope: 'all', audience_quotes: ['Ogłoszenie dla rodziców uczniów klas 2.'] };
  assert.equal(pipeline.inclusionHasScope(decision, profile), true);
  assert.equal(decision.audience_scope, 'target');
});

test('explicit local mode overrides cloud verification, while auto can use a separate cloud verifier', t => {
  const db = fixture(t);
  const local = pipeline.createClients(db, { env: { SUMMARY_BACKEND: 'local', ANNOUNCEMENT_VERIFY_BACKEND: 'cloud' } });
  assert.equal(local.verifyClient, local.client);
  const hybrid = pipeline.createClients(db, { env: { SUMMARY_BACKEND: 'auto', ANNOUNCEMENT_VERIFY_BACKEND: 'cloud' } });
  assert.equal(hybrid.client.config.mode, 'auto'); assert.equal(hybrid.verifyClient.config.mode, 'cloud');
});

test('one Russian correction only sees the Polish draft; persistent errors are held without a retry loop', async t => {
  for (const correctedSupported of [true, false]) {
    const db = fixture(t); const base = model(); const stages = [];
    const verifier = { run: async task => {
      stages.push(task.stage);
      let result;
      if (task.stage === 'repair') {
        assert.deepEqual(Object.keys(task.input).sort(), ['poprzedni_przeklad','summary_pl','title_pl','uwagi_recenzenta']);
        assert.equal(task.input.summary_pl, 'Szkoła nieczynna. Dotyczy wszystkich rodziców.');
        result = { title_ru: 'Школа закрыта', summary_ru: 'Школа закрыта.' };
      } else result = { decision_supported: true, draft_supported: true,
        summary_supported: task.stage === 'verify_corrected' && correctedSupported,
        issues_pl: task.stage === 'verify_corrected' && correctedSupported ? [] : ['Niepotwierdzony obowiązek'] };
      llm.validateSchema(task.schema, result); task.validate?.(result); return result;
    } };
    const result = await pipeline.analyze(db, source, { client: base, verifyClient: verifier, ctx: pipeline.context(env), runId: 'repair-test' });
    assert.deepEqual(stages, ['verify', 'repair', 'verify_corrected']);
    assert.equal(result.status, correctedSupported ? 'ready' : 'review');
    assert.ok(result.decision.initial_verification);
  }
});

test('one Polish correction is translated separately and independently checked against the original', async t => {
  for (const correctedSupported of [true, false]) {
    const db = fixture(t); const stages = []; let correctedDraft;
    const verifier = { run: async task => {
      stages.push(task.stage); let result;
      if (task.stage === 'repair_summary') {
        assert.equal(task.input.tekst_zrodlowy, source.title + '\n' + source.content);
        assert.equal(task.input.skrot_pl.title_pl, 'Szkoła nieczynna');
        result = { title_pl: 'Zamknięcie szkoły', summary_pl: 'Szkoła nieczynna.', evidence_quote_ids: ['q2'] };
        correctedDraft = result;
      } else if (task.stage === 'translate_corrected') {
        assert.deepEqual(task.input, { title_pl: 'Zamknięcie szkoły', summary_pl: 'Szkoła nieczynna.' });
        assert.deepEqual(Object.keys(task.schema.properties).sort(), ['summary_ru','title_ru']);
        result = { title_ru: 'Школа закрыта', summary_ru: 'Школа закрыта.' };
      } else {
        if (task.stage === 'verify_corrected') {
          assert.deepEqual(task.input.skrot_pl, correctedDraft);
          assert.equal(task.input.tekst_zrodlowy, source.title + '\n' + source.content);
          assert.equal(Object.hasOwn(task.input.decyzja, 'initial_draft_pl'), false);
          assert.equal(Object.hasOwn(task.input.decyzja, 'initial_verification'), false);
        }
        result = { decision_supported: true,
          draft_supported: task.stage === 'verify_corrected' && correctedSupported,
          summary_supported: task.stage === 'verify_corrected' && correctedSupported,
          issues_pl: task.stage === 'verify_corrected' && correctedSupported ? [] : ['Błąd skrótu'] };
      }
      llm.validateSchema(task.schema, result); task.validate?.(result); return result;
    } };
    const result = await pipeline.analyze(db, source, { client: model(), verifyClient: verifier,
      ctx: pipeline.context(env), runId: 'draft-repair-test' });
    assert.deepEqual(stages, ['verify','repair_summary','translate_corrected','verify_corrected']);
    assert.equal(result.status, correctedSupported ? 'ready' : 'review');
    assert.deepEqual(result.summary.draft_pl, correctedDraft);
    assert.deepEqual(result.summary.evidence_quote_ids, correctedDraft.evidence_quote_ids);
    assert.equal(result.decision.initial_draft_pl.title_pl, 'Szkoła nieczynna');
    assert.ok(result.decision.initial_verification);
  }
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

test('recipient grammar recognizes activity titles, class subjects and complete Arabic/Roman ranges', () => {
  const profile = { rocznik: 2, oddzial: null };
  for (const text of ['Wyjście klasowe 5B', 'klasa 4a wychodzi do kina', 'Wycieczka klasy 6C',
    'Ogłoszenie dla klas V–VIII', 'Zajęcia klas 5 i 6 są odwołane.']) {
    assert.equal(pipeline.scopeFor(text, profile).scope, 'other_only', text);
  }
  for (const text of ['Zajęcia dla klas 1–3', 'Dla rodziców uczniów klas I–III', 'Klasa 2b wychodzi do kina',
    'Ogłoszenie dla klas 1, 2 i 3']) {
    assert.equal(pipeline.scopeFor(text, profile).scope, 'target', text);
  }
  assert.equal(pipeline.scopeFor('Dla klasy 2b', { rocznik: 2, oddzial: '2a' }).scope, 'other_only');
  assert.equal(pipeline.scopeFor('Dla klasy 2b', profile).scope, 'target');
});

test('winner/owner classes and incomplete recipient ranges never establish other-only scope', () => {
  const profile = { rocznik: 2, oddzial: null };
  for (const text of ['Wyniki: zwycięzca z klasy 6A otrzymał medal.', 'Laureaci konkursu: Jan, klasa 5B.',
    'Uczennica klasy IIa zgubiła worek.', 'Zajęcia tej klasy 18 grudnia są odwołane.',
    'Dla klas 8–5', 'Dla klas 2a–2c', 'Pływanie synchroniczne jest odwołane.']) {
    assert.equal(pipeline.scopeFor(text, profile).scope, 'unknown', text);
  }
  assert.equal(pipeline.scopeFor('Dla klas V–VIII. Komunikat dla wszystkich rodziców.', profile).scope, 'all');
});

test('extraction omissions cannot hide target audiences from filtering or guards', async t => {
  const db = fixture(t);
  const item = { ...source, content: 'Ogłoszenie dla klas 1–3.\nPraktyczne informacje.' };
  let filteredAll = false;
  const client = { run: async task => {
    let result;
    if (task.stage === 'extract') result = { quote_ids: [task.input.cytaty.at(-1).id] };
    else if (task.stage === 'filter') {
      filteredAll = task.input.cytaty.some(q => q.tekst.includes('1–3'));
      assert.equal(task.input.zakres_rozpoznany_kodem.audience_scope, 'target');
      result = { decision: 'exclude', audience_scope: 'other_only', audience_quote_ids: ['q3'], evidence_quote_ids: ['q3'], reason_pl: 'Błędna interpretacja' };
    } else throw new Error('Unsupported decision must stop before summarizing');
    llm.validateSchema(task.schema, result); task.validate?.(result); return result;
  } };
  const result = await pipeline.analyze(db, item, { client, ctx: pipeline.context(env), runId: 'extraction-omission' });
  assert.equal(filteredAll, true);
  assert.equal(result.status, 'review');
});

test('ambiguous audience gets at most one independent decision, then full verification', async t => {
  const db = fixture(t); const stages = [];
  const base = model();
  const client = { run: async task => {
    if (task.stage !== 'filter') return base.run(task);
    const result = { decision: 'include', audience_scope: 'unknown', audience_quote_ids: [], evidence_quote_ids: [], reason_pl: 'Niepewne' };
    llm.validateSchema(task.schema, result); task.validate?.(result); return result;
  } };
  const audienceClient = { run: async task => {
    stages.push(task.stage);
    assert.equal(Object.hasOwn(task.input, 'poprzednia_decyzja'), false);
    const result = { decision: 'include', audience_scope: 'all', audience_quote_ids: ['q2'], evidence_quote_ids: ['q2'], reason_pl: 'Cała szkoła' };
    llm.validateSchema(task.schema, result); task.validate?.(result); return result;
  } };
  const result = await pipeline.analyze(db, source, { client, audienceClient, ctx: pipeline.context(env), runId: 'independent' });
  assert.equal(result.status, 'ready');
  assert.deepEqual(stages, ['filter_independent']);
  assert.ok(result.decision.initial_filter);
});

test('independent model cannot invent an audience or turn unknown activity into a silent exclusion', async t => {
  const db = fixture(t); let independentCalls = 0;
  const item = { ...source, content: 'Pływanie synchroniczne jest odwołane.' };
  const audienceClient = { run: async task => {
    independentCalls++;
    const result = { decision: 'exclude', audience_scope: 'other_only', audience_quote_ids: ['q2'], evidence_quote_ids: ['q2'], reason_pl: 'Domysł modelu' };
    llm.validateSchema(task.schema, result); task.validate?.(result); return result;
  } };
  const verifyClient = { run: async task => ({ decision_supported: false, draft_supported: true, summary_supported: true, issues_pl: ['Nieznany zakres zajęć'] }) };
  const result = await pipeline.analyze(db, item, { client: model({ item }), audienceClient, verifyClient, ctx: pipeline.context(env), runId: 'no-invented-scope' });
  assert.equal(result.status, 'review');
  assert.equal(independentCalls, 1);
  assert.equal(result.summary, null);
});


test('semantic cloud fallback may include a non-grammatical audience only after separate source verification', async t => {
  for (const verified of [true, false]) {
    const db = fixture(t); const stages = [];
    const item = { ...source, content: 'Uwaga społeczności szkolnej: jutro biblioteka będzie zamknięta.' };
    const base = model({ item });
    const audienceClient = { run: async task => {
      stages.push(task.stage);
      const result = { decision: 'include', audience_scope: 'all', audience_quote_ids: ['q2'], evidence_quote_ids: ['q2'], reason_pl: 'Społeczność szkolna' };
      llm.validateSchema(task.schema, result); task.validate?.(result); return result;
    } };
    const verifyClient = { run: async task => {
      stages.push(task.stage);
      assert.equal(task.input.tekst_zrodlowy, item.title + '\n' + item.content);
      assert.equal(task.input.decyzja.semantic_scope, true);
      return { decision_supported: verified, draft_supported: true, summary_supported: true, issues_pl: verified ? [] : ['Brak zakresu'] };
    } };
    const result = await pipeline.analyze(db, item, { client: base, audienceClient, verifyClient, ctx: pipeline.context(env), runId: 'semantic-' + verified });
    assert.equal(result.status, verified ? 'ready' : 'review');
    assert.deepEqual(stages, ['filter_independent', 'verify']);
  }
});

test('independent semantic fallback cannot override explicit foreign class scope', async t => {
  const db = fixture(t); const item = { ...source, content: 'Wyjście klasowe 5B' };
  const audienceClient = { run: async task => {
    const result = { decision: 'include', audience_scope: 'target', audience_quote_ids: ['q2'], evidence_quote_ids: ['q2'], reason_pl: 'Błędna klasa' };
    llm.validateSchema(task.schema, result); task.validate?.(result); return result;
  } };
  const result = await pipeline.analyze(db, item, { client: model({ item }), audienceClient, ctx: pipeline.context(env), runId: 'contradict-explicit' });
  assert.equal(result.status, 'review');
  assert.equal(result.summary, null);
});

test('mixed unrelated class and unscoped cancelled activity is never excluded as a whole', async t => {
  const db = fixture(t);
  const item = { ...source, content: 'Zajęcia klas 6A są odwołane.\nPływanie synchroniczne jest odwołane.' };
  assert.equal(pipeline.scopeFor(item.content, { rocznik: 2, oddzial: null }).reason, 'mixed_actions');
  const exclude = model({ item: { ...item, content: 'Zajęcia klas 6A są odwołane.\n' }, decision: 'exclude' });
  const audienceClient = { run: task => exclude.run({ ...task, stage: 'filter' }) };
  const result = await pipeline.analyze(db, item, { client: exclude, audienceClient, ctx: pipeline.context(env), runId: 'mixed-actions' });
  assert.equal(result.status, 'review');
  assert.equal(result.summary, null);
});


test('generic headings and explicit outing continuation are not mistaken for mixed independent actions', () => {
  const profile = { rocznik: 2, oddzial: null };
  assert.equal(pipeline.scopeFor('Odwołane zajęcia\nZajęcia klas 5A i 6D są odwołane.', profile).scope, 'other_only');
  assert.equal(pipeline.scopeFor('Wyjście\nKlasa 4a wychodzi do kina. Wyjście o 9:00.', profile).scope, 'other_only');
  assert.equal(pipeline.scopeFor('Wyjście\nKlasa 4a wychodzi do kina. Pływanie jest odwołane.', profile).reason, 'mixed_actions');
});

test('deterministic date guard rejects replay-shifting relative words even when model verification approves', () => {
  const approved = { decision_supported: true, draft_supported: true, summary_supported: true, issues_pl: [] };
  const result = pipeline.guardedVerification('Dzisiaj znaleziono przedmiot.',
    { title_pl: 'Informacja', summary_pl: 'Dzisiaj znaleziono przedmiot.' },
    { title_ru: 'Информация', summary_ru: 'Сегодня нашли предмет.' }, approved);
  assert.equal(result.draft_supported, false); assert.equal(result.summary_supported, false);
  const anchored = pipeline.guardedVerification('Dzisiaj znaleziono przedmiot.',
    { title_pl: 'Informacja', summary_pl: 'W dniu publikacji ogłoszenia znaleziono przedmiot.' },
    { title_ru: 'Информация', summary_ru: 'В день публикации объявления нашли предмет.' }, approved);
  assert.deepEqual(anchored, approved);
  assert.equal(approved.issues_pl.length, 0);
});

test('deterministic guards retain uncertainty in causal explanations and Latin institutional initials', () => {
  const approved = { decision_supported: true, draft_supported: true, summary_supported: true, issues_pl: [] };
  const source = 'Takie opóźnienia najczęściej mogą wynikać z awarii; nie ustalono przyczyny tego zdarzenia.';
  const collapsed = pipeline.guardedVerification(source,
    { title_pl: 'Informacja ABC', summary_pl: 'Awaria spowodowała opóźnienie.' },
    { title_ru: 'Информация АБЦ', summary_ru: 'Авария вызвала задержку.' }, approved);
  assert.equal(collapsed.draft_supported, false); assert.equal(collapsed.summary_supported, false);
  assert.equal(collapsed.issues_pl.length, 3);
  const faithful = pipeline.guardedVerification(source,
    { title_pl: 'Informacja ABC', summary_pl: 'Według autora awaria może powodować podobne opóźnienia; nie ustalono przyczyny tego zdarzenia.' },
    { title_ru: 'Информация ABC', summary_ru: 'По словам автора, авария может вызывать подобные задержки; причина этого случая не установлена.' }, approved);
  assert.deepEqual(faithful, approved);
});

test('code-detected causal collapse enters the existing single repair cycle despite an approving model', async t => {
  const db = fixture(t); const stages = [];
  const item = { ...source, content: 'Komunikat dla wszystkich rodziców. Najczęściej takie opóźnienia mogą wynikać z awarii. Nie ustalono przyczyny tego zdarzenia.' };
  const base = model({ item });
  const client = { run: async task => {
    stages.push(task.stage); let result;
    if (task.stage === 'summarize') result = { title_pl: 'Opóźnienie', summary_pl: 'Awaria spowodowała opóźnienie.', evidence_quote_ids: ['q2'] };
    else if (task.stage === 'translate') result = { title_ru: 'Задержка', summary_ru: 'Авария вызвала задержку.' };
    else if (task.stage === 'repair_summary') {
      assert.ok(task.input.uwagi_recenzenta.some(issue => /przyczyny/.test(issue)));
      result = { title_pl: 'Informacja', summary_pl: 'Według autora awaria może powodować podobne opóźnienia; przyczyny tego zdarzenia nie ustalono.', evidence_quote_ids: ['q2'] };
    } else if (task.stage === 'translate_corrected') result = { title_ru: 'Информация', summary_ru: 'По словам автора, авария может вызывать подобные задержки; причина этого случая не установлена.' };
    else return base.run(task);
    llm.validateSchema(task.schema, result); task.validate?.(result); return result;
  } };
  const result = await pipeline.analyze(db, item, { client, ctx: pipeline.context(env), runId: 'causal-code-repair' });
  assert.equal(result.status, 'ready');
  assert.equal(result.decision.initial_verification.draft_supported, false);
  assert.ok(stages.includes('repair_summary')); assert.ok(stages.includes('verify_corrected'));
});


test('date guards also reject inflected relative adjectives in Polish and Russian', () => {
  const approved = { decision_supported: true, draft_supported: true, summary_supported: true, issues_pl: [] };
  for (const word of ['Dzisiejsze', 'jutrzejszego', 'wczorajszych', 'pojutrzejszym']) {
    assert.equal(pipeline.guardedVerification('Źródło', { title_pl: word, summary_pl: 'Informacja.' }, null, approved).draft_supported, false);
  }
  for (const word of ['сегодняшние', 'завтрашнего', 'вчерашних']) {
    assert.equal(pipeline.guardedVerification('Źródło', null, { title_ru: word, summary_ru: 'Информация.' }, approved).summary_supported, false);
  }
});

test('numeric facts require their own selected source evidence', () => {
  const approved = {decision_supported:true,draft_supported:true,summary_supported:true,issues_pl:[]};
  const draft = {title_pl:'Konkurs',summary_pl:'Etap odbędzie się 1-5.03.2027.'};
  const bad = pipeline.guardedVerification('Termin 1-5.03.2027.',draft,null,approved,['Uczniowie klasy 2.']);
  assert.equal(bad.draft_supported,false);
  assert.equal(pipeline.guardedVerification('Termin 1-5.03.2027.',draft,null,approved,['Termin 1-5.03.2027.']).draft_supported,true);
});

test('pending exact-date qualification survives both shortening and translation', () => {
  const approved = {decision_supported:true,draft_supported:true,summary_supported:true,issues_pl:[]};
  const source='Etap odbędzie się 1-5.03.2027 (dokładny termin zostanie podany po feriach).';
  const bad=pipeline.guardedVerification(source,{title_pl:'Konkurs',summary_pl:'Etap odbędzie się 1-5.03.2027.'},
    {title_ru:'Конкурс',summary_ru:'Этап состоится 1–5 марта 2027 года.'},approved,[source]);
  assert.equal(bad.draft_supported,false);assert.equal(bad.summary_supported,false);
  const good=pipeline.guardedVerification(source,{title_pl:'Konkurs',summary_pl:'Etap odbędzie się 1-5.03.2027; dokładny termin zostanie podany po feriach.'},
    {title_ru:'Конкурс',summary_ru:'Этап состоится 1–5 марта 2027 года; точную дату сообщат после каникул.'},approved,[source]);
  assert.deepEqual(good,approved);
});
