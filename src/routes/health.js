'use strict';

const express = require('express');
const config = require('../config');
const db = require('../db/sqlite');
const neo = require('../db/neo4j');
const jobs = require('../services/jobs');
const { asyncHandler } = require('../util');

const router = express.Router();

// GET /v1/health — public. neo4j is null when NEO4J_URI is not set.
router.get('/', asyncHandler(async (req, res) => {
  const counts = db.get()
    .prepare(`SELECT (SELECT count(*) FROM concepts) AS concepts, (SELECT count(*) FROM terms) AS terms,
                     (SELECT count(DISTINCT pack_id) FROM pack_versions) AS packs,
                     (SELECT count(*) FROM link_issues WHERE status = 'open') AS open_link_issues`)
    .get();
  const running = jobs.isRunning();
  res.json({
    status: 'ok',
    version: config.version,
    neo4j: await neo.ping(),
    auto_translate_provider: config.autoTranslate.provider,
    running_job: running ? { id: running.id, job: running.job } : null,
    ...counts,
  });
}));

module.exports = router;
