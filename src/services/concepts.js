'use strict';

// Concept registry: hands out one permanent Codex Concept ID per drug, symptom, or drug-for-symptom pair,
// and maps every outside ID (RxCUI, DrugBank, ICD-11, SNOMED, later WHO, DIN, NDC, AIC) to it.
//
// ID format: CX-<drug part>-<symptom part>. Both separators are always present, even when a part is blank:
//   CX-RX5640-        ibuprofen (from RxNorm 5640)
//   CX--ICDMG26       fever (symptom only, from ICD-11 MG26)
//   CX-RX5640-ICDMG26 ibuprofen for fever
// The drug part is the WHO ID when known, else RxNorm, else a generated number (GD1, GD2 ...).
// The symptom part is the ICD-11 code, else SNOMED, else generated (GS1 ...).
// Once issued an ID never changes: a concept found again under a new outside ID keeps its ID and gains a mapping.
const db = require('../db/sqlite');
const config = require('../config');
const { now } = require('../util');

const PREFIX = { who: 'WHO', rxnorm: 'RX', icd11: 'ICD', snomed: 'SN' };
const DRUG_ID_PRIORITY = ['who', 'rxnorm'];
const SYMPTOM_ID_PRIORITY = ['icd11', 'snomed'];

const clean = (s) => String(s ?? '').replace(/[^A-Za-z0-9.]/g, '');
const nameKey = (s) => String(s ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const makeId = (drugPart, symptomPart) => `CX-${drugPart}-${symptomPart}`;

// Names in one synonym group (config/synonyms.json) match the same concept: paracetamol = acetaminophen.
const SYNONYMS = new Map();
for (const group of config.synonyms) {
  const keys = group.map(nameKey);
  for (const k of keys) SYNONYMS.set(k, keys);
}
const nameKeys = (name) => SYNONYMS.get(nameKey(name)) || [nameKey(name)];

function getConcept(conceptId) {
  return db.get().prepare('SELECT * FROM concepts WHERE concept_id = ?').get(conceptId) || null;
}

function getMappings(conceptId) {
  return db.get()
    .prepare('SELECT system, external_id, label FROM concept_mappings WHERE concept_id = ? ORDER BY system, external_id')
    .all(conceptId);
}

function findByMapping(system, externalId) {
  const row = db.get()
    .prepare('SELECT concept_id FROM concept_mappings WHERE system = ? AND external_id = ?')
    .get(system, String(externalId));
  return row ? getConcept(row.concept_id) : null;
}

function findByName(kind, name) {
  const keys = nameKeys(name);
  return db.get()
    .prepare(`SELECT * FROM concepts WHERE kind = ? AND canonical_key IN (${keys.map(() => '?').join(',')})
              ORDER BY created_at, concept_id LIMIT 1`)
    .get(kind, ...keys) || null;
}

/** True when the concept already has a different ID from the same system (e.g. another RxCUI). */
function hasOtherMapping(conceptId, system, externalId) {
  return Boolean(db.get()
    .prepare('SELECT 1 FROM concept_mappings WHERE concept_id = ? AND system = ? AND external_id != ? LIMIT 1')
    .get(conceptId, system, String(externalId)));
}

function addMapping(conceptId, system, externalId, label) {
  return db.get()
    .prepare('INSERT OR IGNORE INTO concept_mappings (system, external_id, concept_id, label, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(system, String(externalId), conceptId, label ?? null, now()).changes > 0;
}

function nextGenerated(prefix) {
  const r = db.get().prepare('INSERT INTO generated_ids (created_at) VALUES (?)').run(now());
  return `${prefix}${Number(r.lastInsertRowid)}`;
}

function partTaken(drugPart, symptomPart) {
  return Boolean(db.get().prepare('SELECT 1 FROM concepts WHERE drug_part = ? AND symptom_part = ?').get(drugPart, symptomPart));
}

function insertConcept(conceptId, drugPart, symptomPart, kind, name) {
  const ts = now();
  db.get()
    .prepare(`INSERT INTO concepts (concept_id, drug_part, symptom_part, kind, canonical_name, canonical_key, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(conceptId, drugPart, symptomPart, kind, String(name).trim(), nameKey(name), ts, ts);
  return getConcept(conceptId);
}

/**
 * Finds or creates the concept for a drug or symptom.
 * Lookup order: any known outside ID, then the same name, then a new ID.
 * @param {{kind?: 'drug'|'symptom', name: string, mappings?: {system: string, id: string, label?: string}[]}} input
 */
function ensureConcept({ kind = 'drug', name, mappings = [] }, { forceNew = false } = {}) {
  if (kind !== 'drug' && kind !== 'symptom') throw new Error(`ensureConcept: unsupported kind ${kind}`);
  if (!name || !String(name).trim()) throw new Error('ensureConcept: name is required');

  return db.tx(() => {
    let concept = null;
    for (const m of mappings) {
      concept = findByMapping(m.system, m.id);
      if (concept) break;
    }
    if (!concept && !forceNew) concept = findByName(kind, name);

    let created = false;
    if (!concept) {
      let part = null;
      for (const system of kind === 'drug' ? DRUG_ID_PRIORITY : SYMPTOM_ID_PRIORITY) {
        const m = mappings.find((x) => x.system === system && clean(x.id));
        if (m) {
          part = PREFIX[system] + clean(m.id);
          break;
        }
      }
      const parts = (p) => (kind === 'drug' ? [p, ''] : ['', p]);
      if (!part || partTaken(...parts(part))) part = nextGenerated(kind === 'drug' ? 'GD' : 'GS');
      const [drugPart, symptomPart] = parts(part);
      concept = insertConcept(makeId(drugPart, symptomPart), drugPart, symptomPart, kind, name);
      created = true;
    }
    for (const m of mappings) addMapping(concept.concept_id, m.system, m.id, m.label);
    return { concept, created };
  });
}

/** The concept for "drug X used for symptom Y" (backlog 1.3), e.g. CX-RX5640-ICDMG26. */
function ensurePair(drugConceptId, symptomConceptId) {
  const drug = getConcept(drugConceptId);
  const symptom = getConcept(symptomConceptId);
  if (!drug || drug.kind !== 'drug') throw new Error(`Not a drug concept: ${drugConceptId}`);
  if (!symptom || symptom.kind !== 'symptom') throw new Error(`Not a symptom concept: ${symptomConceptId}`);
  const id = makeId(drug.drug_part, symptom.symptom_part);
  return getConcept(id) || insertConcept(id, drug.drug_part, symptom.symptom_part, 'drug_symptom',
    `${drug.canonical_name} for ${symptom.canonical_name}`);
}

function search(q, limit = 50) {
  const like = `%${nameKey(q).replace(/[%_]/g, '')}%`;
  return db.get()
    .prepare('SELECT * FROM concepts WHERE canonical_key LIKE ? OR concept_id = ? ORDER BY canonical_key LIMIT ?')
    .all(like, String(q), Math.min(Number(limit) || 50, 500));
}

/** Resolves a concept from a concept_id or a canonical name. */
function resolve({ concept_id: conceptId, canonical }) {
  if (conceptId) return getConcept(String(conceptId));
  if (canonical) return findByName('drug', canonical) || findByName('symptom', canonical);
  return null;
}

module.exports = {
  ensureConcept, ensurePair, getConcept, getMappings, findByMapping, findByName, hasOtherMapping, addMapping, search,
  resolve, nameKey,
};
