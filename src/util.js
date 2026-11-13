'use strict';

const crypto = require('crypto');

class HttpError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

const now = () => new Date().toISOString();
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// Express 4 does not catch rejected promises; this forwards them to the error handler.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const parseJson = (text, fallback = null) => {
  if (text === null || text === undefined || text === '') return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

const isLanguage = (v) => typeof v === 'string' && /^[a-z]{2,3}$/.test(v);
const isCountry = (v) => typeof v === 'string' && /^[A-Z]{2}$/.test(v);

// Validates and normalises { country: 'UA', languages: ['uk'] }.
function normalizeAssignment(input) {
  if (!input || typeof input !== 'object') throw new HttpError(400, 'assignment must be an object');
  const country = String(input.country || '').toUpperCase();
  const languages = [...new Set((input.languages || []).map((l) => String(l).toLowerCase()))].sort();
  if (!isCountry(country)) throw new HttpError(400, 'assignment.country must be a 2-letter country code');
  if (!languages.length || languages.length > 10 || !languages.every(isLanguage)) {
    throw new HttpError(400, 'assignment.languages must be 1-10 language codes like "uk"');
  }
  return { country, languages };
}

module.exports = { HttpError, now, sha256, asyncHandler, parseJson, isLanguage, isCountry, normalizeAssignment };
