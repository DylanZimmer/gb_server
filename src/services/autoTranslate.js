'use strict';

// Auto-translation worker: fills every concept/language with no approved or machine generic name,
// using the configured provider. Results are stored with status 'machine' so they ship until a person
// improves them. It never changes human translations and never translates brand names.
const config = require('../config');
const db = require('../db/sqlite');
const terms = require('./terms');
const { getProvider } = require('./providers');
const { HttpError, isLanguage } = require('../util');

function targetLanguages(requested) {
  const source = config.autoTranslate.sourceLanguage;
  const list = requested && requested.length ? requested
    : config.autoTranslate.languages.length ? config.autoTranslate.languages
      : Object.keys(config.locales.languages);
  return [...new Set(list.map((l) => String(l).toLowerCase()))].filter((l) => isLanguage(l) && l !== source).sort();
}

function gaps(language, limit) {
  return db.get()
    .prepare(`SELECT c.concept_id, c.canonical_name FROM concepts c
              WHERE c.kind IN ('drug', 'symptom')
                AND NOT EXISTS (SELECT 1 FROM terms t WHERE t.concept_id = c.concept_id AND t.term_type = 'generic'
                                AND t.language = ? AND t.status IN ('approved', 'machine'))
              ORDER BY c.concept_id LIMIT ?`)
    .all(language, limit);
}

/** Missing generic names per language (what the worker would fill). */
function coverage() {
  const total = db.get().prepare("SELECT count(*) AS c FROM concepts WHERE kind IN ('drug', 'symptom')").get().c;
  const rows = db.get()
    .prepare(`SELECT language,
                count(DISTINCT CASE WHEN status = 'approved' THEN concept_id END) AS approved,
                count(DISTINCT CASE WHEN status = 'machine' THEN concept_id END) AS machine,
                count(CASE WHEN status = 'submitted' THEN 1 END) AS pending_review
              FROM terms WHERE term_type = 'generic' AND language IS NOT NULL GROUP BY language`)
    .all();
  const byLang = new Map(rows.map((r) => [r.language, r]));
  const languages = [...new Set([...Object.keys(config.locales.languages), ...byLang.keys()])].sort();
  return {
    concepts: total,
    languages: languages.map((language) => {
      const r = byLang.get(language) || { approved: 0, machine: 0, pending_review: 0 };
      const covered = db.get()
        .prepare(`SELECT count(DISTINCT concept_id) AS c FROM terms WHERE term_type = 'generic' AND language = ?
                  AND status IN ('approved', 'machine')`)
        .get(language).c;
      return { language, approved: r.approved, machine: r.machine, pending_review: r.pending_review, missing: Math.max(0, total - covered) };
    }),
  };
}

async function run({ languages, limit } = {}) {
  const provider = getProvider();
  if (!provider) throw new HttpError(409, 'Auto-translate is off: set AUTO_TRANSLATE_PROVIDER');
  let remaining = Math.min(Number(limit) || config.autoTranslate.maxPerRun, config.autoTranslate.maxPerRun);
  const source = config.autoTranslate.sourceLanguage;
  const results = [];

  for (const language of targetLanguages(languages)) {
    if (remaining <= 0) break;
    const todo = gaps(language, remaining);
    let added = 0;
    let error = null;
    for (let i = 0; i < todo.length; i += config.autoTranslate.batchSize) {
      const batch = todo.slice(i, i + config.autoTranslate.batchSize);
      let translated;
      try {
        translated = await provider.translate(batch.map((c) => c.canonical_name), source, language);
      } catch (err) {
        error = err.message;
        break;
      }
      db.tx(() => {
        batch.forEach((c, j) => {
          const text = translated[j] && String(translated[j]).trim();
          if (!text) return;
          const { inserted } = terms.insertTerm({
            concept_id: c.concept_id, term_type: 'generic', language, country: null, text,
            method: `machine:${provider.name}`, author: `provider:${provider.name}`, confidence: provider.confidence,
            status: 'machine', client_id: `auto:${provider.name}:${c.concept_id}:${language}`,
          });
          if (inserted) added += 1;
        });
      });
      remaining -= batch.length;
    }
    results.push({ language, gaps: todo.length, added, error });
  }
  if (results.some((r) => r.added)) require('./packs').scheduleRebuild();
  db.audit('system', 'auto_translate.run', provider.name, results);
  return { provider: provider.name, results };
}

module.exports = { run, coverage, targetLanguages };
