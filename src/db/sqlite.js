'use strict';

// Workflow store: concept registry, translations, accounts, pack versions, job runs, audit log.
// Uses Node's built-in SQLite (node:sqlite, Node 22.13+). Swap for Postgres when running more than one server.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('../config');
const { now } = require('../util');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS concepts (
  concept_id     TEXT PRIMARY KEY,
  drug_part      TEXT NOT NULL DEFAULT '',
  symptom_part   TEXT NOT NULL DEFAULT '',
  kind           TEXT NOT NULL CHECK (kind IN ('drug', 'symptom', 'drug_symptom')),
  canonical_name TEXT NOT NULL,
  canonical_key  TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (drug_part, symptom_part)
);
CREATE INDEX IF NOT EXISTS concepts_by_name ON concepts (kind, canonical_key);

CREATE TABLE IF NOT EXISTS concept_mappings (
  system      TEXT NOT NULL,
  external_id TEXT NOT NULL,
  concept_id  TEXT NOT NULL REFERENCES concepts (concept_id),
  label       TEXT,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (system, external_id)
);
CREATE INDEX IF NOT EXISTS mappings_by_concept ON concept_mappings (concept_id);

-- Hands out numbers for generated concept IDs. AUTOINCREMENT never reuses a number.
CREATE TABLE IF NOT EXISTS generated_ids (
  n          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL
);

-- Every translated name and brand name, with where it came from and its review status.
CREATE TABLE IF NOT EXISTS terms (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  concept_id   TEXT NOT NULL REFERENCES concepts (concept_id),
  term_type    TEXT NOT NULL CHECK (term_type IN ('generic', 'brand')),
  language     TEXT,
  country      TEXT,
  text         TEXT NOT NULL,
  method       TEXT NOT NULL,
  author       TEXT NOT NULL,
  submitted_by TEXT,
  confidence   REAL,
  status       TEXT NOT NULL CHECK (status IN ('machine', 'submitted', 'approved', 'rejected', 'superseded')),
  client_id    TEXT,
  note         TEXT,
  reviewer     TEXT,
  review_note  TEXT,
  reviewed_at  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS terms_by_client_id ON terms (author, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS terms_lookup ON terms (concept_id, term_type, language, country, status);
CREATE INDEX IF NOT EXISTS terms_by_status ON terms (status, language);

CREATE TABLE IF NOT EXISTS term_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  term_id    INTEGER NOT NULL REFERENCES terms (id),
  action     TEXT NOT NULL,
  actor      TEXT NOT NULL,
  old_text   TEXT,
  new_text   TEXT,
  old_status TEXT,
  new_status TEXT,
  note       TEXT,
  at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS history_by_term ON term_history (term_id);

-- People (admin, reviewer, translator) and Codex instances. Only a hash of each API key is kept.
CREATE TABLE IF NOT EXISTS principals (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('user', 'instance')),
  name             TEXT NOT NULL,
  role             TEXT NOT NULL CHECK (role IN ('admin', 'reviewer', 'translator', 'instance')),
  languages        TEXT NOT NULL DEFAULT '[]',
  assignment       TEXT,
  key_hash         TEXT NOT NULL UNIQUE,
  revoked          INTEGER NOT NULL DEFAULT 0,
  installed        TEXT,
  last_seen_at     TEXT,
  last_check_in_at TEXT,
  created_at       TEXT NOT NULL
  -- Columns added later are in PRINCIPAL_COLUMNS below, so older databases get them too.
);

CREATE TABLE IF NOT EXISTS pack_versions (
  pack_id       TEXT NOT NULL,
  version       INTEGER NOT NULL,
  kind          TEXT NOT NULL,
  content_hash  TEXT NOT NULL,
  file          TEXT NOT NULL,
  sha256        TEXT NOT NULL,
  size          INTEGER NOT NULL,
  compat_file   TEXT,
  compat_sha256 TEXT,
  compat_size   INTEGER,
  requires_core INTEGER,
  built_at      TEXT NOT NULL,
  PRIMARY KEY (pack_id, version)
);

CREATE TABLE IF NOT EXISTS job_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  job          TEXT NOT NULL,
  params       TEXT,
  status       TEXT NOT NULL,
  triggered_by TEXT,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  summary      TEXT,
  log_tail     TEXT
);

-- Matches the linker was not sure about, waiting for a person (backlog 1.2).
CREATE TABLE IF NOT EXISTS link_issues (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL CHECK (kind IN ('possible_duplicate', 'ambiguous_brand')),
  system      TEXT NOT NULL,
  external_id TEXT NOT NULL,
  name        TEXT NOT NULL,
  candidates  TEXT NOT NULL DEFAULT '[]',
  payload     TEXT,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolution  TEXT,
  resolved_by TEXT,
  resolved_at TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (kind, system, external_id)
);

-- What each box reported after each sync round: one row per app per round. The server's record of
-- which boxes are up to date, and since when.
CREATE TABLE IF NOT EXISTS sync_reports (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id  TEXT NOT NULL REFERENCES principals (id),
  round_id     TEXT NOT NULL,
  app          TEXT NOT NULL,
  trigger      TEXT,
  status       TEXT NOT NULL CHECK (status IN ('ok', 'partial', 'failed', 'skipped')),
  changes      TEXT NOT NULL DEFAULT '[]',
  errors       TEXT NOT NULL DEFAULT '[]',
  detail       TEXT,
  started_at   TEXT,
  finished_at  TEXT,
  received_at  TEXT NOT NULL,
  UNIQUE (instance_id, round_id, app)
);
CREATE INDEX IF NOT EXISTS sync_reports_by_instance ON sync_reports (instance_id, app, id);

CREATE TABLE IF NOT EXISTS audit_log (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  actor  TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  at     TEXT NOT NULL
);
`;

// Added to principals after the first release. Instances only: the tailnet device a box runs on
// (Tailscale's stable node ID, its name and IP, when it was last seen) and how the box was added.
const PRINCIPAL_COLUMNS = {
  enrolled_via: "TEXT NOT NULL DEFAULT 'admin'", // admin: created on the admin page or CLI; tailnet: enrolled itself
  tailscale_node_id: 'TEXT',
  tailscale_name: 'TEXT',
  tailscale_ip: 'TEXT',
  tailscale_seen_at: 'TEXT',
  // What each app on the box reported at its last check-in: { codex: { version, installed: {...}, reported_at } }.
  apps: 'TEXT',
};

function migrate(d) {
  const have = new Set(d.prepare('PRAGMA table_info(principals)').all().map((c) => c.name));
  for (const [name, type] of Object.entries(PRINCIPAL_COLUMNS)) {
    if (!have.has(name)) d.exec(`ALTER TABLE principals ADD COLUMN ${name} ${type}`);
  }
  // One box per tailnet device.
  d.exec(`CREATE UNIQUE INDEX IF NOT EXISTS principals_by_tailscale_node
          ON principals (tailscale_node_id) WHERE tailscale_node_id IS NOT NULL`);
}

let db = null;

function open(file = config.dbFile) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  // A server that stopped mid-job leaves runs marked "running"; mark them so they are not mistaken for live ones.
  db.prepare("UPDATE job_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'").run(now());
  return db;
}

function get() {
  return db || open();
}

function close() {
  if (db) db.close();
  db = null;
}

// Runs fn inside a transaction. Nested calls join the outer transaction.
let depth = 0;
function tx(fn) {
  const d = get();
  if (depth > 0) return fn();
  d.exec('BEGIN');
  depth += 1;
  try {
    const result = fn();
    d.exec('COMMIT');
    return result;
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  } finally {
    depth -= 1;
  }
}

function audit(actor, action, target, detail) {
  get()
    .prepare('INSERT INTO audit_log (actor, action, target, detail, at) VALUES (?, ?, ?, ?, ?)')
    .run(actor, action, target ?? null, detail === undefined ? null : JSON.stringify(detail), now());
}

module.exports = { open, get, close, tx, audit };
