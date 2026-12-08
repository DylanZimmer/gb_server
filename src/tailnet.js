'use strict';

// Which tailnet device is calling. Boxes reach the server through `tailscale serve` on the host, which
// overwrites X-Forwarded-For with the caller's tailnet IP. The server then asks Tailscale (whois) which
// device has that IP. Neither step trusts anything the caller says about itself.
const http = require('http');
const net = require('net');
const { execFile } = require('child_process');
const config = require('./config');

const unmap = (ip) => (typeof ip === 'string' && ip.startsWith('::ffff:') ? ip.slice(7) : ip || '');

const serveFrom = new net.BlockList();
for (const entry of config.tailnet.serveFrom) {
  const [addr, bits] = entry.split('/');
  const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
  if (!net.isIP(addr)) throw new Error(`TAILSCALE_SERVE_FROM: "${entry}" is not an IP or CIDR`);
  if (bits === undefined) serveFrom.addAddress(addr, type);
  else serveFrom.addSubnet(addr, Number(bits), type);
}

/** The caller's tailnet IP, or null when the request did not come through `tailscale serve`. */
function callerAddr(req) {
  const peer = unmap(req.socket.remoteAddress);
  if (!net.isIP(peer) || !serveFrom.check(peer, net.isIPv6(peer) ? 'ipv6' : 'ipv4')) return null;
  const forwarded = String(req.get('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ip = unmap(forwarded[forwarded.length - 1]);
  return net.isIP(ip) ? ip : null;
}

/** The device Tailscale reports for a whois answer, in the shape the server stores. */
function toDevice(answer, ip) {
  const node = answer && answer.Node;
  if (!node || !node.StableID) return null;
  return {
    node_id: node.StableID,
    name: node.ComputedName || String(node.Name || '').split('.')[0] || node.StableID,
    dns_name: String(node.Name || '').replace(/\.$/, '') || null,
    ip,
    tags: Array.isArray(node.Tags) ? node.Tags : [],
  };
}

function whoisSocket(ip) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: config.tailnet.socket,
      path: `/localapi/v0/whois?addr=${encodeURIComponent(ip)}`,
      headers: { Host: 'local-tailscaled.sock' },
      timeout: 5000,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode === 404) return resolve(null);
        if (res.statusCode !== 200) return reject(new Error(`tailscaled answered ${res.statusCode}: ${body.trim().slice(0, 200)}`));
        try { return resolve(JSON.parse(body)); } catch (err) { return reject(err); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('tailscaled did not answer within 5s')));
    req.on('error', reject);
    req.end();
  });
}

function whoisCli(ip) {
  return new Promise((resolve, reject) => {
    execFile(config.tailnet.cli, ['whois', '--json', ip], { timeout: 5000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        // An IP no device has is an error from the CLI too; tell it apart from the CLI not working.
        if (/no match|not found/i.test(`${stderr}${stdout}`)) return resolve(null);
        return reject(new Error(`tailscale whois failed: ${(stderr || err.message).trim().slice(0, 200)}`));
      }
      try { return resolve(JSON.parse(stdout)); } catch (e) { return reject(e); }
    });
  });
}

/**
 * Asks Tailscale which device has a tailnet IP. Resolves to a device, or null when no device has it.
 * Rejects when Tailscale can't be asked. Replaced in tests.
 */
async function whois(ip) {
  const mode = config.tailnet.whois;
  if (mode === 'off') throw new Error('TAILSCALE_WHOIS is off');
  const answer = mode === 'cli' ? await whoisCli(ip) : await whoisSocket(ip);
  return toDevice(answer, ip);
}

/**
 * The tailnet device that sent this request, null when it did not come through `tailscale serve`.
 * Rejects when Tailscale can't be asked.
 */
async function identify(req) {
  const ip = callerAddr(req);
  if (!ip) return null;
  return module.exports.whois(ip);
}

module.exports = { callerAddr, identify, whois, toDevice };
