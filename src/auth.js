'use strict';

// API keys. Every caller sends "Authorization: Bearer <key>".
// Roles: admin (everything), reviewer (review queue), translator (submit), instance (check in, download, submit).
// The ADMIN_API_KEY setting is a bootstrap admin key for creating the first real accounts.
const crypto = require('crypto');
const config = require('./config');
const db = require('./db/sqlite');
const { HttpError, now, parseJson } = require('./util');

const ROLES = ['admin', 'reviewer', 'translator', 'instance'];
const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');
const newKey = () => `gbs_${crypto.randomBytes(24).toString('hex')}`;

const BOOTSTRAP_ADMIN = { id: 'bootstrap-admin', kind: 'user', name: 'Bootstrap admin', role: 'admin', languages: [], assignment: null };

function toPrincipal(row) {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    role: row.role,
    languages: parseJson(row.languages, []),
    assignment: parseJson(row.assignment),
    installed: parseJson(row.installed, {}),
    revoked: Boolean(row.revoked),
    last_seen_at: row.last_seen_at,
    last_check_in_at: row.last_check_in_at,
    created_at: row.created_at,
    ...(row.kind === 'instance' ? {
      apps: parseJson(row.apps, {}),
      enrolled_via: row.enrolled_via || 'admin',
      tailnet: row.tailscale_node_id ? {
        node_id: row.tailscale_node_id, name: row.tailscale_name, ip: row.tailscale_ip, seen_at: row.tailscale_seen_at,
      } : null,
    } : {}),
  };
}

function authenticate(req, res, next) {
  req.principal = null;
  const match = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
  if (!match) return next();
  const hash = hashKey(match[1]);
  if (config.adminApiKey) {
    const a = Buffer.from(hash, 'hex');
    const b = Buffer.from(hashKey(config.adminApiKey), 'hex');
    if (crypto.timingSafeEqual(a, b)) {
      req.principal = BOOTSTRAP_ADMIN;
      return next();
    }
  }
  const row = db.get().prepare('SELECT * FROM principals WHERE key_hash = ?').get(hash);
  if (!row || row.revoked) return next(new HttpError(401, 'Invalid or revoked API key'));
  db.get().prepare('UPDATE principals SET last_seen_at = ? WHERE id = ?').run(now(), row.id);
  req.principal = toPrincipal(row);
  return next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.principal) return next(new HttpError(401, 'API key required (Authorization: Bearer <key>)'));
    if (roles.length && !roles.includes(req.principal.role)) {
      return next(new HttpError(403, `This needs the ${roles.join(' or ')} role`));
    }
    return next();
  };
}

/** Creates a user or instance and returns its API key. The key is shown once; only its hash is stored. */
function createPrincipal({ kind, name, role, languages = [], assignment = null }) {
  if (!ROLES.includes(role)) throw new HttpError(400, `role must be one of ${ROLES.join(', ')}`);
  if (kind === 'instance' && role !== 'instance') throw new HttpError(400, 'instances have the instance role');
  if (kind === 'user' && role === 'instance') throw new HttpError(400, 'users cannot have the instance role');
  if (!name || String(name).length > 200) throw new HttpError(400, 'name is required (max 200 characters)');
  const id = `${kind === 'instance' ? 'i' : 'u'}_${crypto.randomBytes(5).toString('hex')}`;
  const apiKey = newKey();
  db.get()
    .prepare(`INSERT INTO principals (id, kind, name, role, languages, assignment, key_hash, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, kind, String(name), role, JSON.stringify(languages), assignment ? JSON.stringify(assignment) : null, hashKey(apiKey), now());
  return { principal: getPrincipal(id), apiKey };
}

function getPrincipal(id) {
  const row = db.get().prepare('SELECT * FROM principals WHERE id = ?').get(id);
  return row ? toPrincipal(row) : null;
}

function listPrincipals(kind) {
  return db.get().prepare('SELECT * FROM principals WHERE kind = ? ORDER BY created_at').all(kind).map(toPrincipal);
}

// ── Boxes on the tailnet ────────────────────────────────────────────────────

const instanceByNode = (nodeId) =>
  db.get().prepare("SELECT * FROM principals WHERE kind = 'instance' AND tailscale_node_id = ?").get(nodeId);

/** Records the tailnet device an instance was seen on. */
function recordDevice(id, device) {
  db.get()
    .prepare('UPDATE principals SET tailscale_node_id = ?, tailscale_name = ?, tailscale_ip = ?, tailscale_seen_at = ? WHERE id = ?')
    .run(device.node_id, device.name, device.ip, now(), id);
}

/**
 * Enrolls the box on a tailnet device (already checked by the caller to carry the enrollment tag).
 * A device gets one instance: enrolling again from the same device (e.g. after the box lost its key)
 * issues a new key for its existing instance, keeping its ID and history.
 */
function enrollInstance(device, { assignment = null } = {}) {
  return db.tx(() => {
    const existing = instanceByNode(device.node_id);
    if (existing) {
      if (existing.revoked) throw new HttpError(403, `This device's box (${existing.id}) was revoked; ask an admin`);
      const apiKey = rotateKey(existing.id);
      recordDevice(existing.id, device);
      if (assignment) db.get().prepare('UPDATE principals SET assignment = ? WHERE id = ?').run(JSON.stringify(assignment), existing.id);
      return { principal: getPrincipal(existing.id), apiKey, created: false };
    }
    const { principal, apiKey } = createPrincipal({ kind: 'instance', name: device.name, role: 'instance', assignment });
    db.get().prepare("UPDATE principals SET enrolled_via = 'tailnet' WHERE id = ?").run(principal.id);
    recordDevice(principal.id, device);
    return { principal: getPrincipal(principal.id), apiKey, created: true };
  });
}

/**
 * Checks a box's key against the tailnet device it was used from. An instance not yet tied to a device
 * (added on the admin page) is tied to the first device it checks in from. Returns what happened:
 * 'same', 'linked', 'taken' (another instance has that device; nothing recorded) or 'mismatch'.
 */
function matchDevice(principal, device) {
  const row = db.get().prepare('SELECT tailscale_node_id FROM principals WHERE id = ?').get(principal.id);
  if (row.tailscale_node_id && row.tailscale_node_id !== device.node_id) return 'mismatch';
  if (!row.tailscale_node_id) {
    const other = instanceByNode(device.node_id);
    if (other && other.id !== principal.id) return 'taken';
  }
  recordDevice(principal.id, device);
  return row.tailscale_node_id ? 'same' : 'linked';
}

function updatePrincipal(id, { revoked, assignment, languages, name, tailnet }) {
  const current = getPrincipal(id);
  if (!current) throw new HttpError(404, 'Not found');
  const d = db.get();
  if (tailnet === null) {
    d.prepare('UPDATE principals SET tailscale_node_id = NULL, tailscale_name = NULL, tailscale_ip = NULL, tailscale_seen_at = NULL WHERE id = ?').run(id);
  }
  if (revoked !== undefined) d.prepare('UPDATE principals SET revoked = ? WHERE id = ?').run(revoked ? 1 : 0, id);
  if (assignment !== undefined) d.prepare('UPDATE principals SET assignment = ? WHERE id = ?').run(assignment ? JSON.stringify(assignment) : null, id);
  if (languages !== undefined) d.prepare('UPDATE principals SET languages = ? WHERE id = ?').run(JSON.stringify(languages), id);
  if (name !== undefined) d.prepare('UPDATE principals SET name = ? WHERE id = ?').run(String(name), id);
  return getPrincipal(id);
}

/** Issues a new key for an account (the old key stops working). */
function rotateKey(id) {
  if (!getPrincipal(id)) throw new HttpError(404, 'Not found');
  const apiKey = newKey();
  db.get().prepare('UPDATE principals SET key_hash = ? WHERE id = ?').run(hashKey(apiKey), id);
  return apiKey;
}

module.exports = {
  authenticate, requireRole, createPrincipal, getPrincipal, listPrincipals, updatePrincipal, rotateKey,
  enrollInstance, matchDevice, ROLES,
};
