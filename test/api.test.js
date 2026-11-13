'use strict';

// End-to-end test of the server without Neo4j: demo data -> packs -> instance sync ->
// translator submission -> review -> new pack version -> reassignment -> auto-translate (echo provider).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-server-test-'));
Object.assign(process.env, {
  DATA_DIR: tmp,
  ADMIN_API_KEY: 'test-admin-key',
  SEED_DEMO_PACKS: 'true',
  NEO4J_URI: '',
  AUTO_TRANSLATE_PROVIDER: 'echo',
  AUTO_TRANSLATE_LANGUAGES: 'sw',
  LOG_REQUESTS: 'false',
  PACK_REBUILD_DELAY_MS: '60000',
});

const app = require('../app');
const startup = require('../src/startup');
const db = require('../src/db/sqlite');

let server;
let base;

async function call(method, url, { key, body } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

const ADMIN = 'test-admin-key';

before(async () => {
  startup.init();
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('full flow', async () => {
  const health = await call('GET', '/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.neo4j, null);
  assert.ok(health.json.terms > 0, 'demo packs were imported');
  const adminPage = await call('GET', '/admin/');
  assert.equal(adminPage.status, 200);
  assert.match(adminPage.text, /Codex server admin/);

  assert.equal((await call('GET', '/v1/packs')).status, 401);
  assert.equal((await call('GET', '/v1/packs', { key: 'wrong' })).status, 401);

  const catalog = await call('GET', '/v1/packs', { key: ADMIN });
  const ids = catalog.json.packs.map((p) => p.id);
  for (const id of ['core', 'lang-en', 'lang-uk', 'country-UA', 'country-US']) assert.ok(ids.includes(id), `${id} built`);

  // Concepts: every demo canonical name got a permanent ID.
  const ibu = await call('GET', '/v1/concepts?q=ibuprofen', { key: ADMIN });
  const ibuprofen = ibu.json.concepts.find((c) => c.canonical_name === 'Ibuprofen');
  assert.match(ibuprofen.concept_id, /^CX-GD\d+-$/);

  // Instance in Ukraine.
  const inst = await call('POST', '/v1/admin/instances', { key: ADMIN, body: { name: 'Kyiv clinic', assignment: { country: 'ua', languages: ['UK'] } } });
  assert.equal(inst.status, 201);
  const instKey = inst.json.api_key;

  const first = await call('POST', '/v1/instances/check-in', { key: instKey, body: { installed: {} } });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json.install.map((p) => p.id), ['core', 'lang-uk', 'country-UA']);

  // Download lang-uk and check the checksum; the Codex-format file has the shape Codex's /packs/load expects.
  const langUk = first.json.install.find((p) => p.id === 'lang-uk');
  const file = await call('GET', langUk.url, { key: instKey });
  assert.equal(crypto.createHash('sha256').update(file.text).digest('hex'), langUk.sha256);
  assert.equal(file.json.manifest.id, 'lang-uk');
  const compat = await call('GET', langUk.codex_url, { key: instKey });
  assert.equal(compat.json.language.code, 'uk');
  assert.equal(compat.json.manifest.id, 'lang-uk');
  assert.equal(compat.json.manifest.format, 'codex-compat/1');
  const ibuCompat = compat.json.terms.find((t) => t.canonical === 'Ibuprofen');
  assert.ok(ibuCompat.entries.some((e) => e.country === 'UA' && e.brand === 'Ібуфен'));

  // Range request (resumable download).
  const partial = await fetch(base + langUk.url, { headers: { Authorization: `Bearer ${instKey}`, Range: 'bytes=0-9' } });
  assert.equal(partial.status, 206);

  const installed = Object.fromEntries(first.json.install.map((p) => [p.id, p.version]));
  const second = await call('POST', '/v1/instances/check-in', { key: instKey, body: { installed } });
  assert.deepEqual([second.json.install, second.json.update, second.json.remove], [[], [], []]);

  // Translator submits a correction; a retry of the same client_id is a duplicate.
  const tr = await call('POST', '/v1/admin/users', { key: ADMIN, body: { name: 'Olena', role: 'translator', languages: ['uk'] } });
  const trKey = tr.json.api_key;
  const item = { client_id: 'outbox-1', canonical: 'Ibuprofen', language: 'uk', country: 'UA', text: 'Ібупрофен (новий)' };
  const sub = await call('POST', '/v1/submissions', { key: trKey, body: { submissions: [item, { ...item, client_id: 'x', language: 'fr' }] } });
  assert.equal(sub.status, 201);
  assert.equal(sub.json.results[0].result, 'accepted');
  assert.equal(sub.json.results[1].result, 'rejected', 'translator is not set up for French');
  const again = await call('POST', '/v1/submissions', { key: trKey, body: { submissions: [item] } });
  assert.equal(again.json.results[0].result, 'duplicate');
  const termId = sub.json.results[0].term_id;

  // Instances can submit too (offline outbox).
  const instSub = await call('POST', '/v1/submissions', { key: instKey, body: { submissions: [{ ...item, client_id: 'dev-1', submitted_by: 'Nurse Iryna' }] } });
  assert.equal(instSub.json.results[0].result, 'accepted');

  // Translators cannot review; reviewers cannot review outside their languages.
  assert.equal((await call('POST', `/v1/review/terms/${termId}`, { key: trKey, body: { action: 'approve' } })).status, 403);
  const rv = await call('POST', '/v1/admin/users', { key: ADMIN, body: { name: 'Petro', role: 'reviewer', languages: ['uk'] } });
  const rvKey = rv.json.api_key;
  const queue = await call('GET', '/v1/review/queue?language=uk', { key: rvKey });
  const queued = queue.json.items.find((i) => i.id === termId);
  assert.equal(queued.current.text, 'Ібупрофен');

  const approved = await call('POST', `/v1/review/terms/${termId}`, { key: rvKey, body: { action: 'approve', note: 'ok' } });
  assert.equal(approved.json.term.status, 'approved');
  const rejected = await call('POST', `/v1/review/terms/${instSub.json.results[0].term_id}`, { key: rvKey, body: { action: 'reject' } });
  assert.equal(rejected.json.term.status, 'rejected');

  const hist = await call('GET', `/v1/review/terms/${termId}/history`, { key: rvKey });
  assert.deepEqual(hist.json.history.map((h) => h.action), ['create', 'approve']);

  // Rebuild: lang-uk gets a new version with the approved name; the instance is told to update.
  const build = await call('POST', '/v1/admin/packs/build', { key: ADMIN });
  assert.ok(build.json.changed.includes(`lang-uk@${langUk.version + 1}`));
  const third = await call('POST', '/v1/instances/check-in', { key: instKey, body: { installed } });
  assert.deepEqual(third.json.update.map((p) => p.id), ['lang-uk']);
  const newPack = await call('GET', third.json.update[0].url, { key: instKey });
  const uaIbu = newPack.json.terms.find((t) => t.canonical === 'Ibuprofen' && t.country === 'UA');
  assert.equal(uaIbu.text, 'Ібупрофен (новий)');

  // Reassigned to Kenya: Ukrainian packs are removed; Swahili does not exist yet.
  const kenya = await call('POST', '/v1/instances/check-in', { key: instKey, body: { installed, assignment: { country: 'KE', languages: ['sw'] } } });
  assert.deepEqual(kenya.json.remove, ['country-UA', 'lang-uk']);
  assert.deepEqual(kenya.json.unavailable, ['lang-sw', 'country-KE']);

  // Auto-translate fills Swahili (echo provider in tests), then the pack exists.
  const auto = await call('POST', '/v1/admin/auto-translate', { key: ADMIN, body: {} });
  assert.equal(auto.json.results[0].language, 'sw');
  assert.ok(auto.json.results[0].added > 0);
  await call('POST', '/v1/admin/packs/build', { key: ADMIN });
  const kenya2 = await call('POST', '/v1/instances/check-in', { key: instKey, body: { installed: { core: installed.core } } });
  assert.ok(kenya2.json.install.some((p) => p.id === 'lang-sw'));

  const coverage = await call('GET', '/v1/admin/coverage', { key: ADMIN });
  const sw = coverage.json.languages.find((l) => l.language === 'sw');
  assert.equal(sw.missing, 0);

  // Revoked instance is refused.
  await call('PATCH', `/v1/admin/principals/${inst.json.instance.id}`, { key: ADMIN, body: { revoked: true } });
  assert.equal((await call('POST', '/v1/instances/check-in', { key: instKey, body: {} })).status, 401);

  // Ingest without Neo4j is a clear error, not a crash.
  assert.equal((await call('POST', '/v1/admin/ingest', { key: ADMIN, body: {} })).status, 503);
});

test('synonyms, brand rules and the link-issue queue', async () => {
  const concepts = require('../src/services/concepts');
  const { chooseBrandParent } = require('../src/services/linker');
  const issues = require('../src/services/linkIssues');

  // The demo data has "Paracetamol"; RxNorm and DrugBank call it "acetaminophen".
  const para = concepts.findByName('drug', 'Paracetamol');
  assert.equal(concepts.findByName('drug', 'Acetaminophen').concept_id, para.concept_id);

  // Combination brands go to the combination; a salt form does not hide the main ingredient.
  assert.equal(chooseBrandParent([{ id: '1', tty: 'IN' }, { id: '2', tty: 'IN' }, { id: '3', tty: 'MIN' }]).id, '3');
  assert.equal(chooseBrandParent([{ id: '1', tty: 'IN' }, { id: '9', tty: 'PIN' }]).id, '1');
  assert.equal(chooseBrandParent([{ id: '1', tty: 'IN' }, { id: '2', tty: 'IN' }]), null);

  // An ambiguous brand assigned by a person becomes a US brand of that concept.
  issues.record('ambiguous_brand', 'rxnorm-brand', 'B1', 'Combo Brand', [para.concept_id], { source: 'rxnorm', country: 'US' });
  const brandIssue = issues.list({ kind: 'ambiguous_brand' })[0];
  assert.equal(brandIssue.candidates[0].canonical_name, 'Paracetamol');
  assert.equal(issues.resolve('user:test', brandIssue.id, { action: 'assign', concept_id: para.concept_id }).status, 'resolved');
  assert.equal(concepts.findByMapping('rxnorm-brand', 'B1').concept_id, para.concept_id);
  assert.throws(() => issues.resolve('user:test', brandIssue.id, { action: 'dismiss' }), /already resolved/);

  // A "different drug" decision gets its own concept, keyed by its own RxCUI.
  issues.record('possible_duplicate', 'rxnorm', '777', 'Paracetamol', [para.concept_id], { kind: 'drug' });
  const dup = issues.list({ kind: 'possible_duplicate' })[0];
  assert.equal(issues.resolve('user:test', dup.id, { action: 'new' }).resolution.concept_id, 'CX-RX777-');

  const res = await call('GET', '/v1/admin/link-issues?status=resolved', { key: ADMIN });
  assert.equal(res.json.issues.length, 2);
});

test('concept IDs are stable and follow the source priority', () => {
  const concepts = require('../src/services/concepts');
  const a = concepts.ensureConcept({ kind: 'drug', name: 'Testamol', mappings: [{ system: 'rxnorm', id: '999001' }] });
  assert.equal(a.concept.concept_id, 'CX-RX999001-');
  const b = concepts.ensureConcept({ kind: 'drug', name: 'testamol', mappings: [{ system: 'drugbank', id: 'DB99999' }] });
  assert.equal(b.concept.concept_id, a.concept.concept_id, 'same name -> same concept, new mapping added');
  assert.equal(concepts.findByMapping('drugbank', 'DB99999').concept_id, a.concept.concept_id);
  const fever = concepts.ensureConcept({ kind: 'symptom', name: 'Fever', mappings: [{ system: 'icd11', id: 'MG26' }] });
  assert.equal(fever.concept.concept_id, 'CX--ICDMG26');
  assert.equal(concepts.ensurePair(a.concept.concept_id, fever.concept.concept_id).concept_id, 'CX-RX999001-ICDMG26');
});
