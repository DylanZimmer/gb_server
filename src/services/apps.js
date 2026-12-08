'use strict';

// The apps on the boxes that the server keeps up to date. Each app decides what a box with a given
// assignment should have and works out the plan (install / update / remove) from what the box reports.
// Every plan has the same shape, so gb_server_frontend applies them all the same way. To add an app, add
// it here and write a matching sync target in gb_server_frontend.
//
// An app may also take settings chosen for it on the box's page (sent at check-in as apps.<id>.settings).
// normalizeSettings() validates them (throwing HttpError 400) and returns what the server keeps; plan()
// gets them as its third argument. A setting left out means the box's assignment decides.
const packs = require('./packs');
const { HttpError, isLanguage } = require('../util');

const APPS = {
  codex: {
    name: 'Codex',
    /** settings: { languages?: ["uk", "ru"] } — the language packs Codex gets, instead of the assignment's languages. */
    normalizeSettings(input) {
      const out = {};
      if (input.languages != null) {
        if (!Array.isArray(input.languages)) throw new HttpError(400, 'codex settings.languages must be a list of language codes');
        const languages = [...new Set(input.languages.map((l) => String(l).toLowerCase()))].sort();
        if (languages.length > 10 || !languages.every(isLanguage)) {
          throw new HttpError(400, 'codex settings.languages must be 0-10 language codes like "uk"');
        }
        out.languages = languages;
      }
      return out;
    },
    /** installed: { packId: version | { version, content_hash?, intact? } } */
    plan: (assignment, installed, settings = {}) =>
      packs.planFor({ ...assignment, languages: settings.languages ?? assignment.languages }, installed, { format: 'codex' }),
  },
};

const APP_ID = /^[a-z][a-z0-9_-]{0,31}$/;

const get = (id) => APPS[id] || null;
const ids = () => Object.keys(APPS);

module.exports = { get, ids, APP_ID };
