'use strict';

const fs = require('node:fs');
const path = require('node:path');
const llm = require('./llm');
const originals = require('./originals');
const botSettings = require('./bot-settings');

const WORKFLOW_VERSION = 2;
const string = (maxLength = 2000) => ({ type: 'string', maxLength });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const schemas = {
  filter: object({ decision: { type: 'string', enum: ['include', 'exclude'] }, reason_pl: string() }),
  summarize: object({ title_pl: string(300), summary_pl: string(1600) }),
  translate: object({ title_ru: string(300), summary_ru: string(1600) }),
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
  const columns = new Set(db.prepare('PRAGMA table_info(announcement_jobs)').all().map(row => row.name));
  for (const [name, type] of [['workflow_version', 'INTEGER NOT NULL DEFAULT 1'], ['draft_json', 'TEXT'], ['error_stage', 'TEXT']]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE announcement_jobs ADD COLUMN ${name} ${type}`);
  }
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
  const prompts = Object.fromEntries(['filter', 'summarize', 'translate'].map(stage =>
    [stage, fs.readFileSync(path.join(__dirname, 'prompts', `${stage}.pl.txt`), 'utf8').trim()]));
  const profile = { rocznik: grade, oddzial: schoolClass || null };
  return { profile, policy, prompts, recipe: llm.hash(['announcement-pipeline-v7-simple', profile, policy, prompts]) };
}

function queue(db, item) {
  return db.prepare('INSERT OR IGNORE INTO announcement_jobs (source_id,source_json,source_hash,workflow_version) VALUES (?,?,?,?)')
    .run(item.id, JSON.stringify(item), llm.hash(item), WORKFLOW_VERSION).changes;
}

function createClients(db, { env = process.env, log = () => {} } = {}) {
  return { client: llm.createClient(db, { env, log }) };
}

function saveRecipe(db, ctx) {
  db.prepare('INSERT OR IGNORE INTO announcement_recipes(id,profile_json,policy_json,prompts_json) VALUES (?,?,?,?)')
    .run(ctx.recipe, JSON.stringify(ctx.profile), JSON.stringify(ctx.policy), JSON.stringify(ctx.prompts));
}

// Only structural validation belongs here. Content selection is the filter's
// binary decision, not a second decision made by code or another model.
async function stage(client, name, input, { ctx, runId }) {
  const result = await client.run({ runId, stage: name, system: ctx.prompts[name], input, schema: schemas[name] });
  llm.validateSchema(schemas[name], result);
  return result;
}

function sourceInput(item) {
  return { tytul: item.title || '', odbiorcy: item.audience || '', data_publikacji: item.date || null,
    tekst: item.content || item.summary || '' };
}

function filter(client, item, options) {
  return stage(client, 'filter', { profil: options.ctx.profile, zasady: options.ctx.policy, ogloszenie: sourceInput(item) }, options);
}

function shorten(client, item, options) {
  return stage(client, 'summarize', { ogloszenie: sourceInput(item) }, options);
}

function translate(client, draft, options) {
  return stage(client, 'translate', draft, options);
}

async function analyze(db, item, { client, runId, ctx = context() }) {
  saveRecipe(db, ctx);
  const options = { ctx, runId };
  const decision = await filter(client, item, options);
  if (decision.decision === 'exclude') return { status: 'excluded', decision, summary: null };
  const draft = await shorten(client, item, options);
  const summary = await translate(client, draft, options);
  return { status: 'ready', decision, summary: { ...summary, draft_pl: draft } };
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
    if (!['local', 'cloud'].includes(backendOverride)) throw new Error('Invalid explicit backend');
    env.SUMMARY_BACKEND = backendOverride;
  }
  if (mode(env) !== 'llm') return { failures: 0, review: 0, processedIds: [] };
  const ctx = context(env);
  saveRecipe(db, ctx);
  // Convert only wholly unsent raw notifications. A partially sent message and
  // every historical review/queued/sent job retain their original audit record.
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
  const items = db.prepare(`SELECT * FROM announcement_jobs WHERE digest_id IS NULL AND
    (status='pending' OR (workflow_version=? AND status IN ('processing','error','filtered','shortened')))
    ORDER BY rowid`).all(WORKFLOW_VERSION);
  const runId = llm.hash([ctx.recipe, items.map(item => [item.source_id, item.source_hash])]);
  client ||= createClients(db, { env, log }).client;
  const failed = new Set();
  let failures = 0;
  // Pin each in-progress job to its recipe. A recipe update restarts the new
  // workflow only; the paid-call cache still protects identical completed tasks.
  db.transaction(() => {
    for (const item of items) {
      if (item.recipe_hash !== ctx.recipe || item.workflow_version !== WORKFLOW_VERSION) {
        item.decision_json = null; item.draft_json = null;
        db.prepare(`UPDATE announcement_jobs SET status='pending',recipe_hash=?,workflow_version=?,
          decision_json=NULL,draft_json=NULL,summary_json=NULL,error=NULL,error_stage=NULL,updated_at=datetime('now')
          WHERE source_id=?`).run(ctx.recipe, WORKFLOW_VERSION, item.source_id);
      }
    }
  })();
  const options = { ctx, runId };
  // Phase barriers are deliberate: all filtering, then all Polish drafts,
  // then all Russian translations, with one request at a time in each phase.
  for (const phase of ['filter', 'summarize', 'translate']) {
    for (const item of items) {
      if (failed.has(item.source_id)) continue;
      const decision = item.decision_json && JSON.parse(item.decision_json);
      if (decision?.decision === 'exclude') continue;
      if (phase === 'filter' && decision) continue;
      if (phase === 'summarize' && item.draft_json) continue;
      try {
        const source = JSON.parse(item.source_json);
        if (phase === 'filter') {
          const result = await filter(client, source, options);
          item.decision_json = JSON.stringify(result);
          db.transaction(() => {
            db.prepare(`UPDATE announcement_jobs SET status=?,decision_json=?,error=NULL,error_stage=NULL,
              updated_at=datetime('now') WHERE source_id=?`)
              .run(result.decision === 'exclude' ? 'excluded' : 'filtered', item.decision_json, item.source_id);
            originals.snapshotDecisions(db, [item.source_id]);
          })();
          log(`Announcement ${item.source_id}: ${result.decision}`);
        } else if (phase === 'summarize') {
          const draft = await shorten(client, source, options);
          item.draft_json = JSON.stringify(draft);
          db.prepare(`UPDATE announcement_jobs SET status='shortened',draft_json=?,error=NULL,error_stage=NULL,
            updated_at=datetime('now') WHERE source_id=?`).run(item.draft_json, item.source_id);
        } else {
          const draft = JSON.parse(item.draft_json);
          const translated = await translate(client, draft, options);
          db.prepare(`UPDATE announcement_jobs SET status='ready',summary_json=?,error=NULL,error_stage=NULL,
            updated_at=datetime('now') WHERE source_id=?`)
            .run(JSON.stringify({ ...translated, draft_pl: draft }), item.source_id);
          log(`Announcement ${item.source_id}: ready`);
        }
      } catch (error) {
        failures++; failed.add(item.source_id);
        const safe = error instanceof llm.LLMError ? error.message : 'Announcement processing failed; inspect configuration or model response';
        db.prepare(`UPDATE announcement_jobs SET status='error',error=?,error_stage=?,updated_at=datetime('now') WHERE source_id=?`)
          .run(safe, phase, item.source_id);
        log(`Announcement ${item.source_id}: ${phase} error`);
      }
    }
    if (phase === 'filter') originals.snapshotDecisions(db, items.map(item => item.source_id));
  }
  const digest = queueDigest(db);
  const review = db.prepare("SELECT count(*) n FROM announcement_jobs WHERE status='review'").get().n;
  return { failures, review, digest, processedIds: items.map(item => item.source_id) };
}

function markDelivered(db, digestId) {
  db.prepare("UPDATE announcement_jobs SET status='sent',updated_at=datetime('now') WHERE digest_id=?").run(digestId);
  db.prepare('UPDATE announcements SET delivered=1 WHERE id IN (SELECT source_id FROM announcement_digest_sources WHERE digest_id=?)').run(digestId);
}

module.exports = { WORKFLOW_VERSION, initialize, mode, context, queue, schemas, createClients, analyze, prepare, queueDigest, digestText, markDelivered };
