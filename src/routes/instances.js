'use strict';

// Instance sync. A Codex instance calls check-in whenever it is online; the reply lists what to install,
// update and remove for its assignment (country + languages).
const express = require('express');
const config = require('../config');
const db = require('../db/sqlite');
const packs = require('../services/packs');
const { requireRole } = require('../auth');
const { HttpError, now, normalizeAssignment } = require('../util');

const router = express.Router();

// POST /v1/instances/check-in
// Body: { installed: { "core": 3, "lang-uk": 7 }, assignment?: { country: "UA", languages: ["uk"] }, codex_version? }
router.post('/check-in', requireRole('instance'), (req, res) => {
  const me = req.principal;
  const body = req.body || {};
  const installed = {};
  for (const [id, v] of Object.entries(body.installed || {})) {
    if (packs.PACK_ID.test(id) && Number.isInteger(Number(v)) && Number(v) > 0) installed[id] = Number(v);
  }

  let assignment = me.assignment;
  if (body.assignment) {
    if (!config.allowSelfAssign) throw new HttpError(403, 'Assignments are set by an admin on this server');
    assignment = normalizeAssignment(body.assignment);
    db.get().prepare('UPDATE principals SET assignment = ? WHERE id = ?').run(JSON.stringify(assignment), me.id);
  }
  db.get()
    .prepare('UPDATE principals SET installed = ?, last_check_in_at = ? WHERE id = ?')
    .run(JSON.stringify(installed), now(), me.id);

  const base = { server_time: now(), next_check_in_seconds: config.checkInIntervalSeconds };
  if (!assignment) {
    return res.json({ ...base, assignment: null, install: [], update: [], remove: [], unavailable: [],
      message: 'No assignment yet: send one, or ask an admin to set it.' });
  }
  return res.json({ ...base, assignment, ...packs.planFor(assignment, installed) });
});

module.exports = router;
