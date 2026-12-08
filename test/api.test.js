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

async function call(method, url, { key, body, headers = {} } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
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

test('boxes enroll themselves over the tailnet', async () => {
  const tailnet = require('../src/tailnet');
  const config = require('../src/config');
  // Stand-in for Tailscale: the tailnet devices the test knows about.
  const devices = {
    '100.64.0.10': { StableID: 'nBOX1CNTRL', ComputedName: 'box-kyiv', Name: 'box-kyiv.example.ts.net.', Tags: ['tag:codex-box'] },
    '100.64.0.11': { StableID: 'nBOX2CNTRL', ComputedName: 'box-nairobi', Name: 'box-nairobi.example.ts.net.', Tags: ['tag:codex-box'] },
    '100.64.0.20': { StableID: 'nLAPTOPCNTRL', ComputedName: 'someones-laptop', Name: 'someones-laptop.example.ts.net.', Tags: null },
  };
  const realWhois = tailnet.whois;
  tailnet.whois = async (ip) => tailnet.toDevice(devices[ip] ? { Node: devices[ip] } : null, ip);
  // `tailscale serve` connects from 127.0.0.1 (in TAILSCALE_SERVE_FROM by default) and sets X-Forwarded-For.
  const from = (ip) => ({ 'X-Forwarded-For': ip });
  const ua = { country: 'UA', languages: ['uk'] };

  try {
    // Not through `tailscale serve`, untagged and unknown devices are refused.
    assert.equal((await call('POST', '/v1/instances/enroll', { body: {} })).status, 403);
    const laptop = await call('POST', '/v1/instances/enroll', { body: {}, headers: from('100.64.0.20') });
    assert.equal(laptop.status, 403);
    assert.match(laptop.json.error, /not tagged tag:codex-box/);
    assert.equal((await call('POST', '/v1/instances/enroll', { body: {}, headers: from('100.64.0.99') })).status, 403);

    // A tagged box enrolls, and its key works from its own device.
    const enrolled = await call('POST', '/v1/instances/enroll', { body: { assignment: ua }, headers: from('100.64.0.10') });
    assert.equal(enrolled.status, 201);
    assert.equal(enrolled.json.created, true);
    const box = enrolled.json.instance;
    assert.match(box.id, /^i_[0-9a-f]{10}$/);
    assert.equal(box.name, 'box-kyiv');
    assert.equal(box.enrolled_via, 'tailnet');
    assert.deepEqual(box.assignment, ua);
    assert.equal(box.tailnet.node_id, 'nBOX1CNTRL');
    let key = enrolled.json.api_key;
    const checkIn = await call('POST', '/v1/instances/check-in', { key, body: { installed: {} }, headers: from('100.64.0.10') });
    assert.equal(checkIn.status, 200);
    assert.deepEqual(checkIn.json.install.map((p) => p.id), ['core', 'lang-uk', 'country-UA']);

    // Enrolling again from the same device: same instance, new key; the old key stops working.
    const again = await call('POST', '/v1/instances/enroll', { body: {}, headers: from('100.64.0.10') });
    assert.equal(again.status, 200);
    assert.equal(again.json.created, false);
    assert.equal(again.json.instance.id, box.id);
    assert.equal((await call('POST', '/v1/instances/check-in', { key, body: {}, headers: from('100.64.0.10') })).status, 401);
    key = again.json.api_key;

    // The key from another tailnet device is refused.
    const stolen = await call('POST', '/v1/instances/check-in', { key, body: {}, headers: from('100.64.0.11') });
    assert.equal(stolen.status, 403);
    assert.match(stolen.json.error, /another tailnet device/);

    // After an admin unlinks it (a rebuilt box), it is tied to the device it checks in from next.
    assert.equal((await call('PATCH', `/v1/admin/principals/${box.id}`, { key: ADMIN, body: { tailnet: null } })).status, 200);
    assert.equal((await call('POST', '/v1/instances/check-in', { key, body: {}, headers: from('100.64.0.11') })).status, 200);
    let listed = (await call('GET', '/v1/admin/instances', { key: ADMIN })).json.instances.find((i) => i.id === box.id);
    assert.equal(listed.tailnet.node_id, 'nBOX2CNTRL');
    assert.equal(listed.tailnet.ip, '100.64.0.11');

    // A box added by hand is tied to its device at its first check-in through the tailnet.
    const manual = await call('POST', '/v1/admin/instances', { key: ADMIN, body: { name: 'Hand-made', assignment: ua } });
    assert.equal(manual.json.instance.enrolled_via, 'admin');
    assert.equal(manual.json.instance.tailnet, null);
    assert.equal((await call('POST', '/v1/instances/check-in', { key: manual.json.api_key, body: {} })).status, 200, 'works off the tailnet');
    // box-nairobi's device already belongs to the first box: nothing is recorded, but the check-in works.
    assert.equal((await call('POST', '/v1/instances/check-in', { key: manual.json.api_key, body: {}, headers: from('100.64.0.11') })).status, 200);
    listed = (await call('GET', '/v1/admin/instances', { key: ADMIN })).json.instances.find((i) => i.id === manual.json.instance.id);
    assert.equal(listed.tailnet, null);

    // A revoked box can't enroll back in.
    await call('PATCH', `/v1/admin/principals/${box.id}`, { key: ADMIN, body: { revoked: true } });
    const revoked = await call('POST', '/v1/instances/enroll', { body: {}, headers: from('100.64.0.11') });
    assert.equal(revoked.status, 403);
    assert.match(revoked.json.error, /revoked/);

    // Turned off: nobody enrolls.
    config.tailnet.autoEnroll = false;
    assert.equal((await call('POST', '/v1/instances/enroll', { body: {}, headers: from('100.64.0.10') })).status, 403);
    config.tailnet.autoEnroll = true;

    // Tailscale unreachable: enrollment fails clearly, check-ins keep working.
    tailnet.whois = async () => { throw new Error('tailscaled is not running'); };
    const down = await call('POST', '/v1/instances/enroll', { body: {}, headers: from('100.64.0.10') });
    assert.equal(down.status, 503);
    assert.equal((await call('POST', '/v1/instances/check-in', { key: manual.json.api_key, body: {}, headers: from('100.64.0.10') })).status, 200);

    const actions = (await call('GET', '/v1/admin/audit', { key: ADMIN })).json;
    const names = JSON.stringify(actions);
    for (const a of ['instance.enroll', 'instance.re_enroll', 'instance.enroll_refused', 'instance.device_mismatch']) assert.ok(names.includes(a), a);
  } finally {
    tailnet.whois = realWhois;
  }
});

test('only `tailscale serve` may name the caller', () => {
  const { callerAddr } = require('../src/tailnet');
  const req = (remoteAddress, xff) => ({ socket: { remoteAddress }, get: (h) => (h.toLowerCase() === 'x-forwarded-for' ? xff : undefined) });
  assert.equal(callerAddr(req('127.0.0.1', '100.64.0.10')), '100.64.0.10');
  assert.equal(callerAddr(req('::ffff:127.0.0.1', '100.64.0.10')), '100.64.0.10');
  assert.equal(callerAddr(req('::1', 'fd7a:115c:a1e0::1')), 'fd7a:115c:a1e0::1');
  assert.equal(callerAddr(req('172.31.250.7', '100.64.0.10')), null, 'another container');
  assert.equal(callerAddr(req('100.64.0.20', '100.64.0.10')), null, 'a direct tailnet connection');
  assert.equal(callerAddr(req('127.0.0.1', undefined)), null);
  assert.equal(callerAddr(req('127.0.0.1', 'not-an-ip')), null);
});

test('per-app check-in closes the gap: missing, newer, different and damaged packs', async () => {
  const inst = await call('POST', '/v1/admin/instances', { key: ADMIN, body: { name: 'Gap box', assignment: { country: 'UA', languages: ['uk'] } } });
  const key = inst.json.api_key;
  const checkIn = (apps) => call('POST', '/v1/instances/check-in', { key, body: { apps } });

  // Nothing installed: everything is missing, in install order, with Codex's file for the language pack.
  const first = await checkIn({ codex: { version: '1.0.0', installed: {} } });
  assert.equal(first.status, 200);
  assert.equal(first.json.install, undefined, 'new-style replies have only apps');
  const plan = first.json.apps.codex;
  assert.deepEqual(plan.install.map((p) => [p.id, p.reason, p.position]), [['core', 'missing', 0], ['lang-uk', 'missing', 1], ['country-UA', 'missing', 2]]);
  const langUk = plan.install.find((p) => p.id === 'lang-uk');
  assert.equal(langUk.file.url, langUk.codex_url);
  assert.equal(langUk.file.sha256, langUk.codex_sha256);
  const core = plan.install.find((p) => p.id === 'core');
  assert.equal(core.file.url, core.url);
  assert.match(core.content_hash, /^[0-9a-f]{64}$/);

  const latest = Object.fromEntries(plan.install.map((p) => [p.id, p]));
  const exact = (id) => ({ version: latest[id].version, content_hash: latest[id].content_hash, intact: true });

  // Up to date, reported with fingerprints: nothing to do.
  const same = await checkIn({ codex: { installed: { core: exact('core'), 'lang-uk': exact('lang-uk'), 'country-UA': exact('country-UA') } } });
  assert.deepEqual([same.json.apps.codex.install, same.json.apps.codex.update, same.json.apps.codex.remove], [[], [], []]);

  // Older, higher (server restored from a backup), same number with other content, damaged, extra.
  const gap = await checkIn({ codex: { installed: {
    core: { version: latest.core.version + 5, content_hash: latest.core.content_hash },
    'lang-uk': { version: latest['lang-uk'].version, content_hash: 'f'.repeat(64) },
    'country-UA': { ...exact('country-UA'), intact: false },
    'lang-ru': 2,
  } } });
  const g = gap.json.apps.codex;
  assert.deepEqual(g.update.map((p) => [p.id, p.reason]), [['core', 'version_differs'], ['lang-uk', 'content_differs'], ['country-UA', 'damaged']]);
  assert.equal(g.update[0].from_version, latest.core.version + 5);
  assert.deepEqual(g.remove, ['lang-ru']);

  // An older version is a plain update (the demo packs may all be at version 1, so make core look older
  // by reporting the box one version below the server's: pretend the server is a version ahead).
  db.get().prepare("UPDATE pack_versions SET version = version + 1 WHERE pack_id = 'core'").run();
  const older = await checkIn({ codex: { installed: { core: exact('core'), 'lang-uk': exact('lang-uk'), 'country-UA': exact('country-UA') } } });
  assert.deepEqual(older.json.apps.codex.update.map((p) => [p.id, p.reason, p.from_version]), [['core', 'newer_version', latest.core.version]]);
  db.get().prepare("UPDATE pack_versions SET version = version - 1 WHERE pack_id = 'core'").run();

  // Codex's language packs chosen on the box's page replace the assignment's languages, for Codex only.
  const chosen = await checkIn({ codex: { installed: { core: exact('core'), 'lang-uk': exact('lang-uk'), 'country-UA': exact('country-UA') }, settings: { languages: ['ru', 'en', 'ru'] } } });
  assert.equal(chosen.status, 200);
  assert.deepEqual(chosen.json.apps.codex.install.map((p) => p.id), ['lang-en', 'lang-ru']);
  assert.deepEqual(chosen.json.apps.codex.remove, ['lang-uk']);
  assert.deepEqual(chosen.json.assignment.languages, ['uk'], 'the box assignment is unchanged');
  const none = await checkIn({ codex: { installed: { core: exact('core'), 'lang-uk': exact('lang-uk'), 'country-UA': exact('country-UA') }, settings: { languages: [] } } });
  assert.deepEqual([none.json.apps.codex.install, none.json.apps.codex.remove], [[], ['lang-uk']]);
  assert.equal((await checkIn({ codex: { installed: {}, settings: { languages: ['not a code'] } } })).status, 400);
  assert.equal((await checkIn({ codex: { installed: {}, settings: ['uk'] } })).status, 400);
  const storedSettings = (await call('GET', '/v1/admin/instances', { key: ADMIN })).json.instances.find((i) => i.id === inst.json.instance.id);
  assert.deepEqual(storedSettings.apps.codex.settings, { languages: [] });

  // Unknown apps get a message, and checking in one app keeps what the server knows about the others.
  const other = await checkIn({ notes: { installed: {} } });
  assert.match(other.json.apps.notes.message, /does not manage an app called "notes"/);
  const listed = (await call('GET', '/v1/admin/instances', { key: ADMIN })).json.instances.find((i) => i.id === inst.json.instance.id);
  assert.equal(listed.apps.codex.installed.core.version, latest.core.version, 'codex inventory kept');
  assert.equal(listed.apps.codex.installed.core.content_hash, latest.core.content_hash);
  assert.deepEqual(listed.installed, Object.fromEntries(Object.entries(listed.apps.codex.installed).map(([id, h]) => [id, h.version])));

  // Sync reports: the server's record of which boxes are up to date, per app.
  const report = (roundId, status, extra = {}) => call('POST', '/v1/instances/report', { key, body: {
    round_id: roundId, trigger: 'schedule', started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
    apps: { codex: { status, changes: ['installed core@1'], errors: status === 'ok' ? [] : ['lang-uk@9: checksum mismatch'], ...extra } },
  } });
  assert.equal((await report('r1', 'ok')).status, 200);
  assert.equal((await report('r2', 'partial')).status, 200);
  assert.equal((await report('r2', 'partial')).status, 200, 'sending the same round again replaces it');
  assert.equal((await report('r3', 'weird')).status, 400);
  assert.equal((await call('POST', '/v1/instances/report', { key, body: { apps: {} } })).status, 400);
  const withSync = (await call('GET', '/v1/admin/instances', { key: ADMIN })).json.instances.find((i) => i.id === inst.json.instance.id);
  assert.equal(withSync.last_sync.codex.status, 'partial');
  assert.deepEqual(withSync.last_sync.codex.errors, ['lang-uk@9: checksum mismatch']);
  assert.ok(withSync.last_sync.codex.last_ok_at, 'last fully up-to-date time is kept');
  const history = await call('GET', `/v1/admin/instances/${inst.json.instance.id}/reports`, { key: ADMIN });
  assert.deepEqual(history.json.reports.map((r) => [r.round_id, r.status]), [['r2', 'partial'], ['r1', 'ok']]);
});
