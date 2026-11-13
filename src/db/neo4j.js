'use strict';

// Master knowledge graph: the raw imported sources (RXN, DRUG, ICD, SNOMED nodes).
const neo4j = require('neo4j-driver');
const config = require('../config');
const { HttpError } = require('../util');

let driver = null;

const enabled = () => Boolean(config.neo4j.uri);

function getDriver() {
  if (!enabled()) throw new HttpError(503, 'Neo4j is not configured (set NEO4J_URI)');
  if (!driver) {
    driver = neo4j.driver(config.neo4j.uri, neo4j.auth.basic(config.neo4j.user, config.neo4j.password), {
      disableLosslessIntegers: true,
    });
  }
  return driver;
}

async function run(cypher, params = {}, mode = 'READ') {
  const session = getDriver().session({
    database: config.neo4j.database,
    defaultAccessMode: mode === 'WRITE' ? neo4j.session.WRITE : neo4j.session.READ,
  });
  try {
    const result = await session.run(cypher, params);
    return result.records.map((r) => r.toObject());
  } finally {
    await session.close();
  }
}

const read = (cypher, params) => run(cypher, params, 'READ');
const write = (cypher, params) => run(cypher, params, 'WRITE');

async function ping() {
  if (!enabled()) return null;
  try {
    await getDriver().verifyConnectivity();
    return true;
  } catch {
    return false;
  }
}

async function close() {
  if (driver) await driver.close();
  driver = null;
}

module.exports = { enabled, read, write, ping, close };
