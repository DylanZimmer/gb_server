'use strict';

// Admin endpoints: accounts, instances, jobs (ingest, link, auto-translate, pack builds), coverage, audit log.
const express = require('express');
const db = require('../db/sqlite');
const auth = require('../auth');
const jobs = require('../services/jobs');
const packs = require('../services/packs');
const linker = require('../services/linker');
const autoTranslate = require('../services/autoTranslate');
const terms = require('../services/terms');
const linkIssues = require('../services/linkIssues');
const config = require('../config');
const { asyncHandler, HttpError, isLanguage, normalizeAssignment } = require('../util');

const router = express.Router();
router.use(auth.requireRole('admin'));

const actor = (req) => terms.authorOf(req.principal);
const languagesFrom = (list) => {
  const langs = [...new Set((list || []).map((l) => String(l).toLowerCase()))];
  if (!langs.every(isLanguage)) throw new HttpError(400, 'languages must be codes like "uk"');
  return langs;
};

// ── Accounts ────────────────────────────────────────────────────────────────

// POST /v1/admin/users { name, role: admin|reviewer|translator, languages?: ["uk"] } -> api_key (shown once)
router.post('/users', (req, res) => {
  const { name, role, languages } = req.body || {};
  const { principal, apiKey } = auth.createPrincipal({ kind: 'user', name, role, languages: languagesFrom(languages) });
  db.audit(actor(req), 'user.create', principal.id, { role });
  res.status(201).json({ user: principal, api_key: apiKey });
});

router.get('/users', (req, res) => res.json({ users: auth.listPrincipals('user') }));

// POST /v1/admin/instances { name, assignment?: { country, languages } } -> api_key (shown once)
router.post('/instances', (req, res) => {
  const { name, assignment } = req.body || {};
  const { principal, apiKey } = auth.createPrincipal({
    kind: 'instance', name, role: 'instance', assignment: assignment ? normalizeAssignment(assignment) : null,
  });
  db.audit(actor(req), 'instance.create', principal.id, { assignment: principal.assignment });
  res.status(201).json({ instance: principal, api_key: apiKey });
});

// GET /v1/admin/instances — includes each instance's installed versions and last check-in.
router.get('/instances', (req, res) => res.json({ instances: auth.listPrincipals('instance') }));

// PATCH /v1/admin/principals/:id { revoked?, assignment?, languages?, name? }
router.patch('/principals/:id', (req, res) => {
  const body = req.body || {};
  const changes = {};
  if (body.revoked !== undefined) changes.revoked = Boolean(body.revoked);
  if (body.name !== undefined) changes.name = body.name;
  if (body.languages !== undefined) changes.languages = languagesFrom(body.languages);
  if (body.assignment !== undefined) changes.assignment = body.assignment ? normalizeAssignment(body.assignment) : null;
  const updated = auth.updatePrincipal(req.params.id, changes);
  db.audit(actor(req), 'principal.update', req.params.id, changes);
  res.json({ principal: updated });
});

// POST /v1/admin/principals/:id/rotate-key -> new api_key; the old one stops working.
router.post('/principals/:id/rotate-key', (req, res) => {
  const apiKey = auth.rotateKey(req.params.id);
  db.audit(actor(req), 'principal.rotate_key', req.params.id);
  res.json({ api_key: apiKey });
});

// ── Jobs ────────────────────────────────────────────────────────────────────

// POST /v1/admin/ingest { sources?: ["rxnorm"], force?, limit?, unify?, dump?, link? }
// Streams progress as JSON lines (application/x-ndjson), like Codex's old /api/populate-sources.
router.post('/ingest', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const params = {
    sources: body.sources, force: Boolean(body.force), limit: Number(body.limit) || 0,
    unify: body.unify !== false, dump: Boolean(body.dump),
  };
  // Check what can fail up front, so those errors come back as normal HTTP errors rather than in the stream.
  jobs.assertLocalIngest();
  if (jobs.isRunning()) throw new HttpError(409, 'A job is already running');
  params.sources = jobs.validateSources(params.sources);
  res.status(200).set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  const send = (event) => res.write(`${JSON.stringify(event)}\n`);
  try {
    const result = await jobs.runIngest(params, actor(req), send);
    if (result.ok && body.link !== false) {
      send({ event: 'progress', source: 'link', message: 'Assigning Concept IDs' });
      const linked = await jobs.track('link', {}, actor(req), () => linker.linkFromGraph());
      send({ event: 'done', source: 'link', ...linked });
      packs.scheduleRebuild();
    }
    send({ event: 'complete', ok: result.ok, run_id: result.runId });
  } catch (err) {
    send({ event: 'error', message: err.message, status: err.status || 500 });
  }
  res.end();
}));

// POST /v1/admin/link — assign Concept IDs from what is already in Neo4j.
router.post('/link', asyncHandler(async (req, res) => {
  const result = await jobs.track('link', {}, actor(req), () => linker.linkFromGraph());
  packs.scheduleRebuild();
  res.json(result);
}));

// POST /v1/admin/auto-translate { languages?: ["sw"], limit? }
router.post('/auto-translate', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const languages = body.languages ? languagesFrom(body.languages) : undefined;
  res.json(await jobs.track('auto_translate', { languages, limit: body.limit }, actor(req),
    () => autoTranslate.run({ languages, limit: body.limit })));
}));

// POST /v1/admin/packs/build — rebuild now (normally automatic after changes).
router.post('/packs/build', asyncHandler(async (req, res) => {
  res.json(await jobs.track('build_packs', {}, actor(req), async () => {
    const built = packs.buildAll();
    return { packs: built, changed: built.filter((b) => b.changed).map((b) => `${b.id}@${b.version}`) };
  }));
}));

// POST /v1/admin/pipeline — ingest, link, auto-translate and build, in the background. Poll /v1/admin/jobs.
router.post('/pipeline', (req, res) => {
  if (jobs.isRunning()) throw new HttpError(409, 'A job is already running');
  const body = req.body || {};
  jobs.runPipeline(actor(req), { sources: body.sources, force: Boolean(body.force), limit: Number(body.limit) || 0 })
    .catch((err) => console.error('[pipeline] failed:', err.message));
  res.status(202).json({ started: true });
});

router.get('/jobs', (req, res) => res.json({ running: jobs.isRunning(), runs: jobs.listRuns(req.query.limit) }));

// ── Link issues (uncertain matches) ─────────────────────────────────────────

// GET /v1/admin/link-issues?status=open&kind=ambiguous_brand
router.get('/link-issues', (req, res) => res.json({ issues: linkIssues.list(req.query) }));

// POST /v1/admin/link-issues/:id { action: "assign", concept_id } | { action: "new" } | { action: "dismiss" }
router.post('/link-issues/:id', (req, res) => res.json({ issue: linkIssues.resolve(actor(req), req.params.id, req.body || {}) }));

// ── Reports ─────────────────────────────────────────────────────────────────

// GET /v1/admin/coverage — per language: approved, machine-only, pending review, missing.
router.get('/coverage', (req, res) => res.json(autoTranslate.coverage()));

router.get('/audit', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 1000);
  res.json({ entries: db.get().prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit) });
});

router.get('/settings', (req, res) => res.json({
  neo4j_configured: Boolean(config.neo4j.uri),
  ingest_mode: config.ingest.mode,
  ingest_sources: config.ingest.sources,
  pipeline_schedule_hours: config.pipelineScheduleHours,
  auto_translate: { provider: config.autoTranslate.provider, languages: config.autoTranslate.languages, max_per_run: config.autoTranslate.maxPerRun },
  allow_self_assign: config.allowSelfAssign,
  check_in_interval_seconds: config.checkInIntervalSeconds,
}));

module.exports = router;
