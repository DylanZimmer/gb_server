#!/usr/bin/env node
'use strict';

// Command line for admin tasks that do not need the HTTP server.
//   npm run cli -- create-user --name "Ana" --role reviewer --languages uk,ru
//   npm run cli -- create-instance --name "Kyiv clinic" --country UA --languages uk
//   npm run cli -- seed | link | auto-translate [--languages sw] | build-packs | coverage
//   npm run cli -- ingest --sources rxnorm --limit 20 [--force]
//   npm run cli -- after-ingest          (link + auto-translate + build; used by scripts/run-ingest.sh)
//   npm run cli -- pipeline
const config = require('./config');
const db = require('./db/sqlite');
const neo = require('./db/neo4j');
const auth = require('./auth');
const terms = require('./services/terms');
const packs = require('./services/packs');
const linker = require('./services/linker');
const autoTranslate = require('./services/autoTranslate');
const jobs = require('./services/jobs');
const { normalizeAssignment } = require('./util');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else {
        args[key] = next;
        i += 1;
      }
    } else args._.push(argv[i]);
  }
  return args;
}

const csv = (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
const print = (obj) => console.log(JSON.stringify(obj, null, 2));

const COMMANDS = {
  'create-user': (a) => {
    const { principal, apiKey } = auth.createPrincipal({ kind: 'user', name: a.name, role: a.role, languages: csv(a.languages) });
    print({ user: principal, api_key: apiKey, note: 'Store this key now. It is not shown again.' });
  },
  'create-instance': (a) => {
    const assignment = a.country ? normalizeAssignment({ country: a.country, languages: csv(a.languages) }) : null;
    const { principal, apiKey } = auth.createPrincipal({ kind: 'instance', name: a.name, role: 'instance', assignment });
    print({ instance: principal, api_key: apiKey, note: 'Store this key now. It is not shown again.' });
  },
  seed: () => print(terms.importCodexPacks(config.seedDir)),
  link: async () => print(await linker.linkFromGraph()),
  'auto-translate': async (a) => print(await autoTranslate.run({ languages: csv(a.languages), limit: a.limit })),
  'build-packs': () => print(packs.buildAll()),
  coverage: () => print(autoTranslate.coverage()),
  ingest: async (a) => {
    const result = await jobs.runIngest(
      { sources: csv(a.sources), force: Boolean(a.force), limit: Number(a.limit) || 0, unify: !a['no-unify'], dump: Boolean(a.dump) },
      'cli', (event) => console.log(JSON.stringify(event)),
    );
    if (result.ok) print(await linker.linkFromGraph());
    process.exitCode = result.ok ? 0 : 1;
  },
  'after-ingest': async () => print(await jobs.afterIngest('cli')),
  alert: async (a) => {
    await require('./services/alerts').send(String(a.message || 'alert'));
  },
  pipeline: async (a) => print(await jobs.runPipeline('cli', { sources: csv(a.sources), force: Boolean(a.force), limit: Number(a.limit) || 0 })),
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const name = args._[0];
  if (!COMMANDS[name]) {
    console.log(`Commands: ${Object.keys(COMMANDS).join(', ')}`);
    process.exitCode = name ? 1 : 0;
    return;
  }
  db.get();
  try {
    await COMMANDS[name](args);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await neo.close();
    db.close();
  }
}

main();
