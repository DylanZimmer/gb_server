'use strict';

// Review queue for reviewers and admins.
const express = require('express');
const terms = require('../services/terms');
const { requireRole } = require('../auth');
const { HttpError } = require('../util');

const router = express.Router();
router.use(requireRole('reviewer', 'admin'));

// GET /v1/review/queue?language=uk&type=generic&status=submitted|machine
// Each item includes `current`: the name shipping today, for comparison.
router.get('/queue', (req, res) => res.json({ items: terms.reviewQueue(req.principal, req.query) }));

// POST /v1/review/terms/:id  { action: "approve" | "reject" | "edit", text?, note? }
router.post('/terms/:id', (req, res) => res.json({ term: terms.review(req.principal, req.params.id, req.body || {}) }));

// GET /v1/review/terms/:id/history
router.get('/terms/:id/history', (req, res) => {
  const term = terms.getTerm(req.params.id);
  if (!term) throw new HttpError(404, 'Term not found');
  res.json({ term, history: terms.history(term.id) });
});

module.exports = router;
