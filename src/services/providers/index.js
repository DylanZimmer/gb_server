'use strict';

// Machine translation providers. Each one is { name, confidence, translate(texts, source, target) -> string[] }.
// Add a provider (for example an AI model) by writing a module like google.js and listing it here;
// then set AUTO_TRANSLATE_PROVIDER to its name. Nothing else needs to change.
const config = require('../../config');

const PROVIDERS = {
  google: () => require('./google'),
  echo: () => require('./echo'),
};

function getProvider(name = config.autoTranslate.provider) {
  if (!name || name === 'none') return null;
  const load = PROVIDERS[name];
  if (!load) throw new Error(`Unknown AUTO_TRANSLATE_PROVIDER "${name}" (known: ${Object.keys(PROVIDERS).join(', ')}, none)`);
  return load();
}

module.exports = { getProvider, names: Object.keys(PROVIDERS) };
