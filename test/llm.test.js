'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const llm = require('../llm');

const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false };
const task = { runId: 'batch', stage: 'test', system: 'Polska instrukcja', input: { source: 'Dane' }, schema };
const baseEnv = { SUMMARY_BACKEND: 'auto', OPENROUTER_API_KEY: 'test-secret', OPENROUTER_SUMMARY_MODEL: 'primary', OPENROUTER_SUMMARY_FALLBACK_MODEL: 'fallback' };
const success = (cloud = false, text = '{"text":"ok"}') => ({ ok: true, json: async () => cloud ? {
  model: 'actual-model', choices: [{ finish_reason: 'stop', message: { content: text } }], usage: { prompt_tokens: 80, completion_tokens: 10, cost: 0.0001 },
} : { model: 'local', done: true, done_reason: 'stop', message: { content: text }, prompt_eval_count: 70, eval_count: 9 } });
const rejected = status => ({ ok: false, status });
function fixture(t) { const db = new Database(':memory:'); t.after(() => db.close()); return db; }

test('local is private, strict, and cached across client restarts', async t => {
  const db = fixture(t); let calls = 0;
  const options = { env: { ...baseEnv, SUMMARY_BACKEND: 'local' }, fetchImpl: async (url, request) => {
    calls++; assert.ok(url.endsWith('/api/chat')); assert.equal(request.headers.Authorization, undefined);
    assert.equal(JSON.parse(request.body).think, false); return success();
  } };
  assert.deepEqual(await llm.createClient(db, options).run(task), { text: 'ok' });
  await llm.createClient(db, options).run(task);
  assert.equal(calls, 1);
  assert.equal(db.prepare('SELECT provider FROM llm_stage_cache').get().provider, 'ollama');
});

test('auto falls back after local HTTP failure with the entire original input', async t => {
  const db = fixture(t); const requests = [];
  const client = llm.createClient(db, { env: baseEnv, fetchImpl: async (url, request) => {
    requests.push(JSON.parse(request.body));
    return url.includes('/api/chat') ? rejected(404) : success(true);
  } });
  await client.run(task);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].messages, requests[1].messages);
  assert.equal(requests[1].provider.allow_fallbacks, false);
  assert.equal(requests[1].temperature, undefined);
  assert.equal(requests[1].response_format.json_schema.strict, true);
});

test('local failure never calls cloud in explicit local mode', async t => {
  const db = fixture(t); let calls = 0;
  const client = llm.createClient(db, { env: { ...baseEnv, SUMMARY_BACKEND: 'local' }, fetchImpl: async url => {
    calls++; assert.ok(url.endsWith('/api/chat')); throw new Error('test-secret');
  } });
  await assert.rejects(client.run(task), error => !error.message.includes('test-secret'));
  assert.equal(calls, 1);
});

test('large input goes directly to cloud without truncation', async t => {
  const db = fixture(t); const source = 'x'.repeat(22000); let calls = 0;
  const client = llm.createClient(db, { env: baseEnv, fetchImpl: async (url, request) => {
    calls++; assert.ok(url.includes('openrouter.ai'));
    assert.equal(JSON.parse(JSON.parse(request.body).messages[1].content).source, source);
    return success(true);
  } });
  await client.run({ ...task, input: { source } }); assert.equal(calls, 1);
});

test('cloud fallback is bounded and paid failures are not replayed after restart', async t => {
  const db = fixture(t); let calls = 0;
  const options = { env: { ...baseEnv, SUMMARY_BACKEND: 'cloud' }, fetchImpl: async () => { calls++; return rejected(503); } };
  await assert.rejects(llm.createClient(db, options).run(task), /503/);
  await assert.rejects(llm.createClient(db, options).run(task), /already recorded/);
  assert.equal(calls, 2);
  assert.equal(db.prepare('SELECT sum(reserved_usd)>0 reserved FROM llm_attempts').get().reserved, 1);
});

test('one eligible cloud failure uses the configured fallback and retains both cost reservations', async t => {
  const db = fixture(t); const models = [];
  const client = llm.createClient(db, { env: { ...baseEnv, SUMMARY_BACKEND: 'cloud' }, fetchImpl: async (url, request) => {
    const model = JSON.parse(request.body).model; models.push(model);
    return model === 'primary' ? rejected(503) : success(true);
  } });
  assert.deepEqual(await client.run(task), { text: 'ok' });
  assert.deepEqual(models, ['primary', 'fallback']);
  assert.equal(db.prepare('SELECT count(*) n FROM llm_attempts WHERE reserved_usd>0').get().n, 2);
});

test('authentication and billing errors never trigger fallback, including on restart', async t => {
  for (const status of [400, 401, 402, 403]) {
    const db = fixture(t); let calls = 0;
    const options = { env: { ...baseEnv, SUMMARY_BACKEND: 'cloud' }, fetchImpl: async () => { calls++; return rejected(status); } };
    await assert.rejects(llm.createClient(db, options).run(task), new RegExp(String(status)));
    await assert.rejects(llm.createClient(db, options).run(task));
    assert.equal(calls, 1);
  }
});

test('cost is reserved before requests and stops the batch at its limit', async t => {
  const db = fixture(t); let calls = 0;
  const client = llm.createClient(db, { env: { ...baseEnv, SUMMARY_BACKEND: 'cloud', OPENROUTER_SUMMARY_MAX_COST_USD: '0.00001' }, fetchImpl: async () => { calls++; return success(true); } });
  await assert.rejects(client.run(task), /reservation exceeded/); assert.equal(calls, 0);
});

test('malformed, incomplete and schema-invalid outputs cannot enter the cache', async t => {
  for (const response of [success(false, 'not json'), success(false, '{"text":"ok","extra":true}'),
    { ok: true, json: async () => ({ done: true, done_reason: 'length', message: { content: '{"text":"ok"}' } }) }]) {
    const db = fixture(t);
    const client = llm.createClient(db, { env: { SUMMARY_BACKEND: 'local' }, fetchImpl: async () => response });
    await assert.rejects(client.run(task));
    assert.equal(db.prepare('SELECT count(*) n FROM llm_stage_cache').get().n, 0);
  }
});

test('prompt changes invalidate caches; reported cost and actual model are recorded', async t => {
  const db = fixture(t); let calls = 0;
  const client = llm.createClient(db, { env: { ...baseEnv, SUMMARY_BACKEND: 'cloud' }, fetchImpl: async () => { calls++; return success(true); } });
  await client.run(task); await client.run({ ...task, system: 'Zmienione zasady' });
  assert.equal(calls, 2);
  const cache = db.prepare('SELECT model,usage_json FROM llm_stage_cache LIMIT 1').get();
  assert.equal(cache.model, 'actual-model'); assert.equal(JSON.parse(cache.usage_json).cost_usd, 0.0001);
});
