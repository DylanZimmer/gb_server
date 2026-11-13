'use strict';

// Concept linker: reads the imported sources from Neo4j, gives every drug and symptom a Concept ID,
// stores the outside-ID mappings, turns RxNorm brand names into US brand terms, and writes conceptID
// back onto the Neo4j nodes. Only datasets whose import finished are read.
//
// Matching, in order: a known outside ID; then the same name or a synonym (config/synonyms.json).
// Anything uncertain goes to the link-issues queue for a person instead of being guessed.
const neo = require('../db/neo4j');
const db = require('../db/sqlite');
const concepts = require('./concepts');
const terms = require('./terms');
const issues = require('./linkIssues');

const BATCH = 1000;
const BRAND_SYSTEM = 'rxnorm-brand';

async function writeBack(label, keyProp, rows) {
  for (let i = 0; i < rows.length; i += BATCH) {
    await neo.write(
      `UNWIND $rows AS r MATCH (n:${label} {${keyProp}: r.key}) SET n.conceptID = r.cid`,
      { rows: rows.slice(i, i + BATCH) },
    );
  }
}

/**
 * Which concept a brand belongs to:
 *   one combination (MIN) parent        -> that combination   (Vicoprofen -> hydrocodone / ibuprofen)
 *   otherwise exactly one ingredient (IN) -> that ingredient    (Advil -> ibuprofen)
 *   otherwise exactly one precise ingredient (PIN) -> that one
 *   anything else                       -> a person decides
 */
function chooseBrandParent(parents) {
  const of = (tty) => parents.filter((p) => p.tty === tty);
  for (const tty of ['MIN', 'IN', 'PIN']) {
    const list = of(tty);
    if (list.length === 1) return list[0];
    if (list.length > 1) return null;
  }
  return null;
}

async function linkFromGraph() {
  const [{ ds: datasets }] = await neo.read(
    'MATCH (i:Ingest) WHERE i.finishedAt IS NOT NULL RETURN collect(DISTINCT i.dataset) AS ds',
  );
  const stats = { datasets, conceptsCreated: 0, conceptsMatched: 0, brands: 0, mappings: 0, newIssues: 0 };
  const back = { RXN: [], DRUG: [], ICD: [], SNOMED: [] };
  if (!datasets.length) return stats;

  const link = (kind, name, mapping, label, key) => {
    let concept = concepts.findByMapping(mapping.system, mapping.id);
    if (concept) {
      stats.conceptsMatched += 1;
    } else {
      const named = concepts.findByName(kind, name);
      if (named && concepts.hasOtherMapping(named.concept_id, mapping.system, mapping.id)) {
        if (issues.record('possible_duplicate', mapping.system, mapping.id, name, [named.concept_id], { kind })) stats.newIssues += 1;
        return null;
      }
      const result = concepts.ensureConcept({ kind, name, mappings: [mapping] });
      concept = result.concept;
      stats[result.created ? 'conceptsCreated' : 'conceptsMatched'] += 1;
      stats.mappings += 1;
    }
    back[label].push({ key, cid: concept.concept_id });
    return concept;
  };

  // RxNorm ingredients first, so their RxCUI becomes the drug part of the ID.
  const rx = await neo.read(
    `MATCH (n:RXN) WHERE n.ds IN $ds AND n.tty IN ['IN', 'PIN', 'MIN'] AND n.name IS NOT NULL
     RETURN n.rxcui AS id, n.name AS name ORDER BY n.rxcui`,
    { ds: datasets },
  );
  db.tx(() => rx.forEach((r) => link('drug', r.name, { system: 'rxnorm', id: r.id, label: r.name }, 'RXN', r.id)));

  // RxNorm brand names are US brands (brand -> generic mapping, backlog item 6).
  const brands = await neo.read(
    `MATCH (p:RXN)-[:HAS_CHILD]->(b:RXN {tty: 'BN'}) WHERE p.ds IN $ds AND p.tty IN ['IN', 'PIN', 'MIN'] AND b.name IS NOT NULL
     RETURN b.rxcui AS id, b.name AS name, collect(DISTINCT {id: p.rxcui, tty: p.tty}) AS parents ORDER BY b.rxcui`,
    { ds: datasets },
  );
  db.tx(() => {
    for (const b of brands) {
      let concept = concepts.findByMapping(BRAND_SYSTEM, b.id);
      if (!concept) {
        const parent = chooseBrandParent(b.parents);
        concept = parent && concepts.findByMapping('rxnorm', parent.id);
        if (!concept) {
          const candidates = b.parents.map((p) => concepts.findByMapping('rxnorm', p.id)).filter(Boolean).map((c) => c.concept_id);
          if (issues.record('ambiguous_brand', BRAND_SYSTEM, b.id, b.name, [...new Set(candidates)],
            { source: 'rxnorm', country: 'US', parents: b.parents })) stats.newIssues += 1;
          continue;
        }
        concepts.addMapping(concept.concept_id, BRAND_SYSTEM, b.id, b.name);
      }
      const { inserted } = terms.insertTerm({
        concept_id: concept.concept_id, term_type: 'brand', language: null, country: 'US', text: b.name,
        method: 'source:rxnorm', author: 'source:rxnorm', confidence: 1, status: 'approved',
        client_id: `rxnorm:${b.id}:${concept.concept_id}`,
      });
      if (inserted) stats.brands += 1;
      back.RXN.push({ key: b.id, cid: concept.concept_id });
    }
  });

  const drugs = await neo.read(
    `MATCH (n:DRUG) WHERE n.ds IN $ds AND n.title IS NOT NULL AND NOT n:Source
     RETURN n.id AS id, n.title AS name ORDER BY n.id`,
    { ds: datasets },
  );
  db.tx(() => drugs.forEach((d) => link('drug', d.name, { system: 'drugbank', id: d.id, label: d.name }, 'DRUG', d.id)));

  // ICD-11 before SNOMED, so ICD codes become the symptom part of the ID.
  const icd = await neo.read(
    `MATCH (n:ICD) WHERE n.ds IN $ds AND n.title IS NOT NULL AND n.code IS NOT NULL AND n.code <> ''
     RETURN n.id AS uri, n.code AS code, n.title AS name ORDER BY n.code`,
    { ds: datasets },
  );
  db.tx(() => icd.forEach((s) => link('symptom', s.name, { system: 'icd11', id: s.code, label: s.uri }, 'ICD', s.uri)));

  const snomed = await neo.read(
    `MATCH (n:SNOMED) WHERE n.ds IN $ds AND n.title IS NOT NULL
     RETURN n.id AS id, n.title AS name ORDER BY n.id`,
    { ds: datasets },
  );
  db.tx(() => snomed.forEach((s) => link('symptom', s.name, { system: 'snomed', id: s.id, label: s.name }, 'SNOMED', s.id)));

  await writeBack('RXN', 'rxcui', back.RXN);
  await writeBack('DRUG', 'id', back.DRUG);
  await writeBack('ICD', 'id', back.ICD);
  await writeBack('SNOMED', 'id', back.SNOMED);
  stats.openIssues = issues.countOpen();
  return stats;
}

module.exports = { linkFromGraph, chooseBrandParent };
