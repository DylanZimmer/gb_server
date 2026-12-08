'use strict';

// All settings come from environment variables (or gb_server/.env). See .env.example.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile); // never overrides variables already set

const env = process.env;
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};
const bool = (v, d) => (v === undefined || v === '' ? d : ['1', 'true', 'yes'].includes(String(v).toLowerCase()));
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));

const dataDir = path.resolve(ROOT, env.DATA_DIR || 'data');

module.exports = {
  root: ROOT,
  version: readJson('package.json').version,
  port: env.PORT || '3000',
  logRequests: bool(env.LOG_REQUESTS, true),

  dataDir,
  dbFile: path.join(dataDir, 'codex_server.db'),
  packsDir: path.join(dataDir, 'packs'),
  dumpsDir: path.join(dataDir, 'dumps'),
  seedDir: path.join(ROOT, 'seed', 'demo_language_packs'),
  seedDemoPacks: bool(env.SEED_DEMO_PACKS, true),

  adminApiKey: env.ADMIN_API_KEY || '',
  allowSelfAssign: bool(env.ALLOW_SELF_ASSIGN, true),
  checkInIntervalSeconds: int(env.CHECK_IN_INTERVAL_SECONDS, 6 * 3600),

  // Boxes on the tailnet. See docs/REFERENCE.md, "Access through Tailscale" and "Box enrollment".
  tailnet: {
    // A box with no key may enroll itself if it is a tailnet device with this tag.
    autoEnroll: bool(env.AUTO_ENROLL, true),
    enrollTag: env.ENROLL_TAG || 'tag:codex-box',
    // How the server asks Tailscale who is calling: socket (tailscaled's local API), cli (`tailscale whois`), off.
    whois: (env.TAILSCALE_WHOIS || (process.platform === 'win32' ? 'cli' : 'socket')).toLowerCase(),
    socket: env.TAILSCALED_SOCKET || '/var/run/tailscale/tailscaled.sock',
    cli: env.TAILSCALE_BIN || 'tailscale',
    // Where `tailscale serve` connects from. Only these may say who the caller is (X-Forwarded-For).
    // IPs or IPv4 CIDRs; in Docker this is the compose network's gateway (see docker-compose.yml).
    serveFrom: list(env.TAILSCALE_SERVE_FROM || '127.0.0.1,::1'),
  },

  neo4j: {
    uri: env.NEO4J_URI || '',
    user: env.NEO4J_USER || 'neo4j',
    password: env.NEO4J_PASSWORD || '',
    database: env.NEO4J_DB || 'neo4j',
  },

  python: {
    bin: env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3'),
    dir: path.join(ROOT, 'python'),
  },

  ingest: {
    sources: list(env.INGEST_SOURCES || 'rxnorm,drugbank,icd11,snomed'),
    // local:    the server starts `python -m ingest` itself (development, no Docker).
    // external: imports run in the separate ingest container (scripts/run-ingest.sh); the server only links and builds.
    mode: (env.INGEST_MODE || 'local').toLowerCase() === 'external' ? 'external' : 'local',
  },
  pipelineScheduleHours: int(env.PIPELINE_SCHEDULE_HOURS, 0),

  autoTranslate: {
    provider: (env.AUTO_TRANSLATE_PROVIDER || 'none').toLowerCase(),
    languages: list(env.AUTO_TRANSLATE_LANGUAGES),
    sourceLanguage: env.AUTO_TRANSLATE_SOURCE_LANGUAGE || 'en',
    maxPerRun: int(env.AUTO_TRANSLATE_MAX_PER_RUN, 500),
    batchSize: int(env.AUTO_TRANSLATE_BATCH_SIZE, 50),
    machineConfidence: Number(env.MACHINE_CONFIDENCE || 0.5),
    googleApiKey: env.GOOGLE_TRANSLATE_API_KEY || '',
  },

  packRebuildDelayMs: int(env.PACK_REBUILD_DELAY_MS, 5000),

  // A failed job posts { text } here: works with Slack, Teams, Discord and most chat/webhook tools.
  alertWebhookUrl: env.ALERT_WEBHOOK_URL || '',

  locales: readJson('config/locales.json'),
  fallbacks: readJson('config/fallbacks.json'),
  synonyms: readJson('config/synonyms.json').groups,
};
