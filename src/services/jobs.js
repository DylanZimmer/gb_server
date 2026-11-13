'use strict';

// Background jobs: source ingest (Python), concept linking, auto-translate and pack builds.
// Only one ingest or pipeline runs at a time. Every run is recorded in job_runs with the end of its log.
const { spawn } = require('child_process');
const readline = require('readline');
const config = require('../config');
const db = require('../db/sqlite');
const neo = require('../db/neo4j');
const alerts = require('./alerts');
const { HttpError, now } = require('../util');

const SOURCES = ['rxnorm', 'drugbank', 'icd11', 'snomed'];
const TAIL = 200;
let running = null;

function startRun(job, params, triggeredBy) {
  if (running) throw new HttpError(409, `A ${running.job} job is already running (run ${running.id})`);
  const r = db.get()
    .prepare("INSERT INTO job_runs (job, params, status, triggered_by, started_at) VALUES (?, ?, 'running', ?, ?)")
    .run(job, JSON.stringify(params || {}), triggeredBy || null, now());
  running = { id: Number(r.lastInsertRowid), job };
  return running.id;
}

function finishRun(id, status, summary, tail) {
  db.get()
    .prepare('UPDATE job_runs SET status = ?, finished_at = ?, summary = ?, log_tail = ? WHERE id = ?')
    .run(status, now(), JSON.stringify(summary ?? null), tail ? tail.slice(-TAIL).join('\n') : null, id);
  if (running && running.id === id) running = null;
  if (status === 'failed') {
    const job = db.get().prepare('SELECT job FROM job_runs WHERE id = ?').get(id);
    const reason = summary && (summary.error || (summary.exitCode !== undefined ? `exit code ${summary.exitCode}` : ''));
    alerts.send(`Job ${job ? job.job : ''} (run ${id}) failed${reason ? `: ${reason}` : ''}`);
  }
}

function listRuns(limit = 50) {
  return db.get().prepare('SELECT * FROM job_runs ORDER BY id DESC LIMIT ?').all(Math.min(Number(limit) || 50, 500));
}

function validateSources(sources) {
  const list = (sources && sources.length ? sources : config.ingest.sources).map((s) => String(s).toLowerCase());
  const unknown = list.filter((s) => !SOURCES.includes(s));
  if (unknown.length) throw new HttpError(400, `Unknown sources: ${unknown.join(', ')} (known: ${SOURCES.join(', ')})`);
  return list;
}

/**
 * Runs `python -m ingest` and calls onEvent for each progress event it prints.
 * Resolves with { ok, exitCode, tail }.
 */
function spawnIngest({ sources, force = false, limit = 0, unify = true, dump = false }, onEvent = () => {}) {
  const args = ['-m', 'ingest', '--sources', sources.join(',')];
  if (force) args.push('--force');
  if (limit) args.push('--limit', String(Number(limit)));
  if (!unify) args.push('--no-unify');
  if (dump) args.push('--dump', config.dumpsDir);

  return new Promise((resolve) => {
    const tail = [];
    const keep = (line) => {
      tail.push(line);
      if (tail.length > TAIL) tail.shift();
    };
    const child = spawn(config.python.bin, args, { cwd: config.python.dir, env: process.env });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      keep(line);
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        event = { event: 'log', message: line };
      }
      onEvent(event);
    });
    readline.createInterface({ input: child.stderr }).on('line', (line) => {
      keep(line);
      if (config.logRequests) console.error(`[ingest] ${line}`);
    });
    child.on('error', (err) => {
      keep(`Could not start ${config.python.bin}: ${err.message}`);
      onEvent({ event: 'error', message: `Could not start Python (${config.python.bin}): ${err.message}` });
      resolve({ ok: false, exitCode: null, tail });
    });
    child.on('close', (code) => resolve({ ok: code === 0, exitCode: code, tail }));
  });
}

function assertLocalIngest() {
  if (config.ingest.mode === 'external') {
    throw new HttpError(409, 'Imports run in the separate ingest container on this server: use scripts/run-ingest.sh');
  }
  if (!neo.enabled()) throw new HttpError(503, 'Neo4j is not configured (set NEO4J_URI)');
}

/** Ingest only, streaming progress. Used by POST /v1/admin/ingest. */
async function runIngest(params, triggeredBy, onEvent) {
  assertLocalIngest();
  const sources = validateSources(params.sources);
  const runId = startRun('ingest', { ...params, sources }, triggeredBy);
  onEvent({ event: 'run', run_id: runId });
  let result;
  try {
    result = await spawnIngest({ ...params, sources }, onEvent);
  } catch (err) {
    finishRun(runId, 'failed', { error: err.message });
    throw err;
  }
  finishRun(runId, result.ok ? 'succeeded' : 'failed', { exitCode: result.exitCode }, result.tail);
  return { runId, ...result };
}

/** Wraps a short job (link, auto-translate, build) so it is recorded like the others. */
async function track(job, params, triggeredBy, fn) {
  const runId = startRun(job, params, triggeredBy);
  try {
    const summary = await fn();
    finishRun(runId, 'succeeded', summary);
    return { runId, ...summary };
  } catch (err) {
    finishRun(runId, 'failed', { error: err.message });
    throw err;
  }
}

/**
 * The full refresh: ingest every source, link concepts, fill translation gaps, rebuild packs.
 * Steps that are not configured (no Neo4j, no provider) are skipped and noted in the summary.
 */
async function runPipeline(triggeredBy, params = {}) {
  const runId = startRun('pipeline', params, triggeredBy);
  const summary = { steps: [] };
  const step = (name, detail) => summary.steps.push({ name, ...detail });
  let tail = [];
  try {
    if (!neo.enabled()) {
      step('ingest', { skipped: 'NEO4J_URI not set' });
    } else if (config.ingest.mode === 'external') {
      // The ingest container does the import; link only if its Neo4j happens to be running now.
      step('ingest', { skipped: 'runs in the ingest container (scripts/run-ingest.sh)' });
      if (await neo.ping()) step('link', await require('./linker').linkFromGraph());
      else step('link', { skipped: 'Neo4j is not running' });
    } else {
      const result = await spawnIngest({ sources: validateSources(params.sources), force: Boolean(params.force), limit: params.limit });
      tail = result.tail;
      step('ingest', { ok: result.ok, exitCode: result.exitCode });
      step('link', await require('./linker').linkFromGraph());
    }
    if (require('./providers').getProvider()) step('auto_translate', await require('./autoTranslate').run({}));
    else step('auto_translate', { skipped: 'AUTO_TRANSLATE_PROVIDER is none' });
    const built = require('./packs').buildAll();
    step('build_packs', { changed: built.filter((b) => b.changed).map((b) => `${b.id}@${b.version}`) });
    finishRun(runId, 'succeeded', summary, tail);
  } catch (err) {
    summary.error = err.message;
    finishRun(runId, 'failed', summary, tail);
    throw err;
  }
  return { runId, ...summary };
}

const isRunning = () => running;

/**
 * What follows an import: assign Concept IDs, fill translation gaps (when a provider is set), rebuild packs.
 * Run by scripts/run-ingest.sh after the ingest container finishes, while Neo4j is still up.
 */
async function afterIngest(triggeredBy) {
  return track('after_ingest', {}, triggeredBy, async () => {
    const summary = { link: await require('./linker').linkFromGraph() };
    if (require('./providers').getProvider()) summary.auto_translate = await require('./autoTranslate').run({});
    const built = require('./packs').buildAll();
    summary.changed_packs = built.filter((b) => b.changed).map((b) => `${b.id}@${b.version}`);
    return summary;
  });
}

module.exports = {
  runIngest, runPipeline, afterIngest, track, listRuns, isRunning, validateSources, assertLocalIngest, SOURCES,
};
