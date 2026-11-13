'use strict';

// Runs once when the server starts: opens the database, loads the demo packs into an empty store,
// builds packs, and starts the scheduled pipeline when PIPELINE_SCHEDULE_HOURS is set.
const config = require('./config');
const db = require('./db/sqlite');
const terms = require('./services/terms');
const packs = require('./services/packs');
const jobs = require('./services/jobs');

function init() {
  db.get();
  if (config.seedDemoPacks && terms.countTerms() === 0) {
    const r = terms.importCodexPacks(config.seedDir);
    console.log(`[startup] imported demo language packs: ${r.inserted} terms from ${r.files} files`);
  }
  const changed = packs.buildAll().filter((p) => p.changed);
  if (changed.length) console.log(`[startup] built packs: ${changed.map((p) => `${p.id}@${p.version}`).join(', ')}`);
}

function startScheduler() {
  if (config.pipelineScheduleHours <= 0) return null;
  const timer = setInterval(() => {
    if (jobs.isRunning()) return;
    jobs.runPipeline('scheduler').catch((err) => console.error('[scheduler] pipeline failed:', err.message));
  }, config.pipelineScheduleHours * 3600 * 1000);
  timer.unref();
  console.log(`[startup] pipeline scheduled every ${config.pipelineScheduleHours} h`);
  return timer;
}

module.exports = { init, startScheduler };
