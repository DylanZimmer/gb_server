'use strict';

// Instance sync. A Codex box calls check-in whenever it is online; the reply lists what to install,
// update and remove for its assignment (country + languages). A box with no key yet enrolls first.
const express = require('express');
const config = require('../config');
const db = require('../db/sqlite');
const packs = require('../services/packs');
const apps = require('../services/apps');
const alerts = require('../services/alerts');
const tailnet = require('../tailnet');
const auth = require('../auth');
const { requireRole } = auth;
const { asyncHandler, HttpError, now, normalizeAssignment } = require('../util');

const router = express.Router();

/** The calling tailnet device, or null. Tailscale being unreachable is logged, not fatal, here. */
async function deviceOf(req) {
  try {
    return await tailnet.identify(req);
  } catch (err) {
    console.error(`[tailnet] could not identify caller: ${err.message}`);
    return null;
  }
}

// POST /v1/instances/enroll   (no key)
// Body: { assignment?: { country: "UA", languages: ["uk"] } }
// For a box with no key yet. Allowed only through `tailscale serve`, from a tailnet device tagged ENROLL_TAG;
// the server asks Tailscale which device is calling and creates (or re-keys) that device's instance.
router.post('/enroll', asyncHandler(async (req, res) => {
  if (!config.tailnet.autoEnroll) throw new HttpError(403, 'Enrollment is turned off on this server (AUTO_ENROLL); ask an admin for a key');
  if (!tailnet.callerAddr(req)) throw new HttpError(403, 'Enrollment works only through the tailnet address of the server');

  let device;
  try {
    device = await tailnet.identify(req);
  } catch (err) {
    throw new HttpError(503, `The server could not ask Tailscale who is calling: ${err.message}`);
  }
  if (!device) throw new HttpError(403, 'Tailscale does not know the calling device');
  if (!device.tags.includes(config.tailnet.enrollTag)) {
    db.audit(`tailnet:${device.node_id}`, 'instance.enroll_refused', null, { device: device.name, ip: device.ip, tags: device.tags });
    throw new HttpError(403, `This device (${device.name}) is not tagged ${config.tailnet.enrollTag}`);
  }

  const body = req.body || {};
  let assignment = null;
  if (body.assignment && config.allowSelfAssign) assignment = normalizeAssignment(body.assignment);

  const { principal, apiKey, created } = auth.enrollInstance(device, { assignment });
  const who = `tailnet:${device.node_id}`;
  db.audit(who, created ? 'instance.enroll' : 'instance.re_enroll', principal.id, { device: device.name, ip: device.ip, assignment });
  if (created) {
    void alerts.send(`New box enrolled over the tailnet: ${principal.name} (${principal.id}, ${device.ip}). Revoke it on the admin page if you don't expect it.`);
  }
  res.status(created ? 201 : 200).json({
    instance: principal,
    api_key: apiKey,
    created,
    message: principal.assignment ? null : 'Enrolled with no assignment: send one at check-in, or ask an admin to set it.',
  });
}));

// POST /v1/instances/check-in
// Body: { apps: { codex: { version?, installed: { "core": { version: 3, content_hash?, intact? }, "lang-uk": 7 },
//                          settings?: { languages: ["uk"] } } },
//         assignment?: { country: "UA", languages: ["uk"] } }
// settings are what was chosen for the app on the box's page (see services/apps.js); they override the
// assignment for that app only, e.g. Codex's language packs.
// Reply: { assignment, apps: { codex: { install, update, remove, unavailable } }, next_check_in_seconds }
// Only the apps in the request are planned for, so a box can sync one app without the others being touched.
// The old body { installed: {...} } still works (it is Codex's packs) and gets Codex's plan at the top level.
router.post('/check-in', requireRole('instance'), asyncHandler(async (req, res) => {
  const me = req.principal;
  const body = req.body || {};

  // A box's key works only from the tailnet device it belongs to.
  const device = await deviceOf(req);
  if (device) {
    const match = auth.matchDevice(me, device);
    if (match === 'mismatch') {
      db.audit(`tailnet:${device.node_id}`, 'instance.device_mismatch', me.id, { device: device.name, ip: device.ip });
      void alerts.send(`Box ${me.name} (${me.id}) checked in from a different tailnet device (${device.name}, ${device.ip}); refused.`);
      throw new HttpError(403, `This key belongs to another tailnet device. If the box was rebuilt, ask an admin to unlink its device (${me.id}).`);
    }
    if (match === 'taken') {
      db.audit(`tailnet:${device.node_id}`, 'instance.device_taken', me.id, { device: device.name, ip: device.ip });
    }
  }

  // What each app on the box has. The old shape { installed: {...} } is Codex's packs.
  const reported = body.apps && typeof body.apps === 'object' ? body.apps : { codex: { installed: body.installed || {} } };
  const legacy = !body.apps;

  let assignment = me.assignment;
  if (body.assignment) {
    if (!config.allowSelfAssign) throw new HttpError(403, 'Assignments are set by an admin on this server');
    assignment = normalizeAssignment(body.assignment);
    db.get().prepare('UPDATE principals SET assignment = ? WHERE id = ?').run(JSON.stringify(assignment), me.id);
  }

  const at = now();
  const stored = { ...me.apps };
  const plans = {};
  for (const [appId, report] of Object.entries(reported)) {
    const app = apps.get(appId);
    if (!app) {
      plans[appId] = { install: [], update: [], remove: [], unavailable: [], message: `The server does not manage an app called "${appId}"` };
      continue;
    }
    const installed = {};
    for (const [id, entry] of Object.entries((report && report.installed) || {})) {
      const have = packs.normalizeInstalled(entry);
      if (packs.PACK_ID.test(id) && Number.isInteger(have.version) && have.version > 0) installed[id] = have;
    }
    const rawSettings = report && report.settings;
    if (rawSettings != null && (typeof rawSettings !== 'object' || Array.isArray(rawSettings))) {
      throw new HttpError(400, `apps.${appId}.settings must be an object`);
    }
    const settings = rawSettings && app.normalizeSettings ? app.normalizeSettings(rawSettings) : {};
    stored[appId] = { version: report && report.version ? String(report.version).slice(0, 50) : null, installed, settings, reported_at: at };
    plans[appId] = assignment
      ? app.plan(assignment, installed, settings)
      : { install: [], update: [], remove: [], unavailable: [], message: 'No assignment yet: send one, or ask an admin to set it.' };
  }

  const codexVersions = stored.codex ? Object.fromEntries(Object.entries(stored.codex.installed).map(([id, h]) => [id, h.version])) : me.installed;
  db.get()
    .prepare('UPDATE principals SET apps = ?, installed = ?, last_check_in_at = ? WHERE id = ?')
    .run(JSON.stringify(stored), JSON.stringify(codexVersions), at, me.id);

  const base = { server_time: at, next_check_in_seconds: config.checkInIntervalSeconds, assignment: assignment || null };
  if (!assignment) base.message = 'No assignment yet: send one, or ask an admin to set it.';
  // Boxes that still send { installed } get Codex's plan at the top level, as before.
  return res.json(legacy ? { ...base, ...plans.codex, apps: plans } : { ...base, apps: plans });
}));

const STATUSES = ['ok', 'partial', 'failed', 'skipped'];
const lines = (list) => (Array.isArray(list) ? list.slice(0, 200).map((l) => String(l).slice(0, 500)) : []);
const isoOrNull = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);

// POST /v1/instances/report
// Body: { round_id, trigger?, started_at?, finished_at?, apps: { codex: { status: ok|partial|failed|skipped, changes?, errors?, detail? } } }
// Sent by the box after each sync round: what it changed for each app and whether that worked.
router.post('/report', requireRole('instance'), (req, res) => {
  const body = req.body || {};
  const roundId = String(body.round_id || '').slice(0, 64);
  if (!roundId) throw new HttpError(400, 'round_id is required');
  if (!body.apps || typeof body.apps !== 'object') throw new HttpError(400, 'apps is required');
  const insert = db.get().prepare(`INSERT OR REPLACE INTO sync_reports
      (instance_id, round_id, app, trigger, status, changes, errors, detail, started_at, finished_at, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let stored = 0;
  db.tx(() => {
    for (const [appId, r] of Object.entries(body.apps)) {
      if (!apps.APP_ID.test(appId) || !r || !STATUSES.includes(r.status)) throw new HttpError(400, `apps.${appId}: status must be one of ${STATUSES.join(', ')}`);
      insert.run(req.principal.id, roundId, appId, body.trigger ? String(body.trigger).slice(0, 20) : null, r.status,
        JSON.stringify(lines(r.changes)), JSON.stringify(lines(r.errors)), r.detail ? String(r.detail).slice(0, 500) : null,
        isoOrNull(body.started_at), isoOrNull(body.finished_at), now());
      stored += 1;
    }
    // Keep a year of history per box.
    db.get().prepare("DELETE FROM sync_reports WHERE instance_id = ? AND received_at < ?")
      .run(req.principal.id, new Date(Date.now() - 365 * 86400 * 1000).toISOString());
  });
  res.json({ stored });
});

module.exports = router;
