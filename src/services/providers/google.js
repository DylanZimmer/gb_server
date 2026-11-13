'use strict';

// Google Cloud Translation (v2 REST). Needs GOOGLE_TRANSLATE_API_KEY.
const config = require('../../config');

module.exports = {
  name: 'google',
  confidence: config.autoTranslate.machineConfidence,
  async translate(texts, source, target) {
    const key = config.autoTranslate.googleApiKey;
    if (!key) throw new Error('GOOGLE_TRANSLATE_API_KEY is not set');
    const res = await fetch(`https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: texts, source, target, format: 'text' }),
    });
    if (!res.ok) throw new Error(`Google Translate ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    return data.data.translations.map((t) => t.translatedText);
  },
};
