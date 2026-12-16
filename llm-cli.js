#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const telegram = require('./telegram');
const pipeline = require('./announcement-pipeline');
const llm = require('./llm');
const botSettings = require('./bot-settings');

async function main() {
  const [command = 'status', ...args] = process.argv.slice(2);
  const env = { ...process.env };
  const backendIndex = args.indexOf('--backend');
  const backendOverride = backendIndex === -1 ? undefined : args[backendIndex + 1];
  if (backendIndex !== -1 && !['auto','local','cloud'].includes(backendOverride)) throw new Error('Specify --backend local, cloud or auto');
  const db = new Database(env.LIBRUS_DB_PATH || path.join(__dirname, 'librus.db'));
  try {
    telegram.initialize(db);
    Object.assign(env, botSettings.effectiveEnv(db, env));
    if (backendOverride !== undefined) env.SUMMARY_BACKEND = backendOverride;
    if (command === 'status') {
      const config = llm.settings(env);
      console.log(JSON.stringify({ mode: pipeline.mode(env), profile: pipeline.context(env).profile,
        backend: config.mode, localModel: config.localModel, cloudModels: [config.primary, config.fallback],
        verificationBackend: config.mode === 'local' ? 'local' : (env.ANNOUNCEMENT_VERIFY_BACKEND || 'same'),
        cloudConfigured: !!config.key, maxCostUsd: config.maxCost,
        jobs: db.prepare('SELECT status,count(*) count FROM announcement_jobs GROUP BY status').all(),
        held: db.prepare("SELECT source_id,status,error,decision_json FROM announcement_jobs WHERE status IN ('review','error')").all(),
        usage: db.prepare(`SELECT provider,model,status,count(*) attempts,
          sum(json_extract(usage_json,'$.cost_usd')) reported_cost_usd,
          sum(reserved_usd) reserved_usd FROM llm_attempts GROUP BY provider,model,status`).all(),
      }, null, 2));
    } else if (command === 'preview') {
      const limitIndex = args.indexOf('--limit');
      const limit = Number(limitIndex === -1 ? 3 : args[limitIndex + 1]);
      if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('Preview limit must be 1..20');
      const ctx = pipeline.context(env);
      const clients = pipeline.createClients(db, { env, log: text => console.error(text) });
      const idIndex = args.indexOf('--id');
      const sources = idIndex === -1 ? db.prepare('SELECT * FROM announcements ORDER BY scraped_at DESC,rowid DESC LIMIT ?').all(limit) :
        db.prepare('SELECT * FROM announcements WHERE id=?').all(args[idIndex + 1] || '');
      if (!sources.length) throw new Error('No matching announcements');
      const output = { profile: ctx.profile, policyVersion: ctx.policy.version, recipe: ctx.recipe, results: [] };
      const runId = llm.hash(['preview', ctx.recipe, sources]);
      const reviewDirectory = env.LIBRUS_REVIEW_DIR || path.join(__dirname, 'reviews');
      fs.mkdirSync(reviewDirectory, { recursive: true, mode: 0o700 });
      for (const source of sources) {
        const result = await pipeline.analyze(db, source, { ...clients, runId, ctx });
        output.results.push({ source, ...result });
        fs.writeFileSync(path.join(reviewDirectory, 'announcement-preview.json'), JSON.stringify(output, null, 2), { mode: 0o600 });
        console.log(JSON.stringify({ id: source.id, status: result.status, decision: result.decision.decision }));
      }
      console.log('Saved private announcement-preview.json in the configured review directory. Nothing queued or sent.');
    } else if (command === 'process') {
      if (pipeline.mode(env) !== 'llm') throw new Error('Set ANNOUNCEMENT_MODE=llm to process pending announcements');
      telegram.backfill(db);
      console.log(JSON.stringify(await pipeline.prepare(db, { env, backendOverride, log: text => console.error(text) })));
      // Processing queues the digest; only telegram.sh deliver sends it.
    } else if (command === 'requeue') {
      if (!args[0] || args[0].startsWith('--')) throw new Error('Specify one held or excluded source ID');
      const changed = db.prepare(`UPDATE announcement_jobs SET status='pending',error=NULL,updated_at=datetime('now')
        WHERE source_id=? AND status IN ('review','error','excluded') AND digest_id IS NULL`).run(args[0]).changes;
      if (!changed) throw new Error('No eligible source found; queued/sent digests cannot be rewritten');
      console.log(JSON.stringify({ requeued: args[0] }));
    } else throw new Error('Commands: status, preview [--limit N | --id source-id] [--backend local|cloud|auto], process, requeue <source-id>');
  } finally { db.close(); }
}

main().catch(error => {
  console.error(error instanceof llm.LLMError ? error.message : 'LLM command failed; check command arguments, configuration and database');
  process.exitCode = 1;
});
