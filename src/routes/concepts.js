'use strict';

// Concept lookups for any signed-in caller.
const express = require('express');
const db = require('../db/sqlite');
const concepts = require('../services/concepts');
const { requireRole } = require('../auth');
const { HttpError } = require('../util');

const router = express.Router();
router.use(requireRole());

// GET /v1/concepts?q=ibuprofen
router.get('/', (req, res) => {
  if (!req.query.q) throw new HttpError(400, 'q is required');
  res.json({ concepts: concepts.search(String(req.query.q), req.query.limit) });
});

// GET /v1/concepts/lookup?system=rxnorm&id=5640 — outside ID to Concept ID.
router.get('/lookup', (req, res) => {
  const concept = concepts.findByMapping(String(req.query.system || ''), String(req.query.id || ''));
  if (!concept) throw new HttpError(404, 'No concept for that ID');
  res.json({ concept, mappings: concepts.getMappings(concept.concept_id) });
});

// GET /v1/concepts/:id — the concept, its outside IDs, and every term attached to it.
router.get('/:id', (req, res) => {
  const concept = concepts.getConcept(req.params.id);
  if (!concept) throw new HttpError(404, 'Concept not found');
  const termRows = db.get()
    .prepare('SELECT id, term_type, language, country, text, status, method, confidence FROM terms WHERE concept_id = ? ORDER BY term_type, language, country, id')
    .all(concept.concept_id);
  res.json({ concept, mappings: concepts.getMappings(concept.concept_id), terms: termRows });
});

module.exports = router;
