'use strict';

// Translation store and review workflow.
// A term is one translated generic name (term_type 'generic') or one brand name ('brand') for a concept.
// Status flow: machine -> (approved | rejected), submitted -> (approved | rejected); an approval replaces
// the previous approved generic name for the same concept, language and country ('superseded').
const fs = require('fs');
const path = require('path');
const db = require('../db/sqlite');
const concepts = require('./concepts');
const { HttpError, now, isLanguage, isCountry } = require('../util');

const STATUSES = ['machine', 'submitted', 'approved', 'rejected', 'superseded'];

const authorOf = (principal) => `${principal.kind}:${principal.id}`;
const getTerm = (id) => db.get().prepare('SELECT * FROM terms WHERE id = ?').get(Number(id)) || null;

function logHistory(termId, action, actor, { oldText = null, newText = null, oldStatus = null, newStatus = null, note = null } = {}) {
  db.get()
    .prepare(`INSERT INTO term_history (term_id, action, actor, old_text, new_text, old_status, new_status, note, at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(termId, action, actor, oldText, newText, oldStatus, newStatus, note, now());
}

/** Inserts a term. With a client_id, a repeat from the same author returns the existing row instead. */
function insertTerm(t) {
  if (!STATUSES.includes(t.status)) throw new Error(`Invalid status ${t.status}`);
  const ts = now();
  const row = {
    concept_id: t.concept_id,
    term_type: t.term_type,
    language: t.language ?? null,
    country: t.country ?? null,
    text: String(t.text).trim(),
    method: t.method,
    author: t.author,
    submitted_by: t.submitted_by ?? null,
    confidence: t.confidence ?? null,
    status: t.status,
    client_id: t.client_id ?? null,
    note: t.note ?? null,
    ts,
  };
  const result = db.get()
    .prepare(`INSERT OR IGNORE INTO terms (concept_id, term_type, language, country, text, method, author, submitted_by,
                confidence, status, client_id, note, created_at, updated_at)
              VALUES (:concept_id, :term_type, :language, :country, :text, :method, :author, :submitted_by,
                :confidence, :status, :client_id, :note, :ts, :ts)`)
    .run(row);
  if (result.changes === 0) {
    const existing = db.get().prepare('SELECT * FROM terms WHERE author = ? AND client_id = ?').get(row.author, row.client_id);
    return { inserted: false, term: existing };
  }
  const id = Number(result.lastInsertRowid);
  logHistory(id, 'create', row.author, { newText: row.text, newStatus: row.status, note: row.note });
  return { inserted: true, term: getTerm(id) };
}

/**
 * Imports Codex-format language packs ({language, terms:[{canonical, entries:[{translation, country, brand}]}]}).
 * Rows are stored as approved with method 'seed', so they ship right away. Re-running skips rows already imported.
 */
function importCodexPacks(dir) {
  if (!fs.existsSync(dir)) return { files: 0, inserted: 0, skipped: 0 };
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  let inserted = 0;
  let skipped = 0;
  db.tx(() => {
    for (const file of files) {
      const pack = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const language = String(pack.language.code).toLowerCase();
      for (const term of pack.terms || []) {
        const { concept } = concepts.ensureConcept({ kind: 'drug', name: term.canonical });
        for (const entry of term.entries || []) {
          const country = entry.country ? String(entry.country).toUpperCase() : null;
          const base = { concept_id: concept.concept_id, country, method: 'seed', author: 'seed', status: 'approved', confidence: 1 };
          const rows = [{ ...base, term_type: 'generic', language, text: entry.translation,
            client_id: `${file}:${language}:${country}:generic:${concept.concept_id}:${entry.translation}` }];
          if (entry.brand) {
            rows.push({ ...base, term_type: 'brand', language, text: entry.brand,
              client_id: `${file}:${language}:${country}:brand:${concept.concept_id}:${entry.brand}` });
          }
          for (const r of rows) {
            if (!r.text) continue;
            if (insertTerm(r).inserted) inserted += 1;
            else skipped += 1;
          }
        }
      }
    }
  });
  return { files: files.length, inserted, skipped };
}

function countTerms() {
  return db.get().prepare('SELECT count(*) AS c FROM terms').get().c;
}

/**
 * Takes translator or instance submissions. Each item is accepted, a duplicate (same client_id sent again),
 * or rejected with a reason, so one bad item does not fail an offline batch.
 */
function submit(principal, items) {
  if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'submissions must be a non-empty array');
  if (items.length > 500) throw new HttpError(413, 'At most 500 submissions per request');
  const author = authorOf(principal);

  return items.map((item, index) => {
    const clientId = item && item.client_id ? String(item.client_id) : null;
    try {
      if (!clientId || clientId.length > 200) throw new Error('client_id is required (max 200 characters)');
      const type = item.type || 'generic';
      if (type !== 'generic' && type !== 'brand') throw new Error('type must be "generic" or "brand"');
      const language = item.language ? String(item.language).toLowerCase() : null;
      const country = item.country ? String(item.country).toUpperCase() : null;
      if (!isLanguage(language)) throw new Error('language must be a code like "uk"');
      if (country !== null && !isCountry(country)) throw new Error('country must be a 2-letter code like "UA"');
      if (type === 'brand' && !country) throw new Error('brand submissions need a country');
      const text = String(item.text || '').trim();
      if (!text || text.length > 300) throw new Error('text is required (max 300 characters)');
      if (principal.role === 'translator' && principal.languages.length && !principal.languages.includes(language)) {
        throw new Error(`You are not set up to translate "${language}"`);
      }
      const concept = concepts.resolve(item);
      if (!concept) throw new Error('Unknown concept: send a known concept_id or canonical name');

      const { inserted, term } = insertTerm({
        concept_id: concept.concept_id, term_type: type, language, country, text,
        method: 'native', author, submitted_by: item.submitted_by ? String(item.submitted_by).slice(0, 200) : null,
        status: 'submitted', client_id: clientId, note: item.note ? String(item.note).slice(0, 1000) : null,
      });
      return { index, client_id: clientId, result: inserted ? 'accepted' : 'duplicate', term_id: term.id, status: term.status };
    } catch (err) {
      return { index, client_id: clientId, result: 'rejected', reason: err.message };
    }
  });
}

function listOwn(principal, { status, limit = 200 } = {}) {
  const params = [authorOf(principal)];
  let where = 'WHERE t.author = ?';
  if (status) {
    where += ' AND t.status = ?';
    params.push(String(status));
  }
  params.push(Math.min(Number(limit) || 200, 1000));
  return db.get()
    .prepare(`SELECT t.id, t.client_id, t.concept_id, c.canonical_name, t.term_type, t.language, t.country, t.text,
                t.status, t.review_note, t.reviewed_at, t.created_at
              FROM terms t JOIN concepts c USING (concept_id) ${where} ORDER BY t.id DESC LIMIT ?`)
    .all(...params);
}

/** The generic name currently shipped for a concept/language/country (approved beats machine). */
function currentGeneric(conceptId, language, country) {
  return db.get()
    .prepare(`SELECT id, text, status, method FROM terms
              WHERE concept_id = ? AND term_type = 'generic' AND language = ? AND country IS ? AND status IN ('approved', 'machine')
              ORDER BY status = 'approved' DESC, updated_at DESC, id DESC LIMIT 1`)
    .get(conceptId, language, country) || null;
}

function reviewQueue(principal, { language, type, status = 'submitted', limit = 100 } = {}) {
  if (!['submitted', 'machine'].includes(status)) throw new HttpError(400, 'status must be "submitted" or "machine"');
  const where = ['t.status = ?'];
  const params = [status];
  if (language) {
    where.push('t.language = ?');
    params.push(String(language));
  }
  if (type) {
    where.push('t.term_type = ?');
    params.push(String(type));
  }
  if (principal.role === 'reviewer' && principal.languages.length) {
    where.push(`t.language IN (${principal.languages.map(() => '?').join(',')})`);
    params.push(...principal.languages);
  }
  params.push(Math.min(Number(limit) || 100, 500));
  const rows = db.get()
    .prepare(`SELECT t.*, c.canonical_name FROM terms t JOIN concepts c USING (concept_id)
              WHERE ${where.join(' AND ')} ORDER BY t.created_at, t.id LIMIT ?`)
    .all(...params);
  return rows.map((r) => ({
    ...r,
    current: r.term_type === 'generic' ? currentGeneric(r.concept_id, r.language, r.country) : null,
  }));
}

/** approve | reject | edit (change the text, then approve). Reviewers cannot review their own submissions. */
function review(principal, termId, { action, text, note } = {}) {
  if (!['approve', 'reject', 'edit'].includes(action)) throw new HttpError(400, 'action must be approve, reject or edit');
  const actor = authorOf(principal);

  const updated = db.tx(() => {
    const term = getTerm(termId);
    if (!term) throw new HttpError(404, 'Term not found');
    if (!['submitted', 'machine'].includes(term.status)) {
      throw new HttpError(409, `Only submitted or machine terms can be reviewed (this one is ${term.status})`);
    }
    if (term.author === actor) throw new HttpError(403, 'You cannot review your own submission');
    if (principal.role === 'reviewer' && principal.languages.length && !principal.languages.includes(term.language)) {
      throw new HttpError(403, `You are not a reviewer for "${term.language}"`);
    }
    let newText = term.text;
    if (action === 'edit') {
      newText = String(text || '').trim();
      if (!newText || newText.length > 300) throw new HttpError(400, 'edit needs text (max 300 characters)');
    }
    const newStatus = action === 'reject' ? 'rejected' : 'approved';
    const ts = now();

    if (newStatus === 'approved' && term.term_type === 'generic') {
      const previous = db.get()
        .prepare(`SELECT id, text FROM terms WHERE concept_id = ? AND term_type = 'generic' AND language = ? AND country IS ?
                  AND status = 'approved' AND id != ?`)
        .all(term.concept_id, term.language, term.country, term.id);
      for (const p of previous) {
        db.get().prepare("UPDATE terms SET status = 'superseded', updated_at = ? WHERE id = ?").run(ts, p.id);
        logHistory(p.id, 'superseded', actor, { oldStatus: 'approved', newStatus: 'superseded', note: `Replaced by term ${term.id}` });
      }
    }
    db.get()
      .prepare(`UPDATE terms SET status = ?, text = ?, reviewer = ?, review_note = ?, reviewed_at = ?, updated_at = ? WHERE id = ?`)
      .run(newStatus, newText, actor, note ? String(note).slice(0, 1000) : null, ts, ts, term.id);
    logHistory(term.id, action, actor, { oldText: term.text, newText, oldStatus: term.status, newStatus, note: note || null });
    db.audit(actor, `term.${action}`, `term:${term.id}`, { language: term.language, country: term.country });
    return getTerm(term.id);
  });

  require('./packs').scheduleRebuild();
  return updated;
}

function history(termId) {
  return db.get().prepare('SELECT * FROM term_history WHERE term_id = ? ORDER BY id').all(Number(termId));
}

module.exports = {
  insertTerm, importCodexPacks, countTerms, submit, listOwn, reviewQueue, review, history, getTerm, currentGeneric, authorOf,
};
