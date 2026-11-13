'use strict';

// Translator submissions. Instances send what their translators queued while offline;
// translators with internet access can send directly.
const express = require('express');
const terms = require('../services/terms');
const { requireRole } = require('../auth');

const router = express.Router();

// POST /v1/submissions
// Body: { submissions: [{ client_id, concept_id | canonical, language, country?, type?: "generic"|"brand",
//                         text, note?, submitted_by? }] }
// Sending the same client_id again returns "duplicate", so an outbox can safely retry.
router.post('/', requireRole('translator', 'instance', 'reviewer', 'admin'), (req, res) => {
  const results = terms.submit(req.principal, (req.body || {}).submissions);
  const status = results.some((r) => r.result === 'accepted') ? 201 : 200;
  res.status(status).json({ results });
});

// GET /v1/submissions?status=submitted — your own submissions and what reviewers decided.
router.get('/', requireRole('translator', 'instance', 'reviewer', 'admin'), (req, res) => {
  res.json({ submissions: terms.listOwn(req.principal, req.query) });
});

module.exports = router;
