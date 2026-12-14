'use strict';

const crypto = require('node:crypto');

function hash(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

function initialize(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS llm_runs (
      id TEXT PRIMARY KEY, max_cost_usd REAL NOT NULL, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS llm_stage_cache (
      id TEXT PRIMARY KEY, stage TEXT NOT NULL, result_json TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, usage_json TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS llm_attempts (
      id INTEGER PRIMARY KEY, cache_id TEXT NOT NULL, run_id TEXT NOT NULL,
      stage TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      status TEXT NOT NULL, reserved_usd REAL NOT NULL DEFAULT 0,
      retryable INTEGER NOT NULL DEFAULT 1,
      usage_json TEXT, elapsed_ms INTEGER, error TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
}

function positive(env, name, fallback) {
  const value = Number(env[name] || fallback);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be positive`);
  return value;
}

function settings(env = process.env) {
  const mode = env.SUMMARY_BACKEND || 'auto';
  if (!['auto', 'local', 'cloud'].includes(mode)) throw new Error('SUMMARY_BACKEND must be auto, local or cloud');
  const url = new URL(env.OLLAMA_URL || 'http://172.17.0.1:11434');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid OLLAMA_URL');
  return {
    mode, url: url.href.replace(/\/$/, ''), localModel: env.OLLAMA_SUMMARY_MODEL || 'qwen3:8b',
    primary: env.OPENROUTER_SUMMARY_MODEL || 'google/gemini-3.8-flash',
    fallback: env.OPENROUTER_SUMMARY_FALLBACK_MODEL || 'anthropic/claude-sonnet-5.5',
    key: env.OPENROUTER_API_KEY || '',
    threshold: positive(env, 'SUMMARY_LOCAL_MAX_BYTES', 20000),
    maxCost: positive(env, 'OPENROUTER_SUMMARY_MAX_COST_USD', 2),
    inputPrice: positive(env, 'OPENROUTER_SUMMARY_MAX_INPUT_PRICE', 2),
    outputPrice: positive(env, 'OPENROUTER_SUMMARY_MAX_OUTPUT_PRICE', 10),
    timeout: positive(env, 'LLM_TIMEOUT_SECONDS', 120) * 1000,
    revision: env.LLM_RETRY_REVISION || '0',
  };
}

class LLMError extends Error {
  constructor(message, retryable = true) { super(message); this.retryable = retryable; }
}

function validateSchema(schema, value) {
  if (schema.type === 'object') {
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new LLMError('Expected JSON object');
    for (const key of schema.required || []) if (!(key in value)) throw new LLMError('Missing JSON field');
    for (const [key, item] of Object.entries(value)) {
      if (!schema.properties[key]) throw new LLMError('Unexpected JSON field');
      validateSchema(schema.properties[key], item);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length > (schema.maxItems || 100)) throw new LLMError('Invalid JSON array');
    value.forEach(item => validateSchema(schema.items, item));
  } else if (typeof value !== schema.type || (schema.type === 'string' && (!value.trim() || value.length > (schema.maxLength || 10000)))) {
    throw new LLMError('Invalid JSON field type or size');
  }
  if (schema.enum && !schema.enum.includes(value)) throw new LLMError('Invalid JSON enum');
}

function createClient(db, { env = process.env, fetchImpl = globalThis.fetch, log = () => {} } = {}) {
  initialize(db);
  const config = settings(env);
  async function run({ runId, stage, system, input, schema, validate = () => {}, outputTokens = 1600 }) {
    const user = JSON.stringify(input);
    const bytes = Buffer.byteLength(system + user) + Buffer.byteLength(JSON.stringify(schema)) + 1024;
    const cacheId = hash([stage, system, input, schema, config.mode, config.url, config.localModel,
      config.primary, config.fallback, config.threshold, config.revision]);
    const cached = db.prepare('SELECT * FROM llm_stage_cache WHERE id=?').get(cacheId);
    if (cached) {
      const result = JSON.parse(cached.result_json);
      validateSchema(schema, result); validate(result);
      log(`LLM ${stage}: cached ${cached.provider}/${cached.model}`);
      return result;
    }
    db.prepare('INSERT OR IGNORE INTO llm_runs (id,max_cost_usd) VALUES (?,?)').run(runId, config.maxCost);
    let routes = [];
    if (config.mode === 'local' || (config.mode === 'auto' && bytes <= config.threshold)) routes.push(['ollama', config.localModel]);
    if (config.mode !== 'local' && config.key) routes.push(...[...new Set([config.primary, config.fallback])].map(model => ['openrouter', model]));
    if (!routes.length) throw new LLMError('OpenRouter is required for this route but no API key is configured', false);
    let lastError;
    for (const [provider, model] of routes) {
      // Paid failed attempts are not silently replayed by a timer restart.
      const previous = provider === 'openrouter' && db.prepare('SELECT * FROM llm_attempts WHERE cache_id=? AND provider=? AND model=?').get(cacheId, provider, model);
      if (previous) {
        if (!previous.retryable) throw new LLMError(previous.error || 'Paid request requires configuration review', false);
        lastError = new LLMError('Paid attempt already recorded; change LLM_RETRY_REVISION for an intentional retry', false);
        continue;
      }
      if (bytes + outputTokens > (provider === 'ollama' ? 32768 : 128000)) {
        lastError = new LLMError('LLM context bound exceeded; source was not truncated');
        continue;
      }
      const reservation = provider === 'openrouter' ? (bytes * config.inputPrice + outputTokens * config.outputPrice) / 1000000 : 0;
      const attemptId = db.transaction(() => {
        const total = db.prepare('SELECT coalesce(sum(reserved_usd),0) total FROM llm_attempts WHERE run_id=?').get(runId).total;
        const cap = Math.min(config.maxCost, db.prepare('SELECT max_cost_usd FROM llm_runs WHERE id=?').get(runId).max_cost_usd);
        if (total + reservation > cap) throw new LLMError('OpenRouter run cost reservation exceeded; no further call sent', false);
        return db.prepare("INSERT INTO llm_attempts (cache_id,run_id,stage,provider,model,status,reserved_usd) VALUES (?,?,?,?,?,'running',?)")
          .run(cacheId, runId, stage, provider, model, reservation).lastInsertRowid;
      })();
      const start = Date.now();
      let usage = { cost_usd: null };
      try {
        const payload = provider === 'ollama' ? {
          model, stream: false, think: false, keep_alive: '10m', format: schema,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          options: { num_ctx: 32768, num_predict: outputTokens, temperature: 0.1, num_thread: 4 },
        } : {
          model, stream: false, max_tokens: outputTokens,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          response_format: { type: 'json_schema', json_schema: { name: stage.replace(/[^a-zA-Z0-9_]/g, '_'), strict: true, schema } },
          reasoning: { effort: 'low', exclude: true },
          provider: { allow_fallbacks: false, require_parameters: true, max_price: { prompt: config.inputPrice, completion: config.outputPrice } },
        };
        let response;
        try {
          response = await fetchImpl(provider === 'ollama' ? `${config.url}/api/chat` : 'https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST', headers: { 'content-type': 'application/json', ...(provider === 'openrouter' ? { Authorization: `Bearer ${config.key}` } : {}) },
            body: JSON.stringify(payload), signal: AbortSignal.timeout(config.timeout), redirect: 'error',
          });
        } catch { throw new LLMError(`${provider} network request failed`); }
        if (!response.ok) throw new LLMError(`${provider} HTTP ${response.status}`, provider === 'ollama' || [408, 429].includes(response.status) || response.status >= 500);
        let data;
        try { data = await response.json(); } catch { throw new LLMError(`${provider} returned invalid JSON`); }
        let content;
        let actualModel = data.model || model;
        if (provider === 'ollama') {
          usage = { input_tokens: data.prompt_eval_count ?? null, output_tokens: data.eval_count ?? null, cost_usd: 0 };
          if (!data.done || data.done_reason === 'length' || data.message?.refusal) throw new LLMError('Ollama response is incomplete or refused');
          content = data.message?.content;
        } else {
          usage = { input_tokens: data.usage?.prompt_tokens ?? null, output_tokens: data.usage?.completion_tokens ?? null,
            cost_usd: typeof data.usage?.cost === 'number' && Number.isFinite(data.usage.cost) ? data.usage.cost : null };
          if (data.error) throw new LLMError('OpenRouter returned an error', [408,429,500,502,503,504].includes(Number(data.error.code)));
          const choice = data.choices?.[0];
          if (choice?.finish_reason !== 'stop' || choice.message?.refusal) throw new LLMError('OpenRouter response is incomplete or refused');
          content = choice.message?.content;
        }
        let result;
        try { result = JSON.parse(content); } catch { throw new LLMError('Model output is not valid JSON'); }
        validateSchema(schema, result);
        validate(result);
        db.transaction(() => {
          db.prepare("UPDATE llm_attempts SET status='done',usage_json=?,elapsed_ms=? WHERE id=?").run(JSON.stringify(usage), Date.now() - start, attemptId);
          db.prepare('INSERT OR REPLACE INTO llm_stage_cache (id,stage,result_json,provider,model,usage_json) VALUES (?,?,?,?,?,?)')
            .run(cacheId, stage, JSON.stringify(result), provider, actualModel, JSON.stringify(usage));
        })();
        log(`LLM ${stage}: ${provider}/${actualModel}, ${Date.now() - start} ms`);
        return result;
      } catch (error) {
        lastError = error instanceof LLMError ? error : new LLMError('Model output failed validation');
        db.prepare("UPDATE llm_attempts SET status='error',usage_json=?,elapsed_ms=?,error=?,retryable=? WHERE id=?")
          .run(JSON.stringify(usage), Date.now() - start, lastError.message, lastError.retryable ? 1 : 0, attemptId);
        if (!lastError.retryable) throw lastError;
      }
    }
    throw lastError || new LLMError('No model route succeeded');
  }
  return { run, config };
}

module.exports = { initialize, settings, createClient, validateSchema, LLMError, hash };
