'use strict';
// Dynamic relay origin validation.
// Threat model: the worker connects to a user-supplied self-hosted relay
// origin, so this is an SSRF surface. Rules (spec v2.0 §1.4):
//   - public network requires wss:// + a pinned certificate SPKI fingerprint;
//   - plaintext ws:// is restricted to literal private/loopback IPs;
//   - forbidden: redirects (transport refuses 3xx), DNS rebinding (resolve once,
//     validate the exact address we connect to), link-local / multicast /
//     unspecified / cloud metadata IPs (incl. IPv4-mapped IPv6 forms).
const net = require('node:net');
const crypto = require('node:crypto');

const METADATA_V4 = new Set(['169.254.169.254', '169.254.0.23', '100.100.100.200']);
const METADATA_V6 = new Set(['fd00:ec2::254', 'fd00:ec2:0:0:0:0:0:254']);

function normalizeIp(ip) {
  let s = String(ip).trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  // Node reports IPv4-mapped IPv6 as ::ffff:a.b.c.d; also accept hex form.
  const dotted = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return { family: 4, ip: dotted[1], raw: s, mapped: true };
  const hexMapped = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16), lo = parseInt(hexMapped[2], 16);
    const ip4 = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    return { family: 4, ip: ip4, raw: s, mapped: true };
  }
  return { family: net.isIP(s) === 4 ? 4 : 6, ip: s, raw: s, mapped: false };
}

function ipv4Bytes(ip) {
  return ip.split('.').map((x) => Number(x));
}

function isPrivateV4(b) {
  return b[0] === 10 ||
    (b[0] === 172 && b[1] >= 16 && b[1] <= 31) ||
    (b[0] === 192 && b[1] === 168) ||
    b[0] === 127;
}

function expandIpv6(ip) {
  // Expand "::" and return 8 16-bit groups. Input must already be a valid v6.
  const parts = ip.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right].map((g) => parseInt(g || '0', 16));
  return groups.length === 8 && groups.every((n) => Number.isFinite(n)) ? groups : null;
}

function classifyAddress(rawIp) {
  const { family, ip, mapped } = normalizeIp(rawIp);
  if (family === 4) {
    if (!net.isIP(ip) || net.isIP(ip) !== 4) return { valid: false, forbidden: true, reason: 'invalid_ip' };
    const b = ipv4Bytes(ip);
    if (METADATA_V4.has(ip)) return { valid: true, forbidden: true, reason: 'cloud_metadata', family: 4, ip, mapped };
    if (b[0] === 0) return { valid: true, forbidden: true, reason: 'unspecified', family: 4, ip, mapped };
    if (b[0] === 169 && b[1] === 254) return { valid: true, forbidden: true, reason: 'link_local', family: 4, ip, mapped };
    if (b[0] === 224 && b[1] <= 239) return { valid: true, forbidden: true, reason: 'multicast', family: 4, ip, mapped };
    if (b[0] >= 224) return { valid: true, forbidden: true, reason: 'multicast_or_reserved', family: 4, ip, mapped };
    if (isPrivateV4(b)) {
      const loopback = b[0] === 127;
      const isPub = false;
      return { valid: true, forbidden: false, private: true, loopback, publicNetwork: isPub, family: 4, ip, mapped };
    }
    return { valid: true, forbidden: false, private: false, loopback: false, publicNetwork: true, family: 4, ip, mapped };
  }
  if (net.isIP(ip) !== 6) return { valid: false, forbidden: true, reason: 'invalid_ip' };
  const groups = expandIpv6(ip);
  if (!groups) return { valid: false, forbidden: true, reason: 'invalid_ip' };
  const canonical = groups.map((g) => g.toString(16)).join(':');
  if (METADATA_V6.has(canonical) || METADATA_V6.has(ip)) return { valid: true, forbidden: true, reason: 'cloud_metadata', family: 6, ip, mapped };
  // NAT64 64:ff9b::/96 embeds an IPv4 address.
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
    return classifyAddress(v4);
  }
  if (groups.every((g) => g === 0)) return { valid: true, forbidden: true, reason: 'unspecified', family: 6, ip, mapped };
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) {
    return { valid: true, forbidden: false, private: true, loopback: true, publicNetwork: false, family: 6, ip, mapped };
  }
  if ((groups[0] & 0xffc0) === 0xfe80) return { valid: true, forbidden: true, reason: 'link_local', family: 6, ip, mapped };
  if ((groups[0] & 0xff00) === 0xff00) return { valid: true, forbidden: true, reason: 'multicast', family: 6, ip, mapped };
  if ((groups[0] & 0xfe00) === 0xfc00) {
    // ULA is private; exact metadata fd00:ec2::254 checked above.
    return { valid: true, forbidden: false, private: true, loopback: false, publicNetwork: false, family: 6, ip, mapped };
  }
  return { valid: true, forbidden: false, private: false, loopback: false, publicNetwork: true, family: 6, ip, mapped };
}

function normalizeFingerprint(fp) {
  if (typeof fp !== 'string' || fp.trim() === '') return null;
  let s = fp.trim();
  if (s.startsWith('sha256/')) s = s.slice(7);
  else if (s.startsWith('sha256:')) s = s.slice(7);
  const hex = s.replace(/:/g, '');
  if (/^[a-fA-F0-9]{64}$/.test(hex)) {
    const b64 = Buffer.from(hex, 'hex').toString('base64');
    return { hex: hex.toLowerCase(), base64: b64, canonical: `sha256:${b64}` };
  }
  // base64 (standard or url-safe)
  try {
    const buf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (buf.length === 32) {
      return { hex: buf.toString('hex'), base64: buf.toString('base64'), canonical: `sha256:${buf.toString('base64')}` };
    }
  } catch { /* ignore */ }
  return null;
}

function spkiFingerprintFromCert(certLike) {
  let cert;
  if (certLike instanceof crypto.X509Certificate) cert = certLike;
  else {
    const pem = typeof certLike === 'string'
      ? certLike
      : Buffer.isBuffer(certLike) && certLike.toString('utf8').includes('BEGIN CERTIFICATE')
        ? certLike.toString('utf8')
        : null;
    if (!pem) {
      if (Buffer.isBuffer(certLike) && certLike.length > 0) cert = new crypto.X509Certificate(certLike);
      else if (certLike && certLike.raw && certLike.raw.length) cert = new crypto.X509Certificate(certLike.raw);
      else throw new TypeError('unsupported certificate input');
    } else cert = new crypto.X509Certificate(pem);
  }
  const der = cert.publicKey.export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(der).digest();
  return { hex: digest.toString('hex'), base64: digest.toString('base64'), canonical: `sha256:${digest.toString('base64')}` };
}

/**
 * Validate a relay origin before any socket is opened.
 * @param {string} origin e.g. ws://127.0.0.1:8787 or wss://relay.example
 * @param {{spkiFingerprint?: string}} opts required for wss
 */
function validateRelayOrigin(origin, opts = {}) {
  let u;
  try { u = new URL(origin); } catch { return { ok: false, code: 'E_ORIGIN_INVALID', reason: 'unparseable origin' }; }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
    return { ok: false, code: 'E_ORIGIN_PROTOCOL', reason: 'origin must use ws:// or wss://' };
  }
  if (u.username || u.password) return { ok: false, code: 'E_ORIGIN_CREDENTIALS', reason: 'credentials in origin are forbidden' };
  if (u.pathname && u.pathname !== '/') return { ok: false, code: 'E_ORIGIN_PATH', reason: 'relay origin must not include a path' };
  if (u.search || u.hash) return { ok: false, code: 'E_ORIGIN_QUERY', reason: 'relay origin must not include query or fragment' };
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const hostIsIp = net.isIP(host) !== 0;
  if (u.protocol === 'ws:') {
    if (!hostIsIp) return { ok: false, code: 'E_PLAINTEXT_PUBLIC', reason: 'plaintext ws:// requires a literal private or loopback IP' };
    const c = classifyAddress(host);
    if (!c.valid || c.forbidden) return { ok: false, code: 'E_ADDRESS_FORBIDDEN', reason: c.reason || 'forbidden address', address: c };
    if (!c.private && !c.loopback) return { ok: false, code: 'E_PLAINTEXT_PUBLIC', reason: 'plaintext ws:// only allowed for private or loopback IPs' };
    const port = Number(u.port || 80);
    return {
      ok: true, protocol: 'ws:', transport: 'ws', host, port, origin: `ws://${host.includes(':') ? `[${host}]` : host}:${port}`,
      address: c, warning: 'PLAINTEXT_LAN_ONLY',
    };
  }
  // wss://: with SPKI pin => pinned self-signed mode; without pin => standard public CA validation.
  let fp = null;
  if (opts.spkiFingerprint) {
    fp = normalizeFingerprint(opts.spkiFingerprint);
    if (!fp) return { ok: false, code: 'E_SPKI_INVALID', reason: 'SPKI fingerprint must be sha256 base64 or hex' };
  }
  if (hostIsIp) {
    const c = classifyAddress(host);
    if (!c.valid || c.forbidden) return { ok: false, code: 'E_ADDRESS_FORBIDDEN', reason: c.reason || 'forbidden address', address: c };
  } else if (!host || host.includes(' ')) {
    return { ok: false, code: 'E_ORIGIN_INVALID', reason: 'invalid hostname' };
  }
  const port = Number(u.port || 443);
  return {
    ok: true, protocol: 'wss:', transport: 'wss', host, port,
    origin: `wss://${host.includes(':') ? `[${host}]` : host}:${port}`,
    spki: fp, caMode: !fp, caValidated: !fp, warning: null,
  };
}

/**
 * Validate a resolved IP (DNS answer) right before opening the socket.
 * A public hostname resolving to a private/loopback address is classic DNS
 * rebinding, so by default only public unicast addresses are accepted here.
 * (Literal private IP origins do not go through DNS resolution and remain
 * allowed by validateRelayOrigin.)
 */
function validateResolvedAddress(ip, opts = {}) {
  const c = classifyAddress(ip);
  if (!c.valid || c.forbidden) {
    return { ok: false, code: 'E_ADDRESS_FORBIDDEN', reason: c.reason || 'forbidden resolved address', address: c };
  }
  if (opts.allowPrivate !== true && (c.private || c.loopback)) {
    return { ok: false, code: 'E_ADDRESS_FORBIDDEN', reason: 'private_or_loopback_resolution', address: c };
  }
  return { ok: true, address: c };
}

module.exports = {
  validateRelayOrigin,
  validateResolvedAddress,
  classifyAddress,
  normalizeFingerprint,
  spkiFingerprintFromCert,
  METADATA_V4,
  METADATA_V6,
};
