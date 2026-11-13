'use strict';

// Review queue for matches the linker was not sure about.
//   possible_duplicate  a source record has the same name as an existing concept that already has a
//                       different ID from the same source (two RxCUIs called "x"). Same drug, or different?
//   ambiguous_brand     a brand name belongs to several ingredients with no single combination concept.
// The record stays unlinked until a person decides; the next link run then picks the decision up.
const db = require('../db/sqlite');
const concepts = require('./concepts');
const terms = require('./terms');
const { HttpError, now, parseJson } = require('../util');

function record(kind, system, externalId, name, candidates, payload) {
  return db.get()
    .prepare(`INSERT OR IGNORE INTO link_issues (kind, system, external_id, name, candidates, payload, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(kind, system, String(externalId), String(name), JSON.stringify(candidates), JSON.stringify(payload), now()).changes > 0;
}

const toIssue = (row) => row && ({
  ...row,
  candidates: parseJson(row.candidates, []).map((id) => {
    const c = concepts.getConcept(id);
    return { concept_id: id, canonical_name: c ? c.canonical_name : null };
  }),
  payload: parseJson(row.payload),
  resolution: parseJson(row.resolution),
});

function list({ status = 'open', kind, limit = 100 } = {}) {
  const where = ['status = ?'];
  const params = [String(status)];
  if (kind) {
    where.push('kind = ?');
    params.push(String(kind));
  }
  params.push(Math.min(Number(limit) || 100, 1000));
  return db.get().prepare(`SELECT * FROM link_issues WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`).all(...params).map(toIssue);
}

function countOpen() {
  return db.get().prepare("SELECT count(*) AS c FROM link_issues WHERE status = 'open'").get().c;
}

/**
 * assign: link the record to an existing concept (concept_id required)
 * new:    possible_duplicate only — it is a different drug; give it its own concept
 * dismiss: leave it unlinked
 */
function resolve(actor, id, { action, concept_id: conceptId } = {}) {
  if (!['assign', 'new', 'dismiss'].includes(action)) throw new HttpError(400, 'action must be assign, new or dismiss');
  const result = db.tx(() => {
    const issue = db.get().prepare('SELECT * FROM link_issues WHERE id = ?').get(Number(id));
    if (!issue) throw new HttpError(404, 'Issue not found');
    if (issue.status !== 'open') throw new HttpError(409, `Issue is already ${issue.status}`);
    const payload = parseJson(issue.payload, {});
    let resolution = { action };

    if (action === 'assign') {
      const concept = concepts.getConcept(String(conceptId || ''));
      if (!concept) throw new HttpError(400, 'assign needs a valid concept_id');
      concepts.addMapping(concept.concept_id, issue.system, issue.external_id, issue.name);
      if (issue.kind === 'ambiguous_brand') {
        terms.insertTerm({
          concept_id: concept.concept_id, term_type: 'brand', language: null, country: payload.country || 'US',
          text: issue.name, method: `source:${payload.source || 'rxnorm'}`, author: `source:${payload.source || 'rxnorm'}`,
          confidence: 1, status: 'approved', client_id: `${payload.source || 'rxnorm'}:${issue.external_id}:${concept.concept_id}`,
        });
      }
      resolution = { action, concept_id: concept.concept_id };
    } else if (action === 'new') {
      if (issue.kind !== 'possible_duplicate') throw new HttpError(400, '"new" only applies to possible duplicates');
      const { concept } = concepts.ensureConcept(
        { kind: payload.kind || 'drug', name: issue.name, mappings: [{ system: issue.system, id: issue.external_id, label: issue.name }] },
        { forceNew: true },
      );
      resolution = { action, concept_id: concept.concept_id };
    }

    db.get()
      .prepare('UPDATE link_issues SET status = ?, resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ?')
      .run(action === 'dismiss' ? 'dismissed' : 'resolved', JSON.stringify(resolution), actor, now(), issue.id);
    db.audit(actor, `link_issue.${action}`, `link_issue:${issue.id}`, resolution);
    return toIssue(db.get().prepare('SELECT * FROM link_issues WHERE id = ?').get(issue.id));
  });
  require('./packs').scheduleRebuild();
  return result;
}

module.exports = { record, list, countOpen, resolve };
