'use strict';

// Test-only provider: returns the source text unchanged with confidence 0.
// Lets you exercise the auto-translate pipeline without an account. Never use it in production.
module.exports = {
  name: 'echo',
  confidence: 0,
  async translate(texts) {
    return texts.slice();
  },
};
