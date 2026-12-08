'use strict';

// Pack builder and pack catalog.
//   core          concept IDs, canonical names, ID mappings, language/country lists, fallback chains. Every instance.
//   lang-<code>   generic names in one language (approved, else machine). Instances assigned that language.
//   country-<CC>  approved brand names sold in one country. Instances assigned that country.
// A pack gets a new version only when its content changes, so rebuilding everything is cheap and safe.
// Language packs are also written in today's Codex pack format (<version>.codex.json), which current
// Codex can load unchanged through its POST /packs/load endpoint.
const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('../db/sqlite');
const { now, sha256 } = require('../util');

const PACK_ID = /^(core|lang-[a-z]{2,3}|country-[A-Z]{2})$/;

const latestVersion = (packId) =>
  db.get().prepare('SELECT * FROM pack_versions WHERE pack_id = ? ORDER BY version DESC LIMIT 1').get(packId) || null;
const getVersion = (packId, version) =>
  db.get().prepare('SELECT * FROM pack_versions WHERE pack_id = ? AND version = ?').get(packId, Number(version)) || null;
const listVersions = (packId) =>
  db.get().prepare('SELECT * FROM pack_versions WHERE pack_id = ? ORDER BY version DESC').all(packId);
const publishedIds = (prefix) =>
  db.get().prepare('SELECT DISTINCT pack_id FROM pack_versions WHERE pack_id LIKE ?').all(`${prefix}%`).map((r) => r.pack_id);

function describe(row) {
  if (!row) return null;
  const url = `/v1/packs/${row.pack_id}/${row.version}`;
  return {
    id: row.pack_id,
    kind: row.kind,
    version: row.version,
    sha256: row.sha256,
    size: row.size,
    requires_core: row.requires_core,
    built_at: row.built_at,
    content_hash: row.content_hash,
    url,
    codex_url: row.compat_file ? `${url}?format=codex` : null,
    codex_sha256: row.compat_sha256 || null,
  };
}

function catalog() {
  const rows = db.get()
    .prepare(`SELECT p.* FROM pack_versions p
              JOIN (SELECT pack_id, max(version) AS v FROM pack_versions GROUP BY pack_id) m
                ON m.pack_id = p.pack_id AND m.v = p.version
              ORDER BY p.pack_id`)
    .all();
  return rows.map(describe);
}

function languageInfo(code) {
  const l = config.locales.languages[code];
  return { code, name: l ? l.name : code, countries: l ? [...l.countries].sort() : [] };
}

function buildCoreContent() {
  const rows = db.get().prepare('SELECT concept_id, kind, canonical_name FROM concepts ORDER BY concept_id').all();
  const maps = new Map();
  for (const m of db.get().prepare('SELECT concept_id, system, external_id FROM concept_mappings ORDER BY concept_id, system, external_id').all()) {
    if (!maps.has(m.concept_id)) maps.set(m.concept_id, []);
    maps.get(m.concept_id).push({ system: m.system, id: m.external_id });
  }
  return {
    concepts: rows.map((r) => ({ concept_id: r.concept_id, kind: r.kind, canonical: r.canonical_name, mappings: maps.get(r.concept_id) || [] })),
    languages: Object.keys(config.locales.languages).sort().map(languageInfo),
    countries: Object.entries(config.locales.countries).sort(([a], [b]) => a.localeCompare(b)).map(([code, name]) => ({ code, name })),
    fallbacks: config.fallbacks,
  };
}

function approvedBrands(where, params) {
  return db.get()
    .prepare(`SELECT DISTINCT t.concept_id, c.canonical_name, t.country, t.language, t.text, t.method
              FROM terms t JOIN concepts c USING (concept_id)
              WHERE t.term_type = 'brand' AND t.status = 'approved' AND ${where}
              ORDER BY c.canonical_key, t.country, t.text, t.language`)
    .all(...params);
}

function buildLanguageContent(code) {
  const rows = db.get()
    .prepare(`SELECT t.concept_id, c.canonical_name, t.country, t.text, t.status, t.method, t.confidence
              FROM terms t JOIN concepts c USING (concept_id)
              WHERE t.term_type = 'generic' AND t.language = ? AND t.status IN ('approved', 'machine')
              ORDER BY c.canonical_key, t.concept_id, t.country, t.status = 'approved' DESC, t.updated_at DESC, t.id DESC`)
    .all(code);
  // One shipped name per concept and country (country null = the name for the whole language).
  const seen = new Set();
  const shipped = [];
  for (const r of rows) {
    const key = `${r.concept_id}|${r.country ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    shipped.push({ concept_id: r.concept_id, canonical: r.canonical_name, country: r.country, text: r.text,
      status: r.status, method: r.method, confidence: r.confidence });
  }
  const info = languageInfo(code);
  return { content: { language: { code, name: info.name }, terms: shipped }, compat: buildCodexCompat(info, shipped) };
}

// Today's Codex format: {language, terms: [{canonical, entries: [{translation, country, brand}]}]}.
// Codex needs a country on every entry, so a name without a country is repeated for each country of the language.
function buildCodexCompat(info, shipped) {
  const countries = [...new Set([...info.countries, ...shipped.map((t) => t.country).filter(Boolean)])].sort();
  const brands = new Map();
  for (const b of approvedBrands('(t.language = ? OR t.language IS NULL)', [info.code])) {
    const key = `${b.concept_id}|${b.country}`;
    if (!brands.has(key)) brands.set(key, new Set());
    brands.get(key).add(b.text);
  }
  const byConcept = new Map();
  for (const t of shipped) {
    if (!byConcept.has(t.concept_id)) byConcept.set(t.concept_id, { canonical: t.canonical, perCountry: new Map(), general: null });
    const entry = byConcept.get(t.concept_id);
    if (t.country) entry.perCountry.set(t.country, t.text);
    else entry.general = t.text;
  }
  const out = [];
  for (const [conceptId, c] of byConcept) {
    const entries = [];
    for (const country of countries) {
      const text = c.perCountry.get(country) ?? c.general;
      if (!text) continue;
      const names = [...(brands.get(`${conceptId}|${country}`) || [])].sort();
      if (!names.length) entries.push({ translation: text, country, brand: null });
      for (const brand of names) entries.push({ translation: text, country, brand });
    }
    if (entries.length) out.push({ canonical: c.canonical, concept_id: conceptId, entries });
  }
  return { language: { code: info.code, name: info.name }, terms: out };
}

function buildCountryContent(code) {
  const seen = new Set();
  const brands = [];
  for (const b of approvedBrands('t.country = ?', [code])) {
    const key = `${b.concept_id}|${b.text}`; // the same brand from two sources is listed once
    if (seen.has(key)) continue;
    seen.add(key);
    brands.push({ concept_id: b.concept_id, canonical: b.canonical_name, brand: b.text, language: b.language, source: b.method });
  }
  const languages = Object.entries(config.locales.languages).filter(([, l]) => l.countries.includes(code)).map(([c]) => c).sort();
  return { country: { code, name: config.locales.countries[code] || code, languages }, brands };
}

function writeFile(packId, name, data) {
  const dir = path.join(config.packsDir, packId);
  fs.mkdirSync(dir, { recursive: true });
  const buf = Buffer.from(data, 'utf8');
  fs.writeFileSync(path.join(dir, name), buf);
  return { file: path.join(packId, name), sha256: sha256(buf), size: buf.length };
}

/** Writes a new version when the content changed; otherwise returns the latest version unchanged. */
function publish(packId, kind, content, { requiresCore = null, compat = null } = {}) {
  const contentHash = sha256(JSON.stringify(content));
  const latest = latestVersion(packId);
  if (latest && latest.content_hash === contentHash) return { ...describe(latest), changed: false };

  const version = latest ? latest.version + 1 : 1;
  const builtAt = now();
  const manifest = { format: 'codex-pack/1', id: packId, kind, version, built_at: builtAt, requires_core: requiresCore, content_hash: contentHash };
  const main = writeFile(packId, `${version}.json`, JSON.stringify({ manifest, ...content }));
  // The Codex-format file carries the same manifest, so a file copied to a box by hand (USB) is still
  // recognised as this pack and version. Older Codex loaders ignore the extra key.
  const extra = compat
    ? writeFile(packId, `${version}.codex.json`, JSON.stringify({ manifest: { ...manifest, format: 'codex-compat/1' }, ...compat }, null, 2))
    : null;
  db.get()
    .prepare(`INSERT INTO pack_versions (pack_id, version, kind, content_hash, file, sha256, size, compat_file, compat_sha256,
                compat_size, requires_core, built_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(packId, version, kind, contentHash, main.file, main.sha256, main.size,
      extra ? extra.file : null, extra ? extra.sha256 : null, extra ? extra.size : null, requiresCore, builtAt);
  return { ...describe(getVersion(packId, version)), changed: true };
}

/** Rebuilds every pack. Packs whose content did not change keep their version. */
function buildAll() {
  const results = [];
  const core = publish('core', 'core', buildCoreContent());
  results.push(core);

  const languages = new Set([
    ...db.get().prepare("SELECT DISTINCT language FROM terms WHERE term_type = 'generic' AND status IN ('approved', 'machine') AND language IS NOT NULL").all().map((r) => r.language),
    ...publishedIds('lang-').map((id) => id.slice(5)),
  ]);
  for (const code of [...languages].sort()) {
    const { content, compat } = buildLanguageContent(code);
    results.push(publish(`lang-${code}`, 'language', content, { requiresCore: core.version, compat }));
  }

  const countries = new Set([
    ...db.get().prepare("SELECT DISTINCT country FROM terms WHERE term_type = 'brand' AND status = 'approved' AND country IS NOT NULL").all().map((r) => r.country),
    ...publishedIds('country-').map((id) => id.slice(8)),
  ]);
  for (const code of [...countries].sort()) {
    results.push(publish(`country-${code}`, 'country', buildCountryContent(code), { requiresCore: core.version }));
  }
  return results;
}

let timer = null;
/** Rebuilds packs shortly after a change, grouping changes that arrive close together. */
function scheduleRebuild() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    try {
      const changed = buildAll().filter((r) => r.changed);
      if (changed.length) console.log(`[packs] rebuilt: ${changed.map((r) => `${r.id}@${r.version}`).join(', ')}`);
    } catch (err) {
      console.error('[packs] rebuild failed:', err);
    }
  }, config.packRebuildDelayMs);
  if (timer.unref) timer.unref();
}

/** What a box reports for one installed pack: a version, or { version, content_hash?, intact? }. */
function normalizeInstalled(entry) {
  if (entry && typeof entry === 'object') {
    return {
      version: Number(entry.version),
      content_hash: typeof entry.content_hash === 'string' && entry.content_hash ? entry.content_hash : null,
      intact: typeof entry.intact === 'boolean' ? entry.intact : null,
    };
  }
  return { version: Number(entry), content_hash: null, intact: null };
}

/**
 * Works out what a box should install, update and remove for its assignment: the gap between what it
 * should have (the latest version of every pack its assignment needs) and what it reports having.
 *
 * A pack is updated (re-installed) when any of these is true, with the reason in `reason`:
 *   newer_version     the server has a newer version
 *   version_differs   the box has a version the server's latest isn't, e.g. a higher one after the server
 *                     was restored from a backup; the server's version wins
 *   content_differs   same version number, different content (the box reports the content_hash it installed)
 *   damaged           the app says its copy no longer matches what it installed
 * Packs not installed are listed in `install` (reason "missing"). Every item has a `position`: install in
 * that order, so core goes in before the packs that need it. Each item's `file` is the file to download for `format` ("codex": Codex's
 * format for language packs).
 */
function planFor(assignment, installed = {}, { format = null } = {}) {
  const wanted = ['core', ...assignment.languages.map((l) => `lang-${l}`), `country-${assignment.country}`];
  const install = [];
  const update = [];
  const unavailable = [];
  for (const [position, id] of wanted.entries()) {
    const latest = latestVersion(id);
    if (!latest) {
      unavailable.push(id);
      continue;
    }
    const item = { ...describe(latest), position };
    const useCompat = format === 'codex' && item.codex_url;
    item.file = useCompat
      ? { url: item.codex_url, sha256: item.codex_sha256, size: latest.compat_size }
      : { url: item.url, sha256: item.sha256, size: item.size };
    const have = id in installed ? normalizeInstalled(installed[id]) : null;
    if (!have || !(have.version > 0)) {
      install.push({ ...item, reason: 'missing' });
      continue;
    }
    let reason = null;
    if (have.version < latest.version) reason = 'newer_version';
    else if (have.version !== latest.version) reason = 'version_differs';
    else if (have.content_hash && have.content_hash !== latest.content_hash) reason = 'content_differs';
    else if (have.intact === false) reason = 'damaged';
    if (reason) update.push({ ...item, from_version: have.version, reason });
  }
  const remove = Object.keys(installed).filter((id) => !wanted.includes(id)).sort();
  return { install, update, remove, unavailable };
}

function filePath(row, format) {
  const rel = format === 'codex' ? row.compat_file : row.file;
  return rel ? path.join(config.packsDir, rel) : null;
}

module.exports = {
  PACK_ID, buildAll, scheduleRebuild, catalog, latestVersion, getVersion, listVersions, describe, planFor, normalizeInstalled, filePath,
};
