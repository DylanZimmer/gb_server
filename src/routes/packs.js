'use strict';

// Pack catalog and downloads. Any valid key can read (packs may carry licensed source data, so they are not public).
const express = require('express');
const packs = require('../services/packs');
const { requireRole } = require('../auth');
const { HttpError } = require('../util');

const router = express.Router();
router.use(requireRole());

function findVersion(id, version) {
  if (!packs.PACK_ID.test(id)) throw new HttpError(404, 'Unknown pack');
  const row = version === 'latest' ? packs.latestVersion(id) : packs.getVersion(id, version);
  if (!row) throw new HttpError(404, 'Pack version not found');
  return row;
}

// GET /v1/packs — latest version of every pack.
router.get('/', (req, res) => res.json({ packs: packs.catalog() }));

// GET /v1/packs/:id — every version of one pack.
router.get('/:id', (req, res) => {
  if (!packs.PACK_ID.test(req.params.id)) throw new HttpError(404, 'Unknown pack');
  const versions = packs.listVersions(req.params.id).map(packs.describe);
  if (!versions.length) throw new HttpError(404, 'Unknown pack');
  res.json({ id: req.params.id, versions });
});

// GET /v1/packs/:id/:version/manifest
router.get('/:id/:version/manifest', (req, res) => res.json(packs.describe(findVersion(req.params.id, req.params.version))));

// GET /v1/packs/:id/:version[?format=codex] — the pack file. Supports Range requests so downloads can resume.
router.get('/:id/:version', (req, res, next) => {
  const row = findVersion(req.params.id, req.params.version);
  const format = req.query.format === 'codex' ? 'codex' : 'native';
  const file = packs.filePath(row, format);
  if (!file) throw new HttpError(404, 'This pack has no Codex-format file (only language packs do)');
  res.set('X-Pack-Id', row.pack_id);
  res.set('X-Pack-Version', String(row.version));
  res.set('X-Pack-Sha256', format === 'codex' ? row.compat_sha256 : row.sha256);
  res.set('Content-Disposition', `attachment; filename="${row.pack_id}-${row.version}${format === 'codex' ? '.codex' : ''}.json"`);
  res.sendFile(file, { headers: { 'Content-Type': 'application/json' } }, (err) => {
    if (err && !res.headersSent) next(new HttpError(500, 'Pack file is missing on the server'));
  });
});

module.exports = router;
