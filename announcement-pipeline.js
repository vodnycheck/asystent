'use strict';

const fs = require('node:fs');
const path = require('node:path');
const llm = require('./llm');
const originals = require('./originals');
const botSettings = require('./bot-settings');

const string = (maxLength = 2000) => ({ type: 'string', maxLength });
const strings = (maxItems = 30) => ({ type: 'array', items: string(), maxItems });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const schemas = {
  extract: object({ quote_ids: strings(64) }),
  filter: object({ decision: { type: 'string', enum: ['include', 'exclude', 'review'] },
    audience_scope: { type: 'string', enum: ['all', 'target', 'other_only', 'unknown'] },
    audience_quote_ids: strings(), reason_pl: string(), evidence_quote_ids: strings() }),
  summarize: object({ title_pl: string(300), summary_pl: string(1600), evidence_quote_ids: strings() }),
  translate: object({ title_ru: string(300), summary_ru: string(1600) }),
  verify: object({ decision_supported: { type: 'boolean' }, draft_supported: { type: 'boolean' },
    summary_supported: { type: 'boolean' }, issues_pl: strings() }),
};

function initialize(db) {
  llm.initialize(db);
  originals.initialize(db);
  botSettings.initialize(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS announcement_jobs (
      source_id TEXT PRIMARY KEY, source_json TEXT NOT NULL, source_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', recipe_hash TEXT,
      decision_json TEXT, summary_json TEXT, error TEXT, digest_id TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS announcement_digest_sources (
      digest_id TEXT NOT NULL, source_id TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS announcement_recipes (
      id TEXT PRIMARY KEY, profile_json TEXT NOT NULL, policy_json TEXT NOT NULL,
      prompts_json TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now'))
    );
  `);
}

function mode(env = process.env) {
  const value = env.ANNOUNCEMENT_MODE || 'raw';
  if (!['raw', 'llm', 'paused'].includes(value)) throw new Error('ANNOUNCEMENT_MODE must be raw, llm or paused');
  return value;
}

function context(env = process.env) {
  const grade = Number(env.STUDENT_GRADE);
  if (!Number.isInteger(grade) || grade < 1 || grade > 12) throw new Error('Set STUDENT_GRADE to the current school year');
  const schoolClass = (env.STUDENT_CLASS || '').trim().toLowerCase();
  if (schoolClass && (!/^\d{1,2}[a-z]$/.test(schoolClass) || schoolClass.slice(0, -1) !== String(grade))) {
    throw new Error('STUDENT_CLASS must match STUDENT_GRADE, or be empty');
  }
  const policyFile = path.resolve(__dirname, env.ANNOUNCEMENT_POLICY_FILE || 'config/announcement-policy.pl.json');
  const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
  const prompts = Object.fromEntries(['extract', 'filter', 'summarize', 'translate', 'verify', 'repair', 'repair-summary'].map(stage =>
    [stage, fs.readFileSync(path.join(__dirname, 'prompts', `${stage}.pl.txt`), 'utf8').trim()]));
  const profile = { rocznik: grade, oddzial: schoolClass || null };
  return { profile, policy, prompts, recipe: llm.hash(['announcement-pipeline-v3', profile, policy, prompts]) };
}

function queue(db, item) {
  return db.prepare('INSERT OR IGNORE INTO announcement_jobs (source_id,source_json,source_hash) VALUES (?,?,?)')
    .run(item.id, JSON.stringify(item), llm.hash(item)).changes;
}

function splitBytes(text, limit = 6000) {
  const chunks = [];
  let chunk = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (chunk && bytes + size > limit) { chunks.push(chunk); chunk = ''; bytes = 0; }
    chunk += char; bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function quoteSchema(base, quotes) {
  const properties = { ...base.properties };
  for (const key of ['quote_ids', 'audience_quote_ids', 'evidence_quote_ids']) {
    if (properties[key]) properties[key] = { ...properties[key], items: { type: 'string', enum: quotes.map(quote => quote.id) } };
  }
  return object(properties);
}

function resolveQuotes(ids, quotes, requireOne = false) {
  if (requireOne && !ids.length) throw new llm.LLMError('Decision or summary has no source evidence');
  const byId = new Map(quotes.map(quote => [quote.id, quote.tekst]));
  if (ids.some(id => !byId.has(id))) throw new llm.LLMError('Model cited an unknown source fragment');
  return ids.map(id => byId.get(id));
}

function audienceClasses(quotes) {
  // Deliberately conservative. Unrecognised wording/roman numerals need review,
  // rather than allowing a model to invent an unrelated class from context.
  const references = [...quotes.matchAll(/\bklas(?:a|y|ie|ę|ach|om)?\s+(\d{1,2}[a-z]?(?:(?:\s*[-–,/]\s*|\s+(?:i|oraz)\s+)\d{1,2}[a-z]?)*)(?!\d)/giu)]
    .filter(match => !/\b(?:tej|danej|naszej|swojej)\s+$/iu.test(quotes.slice(0, match.index)) &&
      !/^\s+(?:stycz|lut|mar|kwiet|maj|czerw|lip|sierp|wrze|paź|listop|grud)/iu.test(quotes.slice(match.index + match[0].length)));
  const explicitScope = /(?:\bdla\s+(?:(?:rodziców|opiekunów)\s+)?(?:uczniów\s+)?klas|\b(?:wyłącznie|tylko)\s+[^.\n]{0,80}klas|\bzaję\S*[^.\n]{0,80}\bklas|\bwyniki[^.\n]{0,80}\bklas|\buczniowie\s+klas|\brodzice\s+(?:uczniów\s+)?klas)/iu.test(quotes);
  const classes = references.flatMap(match => [...match[1].matchAll(/\d{1,2}[a-z]?/gi)].map(item => item[0].toLowerCase()));
  for (const reference of references) {
    for (const range of reference[1].matchAll(/(\d{1,2})\s*[-–]\s*(\d{1,2})/g)) {
      const start = Number(range[1]); const end = Number(range[2]);
      if (start > end || start < 1 || end > 12) return [];
      for (let grade = start; grade <= end; grade++) classes.push(String(grade));
    }
  }
  if (!explicitScope || !classes.length || classes.some(value => Number(value.match(/^\d+/)[0]) > 12)) return [];
  return classes;
}

function exclusionHasScope(decision, profile) {
  if (decision.audience_scope !== 'other_only') return false;
  const classes = audienceClasses(decision.audience_quotes.join('\n'));
  if (!classes.length) return false;
  return classes.every(value => {
    const grade = Number(value.match(/^\d+/)[0]);
    if (grade < 1 || grade > 12) return false;
    if (grade !== profile.rocznik) return true;
    return profile.oddzial && /[a-z]$/.test(value) && value !== profile.oddzial;
  });
}

function inclusionHasScope(decision, profile) {
  const quotes = decision.audience_quotes.join('\n');
  if (decision.audience_scope === 'all' &&
      /(?:\b(?:wszyscy|wszystkich|wszystkim)\s+(?:rodzice|rodziców|rodzicom|uczniowie|uczniów|uczniom)(?!\s+(?:uczniów\s+)?klas)|\b(?:całej|całą|cała|całego)\s+(?:szkoł\S*|społecznoś\S*)|\bogólnoszkol\S*|\bszkoła\s+(?:jest|będzie|pozostaje)\s+(?:zamknięta|nieczynna))/iu.test(quotes)) return true;
  if (!['all', 'target'].includes(decision.audience_scope)) return false;
  const classes = audienceClasses(quotes);
  const applies = classes.some(value => Number(value.match(/^\d+/)[0]) === profile.rocznik &&
    (!profile.oddzial || !/[a-z]$/.test(value) || value === profile.oddzial));
  if (applies && decision.audience_scope === 'all') decision.audience_scope = 'target';
  return applies;
}

function createClients(db, { env = process.env, log = () => {} } = {}) {
  const client = llm.createClient(db, { env, log });
  const verification = env.ANNOUNCEMENT_VERIFY_BACKEND || 'same';
  if (!['same', 'cloud'].includes(verification)) throw new Error('ANNOUNCEMENT_VERIFY_BACKEND must be same or cloud');
  const verifyClient = verification === 'cloud' && client.config.mode !== 'local' ?
    llm.createClient(db, { env: { ...env, SUMMARY_BACKEND: 'cloud' }, log }) : client;
  return { client, verifyClient };
}

async function analyze(db, item, { client, verifyClient = client, runId, ctx = context() }) {
  db.prepare('INSERT OR IGNORE INTO announcement_recipes(id,profile_json,policy_json,prompts_json) VALUES (?,?,?,?)')
    .run(ctx.recipe, JSON.stringify(ctx.profile), JSON.stringify(ctx.policy), JSON.stringify(ctx.prompts));
  const source = [item.title || '', item.audience || '', item.content || item.summary || ''].filter(Boolean).join('\n');
  const chunks = splitBytes(source);
  const evidence = [];
  let number = 0;
  for (let index = 0; index < chunks.length; index++) {
    const quotes = chunks[index].split(/(?<=\n)/u).filter(text => text.trim()).map(text => ({ id: `q${++number}`, tekst: text }));
    if (!quotes.length) continue;
    const extracted = await client.run({ runId, stage: 'extract', system: ctx.prompts.extract,
      input: { cytaty: quotes, numer_fragmentu: index + 1, liczba_fragmentow: chunks.length }, schema: quoteSchema(schemas.extract, quotes),
      validate: result => resolveQuotes(result.quote_ids, quotes), outputTokens: 1200 });
    evidence.push(...quotes.filter(quote => extracted.quote_ids.includes(quote.id)));
  }
  if (!evidence.length) return { status: 'review', decision: { decision: 'review', reason_pl: 'Brak wyodrębnionych dowodów; wymagany przegląd oryginału.' }, summary: null };
  const common = { profil: ctx.profile, zasady: ctx.policy, tytul_zrodlowy: item.title, data_publikacji: item.date || null, cytaty: evidence };
  const filtered = await client.run({ runId, stage: 'filter', system: ctx.prompts.filter, input: common, schema: quoteSchema(schemas.filter, evidence),
    validate: result => {
      resolveQuotes(result.evidence_quote_ids, evidence, result.decision === 'exclude');
      resolveQuotes(result.audience_quote_ids, evidence);
    } });
  const decision = { ...filtered, audience_quotes: resolveQuotes(filtered.audience_quote_ids, evidence),
    evidence_quotes: resolveQuotes(filtered.evidence_quote_ids, evidence) };
  if (decision.audience_scope === 'unknown' ||
      (decision.decision === 'include' && !inclusionHasScope(decision, ctx.profile)) ||
      (decision.decision === 'exclude' && !exclusionHasScope(decision, ctx.profile))) {
    return { status: 'review', decision: { ...decision, decision: 'review',
      guard_reason_pl: 'Brak jednoznacznego potwierdzenia zakresu odbiorców; automatyczna decyzja zablokowana.' }, summary: null };
  }
  if (decision.decision === 'review') return { status: 'review', decision, summary: null };
  let draft = null;
  let summary = null;
  const validateDraft = result => {
    resolveQuotes(result.evidence_quote_ids, evidence, true);
    if (/[А-Яа-яЁё]/.test(result.title_pl + result.summary_pl)) throw new llm.LLMError('Polish summary must not be a Russian translation');
  };
  const validateTranslation = result => {
    if (!/[А-Яа-яЁё]/.test(result.title_ru) || !/[А-Яа-яЁё]/.test(result.summary_ru)) throw new llm.LLMError('Translation must be in Russian');
  };
  const translationInput = () => ({ title_pl: draft.title_pl, summary_pl: draft.summary_pl });
  const attachTranslation = translated => ({ ...translated, draft_pl: draft,
    evidence_quote_ids: draft.evidence_quote_ids, evidence_quotes: resolveQuotes(draft.evidence_quote_ids, evidence) });
  const translate = async (translator, stage) => attachTranslation(await translator.run({ runId, stage,
    system: ctx.prompts.translate, input: translationInput(), schema: schemas.translate, validate: validateTranslation }));
  if (decision.decision === 'include') {
    draft = await client.run({ runId, stage: 'summarize', system: ctx.prompts.summarize, input: common,
      schema: quoteSchema(schemas.summarize, evidence), validate: validateDraft });
    summary = await translate(client, 'translate');
  }
  const filterDecision = { ...decision };
  const verifyInput = () => ({ ...common, tekst_zrodlowy: source, decyzja: filterDecision, skrot_pl: draft,
    summary: summary ? { title_ru: summary.title_ru, summary_ru: summary.summary_ru } : null });
  let verification = await verifyClient.run({ runId, stage: 'verify', system: ctx.prompts.verify,
    input: verifyInput(), schema: schemas.verify });
  if (verification.decision_supported && (!verification.draft_supported || !verification.summary_supported) && summary) {
    const initial = verification;
    if (!verification.draft_supported) {
      decision.initial_draft_pl = draft;
      draft = await verifyClient.run({ runId, stage: 'repair_summary', system: ctx.prompts['repair-summary'],
        input: { ...common, tekst_zrodlowy: source, skrot_pl: draft, uwagi_recenzenta: initial.issues_pl },
        schema: quoteSchema(schemas.summarize, evidence), validate: validateDraft });
      summary = await translate(verifyClient, 'translate_corrected');
    } else {
      const repaired = await verifyClient.run({ runId, stage: 'repair', system: ctx.prompts.repair,
        input: { ...translationInput(), poprzedni_przeklad: { title_ru: summary.title_ru, summary_ru: summary.summary_ru },
          uwagi_recenzenta: initial.issues_pl }, schema: schemas.translate, validate: validateTranslation });
      summary = attachTranslation(repaired);
    }
    verification = await verifyClient.run({ runId, stage: 'verify_corrected', system: ctx.prompts.verify,
      input: verifyInput(), schema: schemas.verify });
    decision.initial_verification = initial;
  }
  if (!verification.decision_supported || !verification.draft_supported || !verification.summary_supported || verification.issues_pl.length) {
    return { status: 'review', decision: { ...decision, verification }, summary };
  }
  return { status: decision.decision === 'exclude' ? 'excluded' : 'ready', decision: { ...decision, verification }, summary };
}

function digestText(items) {
  return ['📰 Новости школы', ...items.map((item, index) => {
    const source = JSON.parse(item.source_json);
    const summary = JSON.parse(item.summary_json);
    return `${index + 1}. ${summary.title_ru}\nДата: ${source.date || '—'} · Автор: ${source.author || '—'}\n${summary.summary_ru}${source.link ? `\n${source.link}` : ''}`;
  })].join('\n\n');
}

function queueDigest(db) {
  return db.transaction(() => {
    const items = db.prepare("SELECT * FROM announcement_jobs WHERE status='ready' AND digest_id IS NULL ORDER BY rowid").all();
    if (!items.length) return null;
    const id = `digest:${llm.hash(items.map(item => [item.source_id, item.recipe_hash, item.summary_json]))}`;
    db.prepare('INSERT OR IGNORE INTO telegram_notifications (id,kind,source_id,fingerprint,text) VALUES (?,?,?,?,?)')
      .run(id, 'announcement_digest', id, '', digestText(items));
    for (const item of items) {
      db.prepare('INSERT INTO announcement_digest_sources (digest_id,source_id) VALUES (?,?)').run(id, item.source_id);
      db.prepare("UPDATE announcement_jobs SET status='queued',digest_id=?,updated_at=datetime('now') WHERE source_id=?").run(id, item.source_id);
    }
    originals.bindForSources(db, id, items.map(item => item.source_id));
    return id;
  })();
}

async function prepare(db, { env = process.env, client, log = () => {}, backendOverride } = {}) {
  initialize(db);
  env = botSettings.effectiveEnv(db, env);
  if (backendOverride !== undefined) {
    if (!['auto','local','cloud'].includes(backendOverride)) throw new Error('Invalid explicit backend');
    env.SUMMARY_BACKEND = backendOverride;
  }
  if (mode(env) !== 'llm') return { failures: 0, review: 0 };
  const ctx = context(env);
  // Convert legacy, wholly unsent announcements. Never rewrite a partial send.
  const legacy = db.prepare("SELECT * FROM telegram_notifications WHERE kind='announcement' AND delivered_at IS NULL").all();
  db.transaction(() => {
    for (const notification of legacy) {
      if (db.prepare('SELECT 1 FROM telegram_parts WHERE notification_id=?').get(notification.id)) continue;
      const source = db.prepare('SELECT * FROM announcements WHERE id=?').get(notification.source_id);
      if (!source) throw new Error('Legacy announcement source is missing');
      queue(db, source);
      db.prepare('DELETE FROM telegram_notifications WHERE id=?').run(notification.id);
    }
  })();
  const items = db.prepare("SELECT * FROM announcement_jobs WHERE status IN ('pending','processing','error') ORDER BY rowid").all();
  const runId = llm.hash([ctx.recipe, items.map(item => [item.source_id, item.source_hash])]);
  const clients = client ? { client, verifyClient: client } : createClients(db, { env, log });
  let failures = 0;
  for (const item of items) {
    db.prepare("UPDATE announcement_jobs SET status='processing',recipe_hash=?,error=NULL,updated_at=datetime('now') WHERE source_id=?").run(ctx.recipe, item.source_id);
    try {
      const result = await analyze(db, JSON.parse(item.source_json), { ...clients, runId, ctx });
      db.prepare("UPDATE announcement_jobs SET status=?,decision_json=?,summary_json=?,updated_at=datetime('now') WHERE source_id=?")
        .run(result.status, JSON.stringify(result.decision), result.summary ? JSON.stringify(result.summary) : null, item.source_id);
      log(`Announcement ${item.source_id}: ${result.status}`);
    } catch (error) {
      failures++;
      const safe = error instanceof llm.LLMError ? error.message : 'Announcement processing failed; inspect configuration or model response';
      db.prepare("UPDATE announcement_jobs SET status='error',error=?,updated_at=datetime('now') WHERE source_id=?").run(safe, item.source_id);
      log(`Announcement ${item.source_id}: processing error`);
    }
  }
  const digest = queueDigest(db);
  const review = db.prepare("SELECT count(*) n FROM announcement_jobs WHERE status='review'").get().n;
  return { failures, review, digest };
}

function markDelivered(db, digestId) {
  db.prepare("UPDATE announcement_jobs SET status='sent',updated_at=datetime('now') WHERE digest_id=?").run(digestId);
  db.prepare('UPDATE announcements SET delivered=1 WHERE id IN (SELECT source_id FROM announcement_digest_sources WHERE digest_id=?)').run(digestId);
}

module.exports = { initialize, mode, context, queue, splitBytes, schemas, exclusionHasScope, inclusionHasScope, createClients, analyze, prepare, queueDigest, digestText, markDelivered };
