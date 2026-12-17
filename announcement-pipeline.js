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
  return { profile, policy, prompts, recipe: llm.hash(['announcement-pipeline-v6', profile, policy, prompts]) };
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

// Recognize recipient grammar rather than treating every class mentioned as an audience.
// This parser is a safety boundary, not a general language classifier. Unknown grammar
// still needs review. Keep it independent of model-selected extraction fragments.
function audienceEvidence(source) {
  const classList = String.raw`(?:\d{1,2}|VIII|VII|VI|IV|III|II|IX|XI|XII|V|I|X)[a-z]?(?:(?:\s*[-–—,/]\s*|\s+(?:i|oraz)\s+)(?:\d{1,2}|VIII|VII|VI|IV|III|II|IX|XI|XII|V|I|X)[a-z]?)*`;
  const classWord = String.raw`klas(?:a|y|ie|ę|ach|om)?`;
  const references = [];
  const roman = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10, xi: 11, xii: 12 };
  const parse = text => {
    const tokens = [...text.replace(/\s+(?:i|oraz)\s+/gi, ',').matchAll(/\d{1,2}[a-z]?|[ivx]+[a-h]?/gi)].map(match => {
      const token = match[0].toLowerCase();
      if (/^\d/.test(token)) return token;
      if (roman[token]) return String(roman[token]);
      return roman[token.slice(0, -1)] ? `${roman[token.slice(0, -1)]}${token.slice(-1)}` : '';
    });
    if (!tokens.length || tokens.some(value => !value || Number(value.match(/^\d+/)[0]) > 12)) return [];
    if (/[-–—]/.test(text)) {
      // A range of class letters is not a grade range: fail closed.
      if (tokens.length !== 2 || tokens.some(value => /[a-z]$/.test(value))) return [];
      const [start, end] = tokens.map(Number);
      if (start < 1 || start > end) return [];
      return Array.from({ length: end - start + 1 }, (_, index) => String(start + index));
    }
    return tokens;
  };
  const patterns = [
    // Recipient nouns: a lost item's owner or competition winner does not match.
    String.raw`\bdla\s+(?:(?:wszystkich\s+)?(?:rodziców|opiekunów)\s+)?(?:uczniów\s+)?${classWord}\s+(${classList})(?![\p{L}\d])`,
    String.raw`\b(?:uczniowie|rodzice|opiekunowie)\s+(?:uczniów\s+)?${classWord}\s+(${classList})(?![\p{L}\d])`,
    // Activity explicitly belonging to a class (also a short title such as Wyjście klasowe 5B).
    String.raw`\b(?:zajęcia|lekcje|wyjście|wycieczka|zebranie|spotkanie|sprawdzian)\s+(?:dotyczące\s+)?(?:${classWord}\s+|klasowe\s+)(${classList})(?![\p{L}\d])`,
    // A class as the subject of an activity, not merely a person from that class.
    String.raw`\bklasa\s+(${classList})(?![\p{L}\d])\s+(?:wychodzi|wyjeżdża|idzie|jedzie|uczestniczy|ma\s+(?:zajęcia|lekcje|wycieczkę|wyjście)|bierze\s+udział)\b`,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(new RegExp(pattern, 'giu'))) {
      if (/^\s+(?:stycz|lut|mar|kwiet|maj|czerw|lip|sierp|wrze|paź|listop|grud)/iu.test(source.slice(match.index + match[0].length))) continue;
      const classes = parse(match[1]);
      if (classes.length) references.push({ quote: match[0], classes });
    }
  }
  const allPattern = /(?:\b(?:wszyscy|wszystkich|wszystkim)\s+(?:rodzice|rodziców|rodzicom|uczniowie|uczniów|uczniom)(?!\s+(?:uczniów\s+)?klas)|\b(?:całej|całą|cała|całego)\s+(?:szkoł\S*|społecznoś\S*)|\bogólnoszkol\S*|\bszkoła\s+(?:jest\s+|będzie\s+|pozostaje\s+)?(?:zamknięta|nieczynna))/giu;
  const schoolwide = [...source.matchAll(allPattern)].map(match => match[0]);
  return { references, schoolwide };
}

function scopeFor(source, profile) {
  const evidence = audienceEvidence(source);
  if (evidence.schoolwide.length) return { scope: 'all', quotes: evidence.schoolwide };
  const classes = evidence.references.flatMap(reference => reference.classes);
  if (!classes.length) return { scope: 'unknown', quotes: [] };
  // Without a notice-wide recipient declaration, an independent practical
  // clause cannot inherit the class from a different cancelled activity.
  const noticeWide = /(?:^|\n)\s*(?:ogłoszenie|komunikat|informacja)\s+(?:(?:wyłącznie|tylko)\s+)?dla\s+(?:(?:rodziców|opiekunów)\s+)?(?:uczniów\s+)?klas/iu.test(source);
  const lines = source.split(/\n+/u).filter(text => text.trim());
  // An unscoped short title is not a second body action. A scoped title remains
  // evidence. Separate body activities must still be checked below.
  const body = lines.length > 1 && lines[0].length <= 120 && !/[.!?]\s*$/.test(lines[0]) &&
    !audienceEvidence(lines[0]).references.length ? lines.slice(1).join('\n') : source;
  const clauses = body.split(/(?:[.!?;]\s+|\n+)/u).filter(text => text.trim());
  const practical = /\b(?:zajęcia|pływanie|basen|trening|lekcje|wyjście|wycieczka|spotkanie|zebranie|opłat\S*|zapisy|odwoł\S*)\b/iu;
  const scopedOuting = clauses.some(clause => audienceEvidence(clause).references.length &&
    /\b(?:wychodzi|wyjście)\b/iu.test(clause));
  const unscopedActions = !noticeWide && clauses.some(clause => practical.test(clause) &&
    !audienceEvidence(clause).references.length && !/\b(?:tej|danej|naszej|swojej)\s+klas/iu.test(clause) &&
    !(scopedOuting && /\bwyjście\b/iu.test(clause) &&
      !/\b(?:pływanie|basen|trening|lekcje|zajęcia|spotkanie|zebranie|zapisy)\b/iu.test(clause)));
  if (unscopedActions) return { scope: 'unknown', quotes: evidence.references.map(reference => reference.quote), reason: 'mixed_actions' };
  const applies = classes.some(value => Number(value.match(/^\d+/)[0]) === profile.rocznik &&
    (!profile.oddzial || !/[a-z]$/.test(value) || value === profile.oddzial));
  return { scope: applies ? 'target' : 'other_only', quotes: evidence.references.map(reference => reference.quote) };
}

function exclusionHasScope(decision, profile, source = decision.audience_quotes.join('\n')) {
  return decision.audience_scope === 'other_only' && scopeFor(source, profile).scope === 'other_only';
}

function inclusionHasScope(decision, profile, source = decision.audience_quotes.join('\n')) {
  if (!['all', 'target'].includes(decision.audience_scope)) return false;
  const scope = scopeFor(source, profile).scope;
  if (!['all', 'target'].includes(scope)) return false;
  decision.audience_scope = scope;
  return true;
}

// Deterministic guards complement semantic verification. A model may incorrectly
// approve a faithful-looking but time-shifted or more certain paraphrase.
function guardedVerification(source, draft, summary, verification, evidenceQuotes) {
  const result = { ...verification, issues_pl: [...verification.issues_pl] };
  const flag = (field, issue) => { result[field] = false; if (!result.issues_pl.includes(issue)) result.issues_pl.push(issue); };
  const pl = draft ? `${draft.title_pl}\n${draft.summary_pl}` : '';
  const ru = summary ? `${summary.title_ru}\n${summary.summary_ru}` : '';
  const plRelative = /(?<!\p{L})(?:dziś|dzisiaj|jutro|wczoraj|pojutrze|dzisiejsz\p{L}*|jutrzejsz\p{L}*|wczorajsz\p{L}*|pojutrzejsz\p{L}*)(?!\p{L})/iu;
  const ruRelative = /(?<!\p{L})(?:сегодня(?:шн\p{L}*)?|завтра(?:шн\p{L}*)?|вчера(?:шн\p{L}*)?|послезавтра)(?!\p{L})/iu;
  if (draft && plRelative.test(pl)) flag('draft_supported', 'Data względna nie jest zakotwiczona w dniu publikacji ogłoszenia.');
  if (summary && ruRelative.test(ru)) flag('summary_supported', 'Rosyjska data względna przesuwa sens przy późniejszym odczycie; odnieś ją do dnia publikacji.');
  if (draft && Array.isArray(evidenceQuotes)) {
    const supportedNumbers = new Set((evidenceQuotes.join('\n').match(/\d+/g) || []).map(Number));
    if ((pl.match(/\d+/g) || []).some(number => !supportedNumbers.has(Number(number)))) {
      flag('draft_supported', 'Liczba lub data w skrócie nie ma potwierdzenia w wybranych cytatach. Wskaż cytat potwierdzający każdy termin i liczbę.');
    }
  }
  const pendingDate = /(?:dokładn|konkretn|szczegółow)\p{L}*\s+(?:termin|dat)\p{L}*[^.!?\n]{0,180}(?:podan|ogłoszon|ustalon)/iu.test(source);
  if (pendingDate && draft && !/(?:termin|dat)\p{L}*[^.!?\n]{0,100}(?:podan|ogłoszon|ustalon)|(?:szczegóły|informacje)[^.!?\n]{0,80}(?:później|po\s+feriach)/iu.test(pl)) {
    flag('draft_supported', 'Pominięto zastrzeżenie, że dokładny termin zostanie dopiero podany. Zachowaj je w skrócie.');
  }
  if (pendingDate && summary && !/(?:дат|срок|время|подробност)\p{L}*[^.!?\n]{0,100}(?:сообщ|объяв|уточн|позже|позднее|после\s+каникул)/iu.test(ru)) {
    flag('summary_supported', 'Przekład pomija informację, że dokładny termin zostanie podany później.');
  }
  const plUncertain = /(?<!\p{L})(?:może|mogą|możliw\p{L}*|prawdopodob\p{L}*|przypuszcz\p{L}*|zwykle|zazwyczaj|najczęściej|najczęstsz\p{L}*)(?!\p{L})/iu;
  const causal = /przyczyn\p{L}*|spowod\p{L}*|wywoł\p{L}*|wynika\p{L}*\s+z|wyładowa\p{L}*|poraż\p{L}*/giu;
  const uncertainCause = [...source.matchAll(causal)].some(match =>
    plUncertain.test(source.slice(Math.max(0, match.index - 180), match.index + match[0].length + 180)));
  if (uncertainCause && draft && /przyczyn|spowod|wywoł|wynika|wyładow|poraż/iu.test(pl) && !plUncertain.test(pl)) {
    flag('draft_supported', 'Ogólne lub możliwe wyjaśnienie przyczyny zmieniono w pewne wyjaśnienie konkretnego zdarzenia. Zachowaj niepewność i przypisanie źródłu.');
  }
  if (uncertainCause && summary && /причин|вызва|из-за|разряд|пораж|удар.*ток/iu.test(ru) &&
      !/(?<!\p{L})(?:возможно|возможн\p{L}*|может|могут|вероят\p{L}*|предполож\p{L}*|обычно|чаще\s+всего|наиболее\s+част\p{L}*|как\s+правило)(?!\p{L})/iu.test(ru)) {
    flag('summary_supported', 'Przekład wzmacnia niepewne lub ogólne wyjaśnienie przyczyny; zachowaj modalność źródła.');
  }
  if (draft && summary) {
    const ordinary = new Set(['DLA','NIE','TAK','KTO','JAK','OD','DO','NA','PO','ZA','WE','ZE','TO','CO','ORAZ','LUB']);
    const initials = [...new Set(pl.match(/(?<![\p{L}\d])[A-Z][A-Z0-9]{1,3}(?![\p{L}\d])/gu) || [])].filter(value => !ordinary.has(value));
    if (initials.some(value => !ru.includes(value))) flag('summary_supported', 'Zmieniono lub pominięto skrót zapisany łacińskimi inicjałami; zachowaj go dosłownie.');
  }
  return result;
}

function createClients(db, { env = process.env, log = () => {} } = {}) {
  const client = llm.createClient(db, { env, log });
  const verification = env.ANNOUNCEMENT_VERIFY_BACKEND || 'same';
  if (!['same', 'cloud'].includes(verification)) throw new Error('ANNOUNCEMENT_VERIFY_BACKEND must be same or cloud');
  const verifyClient = verification === 'cloud' && client.config.mode !== 'local' ?
    llm.createClient(db, { env: { ...env, SUMMARY_BACKEND: 'cloud' }, log }) : client;
  // Only auto/cloud with an explicitly configured cloud reviewer may escalate an
  // ambiguous audience. Explicit local mode never leaks a source to cloud.
  const audienceClient = verification === 'cloud' && client.config.mode !== 'local' && client.config.key ? verifyClient : null;
  return { client, verifyClient, audienceClient };
}

async function analyze(db, item, { client, verifyClient = client, audienceClient = null, runId, ctx = context() }) {
  db.prepare('INSERT OR IGNORE INTO announcement_recipes(id,profile_json,policy_json,prompts_json) VALUES (?,?,?,?)')
    .run(ctx.recipe, JSON.stringify(ctx.profile), JSON.stringify(ctx.policy), JSON.stringify(ctx.prompts));
  const source = [item.title || '', item.audience || '', item.content || item.summary || ''].filter(Boolean).join('\n');
  const chunks = splitBytes(source);
  const evidence = [];
  let number = 0;
  const allQuotes = [];
  for (let index = 0; index < chunks.length; index++) {
    const quotes = chunks[index].split(/(?<=\n)/u).filter(text => text.trim()).map(text => ({ id: `q${++number}`, tekst: text }));
    if (!quotes.length) continue;
    allQuotes.push(...quotes);
    const extracted = await client.run({ runId, stage: 'extract', system: ctx.prompts.extract,
      input: { cytaty: quotes, numer_fragmentu: index + 1, liczba_fragmentow: chunks.length }, schema: quoteSchema(schemas.extract, quotes),
      validate: result => resolveQuotes(result.quote_ids, quotes), outputTokens: 1200 });
    evidence.push(...quotes.filter(quote => extracted.quote_ids.includes(quote.id)));
  }
  // Extraction may omit a heading or range. Scope and filtering must still see
  // every original fragment; selection is only a salience hint.
  const selectedIds = evidence.map(quote => quote.id);
  evidence.splice(0, evidence.length, ...allQuotes);
  if (!evidence.length) return { status: 'review', decision: { decision: 'review', reason_pl: 'Brak wyodrębnionych dowodów; wymagany przegląd oryginału.' }, summary: null };
  const groundedScope = scopeFor(source, ctx.profile);
  const common = { profil: ctx.profile, zasady: ctx.policy, tytul_zrodlowy: item.title, data_publikacji: item.date || null,
    cytaty: evidence, wybrane_cytaty_ids: selectedIds,
    zakres_rozpoznany_kodem: { audience_scope: groundedScope.scope, cytaty: groundedScope.quotes } };
  const filterTask = stage => ({ runId, stage, system: ctx.prompts.filter, input: common, schema: quoteSchema(schemas.filter, evidence),
    validate: result => {
      resolveQuotes(result.evidence_quote_ids, evidence, result.decision === 'exclude');
      resolveQuotes(result.audience_quote_ids, evidence);
    } });
  const initial = await client.run(filterTask('filter'));
  let filtered = initial;
  const supported = (value, semantic = false) => {
    const resolved = { ...value, audience_quotes: resolveQuotes(value.audience_quote_ids, evidence) };
    // Grammar is intentionally incomplete. Only an independent configured cloud
    // decision may propose a semantic scope when code found no explicit scope.
    // It still must cite exact source fragments and pass the separate full-source
    // verification below. It cannot override a contradictory explicit class or
    // hide an independently unscoped action in a mixed notice.
    if (semantic && groundedScope.scope === 'unknown' && !groundedScope.reason &&
        value.audience_quote_ids.length && value.evidence_quote_ids.length) {
      return (value.decision === 'include' && ['all', 'target'].includes(value.audience_scope)) ||
        (value.decision === 'exclude' && value.audience_scope === 'other_only');
    }
    return value.decision === 'include' ? inclusionHasScope(resolved, ctx.profile, source) :
      value.decision === 'exclude' ? exclusionHasScope(resolved, ctx.profile, source) : false;
  };
  if (!supported(filtered) && audienceClient && audienceClient !== client) {
    // One fresh independent decision, not a request to rationalize the first model.
    try { filtered = await audienceClient.run(filterTask('filter_independent')); }
    catch (error) {
      if (!(error instanceof llm.LLMError)) throw error;
      filtered = { ...initial, decision: 'review', independent_error: error.message };
    }
  }
  const decision = { ...filtered, audience_quotes: resolveQuotes(filtered.audience_quote_ids, evidence),
    evidence_quotes: resolveQuotes(filtered.evidence_quote_ids, evidence), grounded_scope: groundedScope };
  if (filtered !== initial) decision.initial_filter = initial;
  const semantic = filtered !== initial && !!audienceClient && supported(filtered, true);
  if (!supported(filtered, semantic)) {
    return { status: 'review', decision: { ...decision, decision: 'review',
      guard_reason_pl: 'Brak jednoznacznego potwierdzenia zakresu odbiorców; automatyczna decyzja zablokowana.' }, summary: null };
  }
  if (groundedScope.scope !== 'unknown') decision.audience_scope = groundedScope.scope;
  else decision.semantic_scope = true;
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
  verification = guardedVerification(source, draft, summary, verification, draft ? resolveQuotes(draft.evidence_quote_ids, evidence) : []);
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
    verification = guardedVerification(source, draft, summary, verification, draft ? resolveQuotes(draft.evidence_quote_ids, evidence) : []);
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
  return { failures, review, digest, processedIds: items.map(item => item.source_id) };
}

function markDelivered(db, digestId) {
  db.prepare("UPDATE announcement_jobs SET status='sent',updated_at=datetime('now') WHERE digest_id=?").run(digestId);
  db.prepare('UPDATE announcements SET delivered=1 WHERE id IN (SELECT source_id FROM announcement_digest_sources WHERE digest_id=?)').run(digestId);
}

module.exports = { guardedVerification, audienceEvidence, scopeFor, initialize, mode, context, queue, splitBytes, schemas, exclusionHasScope, inclusionHasScope, createClients, analyze, prepare, queueDigest, digestText, markDelivered };
