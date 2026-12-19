#!/usr/bin/env node
'use strict';
// CindyA2A resident Node worker (M2B).
// JSON-RPC 2.0 stdio server wiring the M2A protocol/security engine to the
// plugin sandbox (main.js), the mainView UI bridge and the 7 Agent tools.
// stdout is reserved for JSON-RPC lines; diagnostics go to stderr only.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const net = require('node:net');
const dns = require('node:dns').promises;
const readline = require('node:readline');

const { Identity, verifyHelloChallenge } = require('../lib/identity');
const { canonicalize, jcsHash, sha256Hex } = require('../lib/jcs');
const { scan: dlpScan } = require('../lib/dlp');
const { parseInvite } = require('../lib/invite');
const { validateRelayOrigin, validateResolvedAddress, classifyAddress, normalizeFingerprint, spkiFingerprintFromCert } = require('../lib/origin-validator');
const { SignedLog } = require('../lib/signed-log');
const { RelayWsTransport } = require('../lib/relay-ws-transport');
const { SyncEngine } = require('../lib/sync-engine');
const { IngressQuarantine } = require('../lib/quarantine');
const { QuotaGovernor, PresenceManager } = require('../lib/governor');
const { initialState, reduce, validateAnchor, commitHashFor, a2aStateFor, A2A_STATES } = require('../lib/state-machine');
const { validateAssertion } = require('../lib/assertions');
const { validateVerificationReceipt } = require('../lib/receipts');
const { AtomicMemoryStore, normalizeText, normalizeKey, hasInjectionPatterns } = require('../lib/memory');
const { loadOrCreateIdentity } = require('./identity-store');
const { HostedRelayManager } = require('../lib/hosted-relay');
const { P2PHost } = require('../lib/p2p-host');
const { P2PClient } = require('../lib/p2p-client');

// ---------- M4-Prep: redacted diagnostics trace ring (never secrets/body/personal paths) ----------
const DIAG_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DIAG_RING_LIMIT = 200;
const DIAG_SENSITIVE_KEY_RE = /(private|secret|token|password|passphrase|authorization|cookie|credential|api[_-]?key|join[_-]?token|admin[_-]?token|p2p[_-]?topic|^pt$|^topic$)/i;
const DIAG_BODY_KEY_RE = /^(text|content|body|message|topic|question|summary|diff|context|prompt|command|args|payload|raw|note|constraint|resolution|title|description|card|proof|sig|signature|pubkey|private_key|privateKey|identity_key|key)$/i;
const DIAG_PATH_KEY_RE = /(^|_)(path|dir|directory|file|cwd|home)$/i;

const DIAG_KEEP_LOCAL_ID_KEYS = new Set(['target_member_id', 'target_companion_id', 'companion_id', 'member_id', 'actor_member_id', 'to_member_id', 'next_member', 'sender_member_id', 'companion_name', 'target_companion_name', 'target_display_name', 'display_name']);

function sanitizeDiagString(input, extra = {}, opts = {}) {
  let s = String(input == null ? '' : input);
  if (s.length > 500) s = s.slice(0, 500) + '…';
  const paths = [extra.dataDir, extra.home].filter((x) => typeof x === 'string' && x.length >= 3);
  for (const p of paths) {
    try {
      s = s.split(p).join('<path>');
      const norm = p.replace(/\\/g, '/');
      if (norm !== p) s = s.split(norm).join('<path>');
    } catch { /* ignore */ }
  }
  s = s.replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '<redacted-secret>');
  s = s.replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '<redacted-data>');
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1<redacted>');
  s = s.replace(/(admin[_-]?token|join[_-]?token|invite[_-]?token|session[_-]?token|token|secret|password|passphrase)(\s*[:=]\s*)(["']?)[^\s"',;}]+/gi, '$1$2<redacted>');
  s = s.replace(/([?&#](?:token|key|secret|sig|in|invite)[=])[^&\s"']+/gi, '$1<redacted>');
  s = s.replace(/#[A-Za-z0-9_-]{16,}/g, '#<redacted>');
  // Absolute / user-specific paths (Windows drive, UNC, POSIX home/temp/data dirs).
  s = s.replace(/[A-Za-z]:[\\\/][^\s"'`<>|]+/g, '<path>');
  s = s.replace(/\\\\[^\s"'`<>|]+/g, '<path>');
  s = s.replace(/\/(?:Users|home|root|tmp|var|etc|private\/var|opt|mnt)\/[^\s"'`<>|]+/g, '<path>');
  // Long opaque IDs/tokens/hashes are not needed for diagnostics; keep local-visible companion target ids/names.
  s = s.replace(/\b[a-f0-9]{64}\b/gi, '<hash>');
  if (!opts.keepLocalId) s = s.replace(/\b[A-Za-z0-9_-]{28,}={0,2}\b/g, '<id>');
  s = s.replace(/[\r\n\t]+/g, ' ').trim();
  return s;
}

function sanitizeDiagFields(value, extra = {}, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return sanitizeDiagString(value, extra);
  if (depth > 3) return '<nested>';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => sanitizeDiagFields(v, extra, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).slice(0, 40)) {
      if (DIAG_SENSITIVE_KEY_RE.test(k)) continue;
      if (DIAG_BODY_KEY_RE.test(k)) continue;
      if (DIAG_PATH_KEY_RE.test(k)) { out[k] = '<path>'; continue; }
      if (typeof value[k] === 'string' && DIAG_KEEP_LOCAL_ID_KEYS.has(k)) {
        out[k] = sanitizeDiagString(value[k], extra, { keepLocalId: true });
        continue;
      }
      out[k] = sanitizeDiagFields(value[k], extra, depth + 1);
    }
    return out;
  }
  return '<redacted>';
}


function sanitizeDeviceLabel(v) {
  if (typeof v !== 'string') return null;
  let s = v.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[/\\:<>"']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return null;
  const chars = Array.from(s);
  return (chars.length > 40 ? chars.slice(0, 40).join('') : s).trim() || null;
}

function hostDeviceEnv() {
  const platform = process.platform === 'win32' ? 'windows' : (process.platform === 'darwin' ? 'macos' : process.platform);
  let label = null;
  try { label = sanitizeDeviceLabel(os.hostname()); } catch { label = null; }
  return { device_label: label || 'this-device', platform };
}

function normalizeCompanionHome(home) {
  if (!home || typeof home !== 'object' || Array.isArray(home)) return null;
  return {
    isSelf: typeof home.isSelf === 'boolean' ? home.isSelf : null,
    online: home.online === false ? false : true,
    deviceName: sanitizeDeviceLabel(home.deviceName),
  };
}

function platformLabel(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase().slice(0, 16);
  if (!s) return null;
  if (s === 'win32' || s === 'windows') return 'windows';
  if (s === 'darwin' || s === 'macos') return 'macos';
  if (s === 'linux') return 'linux';
  return s.replace(/[^a-z0-9._-]/g, '') || null;
}

const ROUTINE_TYPES = Object.freeze({
  'quest.created': ['guild_id', 'quest_id', 'to_member_id'],
  'round.advanced': ['guild_id', 'quest_id', 'round', 'phase', 'next_member', 'to_member_id'],
  'ask.peer': ['guild_id', 'quest_id', 'to_member_id', 'ask_id'],
  'human.needed': ['guild_id', 'quest_id', 'need_id'],
  'human.decision': ['guild_id', 'quest_id', 'decision_id'],
  'human.constraint': ['guild_id', 'quest_id', 'constraint_seq'],
});

const DEFAULT_CONFIG = {
  guildId: 'local-guild',
  memberId: null,
  bannedWords: [],
  hourlyLimit: 15,
  cooldownMs: 20000,
  wakeDebounceMs: 3000,
  wakeDebounceMaxMs: 12000,
  wakePermissionMode: null,
  readOnlyWhitelist: [],
  partners: [],
  relay: null,
  wallClockMs: 30 * 60 * 1000,
  memoryConfirm: { enabled: false, guilds: [], sources: [] },
  linkTrustMode: 'confirm_each',
  trustedHostFingerprints: [],
};

function resolveDataDir(options = {}) {
  const explicit = options.dataDir || process.env.CINDY_A2A_DATA_DIR;
  if (explicit) return path.resolve(explicit);
  const base = path.join(os.homedir(), '.cindy-a2a');
  const scope = process.env.CINDY_GHOST_INSTANCE_ID || process.env.CINDY_INSTANCE_ID ||
    process.env.CINDY_OWNER_ID || process.env.CINDY_GHOST_ID || 'cindy-a2a';
  const safe = String(scope).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'cindy-a2a';
  return path.join(base, safe);
}

class PluginError extends Error {
  constructor(code, message, data = {}) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function fail(code, message, extra = {}) {
  throw new PluginError(code, message, extra);
}

function normalizeMaxUses(v, fallback = 1) {
  return Number.isInteger(v) && v >= 1 && v <= 5 ? v : fallback;
}

const LINK_TRUST_MODES = Object.freeze(['confirm_each', 'trusted_hosts', 'autonomous']);
function normalizeTrustFingerprint(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim().toLowerCase();
  if (!s || s.length > 128 || !/^[a-z0-9._:-]+$/.test(s)) return '';
  return s;
}
function normalizeTrustFingerprints(list, fallback = []) {
  if (!Array.isArray(list)) return fallback.slice();
  const seen = new Set();
  const out = [];
  for (const x of list) {
    const fp = normalizeTrustFingerprint(x);
    if (!fp || seen.has(fp)) continue;
    seen.add(fp);
    out.push(fp);
    if (out.length >= 50) break;
  }
  return out;
}

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function expectObject(v, label) {
  if (!isPlainObject(v)) fail('E_INVALID_ARGS', `${label} must be an object`);
  return v;
}

function checkKeys(obj, allowed, label) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) fail('E_INVALID_ARGS', `unexpected field ${label}.${k}`);
  }
}

function reqString(obj, key, { min = 1, max = 8000, pattern = null } = {}) {
  const v = obj[key];
  if (typeof v !== 'string') fail('E_INVALID_ARGS', `${key} must be a string`);
  if (v.length < min) fail('E_INVALID_ARGS', `${key} must be at least ${min} characters`);
  if (v.length > max) fail('E_INVALID_ARGS', `${key} must be at most ${max} characters`);
  if (pattern && !pattern.test(v)) fail('E_INVALID_ARGS', `${key} has invalid format`);
  return v;
}

function optString(obj, key, { max = 8000 } = {}) {
  if (obj[key] === undefined) return undefined;
  if (typeof obj[key] !== 'string') fail('E_INVALID_ARGS', `${key} must be a string`);
  if (obj[key].length > max) fail('E_INVALID_ARGS', `${key} must be at most ${max} characters`);
  return obj[key];
}

function optInt(obj, key, { min = -Infinity, max = Infinity } = {}) {
  if (obj[key] === undefined) return undefined;
  if (!Number.isInteger(obj[key]) || obj[key] < min || obj[key] > max) {
    fail('E_INVALID_ARGS', `${key} must be an integer between ${min} and ${max}`);
  }
  return obj[key];
}

function clampStr(v, max) {
  const s = typeof v === 'string' ? v : String(v ?? '');
  return s.length > max ? s.slice(0, max) : s;
}

const ATOMIC_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const ATOMIC_RETRY_DELAYS = [20, 50, 100];

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + Math.max(1, ms);
    while (Date.now() < end) { /* fallback busy wait */ }
  }
}

function writeJsonAtomic(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = JSON.stringify(data, null, 2);
  let tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let attempts = 0;
  let lastErr = null;
  const wrapErr = (err) => Object.assign(
    new Error(`E_STATE_SAVE_FAILED: ${(err && err.code) || 'E_SAVE'}: ${(err && err.message) || String(err)}`),
    { code: (err && err.code) || 'E_STATE_SAVE_FAILED', cause: err, attempts }
  );
  try {
    // Create the unique temp file with transient-lock retries too.
    for (let wi = 0; wi <= ATOMIC_RETRY_DELAYS.length; wi++) {
      attempts++;
      try {
        fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode });
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
        if (!ATOMIC_RETRY_CODES.has(e && e.code) || wi >= ATOMIC_RETRY_DELAYS.length) throw wrapErr(e);
        sleepSync(ATOMIC_RETRY_DELAYS[wi]);
        tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      }
    }
    if (lastErr) throw wrapErr(lastErr);
    for (let i = 0; i <= ATOMIC_RETRY_DELAYS.length; i++) {
      attempts++;
      try {
        fs.renameSync(tmp, file);
        lastErr = null;
        try { fs.chmodSync(file, mode); } catch { /* best effort on Windows */ }
        return { attempts, fallback: null };
      } catch (e) {
        lastErr = e;
        if (!ATOMIC_RETRY_CODES.has(e && e.code)) throw wrapErr(e);
        if (i < ATOMIC_RETRY_DELAYS.length) { sleepSync(ATOMIC_RETRY_DELAYS[i]); continue; }
      }
    }
    // Last-resort fallback for Windows HIPS/AV transient-sharing locks:
    // write target directly while keeping the unique tmp until cleanup succeeds.
    if (ATOMIC_RETRY_CODES.has(lastErr && lastErr.code)) {
      try {
        fs.writeFileSync(file, payload, { encoding: 'utf8', mode });
        try { fs.chmodSync(file, mode); } catch { /* ignore */ }
        return { attempts, fallback: 'direct' };
      } catch (e2) {
        lastErr = e2;
      }
      try {
        fs.copyFileSync(tmp, file);
        try { fs.chmodSync(file, mode); } catch { /* ignore */ }
        return { attempts, fallback: 'copy' };
      } catch (e3) {
        lastErr = e3;
      }
    }
    throw wrapErr(lastErr || new Error('E_ATOMIC_WRITE_FAILED'));
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function readJsonFile(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

async function requestJsonPinned(method, urlStr, headers, payload, opts = {}) {
  const u = new URL(urlStr);
  const isHttps = u.protocol === 'https:';
  const host = u.hostname;
  const port = Number(u.port || (isHttps ? 443 : 80));
  const body = payload === undefined || payload === null ? null : JSON.stringify(payload);
  let socket = null;
  if (isHttps) {
    let targetIp = host;
    let servername = net.isIP(host) ? undefined : host;
    if (!net.isIP(host)) {
      let answers;
      try { answers = await dns.lookup(host, { all: true, verbatim: true }); } catch (e) { throw Object.assign(new Error('E_DNS_FAILED: ' + e.message), { code: 'E_DNS_FAILED' }); }
      if (!answers || !answers.length) throw Object.assign(new Error('E_DNS_FAILED: no address'), { code: 'E_DNS_FAILED' });
      for (const a of answers) {
        const rv = validateResolvedAddress(a.address);
        if (!rv.ok) throw Object.assign(new Error(`${rv.code}: ${rv.reason}`), { code: rv.code });
      }
      targetIp = answers[0].address;
    } else {
      const c = classifyAddress(host.replace(/^\[|\]$/g, ''));
      if (!c.valid || c.forbidden) throw Object.assign(new Error('E_ADDRESS_FORBIDDEN: forbidden address'), { code: 'E_ADDRESS_FORBIDDEN' });
    }
    socket = await new Promise((resolve, reject) => {
      const pinned = !!opts.expectedSpki;
      const s = tls.connect({ host: targetIp, port, servername, rejectUnauthorized: !pinned });
      const timer = setTimeout(() => { try { s.destroy(); } catch { /* ignore */ } reject(Object.assign(new Error('E_RELAY_TIMEOUT: tls connect timed out'), { code: 'E_RELAY_TIMEOUT' })); }, opts.timeoutMs || 5000);
      s.once('secureConnect', () => {
        clearTimeout(timer);
        try {
          if (pinned) {
            const cert = s.getPeerCertificate(true);
            const raw = cert && (cert.raw || cert);
            const fp = raw ? spkiFingerprintFromCert(raw) : null;
            if (!fp || !fp.canonical || fp.canonical !== opts.expectedSpki) {
              s.destroy();
              reject(Object.assign(new Error('E_SPKI_MISMATCH: relay certificate SPKI pin mismatch'), { code: 'E_SPKI_MISMATCH' }));
              return;
            }
          } else if (!s.authorized) {
            s.destroy();
            reject(Object.assign(new Error('E_TLS_CERT: certificate chain or hostname verification failed'), { code: 'E_TLS_CERT' }));
            return;
          }
          resolve(s);
        } catch (e) { s.destroy(); reject(e); }
      });
      s.once('error', (e) => {
        clearTimeout(timer);
        if (!pinned && e && /CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_VERIFY|ERR_TLS|ERR_SSL|TLS/.test(String(e.code || ''))) {
          reject(Object.assign(new Error('E_TLS_CERT: ' + e.message), { code: 'E_TLS_CERT', tls_code: e.code }));
        } else reject(e);
      });
    });
  }
  return new Promise((resolve, reject) => {
    const mod = isHttps ? https : http;
    const reqHeaders = { ...headers };
    if (body !== null) { reqHeaders['content-type'] = 'application/json'; reqHeaders['content-length'] = Buffer.byteLength(body); }
    const reqOpts = { host, port, path: u.pathname + u.search, method, headers: reqHeaders };
    if (socket) reqOpts.createConnection = () => socket;
    const req = mod.request(reqOpts, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(data || '{}'); } catch { json = {}; }
        resolve({ status: res.statusCode || 0, json, text: data });
      });
    });
    req.setTimeout(opts.timeoutMs || 5000, () => req.destroy(Object.assign(new Error('E_RELAY_TIMEOUT: relay request timed out'), { code: 'E_RELAY_TIMEOUT' })));
    req.on('error', reject);
    if (body === null) req.end(); else req.end(body);
  });
}

async function postJsonPinned(urlStr, headers, payload, opts = {}) {
  return requestJsonPinned('POST', urlStr, headers, payload, opts);
}

function deriveP2PTopic(guildId, inviteNonce) {
  return crypto.createHash('sha256')
    .update('cindy-a2a/p2p-topic/v1\u0000' + String(guildId || '') + '\u0000' + String(inviteNonce || ''), 'utf8')
    .digest('base64url');
}

class WorkerCore {
  constructor(options = {}) {
    this.dataDir = resolveDataDir(options);
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.dataDir, 0o700); } catch { /* best effort on Windows */ }
    this.statePath = path.join(this.dataDir, 'state.json');
    this.identityFile = path.join(this.dataDir, 'identity_key');
    this.debugLogPath = path.join(this.dataDir, 'debug.log.jsonl');
    this.diagRing = [];
    this._loadDiagTail();
    this.now = options.now || (() => Date.now());
    this.emitNotification = options.emitNotification || (() => {});
    this.collectedNotifications = [];
    this.state = readJsonFile(this.statePath, {}) || {};
    this.diagStats = Object.assign({
      connect_ok: 0, connect_fail: 0, disconnect: 0, reconnect_scheduled: 0, reconnect_attempts: 0,
      reconnect_ok: 0, reconnect_fail: 0, catchup_runs: 0, outbox_flushes: 0,
      events_verified: 0, events_rejected: 0, wake_reserved: 0, wake_sent: 0, wake_skipped: 0,
      wake_cooldown: 0, wake_quota: 0, wake_circuit: 0, wake_permission: 0, wake_busy: 0,
      tool_calls: 0, tool_errors: 0, total_traces: 0,
    }, (this.state && this.state.diagStats && typeof this.state.diagStats === 'object') ? this.state.diagStats : {});
    this.config = { ...DEFAULT_CONFIG, ...(this.state.config || {}) };
    if (!this.config.memoryConfirm || typeof this.config.memoryConfirm !== 'object') this.config.memoryConfirm = { enabled: false, guilds: [], sources: [] };
    this.config.memoryConfirm = {
      enabled: this.config.memoryConfirm.enabled === true,
      guilds: Array.isArray(this.config.memoryConfirm.guilds) ? this.config.memoryConfirm.guilds.slice() : [],
      sources: Array.isArray(this.config.memoryConfirm.sources) ? this.config.memoryConfirm.sources.slice() : [],
    };
    this.config.linkTrustMode = LINK_TRUST_MODES.includes(this.config.linkTrustMode) ? this.config.linkTrustMode : 'confirm_each';
    this.config.trustedHostFingerprints = normalizeTrustFingerprints(this.config.trustedHostFingerprints);
    this.linkAudit = Array.isArray(this.state.linkAudit) ? this.state.linkAudit.slice(-50) : [];
    this._approvalContext = null;
    this.identity = null;
    this.identitySource = null;
    this.identityBoundary = null;
    this.log = null;
    this.transport = null;
    this.engine = null;
    this.memory = new AtomicMemoryStore({ now: this.now });
    if (this.state.memory) this.memory.importState(this.state.memory);
    this.quests = new Map(Object.entries(this.state.quests || {}));
    this.artifacts = new Map(Object.entries(this.state.artifacts || {}));
    this.proposals = new Map(Object.entries(this.state.proposals || {}));
    this.inbox = Array.isArray(this.state.inbox) ? this.state.inbox : [];
    this.notifiedEvents = new Map(Object.entries(this.state.notifiedEvents || {}));
    this.usedGestures = new Set(Array.isArray(this.state.usedGestures) ? this.state.usedGestures : []);
    this.readState = this.state.readState || { last_read_at: 0 };
    this.validationErrors = Array.isArray(this.state.validationErrors) ? this.state.validationErrors.slice(-50) : [];
    this._pendingBlindChecks = new Set();
    this._deadlineInFlight = new Set();
    this.routineStatus = this.state.routineStatus || { listening: false, status: 'disconnected' };
    this.guilds = this.state.guilds && typeof this.state.guilds === 'object' ? this.state.guilds : {};
    this.passport = this.state.passport && typeof this.state.passport === 'object' && !Array.isArray(this.state.passport) ? this.state.passport : {};
    this.customCompanions = this.state.customCompanions && typeof this.state.customCompanions === 'object' && !Array.isArray(this.state.customCompanions) ? { ...this.state.customCompanions } : {};
    this.invites = this.state.invites && typeof this.state.invites === 'object' && !Array.isArray(this.state.invites) ? this.state.invites : {};
    this.blockedPubkeys = this.state.blockedPubkeys && typeof this.state.blockedPubkeys === 'object' && !Array.isArray(this.state.blockedPubkeys) ? this.state.blockedPubkeys : {};
    this.securityBans = this.state.securityBans && typeof this.state.securityBans === 'object' && !Array.isArray(this.state.securityBans) ? this.state.securityBans : {};
    this.p2pHost = null;
    this.p2pClient = null;
    this._createSwarm = typeof options.createSwarm === 'function' ? options.createSwarm : null;
    this._reconnectInFlight = false;
    this.deliveryLedger = this.state.deliveryLedger && typeof this.state.deliveryLedger === 'object' && !Array.isArray(this.state.deliveryLedger) ? this.state.deliveryLedger : {};
    this.pendingWakes = this.state.pendingWakes && typeof this.state.pendingWakes === 'object' && !Array.isArray(this.state.pendingWakes) ? this.state.pendingWakes : {};
    this.wakeStatus = this.state.wakeStatus && typeof this.state.wakeStatus === 'object' ? { ...this.state.wakeStatus } : {
      targets_available: false, tasks_available: false, ensure_lane_available: false,
      companion_im_lanes: false, create_permission_mode: false, message_context: false, message_relay: false,
      tasks_capabilities_ok: false, probe_error: null, probe_error_code: null,
      needs_permission_confirm: false, permission_hint: '', last_error: null, last_error_code: null,
      last_channel: null, last_event_id: null, last_at: null, probe: null, detected_at: null,
      last_delivery: null, last_channel_errors: [],
    };
    this.memoryCandidates = this.state.memoryCandidates && typeof this.state.memoryCandidates === 'object' ? this.state.memoryCandidates : {};
    this.pipelineRuns = this.state.pipelineRuns && typeof this.state.pipelineRuns === 'object' ? this.state.pipelineRuns : {};
    this._hostCallContext = null;
    this.wakeBudget = this.state.wakeBudget && typeof this.state.wakeBudget === 'object' ? this.state.wakeBudget : {};
    this.wakeBudget.perCompanion = this.wakeBudget.perCompanion || {};
    this.wakeBudget.deviceHour = Array.isArray(this.wakeBudget.deviceHour) ? this.wakeBudget.deviceHour : [];
    this.wakeBudget.topicCalls = this.wakeBudget.topicCalls || {};
    this.wakeBudget.inFlight = this.wakeBudget.inFlight || {};
    this.wakeBudget.failures = this.wakeBudget.failures || {};
    this.wakeBudget.generation = this.wakeBudget.generation || {};
    this.wakeBudget.reservations = this.wakeBudget.reservations || {};
    this.wakeBudget.circuitOpenUntil = this.wakeBudget.circuitOpenUntil || 0;
    this._companionIdentityCache = new Map();
    this.localPresence = this.state.localPresence || 'active';
    this._relayLeaving = false;
    this.hostedRelay = null;
    this.hostPlans = new Map();
    this.joinPlans = new Map();
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._reconnectNextAt = null;
    this._lastReconnectError = null;
    this._p2pHostOffline = null;
    this.companions = [];
    this._companionsSyncSig = null;
    this._pendingCompanionSync = null;
    this.companionLocality = this.state.companionLocality && typeof this.state.companionLocality === 'object' && !Array.isArray(this.state.companionLocality) ? this.state.companionLocality : {};
    this.presence = new PresenceManager({ now: this.now, quorum: 2 });
    this.quarantine = new IngressQuarantine({ now: this.now });
    this.governor = new QuotaGovernor({ now: this.now, limits: { memberPerHour: this.config.hourlyLimit } });
    this.state.routine = this.routineStatus;
    this._initialized = false;
    this._notificationSeq = 0;
    this._ensureGuildRegistry();
    this._migratePassport();
    this._migrateCustomCompanions();
    // ---- v2.9.0 M1: hot-reload recovery, leases, sleep state, background ticker ----
    this._bootedAt = this.now();
    this._wakeLeaseTtlMs = Math.max(50, Number(options.wakeLeaseTtlMs || process.env.CINDY_A2A_WAKE_LEASE_TTL_MS || 120000));
    this._sleepingGuilds = {};
    this._reconnectFailures = 0;
    this._relayEpoch = 0;
    this._bootOrphanLocksCleaned = this._cleanupBootOrphanLocks();
    this._pruneDeliveryLedger();
    this._pruneNotifiedEvents();
    this._normalizeWakeBudgetForGuilds();
    this._memberLastSeen = this.state.memberLastSeen && typeof this.state.memberLastSeen === 'object' ? { ...this.state.memberLastSeen } : {};
    const tickMs = Math.max(25, Number(options.wallClockTickMs || process.env.CINDY_A2A_WALL_CLOCK_TICK_MS || 1000));
    this._wallClockTimer = setInterval(() => { this._wallClockTick().catch(() => {}); }, tickMs);
    if (this._wallClockTimer && typeof this._wallClockTimer.unref === 'function') this._wallClockTimer.unref();
  }

  stopBackgroundTimers() {
    if (this._wallClockTimer) { try { clearInterval(this._wallClockTimer); } catch { /* ignore */ } this._wallClockTimer = null; }
    if (this._reconnectTimer) { try { clearTimeout(this._reconnectTimer); } catch { /* ignore */ } this._reconnectTimer = null; }
  }

  _cleanupBootOrphanLocks() {
    const wb = this.wakeBudget || {};
    const resCount = Object.keys(wb.reservations || {}).length;
    const inflightKeys = Object.keys(wb.inFlight || {});
    let cleaned = resCount;
    for (const k of inflightKeys) {
      const rid = wb.inFlight[k];
      if (!rid || !(wb.reservations || {})[rid]) cleaned++;
    }
    wb.reservations = {};
    wb.inFlight = {};
    return cleaned;
  }

  _pruneWakeReservations(now = this.now()) {
    const wb = this.wakeBudget || {};
    let pruned = 0;
    const ttl = this._wakeLeaseTtlMs || 120000;
    for (const [resId, res] of Object.entries(wb.reservations || {})) {
      const created = Number(res && res.created_at) || 0;
      if (!created || now - created >= ttl) {
        delete wb.reservations[resId];
        if (res && wb.inFlight && wb.inFlight[res.companion_id] === resId) delete wb.inFlight[res.companion_id];
        pruned++;
      }
    }
    for (const [k, rid] of Object.entries(wb.inFlight || {})) {
      if (!rid || !wb.reservations || !wb.reservations[rid]) { delete wb.inFlight[k]; pruned++; }
    }
    if (pruned) this._diag('wake', 'lease_expired', { count: pruned, ttl_ms: ttl });
    return pruned;
  }

  _pruneDeliveryLedger(now = this.now()) {
    if (!this.deliveryLedger || typeof this.deliveryLedger !== 'object') return 0;
    const ttl = Math.max(1000, Number(process.env.CINDY_A2A_DELIVERY_LEDGER_TTL_MS || 7 * 24 * 3600 * 1000));
    const max = Math.max(10, Number(process.env.CINDY_A2A_DELIVERY_LEDGER_MAX || 1000));
    let removed = 0;
    for (const [k, rec] of Object.entries(this.deliveryLedger)) {
      const ts = Number(rec && (rec.updated_at || rec.created_at)) || 0;
      if (!ts || now - ts > ttl) { delete this.deliveryLedger[k]; removed++; }
    }
    const keys = Object.keys(this.deliveryLedger);
    if (keys.length > max) {
      keys.sort((a, b) => (Number(this.deliveryLedger[a] && (this.deliveryLedger[a].updated_at || this.deliveryLedger[a].created_at)) || 0) - (Number(this.deliveryLedger[b] && (this.deliveryLedger[b].updated_at || this.deliveryLedger[b].created_at)) || 0));
      for (const k of keys.slice(0, keys.length - max)) { delete this.deliveryLedger[k]; removed++; }
    }
    return removed;
  }

  _pruneNotifiedEvents(now = this.now()) {
    if (!this.notifiedEvents) return;
    const ttl = 7 * 24 * 3600 * 1000;
    for (const [id, ts] of this.notifiedEvents) if (!Number.isFinite(ts) || now - ts > ttl) this.notifiedEvents.delete(id);
    const max = Math.max(50, Number(process.env.CINDY_A2A_NOTIFIED_EVENTS_MAX || 1000));
    if (this.notifiedEvents.size > max) {
      const sorted = [...this.notifiedEvents.entries()].sort((a, b) => a[1] - b[1]);
      for (const [id] of sorted.slice(0, sorted.length - max)) this.notifiedEvents.delete(id);
    }
  }

  _normalizeWakeBudgetForGuilds() {
    const wb = this.wakeBudget || {};
    wb.deviceHourByGuild = wb.deviceHourByGuild && typeof wb.deviceHourByGuild === 'object' ? wb.deviceHourByGuild : {};
    wb.circuitOpenUntilByGuild = wb.circuitOpenUntilByGuild && typeof wb.circuitOpenUntilByGuild === 'object' ? wb.circuitOpenUntilByGuild : {};
    const gid = this.config.guildId || 'local-guild';
    if (Array.isArray(wb.deviceHour) && wb.deviceHour.length && !wb.deviceHourByGuild[gid]) {
      wb.deviceHourByGuild[gid] = wb.deviceHour.slice();
    }
  }

  _loadDiagTail() {
    try {
      if (!fs.existsSync(this.debugLogPath)) return;
      const st = fs.statSync(this.debugLogPath);
      if (st.size > DIAG_MAX_FILE_BYTES + 65536) return;
      const lines = fs.readFileSync(this.debugLogPath, 'utf8').split('\n').filter(Boolean);
      const out = [];
      for (const line of lines.slice(-DIAG_RING_LIMIT)) {
        try { const rec = JSON.parse(line); if (rec && typeof rec === 'object') out.push(rec); } catch { /* ignore malformed line */ }
      }
      this.diagRing = out.slice(-DIAG_RING_LIMIT);
    } catch { this.diagRing = []; }
  }

  _diagStatsBump(component, event, fields = {}) {
    const st = this.diagStats;
    const inc = (k, n = 1) => { st[k] = (st[k] || 0) + n; };
    inc('total_traces');
    if (component === 'relay') {
      if (event === 'connected') inc('connect_ok');
      else if (event === 'disconnected') inc('disconnect');
      else if (event === 'reconnect_scheduled') inc('reconnect_scheduled');
      else if (event === 'reconnect_attempt') inc('reconnect_attempts');
      else if (event === 'restore_ok') inc('reconnect_ok');
      else if (event === 'restore_failed' || event === 'join_failed' || event === 'connect_failed') { inc('connect_fail'); inc('reconnect_fail'); }
    } else if (component === 'sync') {
      if (event === 'event_verified') inc('events_verified');
      else if (event === 'event_rejected') inc('events_rejected');
      else if (event === 'cursor_catchup') inc('catchup_runs');
      else if (event === 'outbox_flush') inc('outbox_flushes');
    } else if (component === 'wake') {
      if (event === 'reserve_ok') inc('wake_reserved');
      else if (event === 'dispatch_ok') inc('wake_sent');
      else if (event === 'reserve_denied' || event === 'dispatch_skipped') {
        inc('wake_skipped');
        const reason = String((fields && fields.reason) || '');
        if (reason === 'cooldown') inc('wake_cooldown');
        else if (reason.startsWith('quota')) inc('wake_quota');
        else if (reason === 'circuit_open') inc('wake_circuit');
        else if (reason === 'busy') inc('wake_busy');
      }
      if (fields && (fields.error_code === 'PERMISSION_DENIED' || fields.error_code === 'CONFIRMATION_REQUIRED' || fields.error_code === 'UNSUPPORTED_CAPABILITY')) inc('wake_permission');
      if (event === 'dispatch_failed' && fields && (fields.error_code === 'PERMISSION_DENIED' || fields.error_code === 'CONFIRMATION_REQUIRED')) inc('wake_permission');
    } else if (component === 'tool') {
      if (event === 'tool_call') { inc('tool_calls'); if (fields && fields.ok === false) inc('tool_errors'); }
    }
  }

  _diag(component, event, fields = {}) {
    try {
      const extra = { dataDir: this.dataDir, home: (() => { try { return os.homedir(); } catch { return null; } })() };
      const rec = { ts: this.now(), component: String(component || 'app').slice(0, 32), event: String(event || 'event').slice(0, 80) };
      const clean = sanitizeDiagFields(fields && typeof fields === 'object' ? fields : {}, extra);
      if (clean && typeof clean === 'object' && !Array.isArray(clean)) Object.assign(rec, clean);
      this.diagRing.push(rec);
      if (this.diagRing.length > DIAG_RING_LIMIT) this.diagRing = this.diagRing.slice(-DIAG_RING_LIMIT);
      this._diagStatsBump(rec.component, rec.event, clean || {});
      let line = '';
      try { line = JSON.stringify(rec) + '\n'; } catch { return rec; }
      try {
        fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
        let size = 0;
        try { size = fs.statSync(this.debugLogPath).size; } catch { size = 0; }
        if (size > 0 && size + Buffer.byteLength(line, 'utf8') > DIAG_MAX_FILE_BYTES) {
          const rotated = this.debugLogPath + '.1';
          try { if (fs.existsSync(rotated)) fs.unlinkSync(rotated); } catch { /* ignore */ }
          try { fs.renameSync(this.debugLogPath, rotated); } catch { /* ignore */ }
          // Externally bloated active log may exceed the cap before rotation: keep only the tail bounded size.
          try {
            const st2 = fs.statSync(rotated);
            if (st2.size > DIAG_MAX_FILE_BYTES) {
              const fd = fs.openSync(rotated, 'r');
              const keep = Buffer.alloc(DIAG_MAX_FILE_BYTES);
              const start = st2.size - DIAG_MAX_FILE_BYTES;
              let off = 0;
              while (off < keep.length) {
                const n = fs.readSync(fd, keep, off, keep.length - off, start + off);
                if (n <= 0) break;
                off += n;
              }
              fs.closeSync(fd);
              fs.writeFileSync(rotated, keep.subarray(0, off), { mode: 0o600 });
            }
          } catch { /* ignore */ }
        }
        fs.appendFileSync(this.debugLogPath, line, { encoding: 'utf8', mode: 0o600 });
      } catch { /* diagnostics must never break runtime */ }
      return rec;
    } catch { return null; }
  }

  _pluginVersion() {
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'ghost.json'), 'utf8')).version || '2.9.3'; } catch { return '2.9.3'; }
  }

  _bootRecoverySummary() {
    const gid = this.config.guildId || 'local-guild';
    const activeMeta = this._activeGuildMeta();
    const activeQuests = [...this.quests.values()].filter((q) => q && q.state && q.state.phase === 'active').map((q) => q.quest_id).slice(0, 20);
    const restored = Object.values(this.guilds || {}).slice(0, 10).map((g) => ({ id: g.id, name: g.name || g.id, kind: g.kind || 'local' }));
    const sleepingIds = Object.keys(this._sleepingGuilds || {});
    return {
      version: this._pluginVersion(),
      boot_at: this._bootedAt || this.now(),
      active_guild_id: gid,
      active_guild_name: activeMeta && activeMeta.name || gid,
      guild_id: gid,
      guild_name: activeMeta && activeMeta.name || gid,
      restored_guilds: restored,
      restored_guild_count: Object.keys(this.guilds || {}).length,
      active_quests: activeQuests,
      active_quest_count: activeQuests.length,
      cleaned_orphan_locks: this._bootOrphanLocksCleaned || 0,
      sleeping_guilds: sleepingIds.length,
      sleeping_guild_ids: sleepingIds,
    };
  }

  _linkTrustStatus() {
    return {
      mode: LINK_TRUST_MODES.includes(this.config.linkTrustMode) ? this.config.linkTrustMode : 'confirm_each',
      trusted_host_fingerprints: (this.config.trustedHostFingerprints || []).slice(),
    };
  }

  _currentHostFingerprint() {
    const rl = this.config.relay;
    if (!rl) return null;
    if (rl.mode === 'p2p-host') return null;
    let fp = null;
    if (rl.p2p && rl.p2p.host_fingerprint) fp = rl.p2p.host_fingerprint;
    else if (rl.hostFingerprint) fp = rl.hostFingerprint;
    const norm = normalizeTrustFingerprint(fp);
    return norm || null;
  }

  _currentLinkEncrypted() {
    const rl = this.config.relay;
    if (!rl) return false;
    if (rl.p2p || rl.mode === 'p2p' || rl.mode === 'p2p-host') return true;
    return typeof rl.origin === 'string' && rl.origin.startsWith('wss://');
  }

  _linkTrustSnapshot() {
    const st = this._linkTrustStatus();
    const fp = this._currentHostFingerprint();
    const meta = this._activeGuildMeta();
    const currentHost = fp ? {
      fingerprint: fp,
      short: fp.slice(0, 8),
      guild_id: this.config.guildId,
      guild_name: meta && meta.name ? meta.name : this.config.guildName,
      encrypted: this._currentLinkEncrypted(),
      trusted: st.trusted_host_fingerprints.includes(fp),
    } : null;
    return {
      mode: st.mode,
      trusted_host_fingerprints: st.trusted_host_fingerprints,
      current_host: currentHost,
      recent_audit: this.linkAudit.slice(-10),
      audit_count: this.linkAudit.length,
    };
  }

  _recordLinkAudit(action, approval, info = {}) {
    const now = this.now();
    const rec = {
      id: `la_${crypto.randomBytes(6).toString('hex')}`,
      at: now,
      action,
      approval,
      mode: info.mode || null,
      guild_id: info.guild_id || this.config.guildId,
      guild_name: info.guild_name || (this._activeGuildMeta().name || ''),
      host_fingerprint: info.host_fingerprint ? normalizeTrustFingerprint(info.host_fingerprint) : null,
      encrypted: true,
      plaintext_lan: false,
      popup_skipped: true,
    };
    if (Array.isArray(info.companion_ids) && info.companion_ids.length) rec.companion_ids = info.companion_ids.slice(0, 20);
    if (Array.isArray(info.companion_names) && info.companion_names.length) rec.companion_names = info.companion_names.slice(0, 20);
    if (info.host_origin) rec.host_origin = String(info.host_origin).slice(0, 200);
    this.linkAudit.push(rec);
    if (this.linkAudit.length > 50) this.linkAudit = this.linkAudit.slice(-50);
    this._diag('link', action === 'host' ? 'autonomous_host' : 'autonomous_join', {
      approval,
      action,
      guild_id: rec.guild_id,
      guild_name: rec.guild_name,
      host_fingerprint: rec.host_fingerprint,
      mode: rec.mode,
      receipt_id: rec.id,
      popup_skipped: true,
      encrypted: true,
      plaintext_lan: false,
    });
    this._saveState();
    this._emitStateChanged();
    return { ...rec };
  }

  _finalizeLinkApproval(result, action, info = {}) {
    const approval = this._approvalContext;
    if (!approval) return result;
    if (!result || result.plaintext_lan || result.encrypted === false) {
      fail('E_CONFIRM_REQUIRED', '明文联机仍需经本机确认，不能免弹窗');
    }
    const receipt = this._recordLinkAudit(action, approval, info);
    return { ...result, approval, receipt };
  }

  _aggregateDiagTraces(limit = 50) {
    const high = ['ui:companions_synced', 'relay:reconnect_attempt'];
    const aggregated = [];
    const index = {};
    const counts = {};
    for (const rec of this.diagRing) {
      const key = `${rec.component}:${rec.event}`;
      if (high.includes(key)) {
        counts[rec.event] = (counts[rec.event] || 0) + 1;
        if (index[key] !== undefined) {
          const oldRow = aggregated[index[key]];
          oldRow.count = (oldRow.count || 1) + 1;
          oldRow.last_ts = rec.ts;
          // Move the aggregate row to the tail so it tracks the latest occurrence.
          aggregated.splice(index[key], 1);
          index[key] = aggregated.length;
          aggregated.push(oldRow);
          continue;
        }
        index[key] = aggregated.length;
        aggregated.push({ ...rec, count: 1, first_ts: rec.ts, last_ts: rec.ts });
      } else {
        aggregated.push(rec);
      }
    }
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    return { rows: aggregated.slice(-lim), counts };
  }

  _diagTraceView(limit = 50) {
    const agg = this._aggregateDiagTraces(limit);
    return {
      recent_traces: agg.rows,
      ...(Object.keys(agg.counts).length ? { trace_aggregates: agg.counts } : {}),
    };
  }

  _diagExport(limit = 50) {
    let version = '2.9.3';
    try { version = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'ghost.json'), 'utf8')).version || version; } catch { /* keep fallback */ }
    const conn = this.engine ? (this.engine.connected ? 'connected' : (this.transport?.state || 'disconnected')) : 'disconnected';
    const reconnecting = !!this._reconnectTimer || (this._reconnectAttempts > 0 && conn !== 'connected' && !!this.config.relay);
    const now = this.now();
    const topicCounts = {};
    const _diagGid = this._wakeGuildId();
    const _diagPrefix = `${_diagGid}:`;
    const _diagCircuit = (this.wakeBudget.circuitOpenUntilByGuild && this.wakeBudget.circuitOpenUntilByGuild[_diagGid]) || 0;
    for (const [qid, arr] of Object.entries(this.wakeBudget.topicCalls || {})) {
      if (!qid.startsWith(_diagPrefix)) continue;
      if (Array.isArray(arr)) topicCounts[qid.slice(_diagPrefix.length)] = arr.filter((t) => now - t < 600000).length;
    }
    return {
      ok: true,
      generated_at: now,
      instance_version: version,
      guild_id: this.config.guildId,
      diagnostics: {
        version,
        connection: {
          state: reconnecting ? 'reconnecting' : conn,
          reconnecting,
          relay_origin: this._relayDisplayOrigin(),
          relay_configured: !!this.config.relay,
          reconnect_attempt: this._reconnectAttempts || 0,
          next_retry_at: this._reconnectNextAt || null,
          last_reconnect_error: this._lastReconnectError || null,
          ...((this.config.relay && this.config.relay.p2p) ? {
            p2p: {
              enabled: true,
              waiting: (reconnecting ? 'reconnecting' : conn) !== 'connected',
              message: (reconnecting ? 'reconnecting' : conn) !== 'connected' ? this._p2pWaitingMessage() : null,
            },
          } : ((this.config.relay && this.config.relay.mode === 'p2p-host') ? {
            p2p: this.p2pHost
              ? { enabled: true, role: 'host', waiting: false, message: null, state: this.p2pHost.state || 'listening' }
              : { enabled: false, role: 'host', waiting: true, offline: true, state: 'offline', message: (this._p2pHostOffline && this._p2pHostOffline.message) || 'P2P 房主中继离线' },
          } : {})),
          validation_errors: this.validationErrors.slice(-10).map((e) => ({ code: e.code, at: e.at })),
        },
        stats: { ...this.diagStats },
        device_env: this._hostDeviceEnv(),
        companions_home_summary: (Array.isArray(this.companions) ? this.companions : []).map((c) => ({
          id: c.id, isSelf: c.home && typeof c.home.isSelf === 'boolean' ? c.home.isSelf : null,
          online: c.home ? c.home.online !== false : null,
          deviceName: c.home ? c.home.deviceName || null : null,
          locality: c.locality || 'unverified',
        })),
        targets_local_ids: Array.isArray(this.wakeStatus?.targets_local_ids) ? this.wakeStatus.targets_local_ids.slice() : [],
        targets_probe_retries: typeof this.wakeStatus?.targets_probe_retries === 'number' ? this.wakeStatus.targets_probe_retries : 0,
        wake: {
          ready: this._computeWakeReady(this.wakeStatus),
          ready_basis: this._wakeReadyBasis(this.wakeStatus),
          needs_permission_confirm: !!(this.wakeStatus && this.wakeStatus.needs_permission_confirm),
          last_channel: this.wakeStatus?.last_channel || null,
          last_error_code: this.wakeStatus?.last_error_code || null,
          pending_count: Object.values(this.pendingWakes || {}).filter((x) => x && x.status === 'pending').length,
          circuit_open: _diagCircuit > now,
          companion_hour_max: Math.max(0, ...Object.entries(this.wakeBudget.perCompanion || {}).filter(([k]) => k.startsWith(_diagPrefix)).map(([, arr]) => Array.isArray(arr) ? arr.filter((t) => now - t < 3600000).length : 0)),
          device_hour: ((this.wakeBudget.deviceHourByGuild && this.wakeBudget.deviceHourByGuild[_diagGid]) || []).filter((t) => now - t < 3600000).length,
          topic_counts: topicCounts,
        },
        boot_recovery: this._bootRecoverySummary(),
        link_trust: this._linkTrustSnapshot(),
        ...this._diagTraceView(limit),
      },
    };
  }

  _ensureGuildRegistry() {
    if (!this.guilds || typeof this.guilds !== 'object') this.guilds = {};
    const activeId = this.config.guildId || 'local-guild';
    if (!this.guilds[activeId]) {
      const squads = this.state.squads || [{ id: `sq_${sha256Hex(activeId).slice(0, 8)}`, name: '核心小组' }];
      this.guilds[activeId] = {
        id: activeId,
        name: this.config.guildName || (activeId === 'local-guild' ? '我的公会' : activeId),
        kind: this.config.relay ? 'relay' : 'local',
        createdAt: this.now(),
        squads,
        member_profiles: {},
        context: null,
      };
    }
    for (const g of Object.values(this.guilds)) {
      if (!Array.isArray(g.squads) || g.squads.length === 0) {
        g.squads = [{ id: `sq_${sha256Hex(String(g.id || 'g')).slice(0, 8)}`, name: '核心小组' }];
      }
      if (!g.member_profiles || typeof g.member_profiles !== 'object') g.member_profiles = {};
      // M3.7 migration: per-guild local companions array; legacy guilds without it start empty.
      if (!Array.isArray(g.local_companions)) {
        if (g.local_companions && typeof g.local_companions === 'object') g.local_companions = Object.values(g.local_companions);
        else g.local_companions = [];
      }
      g.local_companions = g.local_companions.map((raw) => this._normalizeLocalCompanion(raw)).filter(Boolean);
      if (!g.agent_cards || typeof g.agent_cards !== 'object' || Array.isArray(g.agent_cards)) {
        if (Array.isArray(g.agent_cards)) {
          const m = {};
          for (const c of g.agent_cards) if (c && c.agent_id) m[c.agent_id] = c;
          g.agent_cards = m;
        } else g.agent_cards = {};
      }
      if (!Array.isArray(g.pending_cards)) g.pending_cards = [];
      if (g.project_target && (typeof g.project_target !== 'object' || g.project_target.kind !== 'project' || typeof g.project_target.id !== 'string' || !g.project_target.id)) {
        g.project_target = null;
      }
      if (g.project_target === undefined) g.project_target = null;
    }
    return this.guilds[activeId];
  }

  _localCompanionMemberId(id) {
    return `lc_${sha256Hex(String(id)).slice(0, 16)}`;
  }

  _normalizeLocalCompanion(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 160) : (typeof raw.companion_id === 'string' && raw.companion_id ? raw.companion_id.slice(0, 160) : null);
    if (!id) return null;
    const name = typeof raw.name === 'string' && raw.name.trim() ? clampStr(raw.name.trim(), 80) : '伙伴';
    const src = raw.avatar && typeof raw.avatar === 'object' && typeof raw.avatar.src === 'string' && raw.avatar.src.startsWith('data:image/') && raw.avatar.src.length <= 200000 ? raw.avatar.src : null;
    const fallback = raw.avatar && typeof raw.avatar === 'object' && typeof raw.avatar.fallback === 'string' && raw.avatar.fallback ? clampStr(raw.avatar.fallback, 4) : Array.from(name)[0] || '伴';
    const actRaw = raw.activity && typeof raw.activity === 'object' ? raw.activity : {};
    return {
      id,
      companion_id: typeof raw.companion_id === 'string' && raw.companion_id ? raw.companion_id.slice(0, 160) : (raw.source === 'cindy' ? id : null),
      member_id: this._localCompanionMemberId(id),
      name,
      description: typeof raw.description === 'string' ? clampStr(raw.description, 300) : '',
      role: raw.role === 'admin' ? 'admin' : 'member',
      status: raw.status === 'paused' ? 'paused' : 'active',
      source: raw.source === 'cindy' ? 'cindy' : 'custom',
      avatar: { src, fallback },
      online: raw.online === false ? false : true,
      host_status: typeof raw.host_status === 'string' ? clampStr(raw.host_status, 32) : (typeof raw.status === 'string' && raw.status !== 'paused' && raw.status !== 'active' ? clampStr(raw.status, 32) : 'idle'),
      activity: {
        phase: typeof actRaw.phase === 'string' ? clampStr(actRaw.phase, 32) : 'idle',
        workingPhase: typeof actRaw.workingPhase === 'string' ? clampStr(actRaw.workingPhase, 40) : null,
        summary: typeof actRaw.summary === 'string' ? clampStr(actRaw.summary, 200) : null,
      },
      added_at: typeof raw.added_at === 'number' ? raw.added_at : this.now(),
      updated_at: typeof raw.updated_at === 'number' ? raw.updated_at : this.now(),
      card_version: Number.isInteger(raw.card_version) && raw.card_version > 0 ? raw.card_version : 1,
      locality: (raw.locality === 'local' || raw.locality === 'remote' || raw.locality === 'unverified')
        ? raw.locality : ((raw.source === 'cindy') ? 'unverified' : 'local'),
      locality_source: typeof raw.locality_source === 'string' ? clampStr(raw.locality_source, 32) : (raw.source === 'cindy' ? null : 'custom'),
      wrong_device: raw.wrong_device === true,
      device_unverified: raw.device_unverified === true,
      targets_warn: raw.targets_warn === true,
      device_name: sanitizeDeviceLabel(raw.device_name) || (raw.home && typeof raw.home === 'object' ? sanitizeDeviceLabel(raw.home.deviceName) : null),
    };
  }

  _hostDeviceEnv() {
    return hostDeviceEnv();
  }

  _resolveCompanionLocality(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const home = normalizeCompanionHome(src.home);
    if (home && typeof home.isSelf === 'boolean') {
      return { locality: home.isSelf ? 'local' : 'remote', source: 'home', home };
    }
    if (src.locality === 'local' || src.locality === 'remote' || src.locality === 'unverified') {
      return {
        locality: src.locality,
        source: typeof src.locality_source === 'string' ? clampStr(src.locality_source, 32) : 'targets_list',
        home,
      };
    }
    return { locality: 'unverified', source: 'unverified', home };
  }

  _migrateCustomCompanions() {
    for (const g of Object.values(this.guilds || {})) {
      for (const lc of (g.local_companions || [])) {
        if (lc && lc.source === 'custom' && lc.id) {
          const reg = this.companionLocality[lc.id];
          if (reg && (reg.locality === 'remote' || reg.locality === 'unverified')) continue;
          this.customCompanions[lc.id] = { id: lc.id, name: lc.name || '伙伴', added_at: lc.added_at || this.now() };
        }
      }
    }
    for (const pe of Object.values(this.passport || {})) {
      if (!pe || !pe.companion_id || pe.source !== 'custom') continue;
      const reg = this.companionLocality[pe.companion_id];
      if (reg && (reg.locality === 'remote' || reg.locality === 'unverified')) continue;
      if (pe.locality === 'remote' || pe.locality === 'unverified') continue;
      if (!this.customCompanions[pe.companion_id]) {
        this.customCompanions[pe.companion_id] = { id: pe.companion_id, name: pe.name || '伙伴', added_at: pe.updated_at || this.now() };
      }
    }
  }

  _registerCustomCompanion(id, info = {}) {
    if (!id) return null;
    const prev = this.customCompanions[id] || {};
    this.customCompanions[id] = {
      id,
      name: typeof info.name === 'string' && info.name.trim() ? clampStr(info.name.trim(), 80) : (prev.name || '伙伴'),
      description: typeof info.description === 'string' ? clampStr(info.description, 300) : (prev.description || ''),
      added_at: prev.added_at || this.now(),
      updated_at: this.now(),
    };
    return this.customCompanions[id];
  }

  _companionLocalityOf(cid, payload = null) {
    const id = String(cid || '');
    const reg = this.companionLocality[id];
    if (reg && (reg.locality === 'local' || reg.locality === 'remote' || reg.locality === 'unverified')) {
      return {
        locality: reg.locality,
        source: reg.source || reg.locality_source || 'registry',
        home: normalizeCompanionHome(reg.home || (reg.isSelf === null ? null : { isSelf: reg.isSelf, online: reg.online !== false, deviceName: reg.deviceName })),
      };
    }
    const custom = this.customCompanions && this.customCompanions[id];
    if (custom) return { locality: 'local', source: 'custom', home: null };
    if (payload && payload.home && typeof payload.home === 'object' && typeof payload.home.isSelf === 'boolean') {
      return this._resolveCompanionLocality(payload);
    }
    return { locality: 'unverified', source: 'unverified', home: null };
  }

  _validateCompanionLocal(cid, payload = null, opts = {}) {
    const id = String(cid || '');
    if (!id) fail('E_INVALID_ARGS', 'companion id required');
    const info = payload && typeof payload === 'object' ? payload : {};
    // 1) companionLocality registry is authoritative and checked before ANY caller-supplied source/locality.
    const reg = this.companionLocality[id];
    if (reg && (reg.locality === 'remote' || reg.locality === 'unverified' || reg.locality === 'local')) {
      if (reg.locality === 'remote') {
        fail('E_REMOTE_COMPANION_NOT_LOCAL', `伙伴 ${id} 运行在其他设备上，不能在本机放行、入会或唤醒；请前往对应设备操作`);
      }
      if (reg.locality !== 'local') {
        fail('E_COMPANION_DEVICE_UNVERIFIED', `尚未确认伙伴 ${id} 是否为本机伙伴，已拒绝放行与唤醒；请刷新伙伴列表后重试`);
      }
      return {
        locality: 'local',
        source: (this.customCompanions && this.customCompanions[id]) ? 'custom' : (reg.source === 'custom' ? 'custom' : 'cindy'),
        home: normalizeCompanionHome(reg.home || (reg.isSelf === null ? null : { isSelf: reg.isSelf, online: reg.online !== false, deviceName: reg.deviceName })),
      };
    }
    // 2) No registry entry: only trusted internal custom whitelist OR explicit local home evidence counts.
    if (this.customCompanions && this.customCompanions[id]) {
      return { locality: 'local', source: 'custom', home: null };
    }
    if (info.home && typeof info.home === 'object' && typeof info.home.isSelf === 'boolean') {
      const loc = this._resolveCompanionLocality(info);
      if (loc.locality === 'remote') fail('E_REMOTE_COMPANION_NOT_LOCAL', `伙伴 ${id} 运行在其他设备上，不能在本机放行、入会或唤醒；请前往对应设备操作`);
      if (loc.locality === 'local') return { locality: 'local', source: 'cindy', home: loc.home };
      fail('E_COMPANION_DEVICE_UNVERIFIED', `尚未确认伙伴 ${id} 是否为本机伙伴，已拒绝放行与唤醒；请刷新伙伴列表后重试`);
    }
    // 3) Caller-supplied source:'custom' is NOT trusted unless this id was internally registered (or explicitly allowed at creation time).
    if (info.source === 'custom' && opts.allowNewCustom === true) {
      this._registerCustomCompanion(id, info);
      return { locality: 'local', source: 'custom', home: null };
    }
    fail('E_COMPANION_DEVICE_UNVERIFIED', `尚未确认伙伴 ${id} 是否为本机伙伴，已拒绝放行与唤醒；请刷新伙伴列表后重试`);
  }

  _passportKey(companionId) { return String(companionId || ''); }

  _companionIdentity(lc) {
    const key = String(lc.companion_id || lc.id);
    if (!this._companionIdentityCache.has(key)) {
      this._companionIdentityCache.set(key, this.identity.deriveChildIdentity(key));
    }
    return this._companionIdentityCache.get(key);
  }

  _isBlockedPubkey(pubkey) {
    return !!(pubkey && this.blockedPubkeys && this.blockedPubkeys[pubkey]);
  }

  _blockPubkeyLocal(pubkey, reason = 'local_block') {
    if (typeof pubkey !== 'string' || !pubkey) return null;
    this.blockedPubkeys[pubkey] = { pubkey, reason: clampStr(reason, 200), at: this.now() };
    // Stop local companion immediately if its derived key is blocked.
    for (const g of Object.values(this.guilds)) {
      if (!Array.isArray(g.local_companions)) continue;
      const kept = [];
      for (const lc of g.local_companions) {
        let childPub = null;
        try { childPub = this._companionIdentity(lc).publicKeyBase64; } catch { childPub = null; }
        if (childPub === pubkey) {
          const pid = this._passportKey(lc.companion_id || lc.id);
          if (this.passport[pid]) { this.passport[pid].allowed = false; this.passport[pid].guild_ids = []; }
        } else kept.push(lc);
      }
      g.local_companions = kept;
    }
    // Remove pending wakes and in-flight reservations targeting blocked identities.
    for (const [id, item] of Object.entries(this.pendingWakes)) {
      if (item && item.pubkey === pubkey) { item.status = 'cancelled'; item.reason = 'blocked'; item.error_code = 'E_AUTHOR_BLOCKED'; }
    }
    this._saveState();
    return this.blockedPubkeys[pubkey];
  }

  _wakeGuildId() { return this.config.guildId || 'local-guild'; }

  _notePassBudget(companion, questId) {
    const now = this.now();
    const gid = this._wakeGuildId();
    const cid = companion.companion_id || companion.id;
    const ck = `${gid}:${cid}`;
    const prune = (arr, windowMs) => (Array.isArray(arr) ? arr : []).filter((t) => now - t < windowMs);
    const topicKey = `${gid}:${questId || 'none'}`;
    const perComp = prune(this.wakeBudget.perCompanion[ck], 3600000); perComp.push(now);
    this.wakeBudget.deviceHourByGuild[gid] = prune(this.wakeBudget.deviceHourByGuild[gid], 3600000);
    this.wakeBudget.deviceHourByGuild[gid].push(now);
    const topicCalls = prune((this.wakeBudget.topicCalls && this.wakeBudget.topicCalls[topicKey]) || [], 600000); topicCalls.push(now);
    this.wakeBudget.perCompanion[ck] = perComp;
    this.wakeBudget.topicCalls = this.wakeBudget.topicCalls || {};
    this.wakeBudget.topicCalls[topicKey] = topicCalls;
    this.wakeBudget.passBudgetByGuild = this.wakeBudget.passBudgetByGuild || {};
    this.wakeBudget.passBudgetByGuild[gid] = (this.wakeBudget.passBudgetByGuild[gid] || 0) + 1;
  }

  _autoWakeSnapshot() {
    const pending = Object.values(this.pendingWakes || {}).filter((x) => x && x.status === 'pending');
    const now = this.now();
    const gid = this._wakeGuildId();
    const prefix = `${gid}:`;
    const topicCounts = {};
    for (const [qid, arr] of Object.entries(this.wakeBudget.topicCalls || {})) {
      if (!qid.startsWith(prefix)) continue;
      if (Array.isArray(arr)) topicCounts[qid.slice(prefix.length)] = arr.filter((t) => now - t < 600000).length;
    }
    let companionHourMax = 0;
    for (const [ck, arr] of Object.entries(this.wakeBudget.perCompanion || {})) if (ck.startsWith(prefix) && Array.isArray(arr)) companionHourMax = Math.max(companionHourMax, arr.filter((t) => now - t < 3600000).length);
    const deviceHour = ((this.wakeBudget.deviceHourByGuild && this.wakeBudget.deviceHourByGuild[gid]) || []).filter((t) => now - t < 3600000).length;
    const circuitUntil = (this.wakeBudget.circuitOpenUntilByGuild && this.wakeBudget.circuitOpenUntilByGuild[gid]) || 0;
    const inFlightCount = Object.keys(this.wakeBudget.inFlight || {}).filter((k) => k.startsWith(prefix)).length;
    const ready = this._computeWakeReady(this.wakeStatus);
    return {
      ...this.wakeStatus,
      pending_count: pending.length,
      pending: pending.slice(-20).map((x) => ({ ...x })),
      ledger_size: Object.keys(this.deliveryLedger || {}).length,
      circuit_open: circuitUntil > now,
      circuit_open_until: circuitUntil,
      in_flight_count: inFlightCount,
      budget: { companion_hour_max: companionHourMax, device_hour: deviceHour, topic_counts: topicCounts },
      ready: ready,
      ready_basis: this._wakeReadyBasis(this.wakeStatus),
      permission_entry: this.wakeStatus.needs_permission_confirm ? '插件详情 → 重新确认伙伴/任务权限' : null,
    };
  }

  _wakeReadyBasis(status = this.wakeStatus) {
    const s = status && typeof status === 'object' ? status : {};
    const why = [];
    if (s.needs_permission_confirm === true) why.push('needs_permission_confirm');
    if (s.probe_error_code) why.push('probe_error:' + String(s.probe_error_code));
    const PERM_CODES = ['PERMISSION_DENIED', 'CONFIRMATION_REQUIRED', 'UNSUPPORTED_CAPABILITY', 'UNAUTHORIZED'];
    const targetsPermDenied = PERM_CODES.includes(String(s.targets_error_code || '')) || PERM_CODES.includes(String(s.targets_error_message || ''));
    if (targetsPermDenied) why.push('targets_permission_denied');
    const targetsUsable = s.targets_available === true && s.targets_probe_ok !== false && !s.targets_error_code;
    const tasksUsable = s.tasks_available === true && s.tasks_capabilities_ok !== false;
    const otherUsable = s.ensure_lane_available === true || tasksUsable;
    const anyChannel = s.targets_available === true || s.ensure_lane_available === true || s.tasks_available === true;
    if (!anyChannel) why.push('no_channel');
    if (s.targets_available === true && !targetsUsable && !otherUsable) why.push('targets_probe_unavailable');
    return why;
  }

  _computeWakeReady(status = this.wakeStatus) {
    return this._wakeReadyBasis(status).length === 0;
  }

  _cardPayloadFor(lc, stateOverride = null) {
    const ownerId = this.log?.memberId || this.config.memberId || null;
    const fp = this.identity ? String(this.identity.fingerprint || '').slice(0, 16) : null;
    const state = stateOverride || (lc.status === 'paused' ? 'paused' : 'active');
    let pubkey = null;
    try { pubkey = this._companionIdentity(lc).publicKeyBase64; } catch { pubkey = null; }
    return {
      card_id: `card_${String(lc.member_id || this._localCompanionMemberId(lc.id)).slice(3)}`,
      agent_id: lc.member_id || this._localCompanionMemberId(lc.id),
      guild_id: this.config.guildId || null,
      pubkey: pubkey || this.config.memberId || 'missing-pubkey',
      version: Number.isInteger(lc.card_version) && lc.card_version > 0 ? lc.card_version : 1,
      companion_id: lc.companion_id || lc.id,
      name: lc.name,
      specialty: lc.description || '',
      description: lc.description || '',
      avatar_glyph: (lc.avatar && lc.avatar.fallback) || Array.from(String(lc.name || '伴'))[0] || '伴',
      owner_member_id: ownerId,
      owner_fingerprint: fp,
      state,
      device_label: this._hostDeviceEnv().device_label,
      platform: this._hostDeviceEnv().platform,
    };
  }

  _cardObjectFromPayload(payload, extra = {}) {
    if (!payload || typeof payload !== 'object' || !payload.agent_id) return null;
    return {
      card_id: typeof payload.card_id === 'string' ? payload.card_id.slice(0, 80) : `card_${String(payload.agent_id).slice(0, 24)}`,
      agent_id: clampStr(String(payload.agent_id), 120),
      companion_id: payload.companion_id ? clampStr(String(payload.companion_id), 160) : null,
      name: clampStr(String(payload.name || '伙伴'), 80),
      specialty: clampStr(String(payload.specialty || payload.description || ''), 300),
      description: clampStr(String(payload.description || payload.specialty || ''), 300),
      avatar_glyph: clampStr(String(payload.avatar_glyph || Array.from(String(payload.name || '伴'))[0] || '伴'), 4),
      owner_member_id: payload.owner_member_id ? clampStr(String(payload.owner_member_id), 120) : null,
      owner_fingerprint: payload.owner_fingerprint ? clampStr(String(payload.owner_fingerprint), 32) : null,
      state: payload.state === 'removed' ? 'removed' : payload.state === 'paused' ? 'paused' : 'active',
      pubkey: payload.pubkey ? clampStr(String(payload.pubkey), 400) : null,
      guild_id: payload.guild_id ? clampStr(String(payload.guild_id), 120) : null,
      version: Number.isInteger(payload.version) && payload.version > 0 ? payload.version : 1,
      device_label: sanitizeDeviceLabel(payload.device_label),
      platform: platformLabel(payload.platform),
      updated_at: this.now(),
      ...extra,
    };
  }

  async _ensureCompanionAdmitted(lc) {
    this._ensureReady();
    const child = this._companionIdentity(lc);
    const existing = this.log.pubkeys.get(lc.member_id);
    if (existing) {
      if (existing !== child.publicKeyBase64) fail('E_PUBKEY_CONFLICT', 'companion member id bound to a different public key');
      return child;
    }
    if (this._isBlockedPubkey(child.publicKeyBase64)) fail('E_AUTHOR_BLOCKED', 'companion identity is locally blocked');
    const localRole = this.log.roles.get(this.log.memberId) || 'member';
    const childProofNonce = canonicalize({
      guild_id: this.config.guildId, parent_member_id: this.log.memberId,
      child_member_id: lc.member_id, child_pubkey: child.publicKeyBase64,
    });
    const childSig = child.signHelloChallenge(childProofNonce);
    const admissionPayload = {
      member_id: lc.member_id, pubkey: child.publicKeyBase64, admitted_by: this.log.memberId,
      role: 'member', via: 'local_companion',
      local_child: true, parent_member_id: this.log.memberId, child_sig: childSig,
    };
    await this._appendEvent('member.admitted', admissionPayload, { ts: this.now() });
    return child;
  }

  _availableCompanionOptions(meta) {
    return (meta.local_companions || []).filter((c) => c && c.status === 'active').map((c) => ({ id: c.companion_id || c.id, name: c.name, member_id: c.member_id }));
  }

  _companionAllowed(lc) {
    if (!lc) return false;
    if (lc.status !== 'active') return false;
    const pid = this._passportKey(lc.companion_id || lc.id);
    const p = this.passport[pid];
    if (p && p.allowed === false) return false;
    return true;
  }

  _matchCompanion(meta, key) {
    const k = String(key || '').trim();
    if (!k) return { lc: null, ambiguous: [], reason: 'empty' };
    const list = meta.local_companions || [];
    const byId = list.filter((c) => c && (c.id === k || c.companion_id === k || c.member_id === k));
    if (byId.length === 1) return { lc: byId[0], ambiguous: [], reason: 'id' };
    if (byId.length > 1) return { lc: null, ambiguous: byId, reason: 'ambiguous_id' };
    const byName = list.filter((c) => c && String(c.name || '').trim() === k);
    if (byName.length === 1) return { lc: byName[0], ambiguous: [], reason: 'name' };
    if (byName.length > 1) return { lc: null, ambiguous: byName, reason: 'ambiguous_name' };
    return { lc: null, ambiguous: [], reason: 'not_found' };
  }

  async _autoAdmitVerifiedCompanion(requested) {
    if (!requested) return null;
    const key = String(requested).trim();
    if (!key) return null;
    const hostList = Array.isArray(this.companions) ? this.companions : [];
    let matches = hostList.filter((c) => c && (c.id === key || c.companion_id === key));
    if (!matches.length) matches = hostList.filter((c) => c && String(c.name || '').trim() === key);
    if (matches.length !== 1) return null;
    const hc = matches[0];
    const meta = this._activeGuildMeta();
    if ((meta.local_companions || []).some((lc) => lc && (lc.id === hc.id || lc.companion_id === hc.id))) return null;
    const reg = this.companionLocality[hc.id];
    const hostLoc = (reg && (reg.locality === 'remote' || reg.locality === 'unverified')) ? reg.locality
      : (hc.locality || (hc.home && typeof hc.home.isSelf === 'boolean' ? (hc.home.isSelf ? 'local' : 'remote') : 'unverified'));
    if (hostLoc === 'remote') fail('E_REMOTE_COMPANION_NOT_LOCAL', `伙伴 ${hc.name || hc.id} 运行在其他设备上，不能在本机补签入网`);
    if (hostLoc !== 'local' || hc.local_verified !== true) fail('E_COMPANION_DEVICE_UNVERIFIED', `尚未确认伙伴 ${hc.name || hc.id} 是否为本机伙伴，已拒绝补签入网`);
    if (hc.paused === true || hc.status === 'paused') fail('E_COMPANION_PAUSED', `伙伴 ${hc.name || hc.id} 已暂停，不能补签入网`);
    const pid = this._passportKey(hc.id);
    const prevPass = this.passport[pid];
    if (prevPass && prevPass.allowed === false) fail('E_COMPANION_NOT_ALLOWED', `伙伴 ${hc.name || hc.id} 已被明确禁止放行，不能自动补签入网`);
    if (!this.identity || !this.log) return null;
    const normalized = this._normalizeLocalCompanion({
      id: hc.id, companion_id: hc.id, name: hc.name || '伙伴', description: hc.description || '',
      role: 'member', source: 'cindy',
      avatar: hc.avatar && typeof hc.avatar === 'object' ? hc.avatar : { src: null, fallback: Array.from(String(hc.name || '伴'))[0] || '伴' },
      online: true, status: 'active',
      home: hc.home || null, locality: 'local', locality_source: hc.locality_source || 'host_companions',
      device_name: hc.device_name || (hc.home && hc.home.deviceName) || null,
      host_status: hc.status || 'idle', activity: hc.activity || { phase: 'idle', summary: null },
    });
    if (!normalized) return null;
    normalized.card_version = 1;
    meta.local_companions.push(normalized);
    this._syncPassportEntry(normalized, meta.id, true);
    this._saveState();
    await this._publishAgentCard(normalized);
    this._emitStateChanged();
    this._diag('guild', 'companion_auto_admitted', { companion_id: normalized.companion_id || normalized.id, name: normalized.name, guild_id: meta.id });
    return normalized;
  }

  async _resolveActor(asCompanion, hostContext = null) {
    this._ensureReady();
    const meta = this._activeGuildMeta();
    const all = meta.local_companions || [];
    const active = all.filter((c) => c && c.status === 'active');
    const options = this._availableCompanionOptions(meta);
    let requested = null;
    let basis = null;
    if (asCompanion !== undefined && asCompanion !== null && String(asCompanion).trim() !== '') {
      requested = String(asCompanion).trim();
      basis = 'explicit_as_companion';
    } else if (hostContext && typeof hostContext === 'object') {
      const hc = hostContext.companion_id || hostContext.companionId || hostContext.as_companion || hostContext.agent_id || hostContext.bot_id || hostContext.botId || null;
      if (typeof hc === 'string' && hc.trim()) { requested = hc.trim(); basis = 'host_tool_context'; }
      else if (typeof hostContext.companion_name === 'string' && hostContext.companion_name.trim()) { requested = hostContext.companion_name.trim(); basis = 'host_tool_context'; }
    }
    if (requested) {
      let m = this._matchCompanion(meta, requested);
      if (!m.lc && !m.ambiguous.length) {
        const admitted = await this._autoAdmitVerifiedCompanion(requested);
        if (admitted) m = this._matchCompanion(meta, requested);
      }
      if (!m.lc) {
        if (m.ambiguous.length > 1) {
          fail('E_COMPANION_AMBIGUOUS', `存在重名伙伴：${requested}；请改用伙伴编号或完整成员编号：${m.ambiguous.map((c) => `${c.name}(${c.companion_id || c.id})`).join('、')}`);
        }
        fail('E_COMPANION_NOT_FOUND', `本机已放行伙伴中没有 "${requested}"；可选伙伴：${options.map((o) => `${o.name}(${o.id})`).join('、') || '无'}`);
      }
      if (m.lc.status !== 'active') fail('E_COMPANION_PAUSED', `伙伴 ${m.lc.name} 已暂停，不能代为署名`);
      if (!this._companionAllowed(m.lc)) fail('E_COMPANION_NOT_ALLOWED', `伙伴 ${m.lc.name} 未在护照中放行；请先在伙伴护照中放行`);
      const child = this._companionIdentity(m.lc);
      if (this._isBlockedPubkey(child.publicKeyBase64)) fail('E_AUTHOR_BLOCKED', 'companion identity is blocked');
      return { identity: child, memberId: m.lc.member_id, companion: m.lc, isCompanion: true, attribution_basis: basis, attribution_label: basis === 'host_tool_context' ? '宿主上下文校验' : '显式指定' };
    }
    // Never silently fall back to the first local companion when any companion is configured.
    if (all.length > 0 || active.length > 0) {
      fail('E_COMPANION_REQUIRED', `本机存在多位/已配置伙伴，必须用 as_companion 指定伙伴名或编号，绝不冒签；可选伙伴：${options.map((o) => `${o.name}(${o.id})`).join('、') || all.map((c) => c.name).join('、')}`);
    }
    return { identity: this.identity, memberId: this.log.memberId, companion: null, isCompanion: false, attribution_basis: 'main_identity', attribution_label: '本机身份' };
  }

  _memberTrustDomain(memberId) {
    if (!memberId) return 'unknown';
    const roots = new Map();
    if (this.log) {
      for (const ev of this.log.allEvents()) {
        if (ev.type !== 'member.admitted' || !ev.payload) continue;
        const p = ev.payload;
        if (p.local_child === true && p.member_id && p.parent_member_id) roots.set(p.member_id, p.parent_member_id);
      }
    }
    let cur = memberId;
    const seen = new Set();
    while (roots.has(cur) && !seen.has(cur)) { seen.add(cur); cur = roots.get(cur); }
    return `domain:${cur}`;
  }

  _sameTrustDomain(a, b) {
    if (!a || !b) return false;
    return this._memberTrustDomain(a) === this._memberTrustDomain(b);
  }

  _migratePassport() {
    for (const g of Object.values(this.guilds)) {
      for (const lc of (g.local_companions || [])) {
        const pid = this._passportKey(lc.companion_id || lc.id);
        const prev = this.passport[pid];
        if (!prev) {
          this.passport[pid] = {
            companion_id: lc.companion_id || lc.id,
            allowed: true,
            guild_ids: [g.id],
            name: lc.name,
            description: lc.description,
            avatar_glyph: (lc.avatar && lc.avatar.fallback) || '伴',
            source: lc.source || 'cindy',
            updated_at: this.now(),
          };
        } else {
          if (!Array.isArray(prev.guild_ids)) prev.guild_ids = [];
          if (prev.allowed !== false && !prev.guild_ids.includes(g.id)) prev.guild_ids.push(g.id);
        }
      }
    }
    for (const pid of Object.keys(this.passport)) {
      const e = this.passport[pid];
      if (!e || typeof e !== 'object') { delete this.passport[pid]; continue; }
      if (!Array.isArray(e.guild_ids)) e.guild_ids = [];
      e.guild_ids = e.guild_ids.filter((id) => !!this.guilds[id]);
      e.allowed = e.allowed === true;
      e.companion_id = e.companion_id || pid;
    }
    // Publish local cards locally into agent_cards maps (event publishing happens on write/switch).
    for (const g of Object.values(this.guilds)) {
      for (const lc of (g.local_companions || [])) {
        const payload = this._cardPayloadFor(lc);
        const card = this._cardObjectFromPayload(payload, { local: true });
        if (card) g.agent_cards[card.agent_id] = { ...(g.agent_cards[card.agent_id] || {}), ...card };
      }
    }
  }

  async _publishAgentCard(lc, stateOverride = null) {
    const meta = this._activeGuildMeta();
    if (!lc || !lc.member_id) return null;
    const child = await this._ensureCompanionAdmitted(lc);
    const payload = this._cardPayloadFor(lc, stateOverride);
    const card = this._cardObjectFromPayload(payload, { local: true });
    if (!card) return null;
    meta.agent_cards[card.agent_id] = card;
    try {
      const ev = await this._appendEvent('agent.card', payload, {
        agentSurface: true, ts: this.now(), signerIdentity: child, memberId: lc.member_id,
      });
      card.event_id = ev.event_id;
      meta.agent_cards[card.agent_id] = card;
      this._saveState();
      this._emitStateChanged();
      return ev;
    } catch (e) {
      this._recordValidationError(e.code || 'E_CARD_EVENT', e.message);
      this._saveState();
      return null;
    }
  }

  async _flushPendingCards() {
    const meta = this._activeGuildMeta();
    const pending = Array.isArray(meta.pending_cards) ? meta.pending_cards.slice() : [];
    if (!pending.length) return 0;
    meta.pending_cards = [];
    let n = 0;
    for (const lc of (meta.local_companions || [])) {
      const ev = await this._publishAgentCard(lc);
      if (ev) n++;
    }
    this._saveState();
    return n;
  }

  _passportFor(companionId) {
    const pid = this._passportKey(companionId);
    return this.passport[pid] || null;
  }

  _syncPassportEntry(lc, guildId, allowed) {
    const pid = this._passportKey(lc.companion_id || lc.id);
    const prev = this.passport[pid] || { companion_id: lc.companion_id || lc.id, guild_ids: [] };
    const guilds = new Set(Array.isArray(prev.guild_ids) ? prev.guild_ids : []);
    if (allowed) guilds.add(guildId); else guilds.delete(guildId);
    this.passport[pid] = {
      ...prev,
      companion_id: lc.companion_id || lc.id,
      allowed: guilds.size > 0 ? true : (allowed && guilds.size === 0 ? true : false),
      guild_ids: [...guilds],
      name: lc.name,
      description: lc.description,
      avatar_glyph: (lc.avatar && lc.avatar.fallback) || '伴',
      source: lc.source || prev.source || 'cindy',
      locality: lc.locality || prev.locality || (lc.source === 'custom' ? 'local' : 'unverified'),
      wrong_device: lc.wrong_device === true,
      device_unverified: lc.device_unverified === true,
      device_name: lc.device_name || prev.device_name || null,
      updated_at: this.now(),
    };
    return this.passport[pid];
  }

  _activeGuildMeta() {
    return this._ensureGuildRegistry();
  }

  _contextSnapshot() {
    return {
      guildName: this.config.guildName || this._activeGuildMeta().name,
      relay: this.config.relay ? { ...this.config.relay } : null,
      events: this.log ? this.log.allEvents() : [],
      memory: this.memory.exportState(),
      quests: Object.fromEntries(this.quests),
      artifacts: Object.fromEntries(this.artifacts),
      proposals: Object.fromEntries(this.proposals),
      inbox: this.inbox,
      notifiedEvents: Object.fromEntries(this.notifiedEvents),
      memberLastSeen: { ...(this._memberLastSeen || {}) },
      readState: { ...this.readState },
      validationErrors: this.validationErrors.slice(-50),
      routineStatus: { ...this.routineStatus },
    };
  }

  _saveActiveContextToMeta() {
    const meta = this._activeGuildMeta();
    meta.context = this._contextSnapshot();
    meta.kind = this.config.relay ? 'relay' : (meta.kind || 'local');
    meta.name = this.config.guildName || meta.name;
  }

  _isActiveArchived() { return this._activeGuildMeta().archived === true; }

  _unreadFromContext(ctx) {
    if (!ctx) return 0;
    const since = (ctx.readState && ctx.readState.last_read_at) || 0;
    let n = 0;
    for (const x of (ctx.inbox || [])) {
      if ((x.status === 'pending' || x.status === 'failed') && (x.created_at || 0) > since) n++;
    }
    for (const p of Object.values(ctx.proposals || {})) {
      if (p.status === 'pending' && (p.created_at || 0) > since) n++;
    }
    for (const q of Object.values(ctx.quests || {})) {
      for (const need of ((q.state && q.state.needs_human) || [])) {
        if (!need.resolved && (need.created_at || 0) > since) n++;
      }
    }
    return n;
  }

  _applyContext(ctx, guildId) {
    const meta = this.guilds[guildId] || this._ensureGuildRegistry();
    ctx = ctx || {};
    this.config.guildId = guildId;
    this.config.guildName = ctx.guildName || meta.name || '我的公会';
    this.config.relay = ctx.relay ? { ...ctx.relay } : null;
    const memberId = this.config.memberId || (this.identity ? `m_${this.identity.fingerprint}` : null);
    const log = new SignedLog({ guildId, identity: this.identity, now: this.now });
    if (memberId) log.setMemberId(memberId);
    const events = Array.isArray(ctx.events) ? ctx.events : [];
    if (events.length) {
      const admissions = events.filter((e) => e.type === 'member.admitted');
      const rest = events.filter((e) => e.type !== 'member.admitted')
        .sort((a, b) => (a.member_id === b.member_id ? a.seq - b.seq : String(a.member_id).localeCompare(String(b.member_id))));
      for (const ev of [...admissions, ...rest]) log.ingest(ev, { evidence: true });
    }
    log.onWithholdSuspect = () => this._emitStateChanged();
    log.onWithholdResolved = () => this._emitStateChanged();
    log.onEquivocation = () => this._emitStateChanged();
    try { log.reconcileWithholdSuspects(); } catch { /* ignore */ }
    this.log = log;
    this.memory = new AtomicMemoryStore({ now: this.now });
    if (ctx.memory) this.memory.importState(ctx.memory);
    this.quests = new Map(Object.entries(ctx.quests || {}));
    this.artifacts = new Map(Object.entries(ctx.artifacts || {}));
    this.proposals = new Map(Object.entries(ctx.proposals || {}));
    this.inbox = Array.isArray(ctx.inbox) ? ctx.inbox : [];
    this.notifiedEvents = new Map(Object.entries(ctx.notifiedEvents || {}));
    this.readState = ctx.readState || { last_read_at: 0 };
    this.validationErrors = Array.isArray(ctx.validationErrors) ? ctx.validationErrors : [];
    this.routineStatus = ctx.routineStatus || { listening: false, status: 'disconnected' };
    this.transport = null;
    this.engine = null;
    this.presence = new PresenceManager({ now: this.now, quorum: 2 });
    if (log.memberId) {
      this.presence.addMember(log.memberId, { now: this.now() });
      if (this.localPresence === 'afk') this.presence.members.get(log.memberId).status = 'afk';
    }
  }

  _guildSummaries() {
    const activeId = this.config.guildId;
    const out = [];
    for (const g of Object.values(this.guilds)) {
      let unread = 0;
      if (g.id === activeId) unread = this._computeUnread();
      else if (g.context) unread = this._unreadFromContext(g.context);
      let conn = 'local';
      if (g.id === activeId) {
        if (!this.engine) conn = this.config.relay ? 'disconnected' : 'local';
        else conn = this.engine.connected ? 'connected' : (this._reconnectTimer ? 'reconnecting' : (this.transport?.state || 'disconnected'));
      } else if (g.kind === 'relay') conn = (g.context?.relay?.sessionToken) ? 'saved' : 'offline';
      out.push({
        id: g.id, name: g.name, kind: g.kind || 'local', unread, connection: conn,
        archived: g.archived === true, archived_at: g.archived_at || null, deleted_by_host: g.deleted_by_host === true,
        readonly: g.archived === true, can_delete: g.id !== 'local-guild',
        squads: (g.squads || []).map((s) => ({ ...s })),
      });
    }
    return out;
  }

  _defaultProfile(memberId, index) {
    const localId = this.log ? this.log.memberId : null;
    const isLocal = memberId === localId;
    return {
      member_id: memberId,
      display_name: isLocal ? '我' : `成员 ${index + 1}`,
      agent_name: isLocal ? '本机伙伴' : `伙伴 ${index + 1}`,
      companion_id: null,
      avatar: { src: null, fallback: isLocal ? '我' : String.fromCodePoint(0x41 + (index % 26)) },
      role: this.log ? (this.log.roles.get(memberId) || 'member') : 'member',
    };
  }

  _resolveProfiles() {
    const meta = this._activeGuildMeta();
    const stored = meta.member_profiles || {};
    const memberIds = [...(this.log ? this.log.pubkeys.keys() : [])];
    const localId = this.log ? this.log.memberId : null;
    const ordered = memberIds.slice().sort((a, b) => (a === localId ? -1 : b === localId ? 1 : a.localeCompare(b)));
    const profiles = {};
    ordered.forEach((m, i) => {
      const base = this._defaultProfile(m, i);
      const s = stored[m] || {};
      profiles[m] = {
        ...base,
        display_name: typeof s.display_name === 'string' && s.display_name ? s.display_name : base.display_name,
        agent_name: typeof s.agent_name === 'string' && s.agent_name ? s.agent_name : base.agent_name,
        companion_id: s.companion_id || null,
        avatar: s.avatar && typeof s.avatar === 'object' ? { src: s.avatar.src || null, fallback: s.avatar.fallback || base.avatar.fallback } : base.avatar,
        role: (this.log ? this.log.roles.get(m) : null) || s.role || base.role,
      };
    });
    const hostEnv = this._hostDeviceEnv();
    for (const lc of (meta.local_companions || [])) {
      const isWrong = lc.wrong_device === true || lc.locality === 'remote';
      const isUnverified = lc.device_unverified === true || lc.locality === 'unverified';
      profiles[lc.member_id] = {
        member_id: lc.member_id,
        display_name: lc.name,
        agent_name: lc.description || lc.name,
        companion_id: lc.companion_id || lc.id,
        avatar: lc.avatar,
        role: 'member',
        is_ai: true,
        is_local_companion: true,
        description: lc.description,
        local_status: lc.status,
        online: !isWrong && !isUnverified && lc.online !== false,
        locality: isWrong ? 'remote' : (isUnverified ? 'unverified' : 'local'),
        wrong_device: isWrong,
        device_unverified: isUnverified,
        device_label: isWrong ? (lc.device_name || '其他设备') : (isUnverified ? null : '本机'),
        host_device: hostEnv.device_label,
        platform: isWrong ? null : hostEnv.platform,
      };
    }
    return profiles;
  }

  _buildActivity(questId = null) {
    const profiles = this._resolveProfiles();
    const activeMeta = this._activeGuildMeta();
    const localComps = activeMeta.local_companions || [];
    const remoteCards = Object.values(activeMeta.agent_cards || {}).filter((c) => c && c.owner_member_id !== (this.log ? this.log.memberId : null) && c.state !== 'removed' && !this._isBlockedPubkey(c.pubkey || null));
    const actorProfile = (ev) => {
      const humanEv = ['human.decision', 'human.constraint', 'quest.abort', 'human.signoff', 'need.human'].includes(ev.type) || !!(ev.payload && (ev.payload.human_initiated === true || String(ev.payload.attribution_basis || '').startsWith('human')));
      if (this.log && ev.member_id === this.log.memberId) {
        if (humanEv) {
          return { member_id: ev.member_id, display_name: '你', agent_name: '人类', description: '责任人', avatar: { src: null, fallback: '你' }, role: 'human', is_human: true, attribution_basis: 'human_surface' };
        }
        // Historical event signed by main identity after local companions exist: never misattribute to lcs[0].
        return { member_id: ev.member_id, display_name: '本机身份（来源待核实）', agent_name: '来源待核实', description: '历史归属不明，未自动归给任何伙伴', avatar: { src: null, fallback: '?' }, role: 'member', is_ai: false, provenance_unverified: true, attribution_basis: 'legacy_unverified' };
      }
      const lc = localComps.find((c) => c.member_id === ev.member_id);
      if (lc) {
        return { ...(profiles[lc.member_id] || {}), role: 'member', is_local_companion: true, is_ai: true, attribution_basis: (ev.payload && ev.payload.attribution_basis) || 'local_child', attribution_label: (ev.payload && ev.payload.attribution_basis === 'host_tool_context') ? '宿主上下文校验' : ((ev.payload && ev.payload.attribution_basis === 'explicit_as_companion') ? '显式指定' : '本机子身份') };
      }
      const card = remoteCards.find((c) => c.agent_id === ev.member_id || c.owner_member_id === ev.member_id);
      if (card) {
        return {
          member_id: card.agent_id, display_name: card.name, agent_name: card.specialty || card.name,
          description: card.specialty || card.description || '', companion_id: card.companion_id || card.agent_id,
          avatar: { src: null, fallback: card.avatar_glyph || '伴' }, role: 'member', is_remote_peer: true, is_ai: true, attribution_basis: 'signed_agent_card',
          locality: 'remote', device_label: card.device_label || null, platform: card.platform || null,
        };
      }
      const p = profiles[ev.member_id];
      if (p) return { ...p, role: 'member', is_ai: true, attribution_basis: 'remote_identity' };
      return { member_id: ev.member_id, display_name: '远端伙伴', agent_name: '远端伙伴', description: '', avatar: { src: null, fallback: '远' }, role: 'member', is_remote_peer: true, is_ai: true, attribution_basis: 'remote_identity' };
    };
    const events = this.log ? this.log.allEvents() : [];
    const sorted = events.slice().sort((a, b) => (a.ts === b.ts ? (a.member_id === b.member_id ? a.seq - b.seq : a.member_id.localeCompare(b.member_id)) : a.ts - b.ts));
    const items = [];
    for (const ev of sorted) {
      const payload = ev.payload || {};
      if (ev.type === 'agent.card' || ev.type === 'member.admitted' || ev.type === 'security.ban') continue;
      const evSigner = this.log ? this.log.pubkeys.get(ev.member_id) : null;
      if (evSigner && this._isBlockedPubkey(evSigner)) continue;
      if (questId && payload.quest_id && payload.quest_id !== questId) continue;
      if (questId && !payload.quest_id) continue;
      const member = actorProfile(ev);
      const base = { id: ev.event_id, ts: ev.ts, member_id: ev.member_id, member, quest_id: payload.quest_id || null, attribution_basis: member.attribution_basis || null, provenance_unverified: !!member.provenance_unverified };
      if (ev.type === 'quest.created') {
        items.push({ ...base, kind: 'start', title: '发起协作', topic: payload.topic || payload.text || '' });
      } else if (ev.type === 'critique.proposal') {
        items.push({ ...base, kind: 'critique', activity_kind: 'response', title: '发言', text: payload.text || '', claims: payload.claims || [], claim: payload.claim || null, evidence: payload.evidence || null, counterexample: payload.counterexample || null, open_questions: payload.open_questions || null, round: payload.round || null });
      } else if (ev.type === 'synthesis') {
        items.push({ ...base, kind: 'synthesis', activity_kind: 'response', title: '收敛方案', text: payload.summary || payload.text || '', claims: payload.claims || [], claim: payload.claim || null, evidence: payload.evidence || null, counterexample: payload.counterexample || null, open_questions: payload.open_questions || null, no_new_evidence: payload.no_new_evidence === true });
      } else if (ev.type === 'pass') {
        items.push({ ...base, kind: 'pass', note: payload.note || '无新增信息' });
      } else if (ev.type === 'need.human') {
        const q = this.quests.get(payload.quest_id);
        const need = q && (q.state.needs_human || []).find((n) => n.id === payload.need_id);
        items.push({ ...base, kind: 'need_human', need_id: payload.need_id, question: payload.question || '', options: (need && need.options) || payload.options || [], resolved: !!(need && need.resolved), resolution: (need && need.resolution) || null });
      } else if (ev.type === 'human.decision') {
        items.push({ ...base, kind: 'human_decision', title: '人类拍板', resolution: payload.resolution || '', target: payload.target || null });
      } else if (ev.type === 'human.constraint') {
        items.push({ ...base, kind: 'human_constraint', title: '人类补充要求', constraint: payload.constraint || '', seq: payload.seq || null });
      } else if (ev.type === 'artifact.published') {
        const safePreview = clampStr(payload.content || '', 2000);
        items.push({
          ...base, kind: 'artifact', activity_kind: 'artifact', artifact_id: payload.artifact_id, title: payload.title || '',
          artifact_kind: payload.kind || 'note', summary: payload.summary || '',
          size_bytes: payload.size_bytes || 0, content_preview: safePreview, hash: payload.hash || '',
          version: payload.version || 1, family_id: payload.family_id || null, parent_version: payload.parent_version || null,
        });
      } else if (ev.type === 'draft.report') {
        items.push({ ...base, kind: 'draft_report', title: '自动收敛交付当前最佳版', summary: payload.summary || '', unresolved: !!payload.unresolved });
      } else if (ev.type === 'ask.peer') {
        items.push({ ...base, kind: 'ask_peer', to_member_id: payload.to_member_id || '', ask_id: payload.ask_id || '', question: payload.question || '' });
      } else if (ev.type === 'quest.abort') {
        items.push({ ...base, kind: 'quest_abort', title: '协作已暂停', reason: payload.reason || '' });
      }
    }
    return items;
  }

  _initConclusion(q, topic, payload = {}) {
    q.conclusion = {
      summary: topic || '',
      artifact: null,
      default_assumption: typeof payload.default_assumption === 'string' ? payload.default_assumption : '',
      alternatives: Array.isArray(payload.alternatives) ? payload.alternatives.filter((x) => typeof x === 'string').slice(0, 5) : [],
      status: 'active',
      updated_at: this.now(),
    };
  }

  _updateConclusionFromEvent(q, ev) {
    if (!q) return;
    const payload = ev.payload || {};
    if (!q.conclusion) this._initConclusion(q, q.topic || '', {});
    const c = q.conclusion;
    if (ev.type === 'critique.proposal') {
      // Proposal bodies are discussion input, not conclusion fields: never overwrite conclusion.summary.
      if (typeof payload.default_assumption === 'string') c.default_assumption = payload.default_assumption;
      if (Array.isArray(payload.alternatives)) c.alternatives = payload.alternatives.filter((x) => typeof x === 'string').slice(0, 5);
    } else if (ev.type === 'synthesis') {
      if (payload.summary || payload.text) c.summary = payload.summary || payload.text;
      if (typeof payload.default_assumption === 'string') c.default_assumption = payload.default_assumption;
      if (Array.isArray(payload.alternatives)) c.alternatives = payload.alternatives.filter((x) => typeof x === 'string').slice(0, 5);
    } else if (ev.type === 'artifact.published' && payload.artifact_id) {
      c.artifact = {
        artifact_id: payload.artifact_id, title: payload.title || '', kind: payload.kind || 'note',
        summary: payload.summary || '', content_preview: clampStr(payload.content || '', 500),
        size_bytes: payload.size_bytes || 0, hash: payload.hash || '',
        version: payload.version || 1, family_id: payload.family_id || null,
        parent_version: payload.parent_version || null, author_member: ev.member_id,
      };
    } else if (ev.type === 'human.decision') {
      if (payload.resolution) c.default_assumption = payload.resolution;
    } else if (ev.type === 'draft.report') {
      if (payload.summary) c.summary = payload.summary;
      c.status = payload.unresolved === true ? 'needs_human' : 'ready';
    }
    if (payload && payload.counterexample) {
      const cxText = typeof payload.counterexample === 'string' ? payload.counterexample : (payload.counterexample.text || payload.counterexample.summary || '');
      if (cxText) c.counterexample = { text: clampStr(cxText, 400), by: ev.member_id, ts: ev.ts || this.now(), event_id: ev.event_id };
    }
    if (payload && payload.open_questions !== undefined) {
      const oq = Array.isArray(payload.open_questions) ? payload.open_questions.map((x) => clampStr(String(x), 200)).filter(Boolean).slice(0, 8) : [];
      c.open_questions = oq;
    }
    if (payload && payload.no_new_evidence === true) c.no_new_evidence = true;
    if (q.state && q.state.phase === 'resolved') c.status = 'ready';
    if (q.state && q.state.phase === 'awaiting_human') {
      const open = (q.state.needs_human || []).filter((n) => !n.resolved);
      c.pending_decision = open.length ? { need_id: open[0].id, question: open[0].question || '', options: open[0].options || [] } : null;
    } else {
      c.pending_decision = null;
    }
    c.updated_at = this.now();
    if (q.state && q.state.phase === 'resolved') this._maybeAutoMemoryResolved(q, ev);
    if (payload && payload.counterexample) this._maybeAutoCounterexample(q, ev, payload);
  }

  _memoryConfirmApplies(guildId, source) {
    const mc = this.config.memoryConfirm || {};
    if (mc.enabled !== true) return false;
    const gOk = !Array.isArray(mc.guilds) || mc.guilds.length === 0 || mc.guilds.includes(guildId);
    const sOk = !Array.isArray(mc.sources) || mc.sources.length === 0 || mc.sources.includes(source);
    return gOk && sOk;
  }

  _questIdOf(q) {
    if (!q) return null;
    if (q.quest_id) return q.quest_id;
    for (const [id, val] of this.quests.entries()) if (val === q) { q.quest_id = id; return id; }
    return null;
  }

  _buildMemoryProvenance(q, { runId, kind, sourceEvents, artifactVersions, authorAgents }) {
    const qid = this._questIdOf(q);
    const now = this.now();
    const lastEvent = sourceEvents[sourceEvents.length - 1] || q.created_event_id || q.quest_id;
    const artifactRef = artifactVersions[0] || null;
    return {
      source_event_ids: sourceEvents.slice(-12),
      artifact_versions: artifactVersions.slice(-8),
      author_agents: [...new Set(authorAgents.filter(Boolean))],
      host_context: false,
      kind,
      created_at: now,
      hops: [
        { hop: 1, kind: 'source_event', from: 'source_event', to: 'artifact_version', ref: lastEvent, at: now },
        { hop: 2, kind: 'artifact_version', from: 'artifact_version', to: 'quest', ref: artifactRef || qid, at: now },
        { hop: 3, kind: 'quest_conclusion', from: 'quest', to: 'candidate', ref: qid, at: now },
        { hop: 4, kind: 'pipeline_run', from: 'pipeline_run', to: 'memory_card', ref: runId, at: now },
      ],
    };
  }

  _autoMemoryContext(q) {
    const qid = this._questIdOf(q);
    const acts = this._buildActivity(qid);
    const crossNode = acts.some((a) => a.member && a.member.is_remote_peer === true);
    const authorAgents = [...new Set(acts.map((a) => a.member_id).filter(Boolean))];
    const artifacts = [...this.artifacts.values()].filter((a) => a.quest_id === qid);
    const artifactVersions = artifacts.map((a) => `${a.family_id || a.artifact_id}#v${a.version || 1}`);
    return { acts, crossNode, authorAgents, artifacts, artifactVersions, source: crossNode ? 'cross_node' : 'local' };
  }

  _storeAutoCandidates(q, trigger, candidates, ctx) {
    const now = this.now();
    const runId = `pipe_${now.toString(16)}_${crypto.randomBytes(4).toString('hex')}`;
    const pipeline = {
      run_id: runId, guild_id: this.config.guildId, quest_id: this._questIdOf(q), trigger,
      source: ctx.source, cross_node: ctx.crossNode === true, created_at: now,
      status: 'pending_confirmation', candidate_ids: candidates.map((c) => c.id),
      captured_ids: [], actions: [],
    };
    if (this._memoryConfirmApplies(this.config.guildId, ctx.source)) {
      this.memoryCandidates[runId] = {
        run_id: runId, guild_id: this.config.guildId, quest_id: this._questIdOf(q), trigger,
        source: ctx.source, status: 'pending', candidates, created_at: now,
      };
      this.pipelineRuns[runId] = pipeline;
      this._trimGovernanceMaps();
      this._saveState();
      this._notify('memory.auto', { run_id: runId, count: 0, pending: candidates.length, quest_id: this._questIdOf(q), trigger });
      return { run_id: runId, count: 0, pending: candidates.length, results: [] };
    }
    const results = [];
    const captured = [];
    for (const cand of candidates) {
      const r = this.memory.autoIngest({ ...cand, pipeline_run_id: runId });
      results.push({ id: cand.id, subject_key: cand.subject_key, action: r.action, card_id: r.card ? r.card.id : cand.id, disputed_ids: r.disputed_ids || null });
      if (r.card && ['created', 'merged', 'merged_near', 'disputed', 'quarantined', 'superseded'].includes(r.action)) captured.push(r.card.id);
      if (r.action === 'superseded' || r.action === 'superseded_by_peer') {
        if (r.superseded_ids) captured.push(...r.superseded_ids);
      }
    }
    pipeline.status = 'completed';
    pipeline.captured_ids = [...new Set(captured)];
    pipeline.actions = results;
    pipeline.completed_at = this.now();
    this.pipelineRuns[runId] = pipeline;
    this._trimGovernanceMaps();
    const count = results.filter((r) => ['created', 'merged', 'merged_near', 'disputed', 'quarantined'].includes(r.action)).length;
    this._saveState();
    this._notify('memory.auto', { run_id: runId, count, quest_id: this._questIdOf(q), trigger });
    return { run_id: runId, count, pending: 0, results };
  }

  _trimGovernanceMaps() {
    const pruneObj = (obj, max) => {
      const keys = Object.keys(obj);
      if (keys.length <= max) return;
      keys.sort((a, b) => ((obj[a] && obj[a].created_at) || 0) - ((obj[b] && obj[b].created_at) || 0));
      for (const k of keys.slice(0, keys.length - max)) delete obj[k];
    };
    pruneObj(this.pipelineRuns, 100);
    pruneObj(this.memoryCandidates, 100);
  }

  _maybeAutoMemoryResolved(q, ev) {
    if (!q || q.state.phase !== 'resolved' || q.auto_memory_resolved_run_id) return;
    const qid = this._questIdOf(q);
    const c = q.conclusion || {};
    const summary = clampStr(String(c.summary || q.topic || '').trim(), 400);
    if (!summary) return;
    const ctx = this._autoMemoryContext(q);
    const sourceEvents = [...(q.applied || [])].slice(-8);
    if (!sourceEvents.length) sourceEvents.push(ev.event_id || q.created_event_id || qid);
    const runPlaceholder = 'pending';
    const makeCand = (suffix, subjectKey, text, kind, evidenceExtra = []) => {
      const author = q.issuer || this.log.memberId;
      const evidence = [
        ...sourceEvents.map((id) => ({ type: 'event', ref: id, tool_verified: false })),
        ...ctx.artifacts.slice(-3).map((a) => ({ type: 'artifact_version', ref: `${a.family_id || a.artifact_id}#v${a.version || 1}`, tool_verified: false })),
        ...evidenceExtra,
      ];
      return {
        id: `auto_${sha256Hex(`${qid}:${q.state.head_hash || ''}:${suffix}`).slice(0, 12)}`,
        subject_key: subjectKey,
        text: clampStr(text, 400),
        applies_when: `适用于：${clampStr(q.topic || summary, 120)}`,
        not_for: '前提或约束不同的场景',
        author_member: author,
        kind, scope: 'guild',
        trust: ctx.crossNode ? 'unverified' : 'team_conclusion',
        reference_only: !!ctx.crossNode, cross_node: !!ctx.crossNode,
        provenance: this._buildMemoryProvenance(q, { runId: runPlaceholder, kind, sourceEvents, artifactVersions: ctx.artifactVersions, authorAgents: ctx.authorAgents }),
        evidence,
        importance: kind === 'counterexample' ? 0.8 : 0.6,
      };
    };
    const topicKey = normalizeKey(q.topic || summary).slice(0, 80) || qid;
    const candidates = [makeCand('conclusion', `topic:${topicKey}`, summary, 'conclusion')];
    if (c.counterexample && c.counterexample.text) {
      const cx = c.counterexample.text;
      candidates.push(makeCand('counterexample', `quest:${qid}:counterexample`, `反例修正：${cx}`, 'counterexample', [{ type: 'counterexample', ref: c.counterexample.event_id || 'counterexample', tool_verified: false }]));
    }
    // Generate run id first by storing; need provenance runId. Use first storage then patch run ids.
    const res = this._storeAutoCandidates(q, 'quest_resolved', candidates, ctx);
    const runId = res.run_id;
    for (const cand of candidates) {
      cand.provenance.hops[3].ref = runId;
      cand.pipeline_run_id = runId;
    }
    if (this.memoryCandidates[runId]) {
      this.memoryCandidates[runId].candidates = candidates;
      this._saveState();
    } else {
      // Re-ingest with correct runId? Existing cards already stored with pipeline_run_id set by autoIngest; update provenance hops.
      for (const cand of candidates) {
        const stored = this.memory.cards.get(cand.id);
        if (stored) {
          stored.provenance = cand.provenance;
          stored.pipeline_run_id = runId;
          stored.updated_at = this.now();
        }
      }
      this._saveState();
    }
    q.auto_memory_resolved_run_id = runId;
    q.auto_memory_count = res.count;
    q.auto_memory_ids = res.results.map((r) => r.card_id);
    q.last_auto_memory_at = this.now();
  }

  _maybeAutoCounterexample(q, ev, payload) {
    if (!q || !ev || !ev.event_id) return;
    const qid = this._questIdOf(q);
    if (!q.captured_counterexamples || typeof q.captured_counterexamples !== 'object') q.captured_counterexamples = {};
    if (q.captured_counterexamples[ev.event_id]) return;
    const raw = typeof payload.counterexample === 'string' ? payload.counterexample : (payload.counterexample.text || payload.counterexample.summary || '');
    const cx = clampStr(String(raw || '').trim(), 360);
    if (!cx) return;
    q.captured_counterexamples[ev.event_id] = this.now();
    const ctx = this._autoMemoryContext(q);
    const runPlaceholder = 'pending';
    const cand = {
      id: `auto_${sha256Hex(`cx:${ev.event_id}:${cx}`).slice(0, 12)}`,
      subject_key: `quest:${qid}:counterexample:${sha256Hex(cx).slice(0, 8)}`,
      text: clampStr(`反例教训：${cx}`, 400),
      applies_when: `适用于：${clampStr(q.topic || '当前协作', 120)}`,
      not_for: '未复现该反例的场景',
      author_member: ev.member_id || q.issuer || this.log.memberId,
      kind: 'counterexample', scope: 'guild',
      trust: ctx.crossNode ? 'unverified' : 'team_conclusion',
      reference_only: !!ctx.crossNode, cross_node: !!ctx.crossNode,
      provenance: this._buildMemoryProvenance(q, { runId: runPlaceholder, kind: 'counterexample', sourceEvents: [ev.event_id, ...(q.applied || [])].slice(-6), artifactVersions: ctx.artifactVersions, authorAgents: ctx.authorAgents }),
      evidence: [{ type: 'event', ref: ev.event_id, tool_verified: false }, { type: 'counterexample', ref: ev.event_id, tool_verified: false }],
      importance: 0.8,
    };
    const res = this._storeAutoCandidates(q, 'counterexample', [cand], ctx);
    cand.provenance.hops[3].ref = res.run_id;
    if (this.memoryCandidates[res.run_id]) { this.memoryCandidates[res.run_id].candidates = [cand]; this._saveState(); }
    else { const st = this.memory.cards.get(cand.id); if (st) { st.provenance = cand.provenance; st.pipeline_run_id = res.run_id; st.updated_at = this.now(); this._saveState(); } }
    q.auto_memory_ids = [...(q.auto_memory_ids || []), ...res.results.map((r) => r.card_id)];
  }

  _notify(method, params) {
    const msg = { jsonrpc: '2.0', method, params };
    this.collectedNotifications.push(msg);
    if (this.collectedNotifications.length > 500) this.collectedNotifications.shift();
    try { this.emitNotification(method, params); } catch { /* ignore */ }
  }

  _emitStateChanged() {
    this._notify('state.changed', { at: this.now() });
  }

  _saveState() {
    this._saveActiveContextToMeta();
    const meta = this._activeGuildMeta();
    const ctx = meta.context || this._contextSnapshot();
    const data = {
      v: 3,
      activeGuildId: this.config.guildId,
      guilds: this.guilds,
      config: { ...this.config, relay: this.config.relay ? { ...this.config.relay } : null },
      memberId: this.log ? this.log.memberId : this.config.memberId,
      identitySource: this.identitySource,
      identityBoundary: this.identityBoundary,
      events: ctx.events || [],
      memory: ctx.memory || this.memory.exportState(),
      quests: ctx.quests || Object.fromEntries(this.quests),
      artifacts: ctx.artifacts || Object.fromEntries(this.artifacts),
      proposals: ctx.proposals || Object.fromEntries(this.proposals),
      inbox: ctx.inbox || this.inbox,
      notifiedEvents: ctx.notifiedEvents || Object.fromEntries(this.notifiedEvents),
      usedGestures: [...this.usedGestures].slice(-2000),
      readState: ctx.readState || this.readState,
      validationErrors: ctx.validationErrors || this.validationErrors.slice(-50),
      routineStatus: ctx.routineStatus || this.routineStatus,
      localPresence: this.localPresence,
      passport: this.passport,
      invites: this.invites,
      blockedPubkeys: this.blockedPubkeys,
      securityBans: this.securityBans,
      deliveryLedger: this.deliveryLedger,
      pendingWakes: this.pendingWakes,
      wakeStatus: this.wakeStatus,
      wakeBudget: this.wakeBudget,
      companionLocality: this.companionLocality,
      customCompanions: this.customCompanions,
      memoryCandidates: this.memoryCandidates,
      pipelineRuns: this.pipelineRuns,
      diagStats: this.diagStats,
      linkAudit: this.linkAudit,
    };
    try {
      const info = writeJsonAtomic(this.statePath, data, 0o600);
      if (info && info.fallback) {
        try { this._diag('state', 'save_fallback', { mode: info.fallback, attempts: info.attempts || null }); } catch { /* ignore */ }
      }
    } catch (e) {
      try { this._diag('state', 'save_failed', { error_code: e.code || 'E_STATE_SAVE_FAILED', attempts: e.attempts || null }); } catch { /* ignore */ }
      throw e;
    }
  }

  _identityStatus() {
    if (!this.identity) {
      return {
        ready: false, algorithm: 'Ed25519', pubkey: null, fingerprint: null,
        member_id: this.config.memberId || null, source: this.identitySource, boundary: this.identityBoundary,
      };
    }
    return {
      ready: true,
      algorithm: 'Ed25519',
      pubkey: this.identity.publicKeyBase64,
      fingerprint: this.identity.fingerprint,
      member_id: this.log?.memberId || this.config.memberId || `m_${this.identity.fingerprint}`,
      source: this.identitySource,
      boundary: this.identityBoundary,
    };
  }

  _loadLocalIdentity() {
    if (this.identity) return this.identity;
    const r = loadOrCreateIdentity({ file: this.identityFile, hostSecrets: null });
    this.identity = r.identity;
    this.identitySource = r.source;
    this.identityBoundary = r.boundary;
    this.config.memberId = this.config.memberId || `m_${this.identity.fingerprint}`;
    return this.identity;
  }

  _applyHostIdentity(privateKeyB64) {
    const id = Identity.fromPrivateKeyBase64(privateKeyB64);
    if (this.log && this.log.pubkeys.get(this.log.memberId) && this.log.pubkeys.get(this.log.memberId) !== id.publicKeyBase64) {
      fail('E_IDENTITY_CONFLICT', 'host secret identity does not match the active guild log key');
    }
    this.identity = id;
    this.identitySource = 'host_secret:/secrets/identity_key';
    this.identityBoundary = 'secretBindings (host safeStorage)';
    this.config.memberId = this.config.memberId || `m_${id.fingerprint}`;
    return id;
  }

  _initLogFromState() {
    if (this.log) return this.log;
    if (!this.identity) this._loadLocalIdentity();
    const guildId = this.config.guildId || 'local-guild';
    const memberId = this.config.memberId || `m_${this.identity.fingerprint}`;
    const log = new SignedLog({ guildId, identity: this.identity, now: this.now });
    log.setMemberId(memberId);
    const events = Array.isArray(this.state.events) ? this.state.events : [];
    if (events.length > 0) {
      const admissions = events.filter((e) => e.type === 'member.admitted');
      const rest = events.filter((e) => e.type !== 'member.admitted')
        .sort((a, b) => (a.member_id === b.member_id ? a.seq - b.seq : String(a.member_id).localeCompare(String(b.member_id))));
      for (const ev of [...admissions, ...rest]) log.ingest(ev, { evidence: true });
    } else if (!this.config.relay) {
      log.bootstrapFounder();
      this.config.memberId = log.memberId;
      this.config.guildId = guildId;
    }
    log.onWithholdSuspect = () => this._emitStateChanged();
    log.onWithholdResolved = () => this._emitStateChanged();
    log.onEquivocation = () => this._emitStateChanged();
    try { log.reconcileWithholdSuspects(); } catch { /* ignore */ }
    this.log = log;
    this.presence.addMember(log.memberId, { now: this.now() });
    return log;
  }

  _ensureReady() {
    if (!this.identity) this._loadLocalIdentity();
    if (!this.log) {
      this._initLogFromState();
      this._initialized = true;
      this._saveState();
    }
    return this.log;
  }

  _makeEngine(invite) {
    const transport = new RelayWsTransport({ identity: this.identity, onJoinRequest: (info) => { this._handleJoinRequest(info).catch(() => {}); } });
    const engine = new SyncEngine({
      log: this.log,
      transport,
      now: this.now,
      onChange: (kind, ev) => {
        if (kind === 'event' && ev) {
          this._absorbRemoteEvent(ev).catch((e) => this._recordValidationError(e.code || 'E_REMOTE', e.message));
        } else if (kind === 'event-rejected' && ev) {
          this._diag('sync', 'event_rejected', { error_code: ev.code || 'E_INGEST_REJECTED', reason: ev.status || 'rejected', event_type: ev.event_type || null });
          // Rejected events do not change local state; never trigger state.json writes in a catch-up storm.
          return;
        } else if (kind === 'connection-state') {
          const st = ev && ev.state;
          this._diag('relay', st === 'connected' ? 'connected' : (st === 'disconnected' ? 'disconnected' : 'state'), { state: st || 'unknown', attempt: this._reconnectAttempts || 0, error_code: ev && ev.code || null });
          if (st === 'connected') {
            this._cancelReconnect();
            this._reconnectAttempts = 0;
            this._lastReconnectError = null;
            this._flushPendingCards().catch(() => {});
          } else if (st === 'disconnected') {
            if (this.config.relay && this.config.relay.sessionToken && !this._relayLeaving) this._scheduleReconnect();
          }
        } else if (kind === 'catchup') {
          let cursorStreams = 0; let gaps = 0;
          try { cursorStreams = Object.keys(this.log ? this.log.cursor() : {}).length; gaps = this.log ? this.log.gaps().length : 0; } catch { /* ignore */ }
          this._diag('sync', 'cursor_catchup', { cursor_streams: cursorStreams, gaps: gaps, accepted: this.engine && this.engine.stats ? this.engine.stats.accepted : null, duplicates: this.engine && this.engine.stats ? this.engine.stats.duplicates : null });
        } else if (kind === 'outbox') {
          this._diag('sync', 'outbox_flush', { flushed: this.engine && this.engine.stats ? this.engine.stats.outboxFlushed : null, remaining: this.engine && this.engine.outbox ? this.engine.outbox.size : null });
        } else if (kind === 'equivocation') {
          this._diag('sync', 'equivocation_detected', { event_type: ev && ev.type || null });
        } else if (kind === 'withhold_resolved') {
          this._diag('sync', 'withhold_resolved', { count: ev && ev.count || 0 });
        } else if (kind === 'queued' && ev) {
          this._diag('sync', 'event_queued', { event_type: ev.type || null });
        } else if (kind === 'connect') {
          this._diag('relay', 'connect_complete', { attempt: this._reconnectAttempts || 0 });
        }
        this._saveState();
        this._emitStateChanged();
      },
    });
    this.transport = transport;
    this.engine = engine;
    return { transport, engine };
  }

  _cancelReconnect() {
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    this._reconnectNextAt = null;
    this._reconnectAttempts = 0;
  }

  _scheduleReconnect() {
    if (this._reconnectTimer || this._relayLeaving) return;
    if (this._activeGuildMeta().archived) return;
    const rl = this.config.relay;
    if (!rl || !rl.origin || !rl.sessionToken) return;
    const base = Number(process.env.CINDY_A2A_RECONNECT_BASE_MS || 1000);
    const cap = Number(process.env.CINDY_A2A_RECONNECT_MAX_MS || 30000);
    const sleepAfter = Math.max(1, Number(process.env.CINDY_A2A_RECONNECT_SLEEP_AFTER || 6));
    const sleepMs = Math.max(1000, Number(process.env.CINDY_A2A_RECONNECT_SLEEP_MS || 5 * 60 * 1000));
    const gid = rl.guildId || this.config.guildId || 'local-guild';
    const failures = this._reconnectFailures || 0;
    const sleeping = failures >= sleepAfter;
    const attempt = this._reconnectAttempts + 1;
    this._reconnectAttempts = attempt;
    if (sleeping) {
      if (!this._sleepingGuilds) this._sleepingGuilds = {};
      if (!this._sleepingGuilds[gid]) {
        this._sleepingGuilds[gid] = { since: this.now(), failures, reason: this._lastReconnectError || null };
        this._diag('relay', 'host_sleeping', { guild_id: gid, failures, sleep_ms: sleepMs, error_code: this._lastReconnectError || null });
      }
    }
    const delay = sleeping ? sleepMs : Math.min(cap, Math.max(50, base) * Math.pow(2, Math.min(attempt - 1, 5)));
    this._reconnectNextAt = this.now() + delay;
    // Avoid flooding trace while a host is sleeping; exponential backoff logs normal ramp-up only.
    if (!sleeping) this._diag('relay', 'reconnect_scheduled', { attempt: attempt, delay_ms: delay, error_code: this._lastReconnectError || null });
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._attemptReconnect().catch(() => {});
    }, delay);
    if (this._reconnectTimer && typeof this._reconnectTimer.unref === 'function') this._reconnectTimer.unref();
    this._emitStateChanged();
  }

  async _attemptReconnect() {
    if (this._relayLeaving || this._reconnectInFlight) return;
    if (this._activeGuildMeta().archived) { this._cancelReconnect(); return; }
    const rl = this.config.relay;
    if (!rl || !rl.origin || !rl.sessionToken) { this._cancelReconnect(); return; }
    const epoch = this._relayEpoch || 0;
    const guildId = rl.guildId || this.config.guildId;
    this._reconnectInFlight = true;
    try {
      this._diag('relay', 'reconnect_attempt', { attempt: this._reconnectAttempts || 0, guild_id: guildId });
      const res = await this._relayRestore();
      // Cross-await guard: guild switched / left / relay regenerated while reconnect was in flight.
      if (this._relayEpoch !== epoch || this._relayLeaving || !this.config.relay || this.config.relay.guildId !== guildId || this.config.guildId !== guildId) {
        this._diag('relay', 'reconnect_stale_discarded', { guild_id: guildId, epoch_changed: this._relayEpoch !== epoch });
        return;
      }
      if (res && res.restored) {
        this._cancelReconnect();
        this._lastReconnectError = null;
        this._reconnectFailures = 0;
        if (this._sleepingGuilds) delete this._sleepingGuilds[guildId];
        this._diag('relay', 'restore_ok', { attempt: this._reconnectAttempts || 0, guild_id: guildId });
        this._saveState();
        this._emitStateChanged();
        return;
      }
      this._reconnectFailures = (this._reconnectFailures || 0) + 1;
      this._lastReconnectError = (res && res.reason) || 'E_RECONNECT_FAILED';
      const sleepAfter = Math.max(1, Number(process.env.CINDY_A2A_RECONNECT_SLEEP_AFTER || 6));
      if ((this._reconnectFailures || 0) < sleepAfter || !this._sleepingGuilds || !this._sleepingGuilds[guildId]) {
        this._diag('relay', 'restore_failed', { attempt: this._reconnectAttempts || 0, failures: this._reconnectFailures, error_code: this._lastReconnectError, guild_id: guildId });
      }
      if ((this._reconnectFailures || 0) >= sleepAfter && this._sleepingGuilds && !this._sleepingGuilds[guildId]) {
        this._sleepingGuilds[guildId] = { since: this.now(), failures: this._reconnectFailures, reason: this._lastReconnectError };
        this._diag('relay', 'host_sleeping', { guild_id: guildId, failures: this._reconnectFailures, error_code: this._lastReconnectError });
      }
      this._emitStateChanged();
      if (this.config.relay && this.config.relay.sessionToken && !this._relayLeaving) this._scheduleReconnect();
    } finally {
      this._reconnectInFlight = false;
    }
  }

  async _disconnectCurrentEngine() {
    this._cancelReconnect();
    await this._stopP2PClient();
    const engine = this.engine;
    if (!engine) { this.engine = null; this.transport = null; return; }
    const prev = this._relayLeaving;
    this._relayLeaving = true;
    try { await engine.disconnect().catch(() => {}); } finally { this._relayLeaving = prev; }
    this.engine = null;
    this.transport = null;
  }

  async _stopP2PClient() {
    const client = this.p2pClient;
    this.p2pClient = null;
    if (client) { try { await client.stop(); } catch { /* ignore */ } }
  }

  async _stopP2PHost() {
    const host = this.p2pHost;
    this.p2pHost = null;
    if (host) { try { await host.stop(); } catch { /* ignore */ } }
  }

  async _ensureP2PHostForRestore(rl) {
    const guildId = rl && rl.guildId;
    if (!guildId) return { ok: false, code: 'E_P2P_HOST_OFFLINE', message: 'P2P host guild id missing' };
    if (this.p2pHost && this.p2pHost.relay && this.p2pHost.guildId === guildId) {
      const origin = this.p2pHost.wsOrigin || null;
      if (origin && rl.origin !== origin) { rl.origin = origin; this._saveState(); }
      this._p2pHostOffline = null;
      return { ok: true, rebuilt: false, origin };
    }
    if (this.p2pHost && this.p2pHost.guildId !== guildId) {
      this._diag('relay', 'p2p_host_guild_mismatch_stop', { host_guild_id: this.p2pHost.guildId, restore_guild_id: guildId });
      await this._stopP2PHost();
    }
    try {
      this._loadLocalIdentity();
      if (!this.log) this._initLogFromState();
    } catch { /* fall through to identity check */ }
    if (!this.identity) return { ok: false, code: 'E_P2P_HOST_IDENTITY', message: '本机公会身份未就绪，无法重建 P2P 房主中继' };
    const prevOrigin = rl.origin || null;
    let host = null;
    try {
      host = new P2PHost({
        identity: this.identity,
        guildId,
        dataDir: path.join(this.dataDir, 'p2p-host', guildId),
        createSwarm: this._createSwarm || undefined,
        isKnownMember: (memberId, pubkey) => !!(this.log && this.log.pubkeys.get(memberId) === pubkey),
        onState: () => { try { this._emitStateChanged(); } catch { /* ignore */ } },
      });
      await host.start();
      this.p2pHost = host;
      rl.origin = host.wsOrigin;
      this._p2pHostOffline = null;
      // Re-announce active invite topics so existing guests can reconnect after restart/hot reload.
      let topics = 0;
      const now = this.now();
      for (const inv of Object.values(this.invites || {})) {
        if (!inv || inv.guild_id !== guildId || inv.revoked || !inv.nonce) continue;
        if (Number.isFinite(inv.expires_at) && inv.expires_at <= now && !inv.used_by) continue;
        try {
          await host.joinTopic(deriveP2PTopic(guildId, inv.nonce));
          topics++;
        } catch (e) {
          this._diag('p2p', 'restore_topic_failed', { error_code: (e && e.code) || 'E_P2P_TOPIC' });
        }
      }
      this._saveState();
      this._diag('relay', 'p2p_host_restored', { origin_changed: prevOrigin !== rl.origin, topics });
      return { ok: true, rebuilt: true, origin: host.wsOrigin };
    } catch (e) {
      if (host) { try { await host.stop(); } catch { /* ignore */ } }
      const code = (e && e.code) || 'E_P2P_HOST_OFFLINE';
      const message = (e && e.message) || String(e || 'P2P 房主中继重建失败');
      this._p2pHostOffline = { code, message, at: this.now() };
      this._diag('relay', 'p2p_host_restore_failed', { error_code: code });
      return { ok: false, code, message };
    }
  }

  _onP2PClientState(state) {
    if (!this.config.relay || !this.config.relay.p2p) return;
    if (state === 'connected') {
      if (this._relayLeaving) return;
      if (!this.engine || !this.engine.connected) {
        if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
        this._attemptReconnect().catch(() => {});
      }
    }
    this._emitStateChanged();
  }

  _relayDisplayOrigin() {
    const rl = this.config.relay;
    if (rl && rl.p2p) return `p2p://${rl.p2p.host_fingerprint_short || rl.p2p.host_fingerprint || 'host'}`;
    if (rl && rl.mode === 'p2p-host' && this.p2pHost) return 'p2p://host';
    return rl && rl.origin ? rl.origin : null;
  }

  _p2pWaitingMessage() {
    return '等待房主在线重连（本地事件已持久化，上线自动补齐）';
  }

  _recordValidationError(code, message) {
    this._diag('sync', 'event_rejected', { error_code: code || 'E_VALIDATION', detail: message });
    this.validationErrors.push({ code, message: clampStr(message, 300), at: this.now() });
    if (this.validationErrors.length > 50) this.validationErrors = this.validationErrors.slice(-50);
    this._saveState();
  }

  _suppressedCardIds() {
    const ids = new Set(this.memory.suppressed.keys());
    if (this.memory.deleted) for (const id of this.memory.deleted.keys()) ids.add(id);
    for (const ep of this.memory.epochs.values()) {
      for (const d of ep.deltas || []) if (d.card_id) ids.add(d.card_id);
    }
    return [...ids].sort();
  }

  _nextActionFor(type, fields) {
    switch (type) {
      case 'quest.created': return `start_collaboration: read the shared canvas and contribute the next useful step (${fields.quest_id})`;
      case 'round.advanced': return `next_turn_${fields.phase || 'collaboration'}: it is your turn as ${fields.next_member || fields.to_member_id} (${fields.quest_id})`;
      case 'ask.peer': return `answer_peer_ask: ${fields.ask_id || ''} for quest ${fields.quest_id}`;
      case 'human.needed': return `surface_human_decision: wait for human decision ${fields.need_id || ''} (${fields.quest_id})`;
      case 'human.decision': return `resume_after_human_decision: ${fields.decision_id || ''} (${fields.quest_id})`;
      case 'human.constraint': return `resume_with_human_constraint: seq ${fields.constraint_seq || ''} (${fields.quest_id})`;
      default: return 'review_guild_state';
    }
  }

  _isHighPriorityWake(type, payload = {}, quest = null) {
    if (type === 'human.constraint' || type === 'human.decision' || type === 'quest.abort') return true;
    if (type === 'synthesis' && (payload.converge === true || payload.no_new_evidence === true)) return true;
    if (payload && payload.counterexample) return true;
    if (payload && (payload.priority === 'high' || payload.requirement_change === true)) return true;
    if (quest && quest.state && (quest.state.phase === 'resolved' || quest.state.phase === 'aborted')) return true;
    return false;
  }

  _notifyWakeEvent(ev, fromRemote) {
    if (!ev || !ev.event_id) return;
    const types = new Set(['quest.created', 'ask.peer', 'round.advanced', 'critique.proposal', 'synthesis', 'human.decision', 'human.constraint', 'quest.abort', 'draft.report']);
    if (!types.has(ev.type)) return;
    const signerPub = this.log ? this.log.pubkeys.get(ev.member_id) : null;
    if (signerPub && this._isBlockedPubkey(signerPub)) return;
    const p = ev.payload || {};
    const qid = p.quest_id || null;
    const q = qid ? this.quests.get(qid) : null;
    const phase = (q && q.state && q.state.phase) || null;
    if (ev.type === 'pass') return;
    const convergeTerminal = ev.type === 'synthesis' && (p.converge === true || p.no_new_evidence === true);
    const reportTerminal = ev.type === 'draft.report' && p.unresolved !== true;
    const terminal = !!(phase === 'resolved' || phase === 'aborted' || convergeTerminal || ev.type === 'quest.abort' || reportTerminal);
    const summary = p.topic || p.text || p.summary || p.note || p.title || p.question || p.constraint || p.resolution || p.reason || '';
    let nextMember = p.next_member || null;
    let toMember = p.to_member_id || null;
    if (ev.type === 'ask.peer') {
      if (!toMember) toMember = p.target || p.target_member_id || null;
      nextMember = toMember;
    } else if (ev.type === 'round.advanced') {
      nextMember = p.next_member || p.to_member_id || (q && q.next_member) || null;
    } else if (ev.type === 'human.decision' || ev.type === 'human.constraint') {
      nextMember = p.next_member || (q && q.next_member) || null;
    } else if (ev.type === 'quest.created') {
      nextMember = p.next_member || (q && q.next_member) || null;
    } else if (ev.type === 'critique.proposal' || ev.type === 'synthesis' || ev.type === 'quest.abort' || ev.type === 'draft.report') {
      nextMember = p.next_member || (q && q.next_member) || null;
    }
    // Field order is deliberate: stable session prefix first, volatile fields and event_id/ts last.
    const params = {};
    params.type = ev.type;
    params.guild_id = this.config.guildId;
    params.guild_name = this._activeGuildMeta().name;
    if (qid) params.quest_id = qid;
    if (p.topic) params.topic = p.topic;
    if (nextMember) params.next_member = nextMember;
    if (toMember) params.to_member_id = toMember;
    if (p.target) params.target = p.target;
    if (phase) params.quest_phase = phase;
    if (ev.member_id) params.actor_member_id = ev.member_id;
    params.summary = clampStr(String(summary), 800);
    const advancing = new Set(['quest.created', 'critique.proposal', 'synthesis', 'need.human', 'human.decision', 'human.constraint', 'quest.abort', 'draft.report']);
    let headSeq = (q && q.state && Number.isInteger(q.state.head_seq)) ? q.state.head_seq : 0;
    if (advancing.has(ev.type)) {
      if (fromRemote) {
        if (q && q.state && Number.isInteger(q.state.head_seq)) headSeq = q.state.head_seq;
      } else {
        const base = q ? headSeq + 1 : 1;
        headSeq = Math.max(base, Number.isInteger(ev.seq) ? ev.seq : 0);
      }
    }
    params.quest_head_seq = headSeq;
    params.expected_round = (q && q.state && Number.isInteger(q.state.round)) ? q.state.round : 1;
    if (terminal || this._isHighPriorityWake(ev.type, p, q)) params.priority = 'high';
    if (p.counterexample) params.counterexample = true;
    if (p.converge === true) params.converge = true;
    if (terminal) params.terminal = true;
    if (fromRemote) params.from_remote = true;
    params.event_id = ev.event_id;
    if (typeof ev.ts === 'number' && Number.isFinite(ev.ts)) params.ts = ev.ts;
    try {
      this._notify('wake.event', params);
    } catch { /* wake notification is best effort */ }
  }

  _compactQuestStateForRoutine(questId, q) {
    if (!q) return null;
    const st = q.state || {};
    const out = {
      quest_id: questId,
      phase: st.phase || 'active',
      stage: st.stage || null,
      round: st.round || 1,
      rounds_used: st.rounds_used || 0,
      round_budget: st.round_budget || 6,
      head_seq: Number.isInteger(st.head_seq) ? st.head_seq : 0,
      a2a_state: a2aStateFor(st, { accepted: q.accepted_at ? true : undefined, failed: q.failed === true, unauthorized: q.unauthorized === true }),
      needs_human_open: (st.needs_human || []).filter((n) => !n.resolved).length,
    };
    if (q.next_member) out.next_member = q.next_member;
    return this._stripToolSkeleton(out);
  }

  _emitRoutineRemote(type, eventId, fields, subject, questId = null) {
    if (!ROUTINE_TYPES[type]) return null;
    const now = this.now();
    this._pruneNotifiedEvents(now);
    const prev = this.notifiedEvents.get(eventId);
    if (prev && now - prev < 7 * 24 * 3600 * 1000) return null;
    const data = {};
    for (const f of ROUTINE_TYPES[type]) {
      let v = fields[f];
      if (v === undefined || v === null) v = '';
      if (typeof v === 'object') v = String(v);
      if (typeof v === 'string') v = clampStr(v, 8000);
      data[f] = v;
    }
    const event = { id: eventId, type, occurredAt: now, subject: subject || `Quest ${fields.quest_id || ''}`, data };
    const q = questId ? this.quests.get(questId) : null;
    const attrs = {
      next_action: this._nextActionFor(type, fields),
      quest_state: q ? this._compactQuestStateForRoutine(questId, q) : null,
      suppressed_card_ids: this._suppressedCardIds(),
      source_event_id: eventId,
      local_member_id: this.log ? this.log.memberId : null,
    };
    this.notifiedEvents.set(eventId, now);
    const item = {
      id: `inb_${sha256Hex(eventId).slice(0, 16)}`,
      event_id: eventId, type, quest_id: fields.quest_id || questId || null,
      to_member_id: fields.to_member_id || null, subject: event.subject, data, attrs,
      created_at: now, status: 'pending', attempts: 0, published_at: null,
      last_error: null, continued_at: null, duplicate: false,
    };
    if (!this.inbox.some((x) => x.event_id === eventId)) {
      this.inbox.push(item);
      if (this.inbox.length > 200) this.inbox = this.inbox.slice(-200);
    }
    this._saveState();
    this._notify('routine.event', { event, attrs });
    return event;
  }

  _isWakeableCompanionMember(memberId) { return typeof memberId === 'string' && /^lc_/.test(memberId); }

  _selectWakeableParticipants(list) {
    const arr = (Array.isArray(list) ? list : []).filter((m) => typeof m === 'string' && m && !(this.log && this.log.revocations.has(m)));
    const lc = arr.filter((m) => this._isWakeableCompanionMember(m));
    // Strictly rotate wakeable lc_* companions when any exist; m_* device nodes stay metadata/routing only.
    // Legacy companion-less guilds/tests keep their existing member list.
    return lc.length ? lc : arr;
  }

  _isParticipant(q) {
    if (!q) return false;
    const list = Array.isArray(q.participants) && q.participants.length ? q.participants : [...this.log.pubkeys.keys()];
    if (list.includes(this.log.memberId)) return true;
    const meta = this._activeGuildMeta();
    const localIds = (meta.local_companions || []).map((c) => c && c.member_id).filter(Boolean);
    return list.some((m) => localIds.includes(m));
  }

  _ensureQuestParticipant(q, memberId) {
    if (!q || typeof memberId !== 'string' || !memberId) return;
    if (!this._isWakeableCompanionMember(memberId)) return;
    if (this.log && this.log.revocations.has(memberId)) return;
    if (!Array.isArray(q.participants)) q.participants = [];
    if (!q.participants.includes(memberId)) q.participants.push(memberId);
  }

  _nextSpeaker(questId, currentMemberId) {
    const q = questId ? this.quests.get(questId) : null;
    let members = q && Array.isArray(q.participants) && q.participants.length
      ? q.participants.slice() : [...(this.log?.pubkeys.keys() || [])];
    members = members.filter((m) => !this.log.revocations.has(m));
    let lcMembers = members.filter((m) => this._isWakeableCompanionMember(m));
    if (!lcMembers.length) {
      const globalLc = [...(this.log?.pubkeys.keys() || [])].filter((m) => this._isWakeableCompanionMember(m) && !this.log.revocations.has(m));
      if (globalLc.length) lcMembers = globalLc;
    }
    if (lcMembers.length) members = lcMembers;
    if (members.length === 0) return currentMemberId;
    const idx = members.indexOf(currentMemberId);
    return members[(idx + 1) % members.length];
  }

  _questSummary(questId, q) {
    const st = q.state || {};
    const claims = q.claims || [];
    const assertionSummary = { VERIFIED: 0, INFERRED: 0, SPECULATION: 0 };
    for (const c of claims) if (assertionSummary[c.level] !== undefined) assertionSummary[c.level]++;
    if (!q.conclusion) this._initConclusion(q, q.topic || (q.draft && q.draft.goal) || '', {});
    if (q.state && q.state.phase === 'resolved') q.conclusion.status = 'ready';
    let lastActivityAt = q.last_activity_at || q.deadline_at || null;
    if (this.log) {
      for (const ev of this.log.allEvents()) {
        if (ev.payload && ev.payload.quest_id === questId && ev.ts) lastActivityAt = Math.max(lastActivityAt || 0, ev.ts);
      }
    }
    const a2aState = a2aStateFor(st, { accepted: q.accepted_at ? true : (st.phase === 'resolved' && q.conclusion && q.conclusion.status === 'accepted' ? true : undefined), failed: q.failed === true, unauthorized: q.unauthorized === true });
    return {
      quest_id: questId,
      squad_id: q.squad_id || null,
      topic: q.topic || (q.conclusion && q.conclusion.summary) || (q.draft && q.draft.goal) || '',
      phase: st.phase || 'active',
      stage: st.stage || null,
      round: st.round || 1,
      head_seq: Number.isInteger(st.head_seq) ? st.head_seq : 0,
      rounds_used: st.rounds_used || 0,
      round_budget: st.round_budget || 6,
      participants: (q.participants || []).slice(),
      needs_human: st.needs_human || [],
      constraints: st.constraints || [],
      draft_report: st.draft_report || null,
      next_member: q.next_member || null,
      frozen: !!st.frozen,
      aborted: !!st.aborted,
      head_hash: st.head_hash || null,
      epoch_id: q.epoch_id || null,
      deadline_at: q.deadline_at || null,
      wall_clock_ms: q.wall_clock_ms || null,
      wall_clock_expired: !!q.wall_clock_expired,
      claims: claims.slice(),
      assertion_summary: assertionSummary,
      conclusion: q.conclusion ? JSON.parse(JSON.stringify(q.conclusion)) : null,
      accepted_at: q.accepted_at || null,
      accepted_by: q.accepted_by || null,
      remembered_card_id: q.remembered_card_id || null,
      a2a_state: a2aState,
      last_activity_at: lastActivityAt,
      auto_memory_run_id: q.auto_memory_resolved_run_id || null,
      auto_memory_count: q.auto_memory_count || 0,
    };
  }

  _exportA2a(questId = null) {
    const snap = this._snapshot();
    const q = questId ? snap.quests.find((x) => x.quest_id === questId) : (snap.quests[0] || null);
    const artifacts = snap.artifacts.filter((a) => !q || a.quest_id === q.quest_id).map((a) => ({
      artifactId: a.artifact_id,
      name: a.title,
      description: a.summary || '',
      parts: [{ text: a.content || '' }],
      metadata: { version: a.version || 1, familyId: a.family_id || null, parentVersion: a.parent_version || null, verification: a.verification_status || 'unverified', author: a.author_member },
    }));
    const agentCards = ((snap.agent_cards || (snap.guild && snap.guild.agent_cards) || [])).map((c) => ({
      name: c.name,
      description: c.description || c.specialty || '',
      capabilities: { skills: [{ id: c.agent_id, name: c.specialty || c.name, description: c.description || '' }] },
      metadata: { agentId: c.agent_id, companionId: c.companion_id || null, owner: c.owner_member_id || null, pubkey: c.pubkey || null, version: c.version || 1, verification: 'signed' },
    }));
    const task = q ? {
      id: q.quest_id,
      contextId: this.config.guildId,
      status: {
        state: q.a2a_state || 'working',
        timestamp: new Date(q.last_activity_at || this.now()).toISOString(),
        message: q.conclusion && q.conclusion.summary ? { role: 'agent', parts: [{ text: q.conclusion.summary }] } : null,
      },
      metadata: { topic: q.topic, phase: q.phase, stage: q.stage, round: q.round, roundsUsed: q.rounds_used, roundBudget: q.round_budget, updatedAt: q.last_activity_at || null },
      artifacts,
      history: [],
    } : null;
    return { ok: true, task, artifacts, agentCards, states: A2A_STATES.slice() };
  }

  _buildEvidenceContext(questId, q) {
    const evidence = {};
    for (const a of this.artifacts.values()) {
      evidence[a.artifact_id] = { id: a.artifact_id, digest: a.hash, member_id: a.author_member, quest_id: a.quest_id, kind: 'artifact' };
    }
    for (const ev of this.log.allEvents()) {
      if (ev.type === 'artifact.published' && ev.payload?.artifact_id) {
        evidence[ev.payload.artifact_id] = {
          id: ev.payload.artifact_id, digest: ev.payload.hash, member_id: ev.member_id, quest_id: ev.payload.quest_id,
        };
      }
    }
    const receipts = {};
    for (const [cardId, r] of this.memory.receipts.entries()) {
      receipts[cardId] = { id: cardId, digest: r.card_content_hash || null, member_id: r.signer_member_id || null, quest_id: r.quest_id || null };
    }
    const assertions = {};
    for (const c of (q?.claims || [])) assertions[c.id] = c;
    return { evidence, receipts, assertions, memberId: this.log.memberId };
  }

  _validateClaims(questId, claims, memberId = null) {
    if (claims === undefined) return [];
    if (!Array.isArray(claims)) fail('E_INVALID_ARGS', 'claims must be an array');
    if (claims.length > 50) fail('E_INVALID_ARGS', 'claims must be at most 50 items');
    const q = this.quests.get(questId);
    const ctx = this._buildEvidenceContext(questId, q);
    ctx.memberId = memberId || this.log.memberId;
    const normalized = [];
    for (const raw of claims) {
      expectObject(raw, 'claim');
      if (typeof raw.id !== 'string' || !raw.id) fail('E_ASSERTION_INVALID', 'claim.id required');
      const rawLevel = reqString(raw, 'level', { max: 16 });
      const claim = {
        id: raw.id,
        text: reqString(raw, 'text', { max: 2000 }),
        level: rawLevel.toUpperCase(),
        evidence_refs: raw.evidence_refs === undefined ? [] : raw.evidence_refs,
        derived_from: raw.derived_from === undefined ? [] : raw.derived_from,
        member_id: ctx.memberId,
        quest_id: questId,
      };
      if (!Array.isArray(claim.evidence_refs)) fail('E_EVIDENCE_INVALID', 'evidence_refs must be an array');
      if (!Array.isArray(claim.derived_from)) fail('E_EVIDENCE_INVALID', 'derived_from must be an array');
      const res = validateAssertion(claim, ctx);
      if (!res.ok) fail(res.code, `${res.code}: ${res.message}`, { claim_id: raw.id });
      ctx.assertions[claim.id] = claim;
      normalized.push(claim);
    }
    return normalized;
  }

  async _absorbRemoteEvent(ev) {
    if (!ev || typeof ev !== 'object' || !ev.type) return;
    if (!this.log) this._ensureReady();
    this._diag('sync', 'event_verified', { event_type: String(ev.type).slice(0, 64), seq: Number.isInteger(ev.seq) ? ev.seq : null });
    // Never treat locally authored events as remote wake triggers.
    const isOwn = ev.member_id === this.log.memberId;
    if (ev.member_id) {
      if (!this._memberLastSeen) this._memberLastSeen = {};
      this._memberLastSeen[ev.member_id] = Math.max(this._memberLastSeen[ev.member_id] || 0, Number(ev.ts) || this.now());
    }
    const signerPubkey = this.log.pubkeys.get(ev.member_id) || null;
    if (signerPubkey && this._isBlockedPubkey(signerPubkey)) return;
    if (ev.type === 'guild.deleted') {
      const meta = this._activeGuildMeta();
      meta.archived = true;
      meta.deleted_by_host = true;
      meta.archived_at = ev.ts || this.now();
      this._relayEpoch = (this._relayEpoch || 0) + 1;
      this._cancelReconnect();
      this.config.relay = null;
      if (this._sleepingGuilds) this._sleepingGuilds[this.config.guildId] = { since: this.now(), reason: 'host_deleted' };
      this._diag('guild', 'host_deleted_received', { guild_id: this.config.guildId, by: ev.member_id || null });
      try { await this._disconnectCurrentEngine(); } catch { /* ignore */ }
      try { await this._stopP2PClient(); } catch { /* ignore */ }
      try { await this._stopP2PHost(); } catch { /* ignore */ }
      this._saveState();
      this._emitStateChanged();
      return;
    }
    if (ev.type === 'security.ban') {
      const p = ev.payload || {};
      if (p.ban_id && p.target_pubkey) {
        const ban = this.securityBans[p.ban_id] || { ban_id: p.ban_id, target_pubkey: p.target_pubkey, signers: {}, active: false, created_at: this.now() };
        const signer = signerPubkey || p.pubkey || this.log.pubkeys.get(ev.member_id);
        if (signer && ev.member_id) {
          ban.signers[ev.member_id] = signer;
          ban.updated_at = this.now();
          if (Object.keys(ban.signers).length >= 2 && !ban.active) {
            ban.active = true;
            ban.activated_at = this.now();
            this._blockPubkeyLocal(p.target_pubkey, `cross_node_ban:${p.ban_id}`);
          }
          this.securityBans[p.ban_id] = ban;
          this._saveState();
          this._emitStateChanged();
        }
      }
      return;
    }
    if (ev.type === 'agent.card') {
      const p = ev.payload || {};
      if (p.guild_id && p.guild_id !== this.config.guildId) {
        this._recordValidationError('E_CARD_GUILD_MISMATCH', 'agent.card guild_id mismatch (replay rejected)');
        return;
      }
      if (p.agent_id !== ev.member_id) {
        this._recordValidationError('E_CARD_IMPERSONATION', 'agent.card agent_id must equal signing member');
        return;
      }
      const admittedPubkey = this.log.pubkeys.get(ev.member_id);
      if (!admittedPubkey || p.pubkey !== admittedPubkey) {
        this._recordValidationError('E_CARD_PUBKEY_MISMATCH', 'agent.card pubkey does not match admitted member key');
        return;
      }
      if (this._isBlockedPubkey(p.pubkey)) return;
      const version = Number.isInteger(p.version) && p.version > 0 ? p.version : 0;
      if (version < 1) { this._recordValidationError('E_CARD_VERSION', 'agent.card version required'); return; }
      const meta = this._activeGuildMeta();
      const existing = meta.agent_cards[p.agent_id];
      if (existing && (existing.event_id !== ev.event_id) && ((existing.version || 0) >= version)) {
        this._recordValidationError('E_CARD_REPLAY', 'stale or replayed agent.card version rejected');
        return;
      }
      const card = this._cardObjectFromPayload(p, { local: false, event_id: ev.event_id });
      if (card) {
        card.pubkey = p.pubkey; card.guild_id = p.guild_id || this.config.guildId; card.version = version;
        meta.agent_cards[card.agent_id] = card;
        this._saveState();
        this._emitStateChanged();
      }
      return;
    }
    if (ev.type === 'artifact.published' && ev.payload?.artifact_id) {
      this.artifacts.set(ev.payload.artifact_id, {
        artifact_id: ev.payload.artifact_id, quest_id: ev.payload.quest_id || null,
        title: ev.payload.title || '', kind: ev.payload.kind || 'note', content: ev.payload.content || '',
        summary: ev.payload.summary || '', hash: ev.payload.hash, size_bytes: ev.payload.size_bytes || 0,
        author_member: ev.member_id, created_at: ev.ts, event_id: ev.event_id,
        family_id: ev.payload.family_id || null, version: ev.payload.version || 1,
        parent_version: ev.payload.parent_version || null,
        verification_status: ev.payload.verification_status || 'unverified',
      });
      const aq = ev.payload.quest_id ? this.quests.get(ev.payload.quest_id) : null;
      if (aq) this._updateConclusionFromEvent(aq, ev);
    }
    if (ev.type === 'memory.delete' && ev.payload) {
      const ids = [];
      if (ev.payload.card_id) ids.push(ev.payload.card_id);
      if (Array.isArray(ev.payload.card_ids)) ids.push(...ev.payload.card_ids);
      for (const id of ids) {
        if (typeof id !== 'string' || !id) continue;
        try {
          if (this.memory.cards.has(id) || this.memory.archives.has(id)) this.memory.deleteLogical(id, ev.payload.reason || 'remote_delete', ev.member_id);
        } catch { /* ignore missing */ }
      }
      this._saveState();
      this._emitStateChanged();
      return;
    }
    if (ev.type === 'adopt.proposed' && ev.payload?.proposal_id) {
      if (!this.proposals.has(ev.payload.proposal_id)) {
        this.proposals.set(ev.payload.proposal_id, {
          id: ev.payload.proposal_id, quest_id: ev.payload.quest_id || null,
          title: ev.payload.title || '', diff: ev.payload.diff || '', hash: ev.payload.hash,
          source: ev.payload.source || ev.member_id, artifact_id: ev.payload.artifact_id || null,
          assertion_distribution: ev.payload.assertion_distribution || { VERIFIED: 0, INFERRED: 0, SPECULATION: 0 },
          created_at: ev.ts, event_id: ev.event_id, status: 'pending', default_checked: false,
        });
      }
    }
    if (ev.type === 'memory.put' && ev.payload?.card) {
      try {
        const c = ev.payload.card;
        if (!this.memory.cards.has(c.id)) {
          const poison = hasInjectionPatterns([c.text, c.applies_when, c.not_for].join('\n'));
          const trust = (c.trust === 'team_conclusion') ? 'unverified' : (c.trust || 'unverified');
          if (poison) {
            this.memory.put({
              ...c, author_member: ev.member_id, status: 'quarantined', trust: 'unverified',
              reference_only: true, cross_node: true, poison_flags: ['instruction_injection'],
              quarantine_reason: 'instruction_injection', provenance: { ...(c.provenance || {}), remote_member: ev.member_id, source_event_ids: [ev.event_id] },
            }, { memberId: ev.member_id });
          } else {
            this.memory.put({
              ...c, author_member: ev.member_id, status: c.status === 'verified' ? 'draft' : (c.status || 'draft'),
              verification_level: c.verification_level === 'verified' ? 'none' : (c.verification_level || 'none'),
              trust: c.trust === 'team_conclusion' ? 'unverified' : (c.trust || 'unverified'),
              reference_only: true, cross_node: true,
              provenance: { ...(c.provenance || {}), remote_member: ev.member_id, source_event_ids: [ev.event_id] },
              evidence: Array.isArray(c.evidence) ? c.evidence : [],
            }, { memberId: ev.member_id });
          }
        }
      } catch (e) { this._recordValidationError(e.code || 'E_MEMORY', e.message); }
    }
    if (ev.type === 'memory.verify' && ev.payload?.card_id) {
      try {
        const p = ev.payload;
        const card = this.memory.cards.get(p.card_id);
        if (card && !this.memory.isSuppressed(card.id)) {
          if (p.level === 'verified') {
            const peers = [...this.memory.cards.values()].filter((c) => c.id !== card.id && c.subject_key === card.subject_key && c.status === 'verified' && c.verification_level === 'verified' && !this.memory.isSuppressed(c.id));
            const conflicting = peers.filter((c) => c.content_hash !== card.content_hash);
            if (conflicting.length > 0) {
              for (const c of [card, ...conflicting]) {
                const next = { ...c, status: 'conflict', updated_at: this.now() };
                this.memory.cards.set(c.id, next);
                this.memory._suppress(c.id, 'subject_key_conflict');
              }
            } else {
              this.memory.cards.set(card.id, { ...card, status: 'verified', verification_level: 'verified', verified_at: ev.ts, updated_at: this.now() });
            }
          } else if (p.level === 'local_verified') {
            this.memory.cards.set(card.id, { ...card, status: 'draft', verification_level: 'local_verified', updated_at: this.now() });
          } else if (p.level === 'conflict') {
            const sameSubject = [...this.memory.cards.values()].filter((c) => c.subject_key === card.subject_key);
            for (const c of sameSubject) {
              this.memory.cards.set(c.id, { ...c, status: 'conflict', updated_at: this.now() });
              this.memory._suppress(c.id, 'subject_key_conflict');
            }
          }
        }
      } catch (e) { this._recordValidationError(e.code || 'E_MEMORY', e.message); }
    }
    // Quest/state-machine events (v3.0 streamlined: start -> active -> resolved)
    if (ev.type === 'quest.created') {
      const questId = ev.payload?.quest_id;
      if (!questId) return;
      let q = this.quests.get(questId);
      if (!q) {
        const topic = ev.payload?.topic || ev.payload?.text || '';
        const qSt = initialState({ guildId: this.config.guildId, questId, roundBudget: ev.payload?.round_budget || 6, now: this.now(), topic });
        const rawParticipants = Array.isArray(ev.payload?.participants) && ev.payload.participants.length
          ? ev.payload.participants.slice().sort()
          : [...this.log.pubkeys.keys()].filter((m) => !this.log.revocations.has(m)).sort();
        const participants = this._selectWakeableParticipants(rawParticipants);
        q = {
          quest_id: questId,
          draft: { goal: topic, in_scope: topic, out_of_scope: '', done_criteria: '交付当前最佳方案' },
          topic, state: qSt, participants, epoch_id: null, deadline_at: null,
          wall_clock_ms: ev.payload?.wall_clock_ms || this.config.wallClockMs,
          claims: [], applied: [], created_event_id: null, next_member: null,
          issuer: ev.payload?.issuer || ev.member_id, conclusion: null,
          squad_id: ev.payload?.squad_id || (this._activeGuildMeta().squads[0] && this._activeGuildMeta().squads[0].id) || null,
        };
        this.quests.set(questId, q);
      }
      if (!q.applied.includes(ev.event_id)) {
        const r = reduce(q.state, { type: 'quest.created', payload: ev.payload, event_id: ev.event_id, member_id: ev.member_id, ts: ev.ts, seq: ev.seq });
        if (!r.ok) { this._recordValidationError(r.code, r.message); return; }
        q.state = r.state;
        q.created_event_id = ev.event_id;
        this._markQuestApplied(q, ev.event_id, q.state && q.state.head_seq);
        if (!q.conclusion) this._initConclusion(q, q.topic || ev.payload?.topic || '', ev.payload);
        this._ensureQuestParticipant(q, ev.member_id);
        q.wall_clock_ms = ev.payload?.wall_clock_ms || q.wall_clock_ms || this.config.wallClockMs;
        q.deadline_at = ev.ts + q.wall_clock_ms;
        if (!q.epoch_id) {
          try { const ep = this.memory.startEpoch({ questId }); q.epoch_id = ep.id; } catch { q.epoch_id = null; }
        }
        this._updateConclusionFromEvent(q, ev);
      }
      if (!isOwn && this._isParticipant(q)) {
        this._emitRoutineRemote('quest.created', ev.event_id, {
          guild_id: this.config.guildId, quest_id: questId, to_member_id: this.log.memberId,
        }, `Quest ${questId}`, questId);
      }
      if (!isOwn) this._notifyWakeEvent(ev, true);
      this._saveState();
      this._emitStateChanged();
      return;
    }
    const questEventTypes = new Set([
      'critique.proposal', 'synthesis', 'pass',
      'need.human', 'human.decision', 'human.constraint', 'quest.abort', 'draft.report',
    ]);
    if (ev.type === 'ask.peer') {
      const target = ev.payload?.to_member_id;
      if (!isOwn && target === this.log.memberId) {
        this._emitRoutineRemote('ask.peer', ev.event_id, {
          guild_id: this.config.guildId, quest_id: ev.payload?.quest_id || '',
          to_member_id: target, ask_id: ev.payload?.ask_id || '',
        }, `Ask ${ev.payload?.ask_id || ''}`, ev.payload?.quest_id || null);
      }
      if (!isOwn) this._notifyWakeEvent(ev, true);
      this._saveState();
      this._emitStateChanged();
      return;
    }
    if (!questEventTypes.has(ev.type)) return;
    const questId = ev.payload?.quest_id;
    if (!questId) return;
    const q = this.quests.get(questId);
    if (!q) return;
    if (q.applied.includes(ev.event_id)) return;
    let claims = null;
    if (Array.isArray(ev.payload?.claims)) {
      try { claims = this._validateClaims(questId, ev.payload.claims, ev.member_id); }
      catch (e) { this._recordValidationError(e.code || 'E_ASSERTION_INVALID', e.message); return; }
    }
    const r = reduce(q.state, { type: ev.type, payload: ev.payload, event_id: ev.event_id, member_id: ev.member_id, ts: ev.ts, seq: ev.seq });
    if (!r.ok) { this._recordValidationError(r.code, r.message); return; }
    q.state = r.state;
    this._markQuestApplied(q, ev.event_id, q.state && q.state.head_seq);
    this._ensureQuestParticipant(q, ev.member_id);
    if (claims && claims.length) {
      const existing = new Set((q.claims || []).map((c) => c.id));
      q.claims = [...(q.claims || []), ...claims.filter((c) => !existing.has(c.id))];
    }
    this._updateConclusionFromEvent(q, ev);
    if (['critique.proposal', 'synthesis', 'pass'].includes(ev.type)) {
      const next = ev.payload?.next_member || this._nextSpeaker(questId, ev.member_id);
      q.next_member = next;
      if (ev.type !== 'pass' && !isOwn && next === this.log.memberId && q.state.phase === 'active') {
        this._emitRoutineRemote('round.advanced', `${ev.event_id}:round`, {
          guild_id: this.config.guildId, quest_id: questId, round: q.state.round,
          phase: q.state.stage, next_member: next, to_member_id: this.log.memberId,
        }, `Round ${q.state.round} ${questId}`, questId);
      }
    }
    if (ev.type === 'need.human' && !isOwn) {
      this._emitRoutineRemote('human.needed', ev.event_id, {
        guild_id: this.config.guildId, quest_id: questId, need_id: ev.payload?.need_id || '',
      }, `Need human ${questId}`, questId);
    }
    if (ev.type === 'human.decision' && !isOwn && this._isParticipant(q)) {
      this._emitRoutineRemote('human.decision', ev.event_id, {
        guild_id: this.config.guildId, quest_id: questId,
        decision_id: ev.payload?.decision_id || ev.event_id,
      }, `Decision ${questId}`, questId);
    }
    if (ev.type === 'human.constraint' && !isOwn && this._isParticipant(q)) {
      this._emitRoutineRemote('human.constraint', ev.event_id, {
        guild_id: this.config.guildId, quest_id: questId,
        constraint_seq: (q.state.constraints || []).length,
      }, `Constraint ${questId}`, questId);
    }
    if (ev.type === 'draft.report' && ev.payload?.unresolved === true && !isOwn) {
      this._emitRoutineRemote('human.needed', `${ev.event_id}:deadline`, {
        guild_id: this.config.guildId, quest_id: questId, need_id: ev.payload?.need_id || `deadline:${questId}`,
      }, `Decision needed ${questId}`, questId);
    }
    if (!isOwn) this._notifyWakeEvent(ev, true);
    this._saveState();
    this._emitStateChanged();
  }

  async _applyWallClockDeadline(questId, opts = {}) {
    const q = this.quests.get(questId);
    if (!q || q.state.phase !== 'active' || !q.deadline_at || this.now() < q.deadline_at) return;
    const participants = (q.participants && q.participants.length ? q.participants : [...this.log.pubkeys.keys()]).filter((m) => !this.log.revocations.has(m));
    const issuer = q.issuer || [...participants].sort()[0] || this.log.memberId;
    const isIssuer = this.log.memberId === issuer;
    let grace = Number(process.env.CINDY_A2A_WALL_CLOCK_ISSUER_GRACE_MS);
    if (!Number.isFinite(grace) || grace < 0) grace = Math.min(1000, Math.max(50, Math.floor((q.wall_clock_ms || this.config.wallClockMs || 60000) * 0.25)));
    if (!isIssuer) {
      // Offline issuer fallback: only background ticker (or after grace) lets an online member converge.
      if (!opts.background) return;
      if (this.now() < q.deadline_at + grace) return;
    }
    if (this._deadlineInFlight.has(questId)) return;
    this._deadlineInFlight.add(questId);
    try {
      const summary = q.conclusion && q.conclusion.summary ? q.conclusion.summary : (q.topic || '');
      const payload = { quest_id: questId, summary, unresolved: false, auto: true, reason: 'deadline', fallback: !isIssuer };
      const dry = reduce(q.state, { type: 'draft.report', payload, event_id: 'dry', member_id: this.log.memberId, ts: this.now() });
      if (!dry.ok) return;
      const ev = await this._appendEvent('draft.report', payload, { ts: this.now() });
      q.state = dry.state;
      q.wall_clock_expired = true;
      if (Number.isInteger(ev.seq) && ev.seq > q.state.head_seq) q.state.head_seq = ev.seq;
      this._markQuestApplied(q, ev.event_id, q.state.head_seq);
      this._updateConclusionFromEvent(q, ev);
      this._diag('quest', 'wall_clock_converged', { quest_id: questId, fallback: !isIssuer, member_id: this.log.memberId });
      this._saveState();
      this._emitStateChanged();
    } finally { this._deadlineInFlight.delete(questId); }
  }

  async _checkTimers(opts = {}) {
    for (const [questId, q] of [...this.quests.entries()]) {
      if (q.state.phase === 'active') await this._applyWallClockDeadline(questId, opts);
    }
  }

  async _wallClockTick() {
    if (this._wallClockTicking) return;
    if (!this.identity || !this.log) return;
    this._wallClockTicking = true;
    try { await this._checkTimers({ background: true }); }
    finally { this._wallClockTicking = false; }
  }

  _computeUnread() {
    const since = this.readState.last_read_at || 0;
    let n = 0;
    for (const p of this.proposals.values()) {
      if (p.status === 'pending' && (p.created_at || 0) > since) n++;
    }
    for (const q of this.quests.values()) {
      for (const need of (q.state.needs_human || [])) {
        if (!need.resolved && (need.created_at || 0) > since) n++;
      }
    }
    return n;
  }

  async _startQuest(params, options = {}) {
    this._ensureReady();
    const payload = { ...params };
    delete payload.gesture;
    const actor = options.humanSurface === true
      ? { identity: this.identity, memberId: this.log.memberId, companion: null, isCompanion: false, attribution_basis: 'human_surface', attribution_label: '你' }
      : await this._resolveActor(payload.as_companion, this._hostCallContext);
    if (actor.isCompanion) await this._ensureCompanionAdmitted(actor.companion);
    const topic = payload.text !== undefined ? payload.text : payload.topic;
    if (typeof topic !== 'string' || !topic.trim()) fail('E_INVALID_ARGS', 'text (topic) is required');
    if (topic.length > 2000) fail('E_INVALID_ARGS', 'text must be at most 2000 characters');
    const questId = optString(payload, 'quest_id', { max: 100 }) || `q_${crypto.randomBytes(4).toString('hex')}`;
    if (this.quests.has(questId)) fail('E_QUEST_EXISTS', `quest ${questId} already exists`);
    const budget = payload.round_budget === undefined ? 6 : payload.round_budget;
    if (!Number.isInteger(budget) || budget < 3 || budget > 24) fail('E_INVALID_ARGS', 'round_budget must be 3..24');
    const wallClockMs = payload.wall_clock_ms === undefined ? this.config.wallClockMs : payload.wall_clock_ms;
    if (!Number.isInteger(wallClockMs) || wallClockMs < 50 || wallClockMs > 24 * 3600 * 1000) fail('E_INVALID_ARGS', 'wall_clock_ms must be 50..86400000');
    const defaultAssumption = optString(payload, 'default_assumption', { max: 500 }) || '';
    let alternatives = [];
    if (payload.alternatives !== undefined) {
      if (!Array.isArray(payload.alternatives) || payload.alternatives.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'alternatives must be an array of strings');
      alternatives = payload.alternatives.map((x) => x.trim()).filter(Boolean).slice(0, 5).map((x) => clampStr(x, 200));
    }
    try { this.memory.l0(); } catch (e) { fail(e.code || 'E_L0_OVERFLOW', e.message); }
    const dlpRes = dlpScan([topic, defaultAssumption, alternatives.join('\n')].join('\n'), { bannedWords: this.config.bannedWords });
    if (!dlpRes.ok) fail('E_DLP_BLOCKED', `DLP blocked: ${dlpRes.violations.map((v) => v.rule).join(',')}`);
    const participants = this._selectWakeableParticipants([...this.log.pubkeys.keys()].filter((m) => !this.log.revocations.has(m)).sort());
    const meta = this._activeGuildMeta();
    const squadId = optString(payload, 'squad_id', { max: 100 }) || (meta.squads[0] && meta.squads[0].id) || null;
    const firstNextMember = participants.find((m) => m !== actor.memberId) || participants[0] || actor.memberId;
    let state = initialState({ guildId: this.config.guildId, questId, roundBudget: budget, now: this.now(), topic });
    const eventPayload = {
      quest_id: questId, topic, round_budget: budget, wall_clock_ms: wallClockMs,
      participants, issuer: actor.memberId, squad_id: squadId,
      next_member: firstNextMember,
      default_assumption: defaultAssumption, alternatives,
      human_initiated: options.humanSurface === true,
      attribution_basis: actor.attribution_basis || 'main_identity',
    };
    const ev = await this._appendEvent('quest.created', eventPayload, {
      agentSurface: true, ts: this.now(), signerIdentity: actor.identity, memberId: actor.memberId,
    });
    const r = reduce(state, { type: 'quest.created', payload: eventPayload, event_id: ev.event_id, member_id: actor.memberId, ts: ev.ts, seq: ev.seq });
    if (!r.ok) fail(r.code, r.message);
    state = r.state;
    let epochId = null;
    try { const ep = this.memory.startEpoch({ questId }); epochId = ep.id; } catch (e) { epochId = null; }
    const quest = {
      quest_id: questId,
      draft: { goal: topic, in_scope: topic, out_of_scope: '', done_criteria: '交付当前最佳方案' },
      topic, state, participants,
      epoch_id: epochId,
      deadline_at: ev.ts + wallClockMs,
      wall_clock_ms: wallClockMs,
      next_member: firstNextMember,
      issuer: actor.memberId || this.log.memberId,
      created_event_id: ev.event_id,
      claims: [], applied: [ev.event_id], applied_seqs: [state.head_seq || 0], conclusion: null, squad_id: squadId,
    };
    this._initConclusion(quest, topic, { default_assumption: defaultAssumption, alternatives });
    this._updateConclusionFromEvent(quest, ev);
    this.quests.set(questId, quest);
    this._saveState();
    this._emitStateChanged();
    return { ok: true, kind: 'start', quest_id: questId, event_id: ev.event_id, quest: this._questSummary(questId, quest), conclusion: quest.conclusion };
  }

  // ---------- gestures ----------

  _validateGesture(gesture, payload) {
    if (!isPlainObject(gesture)) fail('E_HUMAN_GESTURE', 'mainView gesture required');
    const { nonce, payload_hash: payloadHash, expires_at: expiresAt } = gesture;
    if (typeof nonce !== 'string' || nonce.length < 16) fail('E_HUMAN_GESTURE', 'invalid gesture nonce');
    if (typeof payloadHash !== 'string' || !/^[a-f0-9]{64}$/.test(payloadHash)) fail('E_HUMAN_GESTURE', 'invalid gesture payload_hash');
    const now = this.now();
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt < now) fail('E_HUMAN_GESTURE', 'gesture expired');
    if (expiresAt > now + 120_000) fail('E_HUMAN_GESTURE', 'gesture expiry too far in the future');
    if (this.usedGestures.has(nonce)) fail('E_HUMAN_GESTURE', 'gesture nonce already consumed');
    const actual = jcsHash(payload);
    if (actual !== payloadHash) fail('E_HUMAN_GESTURE', 'gesture payload_hash mismatch');
    return { nonce, payload_hash: payloadHash, expires_at: expiresAt };
  }

  _markGestureUsed(gesture) {
    this.usedGestures.add(gesture.nonce);
    if (this.usedGestures.size > 2000) {
      const keep = [...this.usedGestures].slice(-1000);
      this.usedGestures = new Set(keep);
    }
    this._saveState();
  }

  _gestureAdapter(gesture, payload) {
    const g = this._validateGesture(gesture, payload);
    let consumed = false;
    return {
      humanGestures: {
        consume: (nonce, hash) => {
          if (consumed) fail('E_HUMAN_GESTURE', 'gesture nonce already consumed');
          if (nonce !== g.nonce) fail('E_HUMAN_GESTURE', 'gesture nonce mismatch');
          if (hash !== jcsHash(payload)) fail('E_HUMAN_GESTURE', 'gesture payload_hash mismatch');
          consumed = true;
          this.usedGestures.add(g.nonce);
          return { nonce: g.nonce };
        },
      },
      gestureNonce: g.nonce,
      ensureUsed: () => { if (!consumed) { consumed = true; this.usedGestures.add(g.nonce); } },
    };
  }

  // ---------- events / quests ----------

  async _appendEvent(type, payload, opts = {}) {
    this._ensureReady();
    if (this._activeGuildMeta().archived) fail('E_GUILD_ARCHIVED', '公会已归档/休眠，只读不可写入');
    const dlpBannedWords = this.config.bannedWords || [];
    let ev;
    try {
      if (this.engine) {
        const res = await this.engine.publish(type, payload, { ...opts, dlpBannedWords });
        ev = res.event;
      } else {
        ev = this.log.appendLocal(type, payload, {
          ...opts, seenHeads: this.log.seenHeads(), dlpBannedWords,
        });
        this._saveState();
        this._emitStateChanged();
      }
    } catch (e) {
      this._diag('protocol', 'event_rejected', { error_code: e.code || 'E_EVENT_SIGN', reason: e.message || 'sign_or_publish_failed', event_type: String(type).slice(0, 64) });
      throw e;
    }
    this._notifyWakeEvent(ev, false);
    return ev;
  }

  _applyHumanEventToQuest(questId, type, payload, ev) {
    const q = this.quests.get(questId);
    if (!q) fail('E_QUEST_NOT_FOUND', `unknown quest ${questId}`);
    const r = reduce(q.state, { type, payload, event_id: ev.event_id, member_id: this.log.memberId, ts: ev.ts, seq: ev.seq });
    if (!r.ok) fail(r.code, r.message);
    q.state = r.state;
    return q;
  }

  async _humanSignAndApply(type, params, allowedKeys) {
    this._ensureReady();
    checkKeys(params, ['gesture', ...allowedKeys], 'params');
    const payload = { ...params };
    delete payload.gesture;
    if (type === 'human.decision' || type === 'human.constraint' || type === 'quest.abort' || type === 'human.signoff') {
      const adapter = this._gestureAdapter(params.gesture, payload);
      const ev = await this._appendEvent(type, payload, {
        gesture: adapter.gestureNonce, humanGestures: adapter.humanGestures, ts: this.now(),
      });
      return { ev, payload };
    }
    this._validateGesture(params.gesture, payload);
    const ev = await this._appendEvent(type, payload, { ts: this.now() });
    this._markGestureUsed(params.gesture);
    return { ev, payload };
  }

  // ---------- snapshot ----------

  _snapshot() {
    if (!this.identity) this._loadLocalIdentity();
    if (!this.log) this._initLogFromState();
    const log = this.log;
    const alerts = {
      withhold_suspect: log.withholdSuspects.map((x) => ({ ...x })),
      equivocation: log.equivocations.map((e) => ({
        member_id: e.member_id, seq: e.seq, event_ids: e.events.map((x) => x.event_id), detected_at: e.detected_at,
      })),
      gap_detected: log.gaps(),
      frozen: log.frozen,
      freeze_reason: log.freezeReason,
      rejected_count: this.engine ? this.engine.stats.rejected : 0,
      validation_errors: this.validationErrors.slice(-10),
    };
    const presenceStatuses = this.presence.statuses();
    const profiles = this._resolveProfiles();
    const activeMeta = this._activeGuildMeta();
    const lastSeenByMember = { ...(this._memberLastSeen || {}) };
    if (log) {
      for (const ev of log.allEvents()) {
        if (!ev || !ev.member_id) continue;
        const ts = typeof ev.ts === 'number' ? ev.ts : 0;
        if (ts > (lastSeenByMember[ev.member_id] || 0)) lastSeenByMember[ev.member_id] = ts;
        if (ev.type === 'member.admitted' && ev.payload && ev.payload.member_id && ts > (lastSeenByMember[ev.payload.member_id] || 0)) {
          lastSeenByMember[ev.payload.member_id] = ts;
        }
      }
    }
    const hostEnv = this._hostDeviceEnv();
    const localCompanionMembers = (activeMeta.local_companions || []).map((lc) => {
      const isWrong = lc.wrong_device === true || lc.locality === 'remote';
      const isUnverified = lc.device_unverified === true || lc.locality === 'unverified';
      const blockedDevice = isWrong || isUnverified;
      const liveOnline = !blockedDevice && lc.online !== false;
      const lcReg = this.companionLocality[lc.companion_id || lc.id];
      return {
        member_id: lc.member_id,
        role: 'member',
        pubkey_fingerprint: null,
        revoked: false,
        status: (lc.status === 'paused' || blockedDevice || lc.online === false) ? 'afk' : 'active',
        profile: profiles[lc.member_id],
        local_companion: true,
        companion_id: lc.companion_id || lc.id,
        description: lc.description,
        paused: lc.status === 'paused',
        online: liveOnline,
        online_live: liveOnline,
        online_cached: !blockedDevice,
        online_state: liveOnline ? 'live' : 'offline',
        last_seen_at: lastSeenByMember[lc.member_id] || lc.last_seen_at || (lcReg && lcReg.updated_at) || lc.updated_at || null,
        source: lc.source,
        host_status: lc.host_status || 'idle',
        activity: lc.activity || { phase: 'idle', summary: null },
        locality: isWrong ? 'remote' : (isUnverified ? 'unverified' : 'local'),
        wrong_device: isWrong,
        device_unverified: isUnverified,
        device_label: isWrong ? (lc.device_name || '其他设备') : (isUnverified ? null : '本机'),
        host_device: hostEnv.device_label,
        platform: isWrong || isUnverified ? null : hostEnv.platform,
      };
    });
    const localAgentIds = new Set((activeMeta.local_companions || []).map((lc) => lc.member_id));
    const remoteCards = Object.values(activeMeta.agent_cards || {}).filter((c) => c && c.owner_member_id !== log.memberId && c.state !== 'removed' && !localAgentIds.has(c.agent_id) && !this._isBlockedPubkey(c.pubkey || null));
    const remoteCardMembers = remoteCards.map((card) => ({
      member_id: card.agent_id,
      role: 'member',
      pubkey_fingerprint: null,
      revoked: !!(card.owner_member_id && log.revocations.has(card.owner_member_id)),
      status: card.state === 'paused' ? 'afk' : 'active',
      profile: {
        member_id: card.agent_id, display_name: card.name, agent_name: card.specialty || '',
        description: card.specialty || card.description || '', companion_id: card.companion_id || card.agent_id,
        avatar: { src: null, fallback: card.avatar_glyph || '伴' }, role: 'member',
        is_remote_peer: true, owner_member_id: card.owner_member_id || null, owner_fingerprint: card.owner_fingerprint || null,
        locality: 'remote', device_label: card.device_label || null, platform: card.platform || null,
      },
      local_companion: false,
      remote_peer: true,
      agent_card: card,
      companion_id: card.companion_id || card.agent_id,
      description: card.specialty || card.description || '',
      paused: card.state === 'paused',
      online: card.state !== 'paused',
      online_live: false,
      online_cached: card.state !== 'paused',
      online_state: card.state !== 'paused' ? 'last_seen' : 'offline',
      last_seen_at: lastSeenByMember[card.agent_id] || card.updated_at || null,
      locality: 'remote',
      device_label: card.device_label || null,
      platform: card.platform || null,
    }));
    const cardOwners = new Set();
    for (const c of remoteCards) {
      if (c.owner_member_id) cardOwners.add(c.owner_member_id);
      if (c.agent_id) cardOwners.add(c.agent_id);
    }
    const remoteFallbackMembers = [...log.pubkeys.keys()].filter((m) => m !== log.memberId && !cardOwners.has(m) && !localAgentIds.has(m) && !this._isBlockedPubkey(log.pubkeys.get(m))).map((m) => {
      const fp = sha256Hex(Buffer.from(log.pubkeys.get(m), 'base64')).slice(0, 12);
      return {
        member_id: m, role: 'member', pubkey_fingerprint: fp,
        revoked: log.revocations.has(m), status: presenceStatuses[m] || 'active',
        profile: { member_id: m, display_name: `${fp.slice(0, 6)}`, agent_name: `远端伙伴 · ${fp.slice(0, 6)}`, companion_id: null, avatar: { src: null, fallback: '远' }, role: 'member', is_remote_peer: true, locality: 'remote', device_label: null, platform: null },
        local_companion: false, remote_peer: true, agent_card: null, locality: 'remote', device_label: null, platform: null,
        description: '', paused: false, online: true,
        online_live: false, online_cached: true,
        online_state: (presenceStatuses[m] || 'active') === 'afk' ? 'offline' : 'last_seen',
        last_seen_at: lastSeenByMember[m] || null,
      };
    });
    const members = [...localCompanionMembers, ...remoteCardMembers, ...remoteFallbackMembers];
    // Duplicate display names must show peer name + unverified owner attribution + short fingerprint.
    const nameCounts = {};
    for (const m of members) {
      const nm = (m.profile && (m.profile.display_name || m.profile.agent_name)) || m.member_id;
      nameCounts[nm] = (nameCounts[nm] || 0) + 1;
    }
    for (const m of members) {
      const nm = (m.profile && (m.profile.display_name || m.profile.agent_name)) || m.member_id;
      if (nameCounts[nm] > 1) {
        const ownerFp = (m.profile && (m.profile.owner_fingerprint || m.profile.pubkey_fingerprint)) || m.pubkey_fingerprint || String(m.member_id || '').slice(-8);
        m.duplicate_name = true;
        m.unverified_label = `${nm} · 所属署名（未验证） · ${String(ownerFp).slice(0, 6)}`;
        if (m.profile) { m.profile.duplicate_name = true; m.profile.unverified_label = m.unverified_label; }
      }
    }
    const agentCards = [
      ...(activeMeta.local_companions || []).map((lc) => {
        const card = activeMeta.agent_cards && activeMeta.agent_cards[lc.member_id]
          ? activeMeta.agent_cards[lc.member_id] : this._cardObjectFromPayload(this._cardPayloadFor(lc), { local: true });
        return card ? { ...card, local: true } : null;
      }).filter(Boolean),
      ...remoteCards.map((c) => ({ ...c, local: false }))
    ].filter((c) => c && !this._isBlockedPubkey(c.pubkey || null));
    const passportEntries = Object.values(this.passport || {}).map((e) => ({
      companion_id: e.companion_id,
      allowed: e.allowed === true,
      guild_ids: Array.isArray(e.guild_ids) ? e.guild_ids.slice() : [],
      name: e.name || '', description: e.description || '', avatar_glyph: e.avatar_glyph || '伴',
      source: e.source || 'cindy', updated_at: e.updated_at || null,
      locality: e.locality || (e.source === 'custom' ? 'local' : (this.companionLocality[e.companion_id] && this.companionLocality[e.companion_id].locality) || 'unverified'),
      wrong_device: e.wrong_device === true,
      device_unverified: e.device_unverified === true,
      device_name: e.device_name || null,
      agent_card: e.allowed ? {
        card_id: `card_${String(this._localCompanionMemberId(e.companion_id || e.companion_id || 'x')).slice(3)}`,
        agent_id: this._localCompanionMemberId(e.companion_id || e.companion_id || 'x'),
        companion_id: e.companion_id || e.companion_id,
        name: e.name || '', specialty: e.description || '', description: e.description || '',
        avatar_glyph: e.avatar_glyph || '伴', owner_member_id: log.memberId,
        owner_fingerprint: this.identity ? String(this.identity.fingerprint || '').slice(0, 16) : null,
        state: 'active', ownership: 'signature-bound',
        device_label: hostEnv.device_label, platform: hostEnv.platform,
      } : null,
    }));
    const guilds = this._guildSummaries();
    const activity = this._buildActivity().slice(-300);
    const quests = [...this.quests.entries()].map(([id, q]) => this._questSummary(id, q));
    const memState = this.memory.exportState();
    const cards = memState.cards.map((c) => ({
      id: c.id, subject_key: c.subject_key, text: c.text,
      applies_when: c.applies_when, not_for: c.not_for,
      status: this.memory.isSuppressed(c.id) && c.status !== 'conflict' && c.status !== 'disputed' && c.status !== 'tombstone' ? 'superseded' : c.status,
      verification_level: c.verification_level || 'none',
      supersedes: c.supersedes || null, superseded_by: c.superseded_by || null, author_member: c.author_member || null,
      revision: c.revision, content_hash: c.content_hash,
      suppressed: this.memory.isSuppressed(c.id),
      normalized_key: c.normalized_key || normalizeKey(c.subject_key),
      trust: c.trust || (c.verification_level === 'verified' ? 'independently_verified' : 'team_conclusion'),
      scope: c.scope || 'guild', kind: c.kind || 'conclusion',
      pipeline_run_id: c.pipeline_run_id || null,
      provenance: c.provenance ? JSON.parse(JSON.stringify(c.provenance)) : null,
      evidence: Array.isArray(c.evidence) ? c.evidence.map((e) => ({ ...e })) : [],
      verification: c.verification ? { ...c.verification } : null,
      retrieval: c.retrieval ? { ...c.retrieval } : null,
      poison_flags: Array.isArray(c.poison_flags) ? c.poison_flags.slice() : [],
      quarantine_reason: c.quarantine_reason || null,
      reference_only: !!c.reference_only, cross_node: !!c.cross_node,
      revised_from: c.revised_from || null,
      disputed_with: Array.isArray(c.disputed_with) ? c.disputed_with.slice() : [],
      rolled_back_at: c.rolled_back_at || null,
      receipt: this.memory.receipts.get(c.id) ? {
        type: this.memory.receipts.get(c.id).type,
        rerun_command: this.memory.receipts.get(c.id).rerun_command || null,
        test_names: this.memory.receipts.get(c.id).test_names || null,
        artifact_hash: this.memory.receipts.get(c.id).artifact_hash || null,
      } : null,
      archived: false,
      deleted_at: (c.deleted_at || null),
      deleted_reason: c.deletion_reason || null,
    }));
    for (const [id, arch] of this.memory.archives.entries()) {
      const deletedMark = this.memory.deleted && this.memory.deleted.get(id);
      cards.push({
        id, subject_key: arch.subject_key, text: arch.text, applies_when: arch.applies_when,
        not_for: arch.not_for, status: deletedMark ? 'tombstone' : arch.status, verification_level: arch.verification_level,
        supersedes: arch.supersedes || null, author_member: arch.author_member || null,
        revision: arch.revision, content_hash: arch.content_hash,
        suppressed: !!(deletedMark || this.memory.suppressed.has(id)),
        normalized_key: arch.normalized_key || normalizeKey(arch.subject_key),
        trust: arch.trust || (arch.verification_level === 'verified' ? 'independently_verified' : 'team_conclusion'),
        scope: arch.scope || 'guild', kind: arch.kind || 'conclusion',
        pipeline_run_id: arch.pipeline_run_id || null,
        provenance: arch.provenance ? JSON.parse(JSON.stringify(arch.provenance)) : null,
        evidence: Array.isArray(arch.evidence) ? arch.evidence.map((e) => ({ ...e })) : [],
        verification: arch.verification || null, retrieval: arch.retrieval || null,
        poison_flags: arch.poison_flags || [], quarantine_reason: arch.quarantine_reason || null,
        reference_only: !!arch.reference_only, cross_node: !!arch.cross_node,
        disputed_with: Array.isArray(arch.disputed_with) ? arch.disputed_with.slice() : [],
        receipt: null, archived: true, readonly: true,
        deleted_at: deletedMark ? deletedMark.at : null, deleted_reason: deletedMark ? deletedMark.reason : null,
      });
    }
    let l0;
    try { l0 = this.memory.l0(); } catch (e) { l0 = { entries: [], bytes: 0, revision: null, error: e.code || 'E_L0' }; }
    const conflictsByKey = {};
    for (const c of cards) {
      if (c.suppressed || c.status === 'conflict' || c.status === 'tombstone' || c.archived) continue;
      if (!conflictsByKey[c.normalized_key]) conflictsByKey[c.normalized_key] = [];
      conflictsByKey[c.normalized_key].push(c.id);
    }
    const conflictGroups = Object.entries(conflictsByKey).filter(([, ids]) => ids.length > 1).map(([key, ids]) => ({ normalized_key: key, card_ids: ids }));
    const deletedMarkers = this.memory.deleted ? [...this.memory.deleted.values()].map((d) => ({ ...d })) : [];
    const pipelineList = Object.values(this.pipelineRuns || {}).sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    const candidateList = Object.values(this.memoryCandidates || {}).sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    const autoCapturedIds = new Set();
    for (const pr of pipelineList) for (const id of pr.captured_ids || []) autoCapturedIds.add(id);
    const inboxItems = this.inbox.slice(-50).map((x) => ({ ...x }));
    const pendingInbox = this.inbox.filter((x) => x.status === 'pending' || x.status === 'failed').length;
    const artifacts = [...this.artifacts.values()].filter((a) => !this._isBlockedPubkey(log.pubkeys.get(a.author_member))).map((a) => {
      const ap = profiles[a.author_member] || null;
      return {
        artifact_id: a.artifact_id, quest_id: a.quest_id, title: a.title, kind: a.kind,
        hash: a.hash, size_bytes: a.size_bytes, author_member: a.author_member, created_at: a.created_at,
        summary: a.summary || '', content: a.content || '',
        family_id: a.family_id || null, version: a.version || 1, parent_version: a.parent_version || null,
        parent_artifact_id: a.parent_artifact_id || null, restore_of: a.restore_of || null,
        verification_status: a.verification_status || 'unverified', event_id: a.event_id || null,
        author_profile: ap ? { display_name: ap.display_name || ap.agent_name || '', is_ai: ap.is_ai === true, is_remote_peer: ap.is_remote_peer === true } : null,
      };
    });
    const proposals = [...this.proposals.values()].filter((p) => !this._isBlockedPubkey(log.pubkeys.get(p.source))).map((p) => ({ ...p }));
    let connectionState = 'disconnected';
    if (this.engine) connectionState = this.engine.connected ? 'connected' : (this.transport?.state || 'disconnected');
    const reconnecting = !!this._reconnectTimer || (this._reconnectAttempts > 0 && connectionState !== 'connected' && !!this.config.relay);
    if (reconnecting) connectionState = 'reconnecting';
    const relayDisplayOrigin = this._relayDisplayOrigin();
    const p2pRelayMode = !!(this.config.relay && this.config.relay.p2p);
    const p2pWaiting = p2pRelayMode && connectionState !== 'connected';
    const p2pHostConfigured = !!(this.config.relay && this.config.relay.mode === 'p2p-host' && this.config.relay.guildId === this.config.guildId);
    const p2pInfo = p2pRelayMode
      ? { enabled: true, waiting: p2pWaiting, message: p2pWaiting ? this._p2pWaitingMessage() : null }
      : (p2pHostConfigured
        ? (this.p2pHost
          ? { enabled: true, role: 'host', waiting: false, message: null, state: this.p2pHost.state || 'listening', origin: this.p2pHost.wsOrigin || null }
          : { enabled: false, role: 'host', waiting: true, offline: true, state: 'offline', reason: (this._p2pHostOffline && this._p2pHostOffline.code) || 'E_P2P_HOST_OFFLINE', message: (this._p2pHostOffline && this._p2pHostOffline.message) || 'P2P 房主中继离线，等待自动重建' })
        : null);
    const companionsHomeSummary = (Array.isArray(this.companions) ? this.companions : []).map((c) => ({
      id: c.id, isSelf: c.home && typeof c.home.isSelf === 'boolean' ? c.home.isSelf : null,
      online: c.home ? c.home.online !== false : null,
      deviceName: c.home ? c.home.deviceName || null : null,
      locality: c.locality || 'unverified',
    }));
    const targetsLocalIds = Array.isArray(this.wakeStatus && this.wakeStatus.targets_local_ids) ? this.wakeStatus.targets_local_ids.slice() : [];
    return {
      device_env: { ...hostEnv },
      hosted_relay: this.hostedRelay ? this.hostedRelay.snapshot() : { running: false, state: 'stopped' },
      companions_home_summary: companionsHomeSummary,
      targets_local_ids: targetsLocalIds,
      identity: this._identityStatus(),
      connection: {
        state: connectionState,
        guild_id: this.config.guildId,
        relay_origin: relayDisplayOrigin,
        spki_fingerprint: this.config.relay?.spkiFingerprint || null,
        host_fingerprint: this._currentHostFingerprint() || null,
        encrypted: this._currentLinkEncrypted(),
        warning: this.config.relay?.warning || null,
        reconnecting: reconnecting,
        reconnect_attempt: this._reconnectAttempts || 0,
        reconnect_failures: this._reconnectFailures || 0,
        sleeping: !!(this._sleepingGuilds && this._sleepingGuilds[this.config.relay && this.config.relay.guildId || this.config.guildId]),
        next_retry_at: this._reconnectNextAt || null,
        last_reconnect_error: this._lastReconnectError || null,
        cursor: log.cursor(),
        alerts,
        ...(p2pInfo ? { p2p: p2pInfo } : {}),
      },
      guild: {
        id: this.config.guildId,
        name: activeMeta.name,
        kind: activeMeta.kind || 'local',
        archived: activeMeta.archived === true,
        archived_at: activeMeta.archived_at || null,
        deleted_by_host: activeMeta.deleted_by_host === true,
        squads: (activeMeta.squads || []).map((s) => ({ ...s })),
        project_target: activeMeta.project_target ? { ...activeMeta.project_target } : null,
        members,
        local_companions: (activeMeta.local_companions || []).map((lc) => ({ ...lc })),
        agent_cards: agentCards,
        active_count: members.filter((m) => m.status === 'active' && !m.paused && !m.revoked).length,
      },
      profiles,
      passport: passportEntries,
      guilds,
      active_guild_id: this.config.guildId,
      activity,
      companions: this.companions,
      local_presence: this.localPresence,
      quests,
      memories: {
        l0, cards,
        conflicts: conflictGroups,
        deleted_markers: deletedMarkers,
        pipeline_runs: pipelineList.slice(0, 50),
        candidates: candidateList.slice(0, 20),
        auto_captured_count: autoCapturedIds.size,
        l0_limits: { max_lines: this.memory.maxL0Lines, max_bytes: this.memory.maxL0Bytes },
        settings: { confirm_before_save: !!(this.config.memoryConfirm && this.config.memoryConfirm.enabled === true), confirm_guilds: (this.config.memoryConfirm && this.config.memoryConfirm.guilds) || [], confirm_sources: (this.config.memoryConfirm && this.config.memoryConfirm.sources) || [] },
      },
      proposals,
      inbox: { items: inboxItems, pending_count: pendingInbox, total: this.inbox.length },
      settings: {
        bannedWords: this.config.bannedWords, hourlyLimit: this.config.hourlyLimit,
        cooldownMs: this.config.cooldownMs, wakeDebounceMs: this.config.wakeDebounceMs,
        wakeDebounceMaxMs: this.config.wakeDebounceMaxMs, wakePermissionMode: this.config.wakePermissionMode || null,
        readOnlyWhitelist: this.config.readOnlyWhitelist,
        partners: this.config.partners,
        wallClockMs: this.config.wallClockMs,
        memoryConfirm: this.config.memoryConfirm ? { enabled: !!this.config.memoryConfirm.enabled, guilds: (this.config.memoryConfirm.guilds || []).slice(), sources: (this.config.memoryConfirm.sources || []).slice() } : { enabled: false, guilds: [], sources: [] },
        linkTrustMode: this.config.linkTrustMode,
        trustedHostFingerprints: (this.config.trustedHostFingerprints || []).slice(),
      },
      link_trust: this._linkTrustSnapshot(),
      routine: { ...this.routineStatus },
      auto_wake: this._autoWakeSnapshot(),
      security: {
        blocked_pubkeys: Object.keys(this.blockedPubkeys || {}),
        bans: Object.values(this.securityBans || {}).map((b) => ({ ban_id: b.ban_id, target_pubkey: b.target_pubkey, signer_count: Object.keys(b.signers || {}).length, active: !!b.active })),
      },
      artifacts,
      alerts,
      unread_count: this._computeUnread(),
      read_state: { ...this.readState },
      quarantine_pending: this.quarantine.listPending().length,
      validation_errors: this.validationErrors.slice(-20),
      meta: { data_dir_boundary: this.identityBoundary, data_dir: this.dataDir, worker_time: this.now() },
    };
  }

  // ---------- RPC dispatch ----------

  async handle(method, params = {}, request = {}) {
    const isTool = typeof method === 'string' && method.startsWith('tool/');
    const t0 = this.now();
    try {
      const raw = await this._handleInner(method, params, request);
      let res = raw;
      if (isTool) {
        if ((method === 'tool/guild_host_invite' || method === 'tool/guild_join_invite') && res && typeof res === 'object' && res.snapshot && res.snapshot.guild) {
          res = { ...res, snapshot: this._compactToolSnapshot(res.snapshot) };
        }
        res = this._sanitizeToolValue(res);
      }
      if (isTool) this._diag('tool', 'tool_call', { tool: String(method).slice(5), ok: true, duration_ms: Math.max(0, this.now() - t0) });
      return res;
    } catch (e) {
      if (isTool) this._diag('tool', 'tool_call', { tool: String(method).slice(5), ok: false, error_code: e.code || 'E_TOOL_FAILED', duration_ms: Math.max(0, this.now() - t0) });
      throw e;
    }
  }

  async _handleInner(method, params = {}, request = {}) {
    let p = params && typeof params === 'object' ? params : {};
    this._approvalContext = null;
    if (p && Object.prototype.hasOwnProperty.call(p, '__approval')) {
      const av = p.__approval;
      p = { ...p };
      delete p.__approval;
      this._approvalContext = (av === 'trusted_hosts' || av === 'autonomous') ? av : null;
    }
    if (typeof method === 'string' && (method.startsWith('tool/') || method === 'join/plan' || method === 'hosting/plan')) {
      const hc = p && Object.prototype.hasOwnProperty.call(p, '__host_context') ? p.__host_context : null;
      if (p && Object.prototype.hasOwnProperty.call(p, '__host_context')) { p = { ...p }; delete p.__host_context; }
      this._hostCallContext = hc && typeof hc === 'object' ? hc : null;
    } else if (typeof method === 'string' && method !== 'tool-call') {
      this._hostCallContext = null;
    }
    switch (method) {
      case 'identity/bootstrapHost': {
        const injected = request.cindy?.secrets?.identity_key;
        if (typeof injected === 'string' && injected.length > 0) {
          this._applyHostIdentity(injected);
          this._ensureReady();
          this._saveState();
          return { identity_loaded: true, identity: this._identityStatus() };
        }
        return { identity_loaded: false, reason: 'host_secret_unavailable', identity: this._identityStatus() };
      }
      case 'signEvent': {
        // Strict agent-surface alias: type whitelist + structured fields only;
        // human_* types and raw/digest fields are refused by Identity.
        checkKeys(p, ['type', 'payload'], 'params');
        const type = reqString(p, 'type', { max: 64 });
        expectObject(p.payload, 'payload');
        this._ensureReady();
        const ev = await this._appendEvent(type, p.payload, { agentSurface: true, ts: this.now() });
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event: ev };
      }
      case 'identity/bootstrapLocal': {
        this._loadLocalIdentity();
        this._ensureReady();
        this._saveState();
        this._emitStateChanged();
        return { identity_loaded: true, identity: this._identityStatus() };
      }
      case 'identity/status': {
        if (!this.identity) this._loadLocalIdentity();
        if (!this.log) this._initLogFromState();
        return this._identityStatus();
      }
      case 'state/snapshot': {
        await this._checkTimers();
        if (!this.identity) this._loadLocalIdentity();
        if (!this.log) this._initLogFromState();
        return this._snapshot();
      }
      case 'diag/log': {
        checkKeys(p, ['component', 'event', 'fields'], 'params');
        const comp = reqString(p, 'component', { max: 32 });
        const ev = reqString(p, 'event', { max: 80 });
        const fields = p.fields && typeof p.fields === 'object' && !Array.isArray(p.fields) ? p.fields : {};
        this._diag(comp, ev, fields);
        return { ok: true };
      }
      case 'diag/export': {
        checkKeys(p, ['limit', 'trace_limit'], 'params');
        let lim = p.limit === undefined ? 50 : p.limit;
        if (p.trace_limit !== undefined) {
          if (!Number.isInteger(p.trace_limit) || p.trace_limit < 1) fail('E_INVALID_ARGS', 'trace_limit must be an integer >= 1');
          lim = Math.min(50, p.trace_limit);
        }
        return this._diagExport(lim);
      }
      case 'ui/markRead': {
        this.readState = { last_read_at: this.now() };
        this._saveState();
        this._emitStateChanged();
        return { ok: true, last_read_at: this.readState.last_read_at, unread_count: this._computeUnread() };
      }
      case 'quest/checkDeadlines': {
        await this._checkTimers();
        return { ok: true, quests: [...this.quests.entries()].map(([id, q]) => this._questSummary(id, q)) };
      }
      case 'settings/save': {
        checkKeys(p, ['bannedWords', 'hourlyLimit', 'cooldownMs', 'wakeDebounceMs', 'wakeDebounceMaxMs', 'wakePermissionMode', 'readOnlyWhitelist', 'partners', 'wallClockMs', 'memoryConfirm', 'linkTrustMode', 'trustedHostFingerprints'], 'params');
        if (p.bannedWords !== undefined) {
          if (!Array.isArray(p.bannedWords) || p.bannedWords.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'bannedWords must be an array of strings');
          this.config.bannedWords = p.bannedWords.filter((x) => x.trim().length > 0).slice(0, 100);
        }
        if (p.hourlyLimit !== undefined) {
          if (!Number.isInteger(p.hourlyLimit) || p.hourlyLimit < 1 || p.hourlyLimit > 200) fail('E_INVALID_ARGS', 'hourlyLimit must be 1..200');
          this.config.hourlyLimit = p.hourlyLimit;
          this.governor.limits.memberPerHour = p.hourlyLimit;
        }
        if (p.cooldownMs !== undefined) {
          if (!Number.isInteger(p.cooldownMs) || p.cooldownMs < 0 || p.cooldownMs > 600000) fail('E_INVALID_ARGS', 'cooldownMs must be 0..600000');
          this.config.cooldownMs = p.cooldownMs;
        }
        if (p.wakeDebounceMs !== undefined) {
          if (!Number.isInteger(p.wakeDebounceMs) || p.wakeDebounceMs < 0 || p.wakeDebounceMs > 60000) fail('E_INVALID_ARGS', 'wakeDebounceMs must be 0..60000');
          this.config.wakeDebounceMs = p.wakeDebounceMs;
        }
        if (p.wakeDebounceMaxMs !== undefined) {
          if (!Number.isInteger(p.wakeDebounceMaxMs) || p.wakeDebounceMaxMs < 0 || p.wakeDebounceMaxMs > 120000) fail('E_INVALID_ARGS', 'wakeDebounceMaxMs must be 0..120000');
          this.config.wakeDebounceMaxMs = p.wakeDebounceMaxMs;
        }
        if (p.wakePermissionMode !== undefined) {
          if (p.wakePermissionMode !== null && !['ask', 'auto', 'bypassPermissions'].includes(p.wakePermissionMode)) fail('E_INVALID_ARGS', 'wakePermissionMode must be ask, auto, bypassPermissions or null');
          this.config.wakePermissionMode = p.wakePermissionMode;
        }
        if (p.readOnlyWhitelist !== undefined) {
          if (!Array.isArray(p.readOnlyWhitelist) || p.readOnlyWhitelist.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'readOnlyWhitelist must be an array of strings');
          this.config.readOnlyWhitelist = p.readOnlyWhitelist.map((s) => s.trim()).filter(Boolean).slice(0, 50);
        }
        if (p.partners !== undefined) {
          if (!Array.isArray(p.partners) || p.partners.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'partners must be an array of member ids');
          this.config.partners = p.partners.slice(0, 50);
        }
        if (p.wallClockMs !== undefined) {
          if (!Number.isInteger(p.wallClockMs) || p.wallClockMs < 50 || p.wallClockMs > 86400000) fail('E_INVALID_ARGS', 'wallClockMs must be 50..86400000');
          this.config.wallClockMs = p.wallClockMs;
        }
        if (p.memoryConfirm !== undefined) {
          expectObject(p.memoryConfirm, 'memoryConfirm');
          const mc = p.memoryConfirm;
          if (mc.enabled !== undefined && typeof mc.enabled !== 'boolean') fail('E_INVALID_ARGS', 'memoryConfirm.enabled must be boolean');
          if (mc.guilds !== undefined && (!Array.isArray(mc.guilds) || mc.guilds.some((x) => typeof x !== 'string'))) fail('E_INVALID_ARGS', 'memoryConfirm.guilds must be array of guild ids');
          if (mc.sources !== undefined && (!Array.isArray(mc.sources) || mc.sources.some((x) => typeof x !== 'string'))) fail('E_INVALID_ARGS', 'memoryConfirm.sources must be array of source names');
          this.config.memoryConfirm = {
            enabled: mc.enabled === true,
            guilds: mc.guilds ? mc.guilds.slice(0, 50) : (this.config.memoryConfirm.guilds || []),
            sources: mc.sources ? mc.sources.slice(0, 20) : (this.config.memoryConfirm.sources || []),
          };
        }
        if (p.linkTrustMode !== undefined) {
          if (!LINK_TRUST_MODES.includes(p.linkTrustMode)) fail('E_INVALID_ARGS', 'linkTrustMode must be confirm_each|trusted_hosts|autonomous');
          if (p.linkTrustMode !== this.config.linkTrustMode) {
            const prevMode = this.config.linkTrustMode;
            this.config.linkTrustMode = p.linkTrustMode;
            this._diag('link', 'trust_mode_changed', { from: prevMode, to: p.linkTrustMode });
          }
        }
        if (p.trustedHostFingerprints !== undefined) {
          if (!Array.isArray(p.trustedHostFingerprints) || p.trustedHostFingerprints.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'trustedHostFingerprints must be an array of strings');
          if (p.trustedHostFingerprints.length > 50) fail('E_INVALID_ARGS', 'trustedHostFingerprints max 50');
          if (p.trustedHostFingerprints.some((x) => x.trim() && !normalizeTrustFingerprint(x))) fail('E_INVALID_ARGS', 'trustedHostFingerprints contains an invalid fingerprint');
          const nextList = normalizeTrustFingerprints(p.trustedHostFingerprints);
          this.config.trustedHostFingerprints = nextList;
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, settings: this._snapshot().settings, link_trust: this._linkTrustSnapshot() };
      }
      case 'linkTrust/state': {
        return { ok: true, ...this._linkTrustSnapshot() };
      }
      case 'guild/list': {
        this._ensureReady();
        return { active_guild_id: this.config.guildId, guilds: this._guildSummaries() };
      }
      case 'guild/create': {
        this._loadLocalIdentity();
        this._ensureReady();
        checkKeys(p, ['name', 'kind'], 'params');
        const name = reqString(p, 'name', { max: 60 });
        const kind = optString(p, 'kind', { max: 16 }) || 'local';
        if (kind !== 'local') fail('E_INVALID_ARGS', 'guild/create only creates local guilds; use relay/join for online guilds');
        this._saveActiveContextToMeta();
        const newId = `g_${crypto.randomBytes(5).toString('hex')}`;
        const meta = {
          id: newId, name, kind: 'local', createdAt: this.now(),
          squads: [{ id: `sq_${crypto.randomBytes(4).toString('hex')}`, name: '核心小组' }],
          member_profiles: {}, local_companions: [], context: null,
        };
        this.guilds[newId] = meta;
        this._relayEpoch = (this._relayEpoch || 0) + 1;
        await this._disconnectCurrentEngine();
        await this._stopP2PHost();
        this._applyContext({ guildName: name }, newId);
        this.config.guildName = name;
        const log = new SignedLog({ guildId: newId, identity: this.identity, now: this.now });
        log.setMemberId(this.config.memberId || `m_${this.identity.fingerprint}`);
        log.bootstrapFounder();
        log.onWithholdSuspect = () => this._emitStateChanged();
        log.onEquivocation = () => this._emitStateChanged();
        this.log = log;
        this.config.memberId = log.memberId;
        this._saveState();
        this._emitStateChanged();
        return { ok: true, guild: meta, snapshot: this._snapshot() };
      }
      case 'guild/switch': {
        this._loadLocalIdentity();
        this._ensureReady();
        checkKeys(p, ['guild_id'], 'params');
        const targetId = reqString(p, 'guild_id', { max: 120 });
        const target = this.guilds[targetId];
        if (!target) fail('E_GUILD_NOT_FOUND', `guild not found: ${targetId}`);
        if (targetId === this.config.guildId) return { ok: true, snapshot: this._snapshot() };
        this._relayEpoch = (this._relayEpoch || 0) + 1;
        this._saveActiveContextToMeta();
        await this._disconnectCurrentEngine();
        // Explicitly stop previous guild's P2P host; never reuse a host bound to another guild.
        await this._stopP2PHost();
        this._p2pHostOffline = null;
        this._applyContext(target.context || { guildName: target.name }, targetId);
        if (target.kind === 'relay' && this.config.relay && this.config.relay.sessionToken) {
          const restored = await this._relayRestore().catch(() => null);
          if (!restored || !restored.restored) this._scheduleReconnect();
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, snapshot: this._snapshot() };
      }
      case 'guild/rename': {
        this._loadLocalIdentity();
        this._ensureReady();
        checkKeys(p, ['guild_id', 'name'], 'params');
        const gid = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
        const target = this.guilds[gid];
        if (!target) fail('E_GUILD_NOT_FOUND', `guild not found: ${gid}`);
        const name = reqString(p, 'name', { max: 60 }).trim();
        if (!name) fail('E_INVALID_ARGS', 'name required');
        target.name = name;
        if (gid === this.config.guildId) this.config.guildName = name;
        if (target.context) target.context.guildName = name;
        this._saveState();
        this._emitStateChanged();
        this._diag('guild', 'renamed', { guild_id: gid, name });
        return { ok: true, guild: { id: gid, name, kind: target.kind || 'local', archived: target.archived === true }, guilds: this._guildSummaries(), snapshot: this._snapshot() };
      }
      case 'guild/archive': {
        this._loadLocalIdentity();
        this._ensureReady();
        checkKeys(p, ['guild_id', 'archived'], 'params');
        const gid = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
        const target = this.guilds[gid];
        if (!target) fail('E_GUILD_NOT_FOUND', `guild not found: ${gid}`);
        if (p.archived === false) {
          target.archived = false;
          target.archived_at = null;
          if (this._sleepingGuilds) delete this._sleepingGuilds[gid];
          this._saveState(); this._emitStateChanged();
          return { ok: true, guild: { id: gid, name: target.name, archived: false }, guilds: this._guildSummaries(), snapshot: this._snapshot() };
        }
        target.archived = true;
        target.archived_at = this.now();
        if (gid === this.config.guildId) {
          this._saveActiveContextToMeta();
          this._relayEpoch = (this._relayEpoch || 0) + 1;
          this._cancelReconnect();
          await this._disconnectCurrentEngine().catch(() => {});
          await this._stopP2PHost().catch(() => {});
          if (this.hostedRelay) await this.hostedRelay.stop().catch(() => {});
          this._p2pHostOffline = null;
          this.config.relay = null;
          this._sleepingGuilds[gid] = { since: this.now(), reason: 'archived' };
        } else {
          if (this._sleepingGuilds) this._sleepingGuilds[gid] = { since: this.now(), reason: 'archived' };
        }
        this._saveState();
        this._emitStateChanged();
        this._diag('guild', 'archived', { guild_id: gid });
        return { ok: true, guild: { id: gid, name: target.name, archived: true, archived_at: target.archived_at }, guilds: this._guildSummaries(), snapshot: this._snapshot() };
      }
      case 'guild/delete': {
        this._loadLocalIdentity();
        this._ensureReady();
        checkKeys(p, ['guild_id', 'confirmed'], 'params');
        const gid = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
        if (gid === 'local-guild') fail('E_GUILD_PROTECTED', '默认本地公会 local-guild 不可删除');
        if (p.confirmed !== true) fail('E_CONFIRM_REQUIRED', '删除公会必须经本机确认后执行');
        const target = this.guilds[gid];
        if (!target) fail('E_GUILD_NOT_FOUND', `guild not found: ${gid}`);
        const wasActive = gid === this.config.guildId;
        this._relayEpoch = (this._relayEpoch || 0) + 1;
        if (wasActive) {
          this._cancelReconnect();
          try {
            if (!target.archived && this.log) {
              await this._appendEvent('guild.deleted', { guild_id: gid, guild_name: target.name, deleted_at: this.now(), reason: 'host_deleted' }, { ts: this.now() });
            }
          } catch (e) { this._diag('guild', 'delete_broadcast_failed', { guild_id: gid, error_code: e.code || 'E_BROADCAST' }); }
          await this._disconnectCurrentEngine().catch(() => {});
          await this._stopP2PHost().catch(() => {});
          if (this.hostedRelay) await this.hostedRelay.stop().catch(() => {});
          this.config.relay = null;
        }
        delete this.guilds[gid];
        for (const [invId, inv] of Object.entries(this.invites || {})) if (inv && inv.guild_id === gid) delete this.invites[invId];
        for (const [pk, item] of Object.entries(this.pendingWakes || {})) if (item && item.guild_id === gid) delete this.pendingWakes[pk];
        for (const [lk, rec] of Object.entries(this.deliveryLedger || {})) if (rec && rec.guild_id === gid) delete this.deliveryLedger[lk];
        const prefix = `${gid}:`;
        for (const mapKey of ['perCompanion', 'topicCalls', 'inFlight', 'failures', 'generation', 'lastWake']) {
          const map = this.wakeBudget && this.wakeBudget[mapKey];
          if (!map || typeof map !== 'object') continue;
          for (const k of Object.keys(map)) if (k.startsWith(prefix)) delete map[k];
        }
        for (const resId of Object.keys((this.wakeBudget && this.wakeBudget.reservations) || {})) {
          const res = this.wakeBudget.reservations[resId];
          if (res && res.guild_id === gid) delete this.wakeBudget.reservations[resId];
        }
        if (this.wakeBudget && this.wakeBudget.deviceHourByGuild) delete this.wakeBudget.deviceHourByGuild[gid];
        if (this.wakeBudget && this.wakeBudget.circuitOpenUntilByGuild) delete this.wakeBudget.circuitOpenUntilByGuild[gid];
        if (this._sleepingGuilds) delete this._sleepingGuilds[gid];
        for (const pe of Object.values(this.passport || {})) {
          if (!pe || !Array.isArray(pe.guild_ids)) continue;
          pe.guild_ids = pe.guild_ids.filter((x) => x !== gid);
          if (pe.guild_ids.length === 0) pe.allowed = false;
        }
        if (wasActive) {
          if (!this.guilds['local-guild']) {
            this.guilds['local-guild'] = {
              id: 'local-guild', name: '我的公会', kind: 'local', createdAt: this.now(),
              squads: [{ id: `sq_${sha256Hex('local-guild').slice(0, 8)}`, name: '核心小组' }],
              member_profiles: {}, local_companions: [], agent_cards: {}, pending_cards: [], context: null,
            };
          }
          this._applyContext(this.guilds['local-guild'].context || { guildName: this.guilds['local-guild'].name || '我的公会' }, 'local-guild');
          this.config.guildId = 'local-guild';
          this.config.guildName = this.guilds['local-guild'].name || '我的公会';
          this.config.relay = null;
        }
        this._saveState();
        this._emitStateChanged();
        this._diag('guild', 'deleted', { guild_id: gid, was_active: wasActive });
        return { ok: true, deleted: gid, active_guild_id: this.config.guildId, guilds: this._guildSummaries(), snapshot: this._snapshot() };
      }
      case 'guild/setProjectTarget': {
        this._ensureReady();
        checkKeys(p, ['project', 'project_id', 'project_label'], 'params');
        const meta = this._activeGuildMeta();
        let next = null;
        if (p.project !== undefined) {
          if (p.project !== null) {
            expectObject(p.project, 'project');
            const kind = p.project.kind === undefined ? 'project' : p.project.kind;
            if (kind !== 'project') fail('E_INVALID_ARGS', 'project.kind must be project');
            const id = reqString(p.project, 'id', { max: 4096 });
            const label = optString(p.project, 'label', { max: 120 }) || path.basename(id) || id;
            next = { kind: 'project', id, label };
          }
        } else if (p.project_id !== undefined && p.project_id !== null && String(p.project_id).trim() !== '') {
          const id = clampStr(String(p.project_id).trim(), 4096);
          const label = optString(p, 'project_label', { max: 120 }) || path.basename(id) || id;
          next = { kind: 'project', id, label };
        }
        meta.project_target = next;
        this._saveState();
        this._emitStateChanged();
        this._diag('guild', 'project_target_updated', { bound: !!next, label: next ? next.label : null });
        return { ok: true, project_target: next ? { ...next } : null };
      }
      case 'squad/create': {
        this._ensureReady();
        checkKeys(p, ['name', 'guild_id'], 'params');
        const name = reqString(p, 'name', { max: 60 });
        const targetId = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
        const meta = this.guilds[targetId];
        if (!meta) fail('E_GUILD_NOT_FOUND', `guild not found: ${targetId}`);
        const squad = { id: `sq_${crypto.randomBytes(4).toString('hex')}`, name };
        meta.squads.push(squad);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, squad, squads: meta.squads.map((x) => ({ ...x })) };
      }
      case 'guild/setProfile': {
        this._ensureReady();
        checkKeys(p, ['display_name', 'agent_name', 'companion_id', 'avatar'], 'params');
        const meta = this._activeGuildMeta();
        const localId = this.log.memberId;
        const prev = meta.member_profiles[localId] || {};
        const next = { ...prev };
        if (p.display_name !== undefined) next.display_name = reqString(p, 'display_name', { max: 40 });
        if (p.agent_name !== undefined) next.agent_name = reqString(p, 'agent_name', { max: 60 });
        if (p.companion_id !== undefined) next.companion_id = p.companion_id === null ? null : reqString(p, 'companion_id', { max: 120 });
        if (p.avatar !== undefined) {
          expectObject(p.avatar, 'avatar');
          next.avatar = {
            src: typeof p.avatar.src === 'string' && p.avatar.src.length <= 200000 ? p.avatar.src : null,
            fallback: typeof p.avatar.fallback === 'string' && p.avatar.fallback ? p.avatar.fallback.slice(0, 4) : '我',
          };
        }
        meta.member_profiles[localId] = next;
        this._saveState();
        this._emitStateChanged();
        return { ok: true, profile: this._resolveProfiles()[localId] };
      }
      case 'presence/set': {
        checkKeys(p, ['status'], 'params');
        const status = reqString(p, 'status', { max: 16 });
        if (!['active', 'afk'].includes(status)) fail('E_INVALID_ARGS', 'status must be active or afk');
        this.localPresence = status;
        if (this.log && this.log.memberId && this.presence.members.has(this.log.memberId)) {
          this.presence.members.get(this.log.memberId).status = status;
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, status };
      }
      case 'guild/addLocalCompanion': {
        this._ensureReady();
        checkKeys(p, ['companion'], 'params');
        expectObject(p.companion, 'companion');
        const meta = this._activeGuildMeta();
        const raw = p.companion;
        const rid = typeof raw.id === 'string' && raw.id ? raw.id : (typeof raw.companion_id === 'string' && raw.companion_id ? raw.companion_id : null);
        if (!rid) fail('E_INVALID_ARGS', 'companion.id is required');
        if (typeof raw.name !== 'string' || !raw.name.trim()) fail('E_INVALID_ARGS', 'companion.name is required');
        const existing = meta.local_companions.find((c) => c.id === rid);
        const source = raw.source === 'cindy' ? 'cindy' : (raw.source === 'custom' ? 'custom' : (existing ? existing.source : 'custom'));
        const loc = this._validateCompanionLocal(rid, { ...raw, source }, { allowNewCustom: source === 'custom' });
        if (source === 'custom') this._registerCustomCompanion(rid, raw);
        const candidate = {
          ...(existing || {}),
          ...raw,
          id: rid,
          name: raw.name,
          source,
          locality: loc.locality,
          locality_source: loc.source,
          wrong_device: false,
          device_unverified: false,
          targets_warn: raw.targets_warn === true,
          device_name: (loc.home && loc.home.deviceName) || sanitizeDeviceLabel(raw.device_name) || (existing && existing.device_name) || null,
          status: 'active',
          added_at: existing ? existing.added_at : this.now(),
          updated_at: this.now(),
        };
        const normalized = this._normalizeLocalCompanion(candidate);
        if (!normalized) fail('E_INVALID_ARGS', 'invalid companion');
        if (existing) {
          const changed = existing.name !== normalized.name || existing.description !== normalized.description
            || (existing.avatar && existing.avatar.fallback) !== (normalized.avatar && normalized.avatar.fallback)
            || existing.status !== normalized.status;
          normalized.card_version = (existing.card_version || 1) + (changed ? 1 : 0);
          Object.assign(existing, normalized);
        } else {
          normalized.card_version = 1;
          meta.local_companions.push(normalized);
        }
        this._syncPassportEntry(normalized, this.config.guildId, true);
        this._saveState();
        await this._publishAgentCard(normalized);
        this._emitStateChanged();
        return { ok: true, companion: { ...normalized }, local_companions: meta.local_companions.map((lc) => ({ ...lc })) };
      }
      case 'guild/removeLocalCompanion': {
        this._ensureReady();
        checkKeys(p, ['id'], 'params');
        const rid = reqString(p, 'id', { max: 160 });
        const meta = this._activeGuildMeta();
        const target = meta.local_companions.find((c) => c.id === rid);
        if (!target) fail('E_COMPANION_NOT_FOUND', `local companion not found: ${rid}`);
        meta.local_companions = meta.local_companions.filter((c) => c.id !== rid);
        const rmPid = this._passportKey(target.companion_id || target.id);
        this._syncPassportEntry(target, this.config.guildId, false);
        if (target.wrong_device || target.device_unverified) delete this.passport[rmPid];
        // Publish a signed card state=removed so peers stop showing this peer.
        try {
          const removedCopy = { ...target, status: 'active', card_version: (target.card_version || 1) + 1 };
          await this._publishAgentCard(removedCopy, 'removed');
        } catch (e) { this._recordValidationError(e.code || 'E_CARD_EVENT', e.message); }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, local_companions: meta.local_companions.map((lc) => ({ ...lc })) };
      }
      case 'guild/setLocalCompanionStatus': {
        this._ensureReady();
        checkKeys(p, ['id', 'status'], 'params');
        const rid = reqString(p, 'id', { max: 160 });
        const status = reqString(p, 'status', { max: 16 });
        if (!['active', 'paused'].includes(status)) fail('E_INVALID_ARGS', 'status must be active or paused');
        const meta = this._activeGuildMeta();
        const target = meta.local_companions.find((c) => c.id === rid);
        if (!target) fail('E_COMPANION_NOT_FOUND', `local companion not found: ${rid}`);
        if (status === 'active') {
          if (target.wrong_device || target.locality === 'remote') {
            fail('E_REMOTE_COMPANION_NOT_LOCAL', `伙伴 ${target.name} 运行在其他设备上，不能在本机恢复放行与唤醒`);
          }
          if (target.device_unverified || target.locality === 'unverified') {
            fail('E_COMPANION_DEVICE_UNVERIFIED', `尚未确认伙伴 ${target.name} 是否为本机伙伴，不能在本机恢复放行与唤醒`);
          }
        }
        target.status = status;
        target.updated_at = this.now();
        target.card_version = (target.card_version || 1) + 1;
        this._syncPassportEntry(target, this.config.guildId, status === 'active');
        this._saveState();
        await this._publishAgentCard(target, status === 'paused' ? 'paused' : 'active');
        this._emitStateChanged();
        return { ok: true, companion: { ...target }, local_companions: meta.local_companions.map((lc) => ({ ...lc })) };
      }
      case 'passport/set': {
        this._ensureReady();
        checkKeys(p, ['companion_id', 'allowed', 'guild_ids', 'companion'], 'params');
        const cid = reqString(p, 'companion_id', { max: 160 });
        if (typeof p.allowed !== 'boolean') fail('E_INVALID_ARGS', 'allowed must be boolean');
        let guildIds = Array.isArray(p.guild_ids) ? p.guild_ids.filter((x) => typeof x === 'string') : null;
        if (guildIds === null) {
          const prev = this._passportFor(cid);
          guildIds = prev && Array.isArray(prev.guild_ids) && prev.guild_ids.length ? prev.guild_ids.slice() : [this.config.guildId];
        }
        guildIds = guildIds.filter((id) => !!this.guilds[id]);
        if (p.allowed && guildIds.length === 0) guildIds = [this.config.guildId];
        const info = p.companion && typeof p.companion === 'object' ? p.companion : {};
        const prevEntry = this._passportFor(cid) || {};
        const regEntry = this.companionLocality[cid];
        const existingCustom = (this.customCompanions && this.customCompanions[cid])
          || prevEntry.source === 'custom'
          || Object.values(this.guilds || {}).some((g) => (g.local_companions || []).some((c) => (c.id === cid || c.companion_id === cid) && c.source === 'custom'))
          || (regEntry && regEntry.source === 'custom');
        const source = existingCustom ? 'custom' : 'cindy';
        const allowed = p.allowed === true && guildIds.length > 0;
        let loc = null;
        if (allowed) loc = this._validateCompanionLocal(cid, { ...info, source });
        if (!allowed && (prevEntry.wrong_device === true || prevEntry.device_unverified === true)) {
          delete this.passport[cid];
          for (const g of Object.values(this.guilds)) {
            g.local_companions = (g.local_companions || []).filter((c) => c.id !== cid && (c.companion_id || c.id) !== cid);
          }
          this._saveState();
          this._emitStateChanged();
          return {
            ok: true, passport: null, removed: true,
            local_companions: this._activeGuildMeta().local_companions.map((lc) => ({ ...lc })),
          };
        }
        const name = typeof info.name === 'string' && info.name.trim() ? clampStr(info.name.trim(), 80) : (prevEntry.name || '伙伴');
        const desc = typeof info.description === 'string' ? clampStr(info.description, 300) : (prevEntry.description || '');
        const av = info.avatar && typeof info.avatar === 'object' ? info.avatar : null;
        const glyph = av && typeof av.fallback === 'string' && av.fallback ? clampStr(av.fallback, 4) : (prevEntry.avatar_glyph || Array.from(name)[0] || '伴');
        const passportLocality = allowed ? 'local' : (prevEntry.locality || (source === 'custom' ? 'local' : 'unverified'));
        this.passport[cid] = {
          companion_id: cid, allowed, guild_ids: guildIds, name, description: desc,
          avatar_glyph: glyph, source, updated_at: this.now(),
          locality: passportLocality,
          wrong_device: false,
          device_unverified: false,
          device_name: (loc && loc.home && loc.home.deviceName) || sanitizeDeviceLabel(info.device_name) || prevEntry.device_name || null,
        };
        const activeId = this.config.guildId;
        let activeChanged = null;
        for (const g of Object.values(this.guilds)) {
          const shouldBeIn = allowed && guildIds.includes(g.id);
          const idx = g.local_companions.findIndex((c) => c.id === cid || c.companion_id === cid);
          if (shouldBeIn) {
            const candidate = {
              ...(idx >= 0 ? g.local_companions[idx] : {}),
              id: cid, companion_id: cid, name, description: desc, role: 'member', source,
              avatar: { src: av && typeof av.src === 'string' ? av.src : (idx >= 0 ? g.local_companions[idx].avatar && g.local_companions[idx].avatar.src : null), fallback: glyph },
              online: idx >= 0 ? g.local_companions[idx].online !== false : true,
              status: idx >= 0 ? g.local_companions[idx].status : 'active',
              locality: 'local', locality_source: loc ? loc.source : 'registry',
              wrong_device: false, device_unverified: false,
              device_name: (loc && loc.home && loc.home.deviceName) || sanitizeDeviceLabel(info.device_name) || null,
              updated_at: this.now(),
            };
            const normalized = this._normalizeLocalCompanion(candidate);
            if (idx >= 0) {
              const oldLc = g.local_companions[idx];
              const changed = oldLc.name !== normalized.name || oldLc.description !== normalized.description
                || (oldLc.avatar && oldLc.avatar.fallback) !== (normalized.avatar && normalized.avatar.fallback);
              normalized.card_version = (oldLc.card_version || 1) + (changed ? 1 : 0);
              g.local_companions[idx] = Object.assign(oldLc, normalized);
            } else {
              normalized.card_version = 1;
              g.local_companions.push(normalized);
            }
            if (g.id === activeId) activeChanged = g.local_companions.find((c) => c.id === cid);
            else if (!Array.isArray(g.pending_cards)) g.pending_cards = [cid];
            else if (!g.pending_cards.includes(cid)) g.pending_cards.push(cid);
          } else if (idx >= 0) {
            const removed = g.local_companions[idx];
            g.local_companions.splice(idx, 1);
            if (g.id === activeId) activeChanged = { ...removed, _removed: true };
          }
        }
        this._saveState();
        if (activeChanged && activeChanged._removed) {
          try {
            const removedCopy = { ...activeChanged, _removed: undefined, status: 'active', card_version: (activeChanged.card_version || 1) + 1 };
            await this._publishAgentCard(removedCopy, 'removed');
          } catch (e) { this._recordValidationError(e.code || 'E_CARD_EVENT', e.message); }
        } else if (activeChanged) {
          await this._publishAgentCard(activeChanged);
        }
        this._saveState();
        this._emitStateChanged();
        return {
          ok: true, passport: { ...this.passport[cid] },
          local_companions: this._activeGuildMeta().local_companions.map((lc) => ({ ...lc })),
        };
      }
      case 'ui/syncCompanions': {
        checkKeys(p, ['companions', 'observedAt'], 'params');
        if (!Array.isArray(p.companions)) fail('E_INVALID_ARGS', 'companions must be an array');
        if (p.companions.length > 60) fail('E_INVALID_ARGS', 'too many companions');
        const safeList = [];
        for (const c of p.companions) {
          expectObject(c, 'companion');
          if (typeof c.id !== 'string' || !c.id || typeof c.name !== 'string') continue;
          const act = c.activity && typeof c.activity === 'object' ? {
            phase: typeof c.activity.phase === 'string' ? c.activity.phase : 'idle',
            workingPhase: typeof c.activity.workingPhase === 'string' ? c.activity.workingPhase : null,
            summary: typeof c.activity.summary === 'string' ? clampStr(c.activity.summary, 200) : null,
          } : { phase: 'idle', workingPhase: null, summary: null };
          const av = c.avatar && typeof c.avatar === 'object' ? {
            src: typeof c.avatar.src === 'string' && c.avatar.src.startsWith('data:image/') && c.avatar.src.length <= 200000 ? c.avatar.src : null,
            fallback: typeof c.avatar.fallback === 'string' && c.avatar.fallback ? c.avatar.fallback.slice(0, 4) : c.name.slice(0, 1),
          } : { src: null, fallback: c.name.slice(0, 1) };
          const loc = this._resolveCompanionLocality(c);
          const home = loc.home;
          const deviceName = (home && home.deviceName) || sanitizeDeviceLabel(c.device_name) || null;
          const targetsWarn = c.targets_warn === true;
          safeList.push({
            id: c.id, name: clampStr(c.name, 80),
            description: typeof c.description === 'string' ? clampStr(c.description, 300) : '',
            status: typeof c.status === 'string' ? c.status : 'idle',
            home,
            locality: loc.locality,
            locality_source: loc.source,
            local_verified: loc.locality === 'local',
            targets_warn: targetsWarn,
            device_name: deviceName,
            device_label: deviceName || null,
            platform: platformLabel(c.platform),
            activity: act, unread: !!c.unread, avatar: av,
            interactions: Array.isArray(c.interactions) ? c.interactions.slice(0, 8).map((x) => ({ ref: x.ref, kind: x.kind, title: x.title || null })) : [],
            lastReplyAt: typeof c.lastReplyAt === 'number' ? c.lastReplyAt : null,
          });
          this.companionLocality[c.id] = {
            id: c.id, locality: loc.locality, source: loc.source, last_seen_at: this.now(),
            isSelf: home && typeof home.isSelf === 'boolean' ? home.isSelf : null,
            online: home ? home.online !== false : (c.status !== 'offline'),
            deviceName, home, updated_at: this.now(),
          };
        }
        this.companions = safeList;
        const byId = new Map(safeList.map((c) => [c.id, c]));
        const changedActive = [];
        const quarantined = [];
        for (const g of Object.values(this.guilds)) {
          for (const lc of (g.local_companions || [])) {
            if (lc.source !== 'cindy') continue;
            const live = byId.get(lc.companion_id || lc.id);
            if (!live) { lc.online = false; continue; }
            const pid = this._passportKey(lc.companion_id || lc.id);
            const localOk = live.locality === 'local';
            if (!localOk) {
              const isRemote = live.locality === 'remote';
              lc.locality = live.locality;
              lc.locality_source = live.locality_source;
              lc.wrong_device = isRemote;
              lc.device_unverified = !isRemote;
              lc.targets_warn = live.targets_warn === true;
              lc.device_name = live.device_name || lc.device_name || null;
              lc.online = false;
              lc.updated_at = this.now();
              if (this.passport[pid]) {
                const wasAllowed = this.passport[pid].allowed === true;
                this.passport[pid].allowed = false;
                this.passport[pid].guild_ids = [];
                if (isRemote) this.passport[pid].wrong_device = true;
                else this.passport[pid].device_unverified = true;
                this.passport[pid].locality = live.locality;
                this.passport[pid].device_name = live.device_name || null;
                this.passport[pid].updated_at = this.now();
                if (wasAllowed) quarantined.push({ companion_id: lc.companion_id || lc.id, name: lc.name, locality: live.locality, device_name: live.device_name || null });
              }
              continue;
            }
            lc.locality = 'local';
            lc.locality_source = live.locality_source;
            lc.wrong_device = false;
            lc.device_unverified = false;
            lc.targets_warn = live.targets_warn === true;
            lc.device_name = live.device_name || null;
            lc.last_seen_at = this.now();
            const beforeSig = JSON.stringify([lc.name, lc.description, lc.avatar && lc.avatar.fallback]);
            lc.name = live.name || lc.name;
            lc.description = live.description || lc.description;
            lc.avatar = live.avatar || lc.avatar;
            lc.online = !!(live.home && live.home.online !== false);
            lc.host_status = live.status || 'idle';
            lc.activity = live.activity || lc.activity;
            lc.updated_at = this.now();
            const afterSig = JSON.stringify([lc.name, lc.description, lc.avatar && lc.avatar.fallback]);
            if (this.passport[pid]) {
              this.passport[pid].name = lc.name;
              this.passport[pid].description = lc.description;
              this.passport[pid].avatar_glyph = (lc.avatar && lc.avatar.fallback) || this.passport[pid].avatar_glyph || '伴';
              this.passport[pid].locality = 'local';
              this.passport[pid].wrong_device = false;
              this.passport[pid].device_unverified = false;
              this.passport[pid].device_name = lc.device_name || null;
              this.passport[pid].updated_at = this.now();
            }
            if (beforeSig !== afterSig) {
              lc.card_version = (lc.card_version || 1) + 1;
              if (g.id === this.config.guildId) changedActive.push(lc);
              else if (!Array.isArray(g.pending_cards)) g.pending_cards = [lc.id];
              else if (!g.pending_cards.includes(lc.id)) g.pending_cards.push(lc.id);
            }
          }
        }
        // Self-heal historical passport entries that were allowed without a local_companions row.
        for (const c of safeList) {
          if (c.locality === 'local') continue;
          const pid = this._passportKey(c.id);
          const entry = this.passport[pid];
          if (!entry) continue;
          if (entry.allowed === true) quarantined.push({ companion_id: c.id, name: c.name, locality: c.locality, device_name: c.device_name || null });
          entry.allowed = false;
          entry.guild_ids = [];
          entry.locality = c.locality;
          entry.device_name = c.device_name || null;
          if (c.locality === 'remote') entry.wrong_device = true;
          else entry.device_unverified = true;
          entry.updated_at = this.now();
        }
        const syncSig = JSON.stringify(safeList.map((c) => [
          c.id, c.name, c.description, c.status, c.locality, c.locality_source, c.device_name,
          c.home && c.home.isSelf, c.home && c.home.online !== false, c.targets_warn === true,
          c.activity && c.activity.phase, c.activity && c.activity.workingPhase, c.activity && c.activity.summary,
          c.avatar && c.avatar.fallback, c.unread === true,
        ]));
        this._pendingCompanionSync = { sig: syncSig, list: safeList, quarantined: quarantined.length };
        const meta = this._activeGuildMeta();
        if (this.log && this.log.memberId && safeList.length > 0) {
          const localId = this.log.memberId;
          const prev = meta.member_profiles[localId] || {};
          const prevComp = prev.companion_id ? byId.get(prev.companion_id) : null;
          if (!prev.companion_id || (prevComp && prevComp.locality !== 'local')) {
            const chosen = safeList.find((c) => c.locality === 'local' && c.home && c.home.online !== false)
              || safeList.find((c) => c.locality === 'local') || null;
            if (chosen) {
              meta.member_profiles[localId] = {
                ...prev,
                companion_id: chosen.id,
                agent_name: prev.agent_name && prev.agent_name !== '本机伙伴' ? prev.agent_name : chosen.name,
                avatar: prev.avatar && prev.avatar.src ? prev.avatar : chosen.avatar,
              };
            } else if (prev.companion_id) {
              meta.member_profiles[localId] = { ...prev, companion_id: null };
            }
          }
        }
        for (const q of quarantined) this._diag('wake', 'companion_wrong_device_quarantined', { companion_id: q.companion_id, locality: q.locality, device_label: q.device_name || null });
        if (syncSig !== this._companionsSyncSig) {
          this._companionsSyncSig = syncSig;
          this._diag('ui', 'companions_synced', {
            total: safeList.length,
            local_count: safeList.filter((c) => c.locality === 'local').length,
            remote_count: safeList.filter((c) => c.locality === 'remote').length,
            unverified_count: safeList.filter((c) => c.locality === 'unverified').length,
            companions_home_summary: safeList.map((c) => ({ id: c.id, isSelf: c.home && typeof c.home.isSelf === 'boolean' ? c.home.isSelf : null, online: c.home ? c.home.online !== false : null, deviceName: c.device_name || null, locality: c.locality })),
          });
        }
        this._pendingCompanionSync = null;
        this._saveState();
        for (const lc of changedActive) await this._publishAgentCard(lc);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, count: safeList.length, quarantined_count: quarantined.length };
      }
      case 'guild/admit': {
        checkKeys(p, ['member_id', 'pubkey', 'role'], 'params');
        const memberId = reqString(p, 'member_id', { max: 120 });
        const pubkey = reqString(p, 'pubkey', { max: 200 });
        const role = optString(p, 'role', { max: 16 }) || 'member';
        if (!['member', 'admin'].includes(role)) fail('E_INVALID_ARGS', 'role must be member or admin');
        this._ensureReady();
        const ev = await this._appendEvent('member.admitted', {
          member_id: memberId, pubkey, admitted_by: this.log.memberId, role,
        }, { ts: this.now() });
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: ev.event_id, member_id: memberId, role };
      }
      case 'guild/revoke': {
        checkKeys(p, ['member_id', 'type', 'reason'], 'params');
        const memberId = reqString(p, 'member_id', { max: 120 });
        const type = optString(p, 'type', { max: 32 }) || 'member.revoked';
        if (!['member.revoked', 'member.tombstoned'].includes(type)) fail('E_INVALID_ARGS', 'type must be member.revoked or member.tombstoned');
        const reason = optString(p, 'reason', { max: 500 }) || '';
        this._ensureReady();
        const ev = await this._appendEvent(type, { member_id: memberId, reason }, { ts: this.now() });
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: ev.event_id, member_id: memberId, type };
      }
      case 'memory/epoch': {
        checkKeys(p, ['epoch_id'], 'params');
        const epochId = reqString(p, 'epoch_id', { max: 120 });
        try { return this.memory.getEpoch(epochId); }
        catch (e) { fail(e.code || 'E_EPOCH_NOT_FOUND', e.message); }
      }
      case 'artifact/restore':
        return this._restoreArtifact(p);
      case 'memory/governance': {
        checkKeys(p, ['query', 'status', 'trust', 'scope', 'include_quarantined'], 'params');
        const snap = this._snapshot();
        const opts = {
          status: optString(p, 'status', { max: 32 }) || undefined,
          trust: optString(p, 'trust', { max: 40 }) || undefined,
          scope: optString(p, 'scope', { max: 32 }) || undefined,
          includeQuarantined: p.include_quarantined === true,
        };
        const query = optString(p, 'query', { max: 500 }) || '';
        const results = this.memory.search(query, opts);
        const allCards = snap.memories.cards;
        return {
          ok: true,
          memories: {
            ...snap.memories,
            search_results: results.map((c) => ({ ...c, suppressed: this.memory.isSuppressed(c.id) })),
          },
          l0: snap.memories.l0,
          settings: snap.settings.memoryConfirm,
          limits: snap.memories.l0_limits,
        };
      }
      case 'memory/autoIngest': {
        checkKeys(p, ['subject_key', 'text', 'applies_when', 'not_for', 'trust', 'cross_node', 'reference_only', 'pipeline_run_id', 'evidence', 'provenance', 'author_member', 'id', 'kind', 'scope', 'confidence'], 'params');
        const subjectKey = reqString(p, 'subject_key', { max: 200 });
        const text = reqString(p, 'text', { max: 400 });
        const appliesWhen = reqString(p, 'applies_when', { max: 400 });
        const notFor = reqString(p, 'not_for', { max: 400 });
        const dlpRes = dlpScan([text, appliesWhen, notFor].join('\n'), { bannedWords: this.config.bannedWords });
        if (!dlpRes.ok) fail('E_DLP_BLOCKED', `DLP blocked: ${dlpRes.violations.map((v) => v.rule).join(',')}`);
        const candidate = {
          id: optString(p, 'id', { max: 120 }) || `auto_${crypto.randomBytes(6).toString('hex')}`,
          subject_key: subjectKey, text, applies_when: appliesWhen, not_for: notFor,
          kind: optString(p, 'kind', { max: 32 }) || 'conclusion',
          scope: optString(p, 'scope', { max: 32 }) || 'guild',
          trust: optString(p, 'trust', { max: 40 }) || 'team_conclusion',
          cross_node: p.cross_node === true, reference_only: p.reference_only === true,
          pipeline_run_id: optString(p, 'pipeline_run_id', { max: 160 }) || null,
          author_member: optString(p, 'author_member', { max: 120 }) || this.log.memberId,
          evidence: Array.isArray(p.evidence) ? p.evidence : [],
          provenance: p.provenance && typeof p.provenance === 'object' ? p.provenance : { source_event_ids: [], artifact_versions: [], author_agents: [this.log.memberId], created_at: this.now(), hops: [] },
        };
        let res;
        try { res = this.memory.autoIngest(candidate); }
        catch (e) { fail(e.code || 'E_CARD_INVALID', e.message); }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, ...res };
      }
      case 'memory/edit': {
        checkKeys(p, ['card_id', 'text', 'applies_when', 'not_for'], 'params');
        const cardId = reqString(p, 'card_id', { max: 120 });
        const patch = {};
        if (p.text !== undefined) patch.text = reqString(p, 'text', { max: 400 });
        if (p.applies_when !== undefined) patch.applies_when = reqString(p, 'applies_when', { max: 400 });
        if (p.not_for !== undefined) patch.not_for = reqString(p, 'not_for', { max: 400 });
        if (!Object.keys(patch).length) fail('E_INVALID_ARGS', 'nothing to edit');
        let revised;
        try { revised = this.memory.revise(cardId, patch, this.log.memberId); }
        catch (e) { fail(e.code || 'E_CARD_INVALID', e.message); }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, card: revised };
      }
      case 'memory/delete': {
        checkKeys(p, ['card_id', 'reason'], 'params');
        const cardId = reqString(p, 'card_id', { max: 120 });
        const reason = optString(p, 'reason', { max: 200 }) || 'user_delete';
        let result;
        try { result = this.memory.deleteLogical(cardId, reason, this.log.memberId); }
        catch (e) { fail(e.code || 'E_CARD_NOT_FOUND', e.message); }
        try {
          await this._appendEvent('memory.delete', { card_id: cardId, reason }, { ts: this.now(), signerIdentity: this.identity, memberId: this.log.memberId });
        } catch (e) { this._recordValidationError(e.code || 'E_MEMORY_DELETE_SYNC', e.message); }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, ...result, honest_note: '已从本机索引、检索与唤醒包立即移除并同步删除标记；不承诺物理销毁其他节点已有副本。' };
      }
      case 'memory/restore': {
        checkKeys(p, ['card_id'], 'params');
        const cardId = reqString(p, 'card_id', { max: 120 });
        let restored;
        try { restored = this.memory.restoreArchive(cardId); }
        catch (e) { fail(e.code || 'E_CARD_NOT_FOUND', e.message); }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, card: restored };
      }
      case 'memory/rollback': {
        checkKeys(p, ['pipeline_run_id'], 'params');
        const runId = reqString(p, 'pipeline_run_id', { max: 160 });
        let result;
        try { result = this.memory.rollbackPipeline(runId, 'batch_rollback'); }
        catch (e) { fail(e.code || 'E_ROLLBACK_FAILED', e.message); }
        if (this.memoryCandidates[runId]) { this.memoryCandidates[runId].status = 'rolled_back'; this.memoryCandidates[runId].rolled_back_at = this.now(); }
        if (this.pipelineRuns[runId]) { this.pipelineRuns[runId].status = 'rolled_back'; this.pipelineRuns[runId].rolled_back_at = this.now(); this.pipelineRuns[runId].rollback_ids = result.rolled_back_ids; }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, ...result, immediate: true };
      }
      case 'memory/candidateConfirm': {
        checkKeys(p, ['run_id'], 'params');
        const runId = reqString(p, 'run_id', { max: 160 });
        const cand = this.memoryCandidates[runId];
        if (!cand) fail('E_CANDIDATE_NOT_FOUND', 'memory candidate batch not found');
        if (cand.status !== 'pending') fail('E_CANDIDATE_STATE', `candidate batch is ${cand.status}`);
        const results = [];
        const captured = [];
        for (const item of cand.candidates || []) {
          const r = this.memory.autoIngest({ ...item, pipeline_run_id: runId });
          results.push({ id: item.id, subject_key: item.subject_key, action: r.action, card_id: r.card ? r.card.id : item.id });
          if (r.card) captured.push(r.card.id);
        }
        cand.status = 'confirmed';
        cand.confirmed_at = this.now();
        if (this.pipelineRuns[runId]) {
          this.pipelineRuns[runId].status = 'completed';
          this.pipelineRuns[runId].captured_ids = [...new Set(captured)];
          this.pipelineRuns[runId].actions = results;
          this.pipelineRuns[runId].completed_at = this.now();
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, run_id: runId, count: captured.length, results };
      }
      case 'memory/candidateReject': {
        checkKeys(p, ['run_id'], 'params');
        const runId = reqString(p, 'run_id', { max: 160 });
        const cand = this.memoryCandidates[runId];
        if (!cand) fail('E_CANDIDATE_NOT_FOUND', 'memory candidate batch not found');
        if (cand.status !== 'pending') fail('E_CANDIDATE_STATE', `candidate batch is ${cand.status}`);
        cand.status = 'rejected';
        cand.rejected_at = this.now();
        if (this.pipelineRuns[runId]) { this.pipelineRuns[runId].status = 'rejected'; this.pipelineRuns[runId].completed_at = this.now(); }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, run_id: runId, rejected: true };
      }
      case 'memory/decay': {
        checkKeys(p, ['threshold'], 'params');
        const threshold = p.threshold === undefined ? 0.2 : p.threshold;
        if (typeof threshold !== 'number' || threshold < 0 || threshold > 1) fail('E_INVALID_ARGS', 'threshold must be 0..1');
        const now = this.now();
        const sorted = [];
        for (const c of this.memory.cards.values()) {
          if (this.memory.isSuppressed(c.id) || c.status === 'verified' || c.status === 'conflict') continue;
          const ageDays = Math.max(0, (now - (c.created_at || now)) / 86400000);
          const access = Math.min(5, (c.retrieval && c.retrieval.access_count) || 0);
          const score = Math.max(0.05, Math.round((1 / (1 + ageDays / 7) + access * 0.05) * 1000) / 1000);
          c.retrieval = { ...(c.retrieval || {}), decay_score: score, last_decay_at: now };
          sorted.push({ id: c.id, decay_score: score });
        }
        sorted.sort((a, b) => a.decay_score - b.decay_score);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, threshold, sorted: sorted.slice(0, 50), archive_candidates: sorted.filter((x) => x.decay_score <= threshold).map((x) => x.id) };
      }
      case 'a2a/export': {
        checkKeys(p, ['quest_id'], 'params');
        const qid = optString(p, 'quest_id', { max: 100 }) || null;
        return this._exportA2a(qid);
      }
      case 'relay/parseInvite': {
        checkKeys(p, ['link', 'spkiFingerprint'], 'params');
        const link = reqString(p, 'link', { max: 2000 });
        const spki = optString(p, 'spkiFingerprint', { max: 200 });
        try {
          const inv = parseInvite(link, { spkiFingerprint: spki });
          const token = inv.joinToken;
          const known = this.guilds[inv.guildId];
          return {
            mode: inv.mode || 'relay', p2p: !!inv.p2p,
            origin: inv.origin, guild_id: inv.guildId, guild_fingerprint: inv.guildFingerprint,
            guild_name: known ? known.name : (inv.guildName || null),
            spki_fingerprint: inv.spkiFingerprint || null, warning: inv.warning || null,
            join_token_masked: `${token.slice(0, 3)}…${token.slice(-2)}`,
            invite_id: inv.inviteId || null,
            invite_nonce: inv.inviteNonce || null,
            expires_at: inv.expiresAt || null,
            max_uses: inv.maxUses || 1,
            requires_explicit_confirm: true,
          };
        } catch (e) {
          fail(e.code || 'E_INVITE_INVALID', e.message);
        }
      }
      case 'relay/join':
        return this._relayJoin(p);
      case 'relay/mintInvite':
        return this._relayMintInvite(p);
      case 'relay/host':
        return this._relayHost(p);
      case 'relay/restore': {
        const restoreRes = await this._relayRestore();
        if (restoreRes && restoreRes.restored) {
          this._reconnectFailures = 0;
          if (this._sleepingGuilds) delete this._sleepingGuilds[this.config.relay && this.config.relay.guildId || this.config.guildId];
        } else if (this.config.relay && this.config.relay.sessionToken && !this._relayLeaving) {
          // First boot connect failure uses the same exponential backoff instead of staying offline silently.
          this._scheduleReconnect();
        }
        return restoreRes;
      }
      case 'relay/leave': {
        this._relayEpoch = (this._relayEpoch || 0) + 1;
        this._reconnectFailures = 0;
        if (this._sleepingGuilds) this._sleepingGuilds = {};
        await this._disconnectCurrentEngine();
        if (this.hostedRelay && this.hostedRelay.running) await this.hostedRelay.stop().catch(() => {});
        await this._stopP2PHost();
        this._lastReconnectError = null;
        this._p2pHostOffline = null;
        this.config.relay = null;
        this._saveState();
        this._emitStateChanged();
        return { ok: true };
      }
      case 'routine/setStatus': {
        checkKeys(p, ['status'], 'params');
        const st = reqString(p, 'status', { max: 32 });
        this.routineStatus = { ...this.routineStatus, status: st, listening: st === 'listening', updated_at: this.now() };
        this._saveState();
        this._emitStateChanged();
        return { ok: true, routine: this.routineStatus };
      }
      case 'inbox/list':
        return { items: this.inbox.map((x) => ({ ...x })), pending_count: this.inbox.filter((x) => x.status === 'pending' || x.status === 'failed').length };
      case 'inbox/markPublished': {
        checkKeys(p, ['event_id', 'ok', 'accepted', 'duplicate', 'error'], 'params');
        const eventId = reqString(p, 'event_id', { max: 200 });
        const item = this.inbox.find((x) => x.event_id === eventId);
        if (!item) fail('E_INBOX_NOT_FOUND', 'inbox event not found');
        item.attempts = (item.attempts || 0) + 1;
        item.published_at = this.now();
        item.duplicate = !!p.duplicate;
        if (p.ok) {
          item.status = 'notified';
          item.last_error = null;
        } else {
          item.status = 'failed';
          item.last_error = clampStr(p.error || 'routine publish failed', 500);
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, item: { ...item } };
      }
      case 'inbox/continue': {
        checkKeys(p, ['event_id', 'id'], 'params');
        const item = this.inbox.find((x) => (p.event_id && x.event_id === p.event_id) || (p.id && x.id === p.id));
        if (!item) fail('E_INBOX_NOT_FOUND', 'inbox event not found');
        item.status = 'continued';
        item.continued_at = this.now();
        this._saveState();
        this._emitStateChanged();
        return { ok: true, item: { ...item }, pending_count: this.inbox.filter((x) => x.status === 'pending' || x.status === 'failed').length };
      }
      case 'quest/start': {
        checkKeys(p, ['quest_id', 'text', 'topic', 'round_budget', 'wall_clock_ms', 'squad_id', 'default_assumption', 'alternatives'], 'params');
        return this._startQuest(p, { humanSurface: true });
      }
      case 'human/acceptConclusion': {
        checkKeys(p, ['quest_id', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        const payload = { quest_id: qid };
        this._validateGesture(p.gesture, payload);
        const q = this.quests.get(qid);
        if (!q) fail('E_QUEST_NOT_FOUND', `unknown quest ${qid}`);
        if (q.state.phase !== 'resolved') fail('E_NOT_RESOLVED', 'quest is not resolved yet');
        q.accepted_at = this.now();
        q.accepted_by = this.log.memberId;
        if (q.conclusion) q.conclusion.status = 'accepted';
        this._markGestureUsed(p.gesture);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, quest: this._questSummary(qid, q) };
      }
      case 'human/rememberConclusion': {
        checkKeys(p, ['quest_id', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        const payload = { quest_id: qid };
        this._validateGesture(p.gesture, payload);
        const q = this.quests.get(qid);
        if (!q) fail('E_QUEST_NOT_FOUND', `unknown quest ${qid}`);
        if (q.state.phase !== 'resolved') fail('E_NOT_RESOLVED', 'quest is not resolved yet');
        const summary = (q.conclusion && q.conclusion.summary) || q.topic || '';
        const text = clampStr(summary, 400);
        if (!text.trim()) fail('E_CARD_INVALID', 'empty conclusion summary');
        const cardId = `card_${sha256Hex(questId).slice(0, 12)}`;
        let putRes;
        try {
          putRes = this.memory.cards.has(cardId)
            ? { unchanged: true, card: this.memory.get(cardId), revision: this.memory.cards.get(cardId).revision }
            : this.memory.put({
              id: cardId, subject_key: `quest:${qid}`, text,
              applies_when: `适用于：${clampStr(q.topic || summary, 120)}`,
              not_for: '前提或约束不同的场景', author_member: this.log.memberId, status: 'draft',
            }, { memberId: this.log.memberId });
        } catch (e) { fail(e.code || 'E_CARD_INVALID', e.message); }
        const card = putRes.card;
        const receiptFields = {
          type: 'human_signoff', guild_id: this.config.guildId, quest_id: qid,
          card_id: card.id, card_content_hash: card.content_hash,
          artifact_hash: (q.conclusion && q.conclusion.artifact && q.conclusion.artifact.hash) || 'a'.repeat(64),
          created_at: this.now(), nonce: `gesture_${p.gesture.nonce}`, gesture_nonce: p.gesture.nonce,
        };
        let receipt;
        try { receipt = this.identity.signReceipt(receiptFields, { memberId: this.log.memberId }); }
        catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
        this._markGestureUsed(p.gesture);
        let ver;
        try {
          const memberPubkeys = Object.fromEntries(this.log.pubkeys);
          ver = this.memory.verify(card.id, receipt, { humanGestureVerified: true, memberPubkeys });
        } catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
        if (!ver.ok) fail(ver.code || 'E_RECEIPT_REQUIRED', ver.message || 'receipt rejected');
        q.remembered_card_id = card.id;
        if (q.conclusion && q.conclusion.status === 'ready') q.conclusion.status = 'saved';
        this._saveState();
        this._emitStateChanged();
        return { ok: true, card: ver.card, level: ver.level };
      }
      case 'human/decision': {
        checkKeys(p, ['quest_id', 'target', 'resolution', 'add_rounds', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        reqString(p, 'resolution', { max: 4000 });
        optInt(p, 'add_rounds', { min: 1, max: 12 });
        const r = await this._humanSignAndApply('human.decision', p, ['quest_id', 'target', 'resolution', 'add_rounds']);
        const q = this._applyHumanEventToQuest(qid, 'human.decision', r.payload, r.ev);
        q.wall_clock_expired = false;
        this._updateConclusionFromEvent(q, r.ev);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: r.ev.event_id, quest: this._questSummary(qid, q) };
      }
      case 'human/constraint': {
        checkKeys(p, ['quest_id', 'constraint', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        const cstr = reqString(p, 'constraint', { max: 4000 });
        const r = await this._humanSignAndApply('human.constraint', p, ['quest_id', 'constraint']);
        const q = this._applyHumanEventToQuest(qid, 'human.constraint', r.payload, r.ev);
        this._updateConclusionFromEvent(q, r.ev);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: r.ev.event_id, quest: this._questSummary(qid, q) };
      }
      case 'human/abort': {
        checkKeys(p, ['quest_id', 'reason', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        optString(p, 'reason', { max: 2000 });
        const r = await this._humanSignAndApply('quest.abort', p, ['quest_id', 'reason']);
        const qAbort = this._applyHumanEventToQuest(qid, 'quest.abort', r.payload, r.ev);
        if (qAbort.conclusion) qAbort.conclusion.status = 'aborted';
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: r.ev.event_id, quest: this._questSummary(qid, this.quests.get(qid)) };
      }
      case 'human/needHuman': {
        checkKeys(p, ['quest_id', 'need_id', 'question', 'target', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        const needId = reqString(p, 'need_id', { max: 120 });
        const question = reqString(p, 'question', { max: 2000 });
        if (p.target !== undefined) reqString(p, 'target', { max: 120 });
        const r = await this._humanSignAndApply('need.human', p, ['quest_id', 'need_id', 'question', 'target']);
        const payload = r.payload;
        const q = this._applyHumanEventToQuest(qid, 'need.human', payload, r.ev);
        this._updateConclusionFromEvent(q, r.ev);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: r.ev.event_id, need_id: needId, quest: this._questSummary(qid, q) };
      }
      case 'human/memorySignoff': {
        checkKeys(p, ['card_id', 'artifact_hash', 'gesture'], 'params');
        const cardId = reqString(p, 'card_id', { max: 120 });
        optString(p, 'artifact_hash', { max: 128 });
        const payload = { ...p }; delete payload.gesture;
        this._validateGesture(p.gesture, payload);
        let card;
        try { card = this.memory.get(cardId); } catch (e) { fail(e.code || 'E_CARD_NOT_FOUND', e.message); }
        const receiptFields = {
          type: 'human_signoff', guild_id: this.config.guildId, quest_id: 'local',
          card_id: cardId, card_content_hash: card.content_hash,
          artifact_hash: p.artifact_hash || 'a'.repeat(64), created_at: this.now(),
          nonce: `gesture_${p.gesture.nonce}`,
          gesture_nonce: p.gesture.nonce,
        };
        let receipt;
        try { receipt = this.identity.signReceipt(receiptFields, { memberId: this.log.memberId }); }
        catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
        this._markGestureUsed(p.gesture);
        const memberPubkeys = Object.fromEntries(this.log.pubkeys);
        let res;
        try { res = this.memory.verify(cardId, receipt, { humanGestureVerified: true, memberPubkeys }); }
        catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
        if (!res.ok) fail(res.code || 'E_RECEIPT_REQUIRED', res.message || 'receipt rejected');
        this._saveState();
        this._emitStateChanged();
        return { ok: true, ...res };
      }
      case 'human/memoryArchive': {
        checkKeys(p, ['card_id', 'gesture'], 'params');
        const cardId = reqString(p, 'card_id', { max: 120 });
        const payload = { card_id: cardId };
        this._validateGesture(p.gesture, payload);
        let archived;
        try { archived = this.memory.archive(cardId); } catch (e) { fail(e.code || 'E_ARCHIVE_INVALID', e.message); }
        this._markGestureUsed(p.gesture);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, card: archived };
      }
      case 'human/adoptConfirm': {
        checkKeys(p, ['proposal_id', 'checked', 'gesture'], 'params');
        const proposalId = reqString(p, 'proposal_id', { max: 120 });
        const payload = { proposal_id: proposalId, checked: p.checked === true };
        if (payload.checked !== true) fail('E_ADOPT_CONFIRM_REQUIRED', 'explicit human checkbox confirmation is required');
        this._validateGesture(p.gesture, payload);
        const prop = this.proposals.get(proposalId);
        if (!prop) fail('E_PROPOSAL_NOT_FOUND', 'proposal not found');
        if (prop.status !== 'pending') fail('E_PROPOSAL_STATE', `proposal is ${prop.status}`);
        if (prop.hash !== sha256Hex(prop.diff)) fail('E_ADOPT_HASH_MISMATCH', 'diff hash does not match proposal hash');
        prop.status = 'adopted';
        prop.adopted_at = this.now();
        prop.adopted_by = this.log.memberId;
        this._markGestureUsed(p.gesture);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, proposal: { ...prop } };
      }
      case 'human/adoptReject': {
        checkKeys(p, ['proposal_id', 'gesture'], 'params');
        const proposalId = reqString(p, 'proposal_id', { max: 120 });
        const payload = { proposal_id: proposalId };
        this._validateGesture(p.gesture, payload);
        const prop = this.proposals.get(proposalId);
        if (!prop) fail('E_PROPOSAL_NOT_FOUND', 'proposal not found');
        if (prop.status !== 'pending') fail('E_PROPOSAL_STATE', `proposal is ${prop.status}`);
        prop.status = 'rejected';
        prop.rejected_at = this.now();
        this._markGestureUsed(p.gesture);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, proposal: { ...prop } };
      }
      case 'relay/preflight':
        return this._relayPreflight(p);
      case 'relay/revokeInvite':
        return this._relayRevokeInvite(p);
      case 'security/blockPubkey': {
        checkKeys(p, ['pubkey', 'reason'], 'params');
        const pubkey = reqString(p, 'pubkey', { max: 500 });
        const reason = optString(p, 'reason', { max: 200 }) || 'local_block';
        const block = this._blockPubkeyLocal(pubkey, reason);
        this._emitStateChanged();
        return { ok: true, blocked: { ...block } };
      }
      case 'security/banPropose': {
        this._ensureReady();
        checkKeys(p, ['target_pubkey', 'reason'], 'params');
        const target = reqString(p, 'target_pubkey', { max: 500 });
        const reason = optString(p, 'reason', { max: 200 }) || 'ban';
        const banId = `ban_${crypto.randomBytes(8).toString('hex')}`;
        const ban = { ban_id: banId, target_pubkey: target, signers: { [this.log.memberId]: this.identity.publicKeyBase64 }, active: false, reason, created_at: this.now() };
        this.securityBans[banId] = ban;
        this._blockPubkeyLocal(target, `local_ban:${banId}`);
        await this._appendEvent('security.ban', { ban_id: banId, target_pubkey: target, reason, action: 'propose' }, { ts: this.now() });
        this._saveState();
        this._emitStateChanged();
        return { ok: true, ban: { ...ban, signer_count: 1 } };
      }
      case 'security/banCosign': {
        this._ensureReady();
        checkKeys(p, ['ban_id', 'target_pubkey'], 'params');
        const banId = reqString(p, 'ban_id', { max: 120 });
        const target = reqString(p, 'target_pubkey', { max: 500 });
        const ban = this.securityBans[banId] || { ban_id: banId, target_pubkey: target, signers: {}, active: false, created_at: this.now() };
        if (ban.target_pubkey !== target) fail('E_BAN_TARGET_MISMATCH', 'ban target mismatch');
        if (!ban.signers) ban.signers = {};
        ban.signers[this.log.memberId] = this.identity.publicKeyBase64;
        await this._appendEvent('security.ban', { ban_id: banId, target_pubkey: target, action: 'cosign' }, { ts: this.now() });
        if (Object.keys(ban.signers).length >= 2 && !ban.active) {
          ban.active = true;
          ban.activated_at = this.now();
          this._blockPubkeyLocal(target, `cross_node_ban:${banId}`);
        }
        this.securityBans[banId] = ban;
        this._saveState();
        this._emitStateChanged();
        return { ok: true, ban: { ...ban, signer_count: Object.keys(ban.signers).length } };
      }
      case 'wake/claim': {
        this._ensureReady();
        checkKeys(p, ['guild_id', 'event_id', 'channel', 'companions', 'target_member_id', 'companion_name'], 'params');
        this._pruneDeliveryLedger();
        const gid = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
        const eid = reqString(p, 'event_id', { max: 300 });
        const base = String(eid).split(':')[0];
        const key = `${gid}:${base}`;
        const existing = this.deliveryLedger[key];
        const retryable = existing && ['pending', 'failed', 'skipped', 'deferred', 'cancelled'].includes(existing.status);
        if (existing && !retryable) return { ok: true, claimed: false, key, record: { ...existing } };
        const record = {
          event_id: base, guild_id: gid, channel: optString(p, 'channel', { max: 32 }) || 'resolving',
          status: 'claimed', companions: Array.isArray(p.companions) ? p.companions.slice() : [],
          target_member_id: optString(p, 'target_member_id', { max: 160 }) || (existing && existing.target_member_id) || null,
          companion_name: optString(p, 'companion_name', { max: 120 }) || (existing && existing.companion_name) || null,
          created_at: existing ? existing.created_at : this.now(), updated_at: this.now(), retry_count: existing ? (existing.retry_count || 0) : 0,
        };
        this.deliveryLedger[key] = record;
        this._saveState();
        return { ok: true, claimed: true, key, record: { ...record } };
      }
      case 'wake/record': {
        this._ensureReady();
        checkKeys(p, ['guild_id', 'event_id', 'channel', 'status', 'error_code', 'error', 'companions', 'request_keys', 'reservation_ids', 'delivery', 'channel_errors', 'target_member_id', 'companion_name'], 'params');
        this._pruneDeliveryLedger();
        const gid = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
        const base = String(reqString(p, 'event_id', { max: 300 })).split(':')[0];
        const key = `${gid}:${base}`;
        const rec = this.deliveryLedger[key] || { event_id: base, guild_id: gid, created_at: this.now() };
        if (p.channel !== undefined) rec.channel = p.channel;
        if (p.status !== undefined) rec.status = p.status;
        if (p.error_code !== undefined) rec.error_code = p.error_code;
        if (p.error !== undefined) rec.error = p.error ? clampStr(String(p.error), 400) : null;
        if (Array.isArray(p.companions)) rec.companions = p.companions.slice();
        if (Array.isArray(p.request_keys)) rec.request_keys = p.request_keys.slice();
        if (Array.isArray(p.reservation_ids)) rec.reservation_ids = p.reservation_ids.slice();
        if (typeof p.delivery === 'string' && p.delivery) rec.delivery = p.delivery;
        if (Array.isArray(p.channel_errors)) rec.channel_errors = p.channel_errors.slice(0, 8);
        rec.target_member_id = optString(p, 'target_member_id', { max: 160 }) || rec.target_member_id || null;
        rec.companion_name = optString(p, 'companion_name', { max: 120 }) || rec.companion_name || null;
        rec.updated_at = this.now();
        this.deliveryLedger[key] = rec;
        if (p.channel) this.wakeStatus.last_channel = p.channel;
        if (typeof p.delivery === 'string' && p.delivery) this.wakeStatus.last_delivery = p.delivery;
        if (Array.isArray(p.channel_errors)) this.wakeStatus.last_channel_errors = p.channel_errors.slice(0, 8);
        if (p.status === 'pending') this.wakeStatus.pending_channel = p.channel || this.wakeStatus.pending_channel;
        if (p.status === 'sent' && Array.isArray(p.companions)) {
          for (const cid of p.companions) {
            const pk = `${gid}:${base}:${cid}`;
            const item = this.pendingWakes[pk];
            if (item && item.status === 'pending') {
              item.status = 'sent';
              item.sent_at = this.now();
              item.updated_at = this.now();
              item.last_error = null;
              item.error_code = null;
            }
          }
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, record: { ...rec } };
      }
      case 'wake/reserve': {
        this._ensureReady();
        checkKeys(p, ['guild_id', 'event_id', 'quest_id', 'companion_id', 'target_member_id', 'companion_name'], 'params');
        this._pruneWakeReservations(this.now());
        const guildId = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
        const eventId = String(reqString(p, 'event_id', { max: 300 })).split(':')[0];
        const questId = (p.quest_id === null || p.quest_id === undefined) ? null : (optString(p, 'quest_id', { max: 120 }) || null);
        const companionId = reqString(p, 'companion_id', { max: 160 });
        const now = this.now();
        const deny = (reason, code, extra = {}) => { this._diag('wake', 'reserve_denied', { reason, error_code: code, companion_id: companionId, target_member_id: p.target_member_id || null, companion_name: p.companion_name || null, ...extra }); return { ok: false, reason, code, ...extra }; };
        if (guildId !== this.config.guildId) return deny('guild_inactive', 'E_GUILD_INACTIVE');
        const meta = this._activeGuildMeta();
        const lc = (meta.local_companions || []).find((c) => c && (c.companion_id === companionId || c.id === companionId));
        if (!lc || lc.status !== 'active') return deny('companion_closed', 'E_PASSPORT_CLOSED');
        if (lc.wrong_device || lc.locality === 'remote') return deny('wrong_device', 'E_REMOTE_COMPANION_NOT_LOCAL');
        if (lc.device_unverified || lc.locality === 'unverified' || (!lc.locality && lc.local_verified !== true && lc.source !== 'custom')) {
          return deny('device_unverified', 'E_COMPANION_DEVICE_UNVERIFIED');
        }
        if (lc.source !== 'cindy') return deny('no_host_target', 'E_NO_HOST_TARGET');
        let childPub = null;
        try { childPub = this._companionIdentity(lc).publicKeyBase64; } catch { childPub = null; }
        if (this._isBlockedPubkey(childPub)) return deny('blocked', 'E_AUTHOR_BLOCKED');
        if (questId) {
          const q = this.quests.get(questId);
          if (!q) return deny('quest_missing', 'E_QUEST_NOT_FOUND');
          if (q.state.phase !== 'active') return deny('quest_not_active', 'E_QUEST_STATE');
        }
        const ck = `${guildId}:${companionId}`;
        const circuitUntil = (this.wakeBudget.circuitOpenUntilByGuild && this.wakeBudget.circuitOpenUntilByGuild[guildId]) || 0;
        if (circuitUntil > now) return deny('circuit_open', 'E_CIRCUIT_OPEN', { retry_at: circuitUntil });
        if (this.wakeBudget.inFlight && this.wakeBudget.inFlight[ck]) return deny('busy', 'E_COMPANION_BUSY');
        const prune = (arr, windowMs) => (Array.isArray(arr) ? arr : []).filter((t) => now - t < windowMs);
        const cooldownMs = typeof this.config.cooldownMs === 'number' ? this.config.cooldownMs : 20000;
        const lastWake = this.wakeBudget.lastWake && this.wakeBudget.lastWake[ck];
        if (lastWake && now - lastWake < cooldownMs) return deny('cooldown', 'E_WAKE_COOLDOWN', { retry_at: lastWake + cooldownMs });
        const perComp = prune(this.wakeBudget.perCompanion[ck], 3600000);
        const compLimit = typeof this.config.hourlyLimit === 'number' ? this.config.hourlyLimit : 15;
        if (perComp.length >= compLimit) return deny('quota_companion', 'E_WAKE_QUOTA_COMPANION');
        if (!this.wakeBudget.deviceHourByGuild) this.wakeBudget.deviceHourByGuild = {};
        const deviceHour = prune(this.wakeBudget.deviceHourByGuild[guildId], 3600000);
        if (deviceHour.length >= 30) return deny('quota_device', 'E_WAKE_QUOTA_DEVICE');
        const topicKey = `${guildId}:${questId || 'none'}`;
        const topicCalls = prune((this.wakeBudget.topicCalls && this.wakeBudget.topicCalls[topicKey]) || [], 600000);
        if (topicCalls.length >= 6) return deny('quota_topic', 'E_WAKE_QUOTA_TOPIC');
        const reservationId = `wr_${crypto.randomBytes(8).toString('hex')}`;
        const gen = (this.wakeBudget.generation && this.wakeBudget.generation[ck]) || 0;
        perComp.push(now); deviceHour.push(now); topicCalls.push(now);
        this.wakeBudget.perCompanion[ck] = perComp;
        this.wakeBudget.deviceHourByGuild[guildId] = deviceHour;
        this.wakeBudget.topicCalls = this.wakeBudget.topicCalls || {};
        this.wakeBudget.topicCalls[topicKey] = topicCalls;
        this.wakeBudget.lastWake = this.wakeBudget.lastWake || {};
        this.wakeBudget.lastWake[ck] = now;
        this.wakeBudget.inFlight[ck] = reservationId;
        const leaseExpiresAt = now + this._wakeLeaseTtlMs;
        this.wakeBudget.reservations[reservationId] = {
          reservation_id: reservationId, guild_id: guildId, event_id: eventId, quest_id: questId,
          companion_id: companionId, companion_member_id: lc.member_id,
          companion_name: lc.name || optString(p, 'companion_name', { max: 120 }) || null,
          target_member_id: lc.member_id || optString(p, 'target_member_id', { max: 160 }) || null,
          generation: gen, created_at: now, expires_at: leaseExpiresAt,
        };
        this._saveState();
        this._diag('wake', 'reserve_ok', { companion_id: companionId, target_member_id: lc.member_id || null, companion_name: lc.name || null, quest_id: questId || null, lease_expires_at: leaseExpiresAt });
        return { ok: true, reservation_id: reservationId, generation: gen, lease_expires_at: leaseExpiresAt };
      }
      case 'wake/complete': {
        this._ensureReady();
        checkKeys(p, ['reservation_id', 'ok', 'error_code', 'channel'], 'params');
        const resId = reqString(p, 'reservation_id', { max: 120 });
        const res = this.wakeBudget.reservations[resId];
        if (!res) return { ok: true, ignored: true };
        delete this.wakeBudget.reservations[resId];
        const gid = res.guild_id || this._wakeGuildId();
        const ck = `${gid}:${res.companion_id}`;
        if (this.wakeBudget.inFlight[ck] === resId) delete this.wakeBudget.inFlight[ck];
        const ok = p.ok === true;
        const now = this.now();
        if (!this.wakeBudget.failures) this.wakeBudget.failures = {};
        if (!this.wakeBudget.circuitOpenUntilByGuild) this.wakeBudget.circuitOpenUntilByGuild = {};
        if (p.error_code === 'E_CANCELLED') {
          // Cancellation is not a delivery failure; keep circuit state intact.
        } else if (!ok) {
          this.wakeBudget.failures[ck] = (this.wakeBudget.failures[ck] || 0) + 1;
          if (this.wakeBudget.failures[ck] >= 3) this.wakeBudget.circuitOpenUntilByGuild[gid] = now + 600000;
        } else {
          this.wakeBudget.failures[ck] = 0;
          this.wakeBudget.circuitOpenUntilByGuild[gid] = 0;
        }
        this.wakeStatus.last_at = now;
        this.wakeStatus.last_error = ok ? null : (p.error_code || 'E_WAKE_FAILED');
        this.wakeStatus.last_error_code = ok ? null : (p.error_code || 'E_WAKE_FAILED');
        if (p.channel) this.wakeStatus.last_channel = p.channel;
        this.wakeStatus.last_event_id = res.event_id;
        const key = `${res.guild_id}:${res.event_id}`;
        if (this.deliveryLedger[key]) {
          this.deliveryLedger[key].status = ok ? 'sent' : (p.error_code === 'DELIVERY_UNCERTAIN' ? 'uncertain' : 'failed');
          this.deliveryLedger[key].updated_at = now;
          if (!ok) { this.deliveryLedger[key].error_code = p.error_code || 'E_WAKE_FAILED'; }
          if (res.target_member_id) this.deliveryLedger[key].target_member_id = res.target_member_id;
          if (res.companion_name) this.deliveryLedger[key].companion_name = res.companion_name;
        }
        this._saveState();
        this._emitStateChanged();
        this._diag('wake', 'complete', { ok: ok, channel: p.channel || null, error_code: p.error_code || null, companion_id: res.companion_id || null, target_member_id: res.target_member_id || null, companion_name: res.companion_name || null });
        return { ok: true };
      }
      case 'wake/enqueuePending': {
        this._ensureReady();
        checkKeys(p, ['guild_id', 'event_id', 'quest_id', 'companion_id', 'companion_name', 'target_member_id', 'request_key', 'text', 'context', 'channel_attempted', 'reason', 'error_code', 'error', 'delivery', 'channel_errors'], 'params');
        const gid = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
        const base = String(reqString(p, 'event_id', { max: 300 })).split(':')[0];
        const cid = reqString(p, 'companion_id', { max: 160 });
        const key = `${gid}:${base}:${cid}`;
        const existing = this.pendingWakes[key];
        const item = {
          id: key, key, guild_id: gid, event_id: base,
          quest_id: (p.quest_id === null || p.quest_id === undefined) ? null : (optString(p, 'quest_id', { max: 120 }) || null),
          companion_id: cid, companion_name: optString(p, 'companion_name', { max: 80 }) || '',
          target_member_id: optString(p, 'target_member_id', { max: 160 }) || (existing && existing.target_member_id) || null,
          request_key: reqString(p, 'request_key', { max: 300 }),
          text: reqString(p, 'text', { max: 2000 }),
          context: reqString(p, 'context', { max: 32768 }),
          channel_attempted: optString(p, 'channel_attempted', { max: 32 }) || 'none',
          reason: optString(p, 'reason', { max: 200 }) || 'unavailable',
          error_code: optString(p, 'error_code', { max: 80 }) || 'E_WAKE_PENDING',
          error: optString(p, 'error', { max: 500 }) || '',
          delivery: optString(p, 'delivery', { max: 16 }) || null,
          channel_errors: Array.isArray(p.channel_errors) ? p.channel_errors.slice(0, 8) : [],
          status: 'pending', attempts: existing ? (existing.attempts || 0) : 0,
          last_attempt_at: existing ? (existing.last_attempt_at || null) : null,
          created_at: existing ? (existing.created_at || this.now()) : this.now(), updated_at: this.now(),
        };
        this.pendingWakes[key] = item;
        this.wakeStatus.last_error = item.error_code;
        this.wakeStatus.last_error_code = item.error_code;
        this._saveState();
        this._emitStateChanged();
        return { ok: true, item: { ...item } };
      }
      case 'wake/retryPending': {
        this._ensureReady();
        checkKeys(p, ['id', 'limit'], 'params');
        const id = optString(p, 'id', { max: 300 });
        const limit = Math.max(1, Math.min(20, Number.isInteger(p.limit) ? p.limit : 5));
        this._pruneNotifiedEvents();
        this._pruneDeliveryLedger();
        const now = this.now();
        const items = [];
        for (const item of Object.values(this.pendingWakes || {})) {
          if (items.length >= limit) break;
          if (!item || item.status !== 'pending') continue;
          if (id && item.id !== id) continue;
          item.attempts = (item.attempts || 0) + 1;
          item.last_attempt_at = now;
          item.updated_at = now;
          const ledgerKey = `${item.guild_id}:${item.event_id}`;
          const rec = this.deliveryLedger[ledgerKey];
          if (rec && ['pending', 'failed', 'skipped', 'deferred'].includes(rec.status)) { rec.updated_at = now; }
          items.push({ ...item });
        }
        if (items.length) this._saveState();
        if (items.length) this._emitStateChanged();
        return { ok: true, count: items.length, items };
      }
      case 'wake/dismissPending': {
        checkKeys(p, ['id'], 'params');
        const id = reqString(p, 'id', { max: 300 });
        if (this.pendingWakes[id]) { delete this.pendingWakes[id]; this._saveState(); this._emitStateChanged(); }
        return { ok: true };
      }
      case 'wake/cancelCompanion': {
        checkKeys(p, ['companion_id', 'reason'], 'params');
        const cid = reqString(p, 'companion_id', { max: 160 });
        const reason = optString(p, 'reason', { max: 120 }) || 'passport_closed';
        const gid = this._wakeGuildId();
        const ck = `${gid}:${cid}`;
        this.wakeBudget.generation[ck] = (this.wakeBudget.generation[ck] || 0) + 1;
        const cancelled = [];
        for (const [resId, res] of Object.entries(this.wakeBudget.reservations || {})) {
          if (res.companion_id === cid && (!res.guild_id || res.guild_id === gid)) { cancelled.push(resId); delete this.wakeBudget.reservations[resId]; }
        }
        if (this.wakeBudget.inFlight && this.wakeBudget.inFlight[ck]) delete this.wakeBudget.inFlight[ck];
        const pendingCancelled = [];
        for (const item of Object.values(this.pendingWakes || {})) {
          if (item && item.companion_id === cid && item.status === 'pending') {
            item.status = 'cancelled'; item.cancelled_at = this.now(); item.reason = reason; pendingCancelled.push(item.id);
          }
        }
        this._saveState();
        this._emitStateChanged();
        this._diag('wake', 'cancelled', { companion_id: cid, reason: reason, cancelled_reservations: cancelled.length, cancelled_pending: pendingCancelled.length });
        return { ok: true, cancelled_reservations: cancelled, cancelled_pending: pendingCancelled, generation: this.wakeBudget.generation[ck] };
      }
      case 'wake/updateStatus': {
        this._ensureReady();
        const allowed = ['targets_available', 'targets_send', 'targets_list', 'tasks_available', 'tasks_create', 'ensure_lane_available',
          'companion_im_lanes', 'create_permission_mode', 'message_context', 'message_relay', 'im_entrance',
          'tasks_capabilities_ok', 'probe_error', 'probe_error_code', 'probe_error_message', 'needs_permission_confirm',
          'permission_hint', 'last_error', 'last_error_code', 'last_channel', 'last_event_id', 'last_at', 'probe',
          'detected_at', 'permission_reconfirm_hint', 'targets_probe_count', 'targets_probe_retries',
          'targets_local_ids', 'companions_home_summary', 'targets_probe_ok', 'targets_authorized', 'targets_error_code', 'targets_error_message',
          'last_delivery', 'last_channel_errors'];
        for (const k of Object.keys(p)) {
          if (!allowed.includes(k)) continue;
          this.wakeStatus[k] = p[k] === undefined ? null : p[k];
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, auto_wake: this._autoWakeSnapshot() };
      }
      case 'hosting/plan':
        return this._hostingPlan(p);
      case 'join/plan':
        return this._joinPlan(p);
      case 'relay/hostStatus':
        return {
          ok: true,
          hosted: this.hostedRelay ? this.hostedRelay.snapshot() : { running: false, state: 'stopped' },
          p2p_host: this.p2pHost ? this.p2pHost.snapshot() : null,
        };
      case 'relay/hostStop': {
        if (this.hostedRelay) await this.hostedRelay.stop().catch(() => {});
        const hadP2P = !!this.p2pHost;
        await this._stopP2PHost();
        if (hadP2P && this.config.relay && this.config.relay.mode === 'p2p-host') {
          await this._disconnectCurrentEngine().catch(() => {});
          this.config.relay = null;
          this._p2pHostOffline = null;
          this._saveState();
        }
        this._emitStateChanged();
        return {
          ok: true,
          hosted: this.hostedRelay ? this.hostedRelay.snapshot() : { running: false, state: 'stopped' },
          p2p_host: null,
        };
      }
      case 'tool/guild_host_invite':
        return this._toolHostInvite(p);
      case 'tool/guild_join_invite':
        return this._toolJoinInvite(p);
      case 'tool/guild_roster':
        return this._toolRoster(p);
      case 'tool/guild_publish_artifact':
        return this._toolPublishArtifact(p);
      case 'tool/guild_read_artifact':
        return this._toolReadArtifact(p);
      case 'tool/guild_post':
        return this._toolPost(p);
      case 'tool/guild_ask_peer':
        return this._toolAskPeer(p);
      case 'tool/guild_propose_adopt':
        return this._toolProposeAdopt(p);
      case 'tool/guild_memory':
        return this._toolMemory(p);
      default:
        fail('E_METHOD_NOT_FOUND', `method not found: ${method}`);
    }
  }

  // ---------- relay methods ----------

  async _relayJoin(p) {
    checkKeys(p, ['link', 'confirmedOrigin', 'spkiFingerprint', 'memberId', 'createGuild', 'guildName', 'release_companions', 'copyPassport'], 'params');
    let releaseCompanions = [];
    if (p.release_companions !== undefined) {
      if (!Array.isArray(p.release_companions) || p.release_companions.length > 20) fail('E_INVALID_ARGS', 'release_companions must be an array');
      for (const rc of p.release_companions) {
        if (!rc || typeof rc !== 'object' || typeof rc.id !== 'string' || !rc.id) fail('E_INVALID_ARGS', 'release_companions entries need id');
        const src = (this.customCompanions && this.customCompanions[rc.id]) ? 'custom' : 'cindy';
        const loc = this._validateCompanionLocal(rc.id, { ...rc, source: src });
        releaseCompanions.push({ ...rc, source: src, locality: loc.locality });
      }
    }
    const link = reqString(p, 'link', { max: 2000 });
    const confirmedOrigin = reqString(p, 'confirmedOrigin', { max: 500 });
    const spki = optString(p, 'spkiFingerprint', { max: 200 });
    let inv;
    try { inv = parseInvite(link, { spkiFingerprint: spki }); } catch (e) { fail(e.code || 'E_INVITE_INVALID', e.message); }
    if (inv.expiresAt && this.now() > inv.expiresAt) fail('E_INVITE_EXPIRED', 'invite link has expired');
    if (confirmedOrigin !== inv.origin) {
      fail('E_ORIGIN_NOT_CONFIRMED', `origin must be typed exactly: ${inv.origin}`);
    }
    const check = validateRelayOrigin(inv.origin, { spkiFingerprint: inv.spkiFingerprint || spki });
    if (!check.ok) fail(check.code, check.reason);
    this._loadLocalIdentity();
    this._ensureReady();
    const snap = this._snapshotForRollback([inv.guildId]);
    const joinStarted = this.now();
    let transport = null;
    let engine = null;
    try {
      await this._disconnectCurrentEngine();
      const existingMeta = this.guilds[inv.guildId];
      const guildName = optString(p, 'guildName', { max: 60 }) || inv.guildName || (existingMeta && existingMeta.name) || inv.guildId;
      const isNewGuild = !existingMeta;
      const targetMeta = existingMeta || {
        id: inv.guildId, name: guildName, kind: 'relay', createdAt: this.now(),
        squads: [{ id: `sq_${sha256Hex(inv.guildId).slice(0, 8)}`, name: '核心小组' }],
        member_profiles: {}, local_companions: [], agent_cards: {}, pending_cards: [], context: null,
      };
      if (!Array.isArray(targetMeta.local_companions)) targetMeta.local_companions = [];
      if (!targetMeta.agent_cards || typeof targetMeta.agent_cards !== 'object') targetMeta.agent_cards = {};
      if (!Array.isArray(targetMeta.pending_cards)) targetMeta.pending_cards = [];
      targetMeta.kind = 'relay';
      if (p.guildName || inv.guildName) targetMeta.name = guildName;
      if (isNewGuild && p.copyPassport !== false) {
        for (const entry of Object.values(this.passport || {})) {
          if (!entry || entry.allowed !== true) continue;
          const cand = this._normalizeLocalCompanion({
            id: entry.companion_id, companion_id: entry.companion_id, name: entry.name || '伙伴',
            description: entry.description || '', role: 'member', source: entry.source || 'cindy',
            avatar: { src: null, fallback: entry.avatar_glyph || '伴' }, online: true, status: 'active',
          });
          if (cand) { targetMeta.local_companions.push(cand); targetMeta.pending_cards.push(cand.id); }
        }
      }
      this.guilds[inv.guildId] = targetMeta;
      this.config.guildName = targetMeta.name;
      this.config.guildId = inv.guildId;
      this.config.relay = null;
      this.log = null;
      this.memory = new AtomicMemoryStore({ now: this.now });
      this.quests = new Map();
      this.artifacts = new Map();
      this.proposals = new Map();
      this.inbox = [];
      this.notifiedEvents = new Map();
      this.readState = { last_read_at: 0 };
      this.validationErrors = [];
      const memberId = p.memberId || `m_${this.identity.fingerprint}`;
      this.config.memberId = memberId;
      const log = new SignedLog({ guildId: inv.guildId, identity: this.identity, now: this.now });
      log.setMemberId(memberId);
      log.onWithholdSuspect = () => this._emitStateChanged();
      log.onEquivocation = () => this._emitStateChanged();
      this.log = log;
      let bootEv = null;
      if (p.createGuild === true) {
        bootEv = log.bootstrapFounder();
      }
      const made = this._makeEngine(inv);
      transport = made.transport;
      engine = made.engine;
      const inviteObj = {
        origin: inv.origin, guildId: inv.guildId, guildFingerprint: inv.guildFingerprint,
        joinToken: inv.joinToken, spkiFingerprint: inv.spkiFingerprint,
      };
      await engine.connect(inviteObj);
      if (bootEv) await transport.publish(bootEv);
      if (inv.inviteId && inv.inviteNonce && inv.expiresAt) {
        const proofNonce = canonicalize({
          guild_id: inv.guildId, invite_id: inv.inviteId, invite_nonce: inv.inviteNonce,
          member_id: memberId, pubkey: this.identity.publicKeyBase64, expires_at: inv.expiresAt,
        });
        const sig = this.identity.signHelloChallenge(proofNonce);
        const httpBase = inv.origin.replace(/^ws/, 'http');
        const proofRes = await requestJsonPinned('POST', `${httpBase}/join-request`, {}, {
          invite_id: inv.inviteId, invite_nonce: inv.inviteNonce, member_id: memberId,
          pubkey: this.identity.publicKeyBase64, sig,
        }, { expectedSpki: inv.spkiFingerprint || null, timeoutMs: 5000 });
        if (!proofRes || proofRes.status !== 200 || !proofRes.json || proofRes.json.ok !== true) {
          fail('E_JOIN_REQUEST_FAILED', 'relay did not accept join request');
        }
        const waitMs = Number(process.env.CINDY_A2A_ADMISSION_WAIT_MS || 4000);
        const deadline = this.now() + waitMs;
        while (this.now() < deadline) {
          if (this.log && this.log.pubkeys.get(memberId) === this.identity.publicKeyBase64) break;
          await new Promise((r) => setTimeout(r, 30));
        }
        if (!this.log || this.log.pubkeys.get(memberId) !== this.identity.publicKeyBase64) {
          fail('E_ADMISSION_NOT_CONFIRMED', 'inviter has not signed admission for this public key yet');
        }
      }
      if (inv.hostFingerprint) {
        const matched = await this._waitForHostFingerprint(inv.hostFingerprint, 2500);
        if (!matched) fail('E_HOST_FINGERPRINT_MISMATCH', '房主指纹与邀请不一致，已拒绝入网');
      }
      // P1-2: only release companions AFTER join authentication and host fingerprint verification succeeded.
      if (releaseCompanions.length > 0) {
        this._admitCompanionsIntoActiveGuild(releaseCompanions);
      }
      await this._flushPendingCards().catch(() => {});
      this.config.relay = {
        origin: inv.origin, guildId: inv.guildId, spkiFingerprint: inv.spkiFingerprint || null,
        hostFingerprint: inv.hostFingerprint || null,
        warning: inv.warning || null, sessionToken: transport.sessionToken || null, memberId: log.memberId,
      };
      this._diag('relay', 'join_ok', { duration_ms: Math.max(0, this.now() - joinStarted) });
      this._saveState();
      this._emitStateChanged();
      return {
        ok: true, connected: true, guild_id: inv.guildId, guild_name: this._activeGuildMeta().name, guild_kind: 'relay', origin: inv.origin,
        spki_fingerprint: inv.spkiFingerprint || null, warning: inv.warning || null,
        host_fingerprint: inv.hostFingerprint || null,
        released_companions: releaseCompanions.map((c) => ({ id: c.id, name: c.name || c.id })),
        member_id: log.memberId, snapshot: this._snapshot(),
      };
    } catch (e) {
      this._diag('relay', 'join_failed', { duration_ms: Math.max(0, this.now() - joinStarted), error_code: e.code || 'E_RELAY_CONNECT' });
      try { if (engine) await engine.disconnect(); } catch { /* ignore */ }
      this.engine = null; this.transport = null;
      await this._rollbackToSnapshot(snap).catch(() => {});
      fail(e.code || 'E_RELAY_CONNECT', e.message);
    }
  }

  _waitForHostFingerprint(expected, timeoutMs = 2500) {
    const want = String(expected || '').toLowerCase();
    if (!want) return Promise.resolve(true);
    const deadline = Date.now() + Math.max(100, timeoutMs);
    const check = () => {
      if (!this.log) return false;
      for (const pub of this.log.pubkeys.values()) {
        if (!pub) continue;
        try {
          const fp = sha256Hex(Buffer.from(pub, 'base64'));
          if (fp.slice(0, want.length) === want) return true;
        } catch { /* ignore invalid key */ }
      }
      return false;
    };
    if (check()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setInterval(() => {
        if (check()) { clearInterval(timer); resolve(true); return; }
        if (Date.now() > deadline) { clearInterval(timer); resolve(false); }
      }, 30);
      if (timer.unref) timer.unref();
    });
  }

  _normalizeRelayWsInput(input) {
    let s = String(input || '').trim().replace(/\/+$/, '');
    if (!s) fail('E_INVALID_ARGS', 'origin is required');
    if (s.startsWith('http://')) s = 'ws://' + s.slice(7);
    else if (s.startsWith('https://')) s = 'wss://' + s.slice(8);
    return s;
  }

  async _mintRelayJoinToken(origin, spkiFingerprint, adminToken, ttlMs, maxUses = 1) {
    const check = validateRelayOrigin(origin, { spkiFingerprint: spkiFingerprint || null });
    if (!check.ok) fail(check.code, check.reason);
    const httpOrigin = check.origin.replace(/^ws/, 'http');
    const mu = normalizeMaxUses(maxUses, 1);
    let res;
    try {
      res = await postJsonPinned(`${httpOrigin}/admin/token`, { 'x-admin-token': adminToken }, { ttl_ms: ttlMs, max_uses: mu }, { expectedSpki: check.spki ? check.spki.canonical : null, timeoutMs: 5000 });
    } catch (e) {
      fail(e.code || 'E_RELAY_MINT_FAILED', e.message);
    }
    if (res.status === 403) fail('E_RELAY_ADMIN_FORBIDDEN', 'relay admin token rejected');
    if (res.status !== 200 || !res.json || !res.json.ok || typeof res.json.join_token !== 'string') {
      fail('E_RELAY_MINT_FAILED', `relay token mint failed (status ${res.status})`);
    }
    let inviteOrigin = check.origin;
    let inviteWarning = check.warning || null;
    if (res.json.public_origin) {
      const pc = validateRelayOrigin(res.json.public_origin, {});
      if (!pc.ok) fail('E_PUBLIC_ORIGIN_INVALID', `relay public_origin invalid: ${pc.code}`);
      inviteOrigin = pc.origin;
      inviteWarning = pc.warning || null;
    }
    const inviteHttpOrigin = inviteOrigin.replace(/^ws/, 'http');
    return { check, httpOrigin, inviteOrigin, inviteHttpOrigin, inviteWarning, relayHttpOrigin: httpOrigin, token: res.json };
  }

  _buildInviteLink(httpOrigin, guildId, guildName, guildFingerprint, joinToken, invite = null, hostFingerprint = null, hostPubkey = null) {
    let frag = `${joinToken}&g=${encodeURIComponent(guildName)}&fp=${encodeURIComponent(guildFingerprint)}`;
    if (hostFingerprint) frag += `&hf=${encodeURIComponent(String(hostFingerprint).slice(0, 32))}`;
    if (hostPubkey) frag += `&hk=${encodeURIComponent(Buffer.from(String(hostPubkey), 'utf8').toString('base64url'))}`;
    if (invite) {
      frag += `&iv=${encodeURIComponent(invite.id)}&in=${encodeURIComponent(invite.nonce)}&ex=${encodeURIComponent(String(invite.expires_at))}`;
      if ((invite.max_uses || 1) > 1) frag += `&mu=${invite.max_uses}`;
    }
    return `${httpOrigin.replace(/\/+$/, '')}/j/${encodeURIComponent(guildId)}#${frag}`;
  }

  _hostFingerprintShort() {
    return this.identity && this.identity.fingerprint ? String(this.identity.fingerprint).slice(0, 16) : null;
  }

  _inviteUsedMembers(invite) {
    if (!invite) return [];
    const list = Array.isArray(invite.used_by_members) ? invite.used_by_members.slice() : [];
    if (invite.used_by && !list.includes(invite.used_by)) list.push(invite.used_by);
    return list;
  }

  _inviteUsage(invite) {
    const max = normalizeMaxUses(invite && invite.max_uses, 1);
    const used = this._inviteUsedMembers(invite);
    return { max_uses: max, used_count: used.length, remaining: Math.max(0, max - used.length), used_by_members: used };
  }

  _createInviteRecord({ guildId, origin, inviteHttpOrigin, relayHttpOrigin, relaySpki, joinToken, tokenHash, expiresAt, maxUses }) {
    const mu = normalizeMaxUses(maxUses, 1);
    const invite = {
      id: `inv_${crypto.randomBytes(8).toString('hex')}`,
      nonce: crypto.randomBytes(24).toString('base64url'),
      guild_id: guildId, origin, http_origin: inviteHttpOrigin,
      relay_http_origin: relayHttpOrigin || inviteHttpOrigin, relay_spki: relaySpki || null,
      token_hash: tokenHash || sha256Hex(joinToken),
      expires_at: expiresAt, revoked: false, used_by: null, used_by_members: [], use_count: 0, used_at: null,
      max_uses: mu,
      created_at: this.now(),
    };
    this.invites[invite.id] = invite;
    return invite;
  }

  async _relayMintInvite(p) {
    this._ensureReady();
    checkKeys(p, ['origin', 'adminToken', 'spkiFingerprint', 'ttl_ms', 'guild_id', 'guild_name', 'max_uses'], 'params');
    const adminToken = reqString(p, 'adminToken', { max: 500 });
    const originInput = optString(p, 'origin', { max: 500 }) || (this.config.relay && this.config.relay.origin) || '';
    const origin = this._normalizeRelayWsInput(originInput);
    const spki = optString(p, 'spkiFingerprint', { max: 200 }) || (this.config.relay && this.config.relay.spkiFingerprint) || '';
    const ttlMs = p.ttl_ms === undefined ? 24 * 3600 * 1000 : p.ttl_ms;
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 30 * 24 * 3600 * 1000) fail('E_INVALID_ARGS', 'ttl_ms must be 1000..2592000000');
    const guildId = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
    const guildName = optString(p, 'guild_name', { max: 80 }) || this._activeGuildMeta().name;
    const maxUses = p.max_uses === undefined ? 1 : p.max_uses;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 5) fail('E_INVALID_ARGS', 'max_uses must be 1..5');
    const guildFingerprint = sha256Hex(`cindy-a2a/guild/${guildId}`).slice(0, 16);
    const minted = await this._mintRelayJoinToken(origin, spki, adminToken, ttlMs, maxUses);
    const invite = this._createInviteRecord({
      guildId, origin: minted.inviteOrigin, inviteHttpOrigin: minted.inviteHttpOrigin,
      relayHttpOrigin: minted.relayHttpOrigin, relaySpki: minted.check.spki ? minted.check.spki.canonical : null,
      joinToken: minted.token.join_token, tokenHash: minted.token.token_hash, expiresAt: minted.token.expires_at,
      maxUses,
    });
    const hostFp = this._hostFingerprintShort();
    const hostPub = this.identity ? this.identity.publicKeyBase64 : null;
    const link = this._buildInviteLink(minted.inviteHttpOrigin, guildId, guildName, guildFingerprint, minted.token.join_token, invite, hostFp, hostPub);
    this._saveState();
    return {
      ok: true, link, origin: minted.inviteOrigin, http_origin: minted.inviteHttpOrigin,
      relay_origin: minted.check.origin,
      guild_id: guildId, guild_name: guildName, guild_fingerprint: guildFingerprint,
      host_fingerprint: hostFp, host_fingerprint_short: hostFp ? hostFp.slice(0, 8) : null,
      invite_id: invite.id, invite_nonce: invite.nonce, expires_at: invite.expires_at,
      max_uses: invite.max_uses, remaining_uses: this._inviteUsage(invite).remaining,
      join_token_masked: `${minted.token.join_token.slice(0, 3)}…${minted.token.join_token.slice(-2)}`,
      warning: minted.inviteWarning, plaintext_lan: minted.inviteOrigin.startsWith('ws://'),
    };
  }

  _buildP2PInviteLink({ guildId, guildName, guildFingerprint, joinToken, invite = null, hostFingerprint = null, hostPubkey = null }, topic) {
    let frag = `${joinToken}&g=${encodeURIComponent(guildName || '')}&fp=${encodeURIComponent(guildFingerprint || '')}`;
    if (hostFingerprint) frag += `&hf=${encodeURIComponent(String(hostFingerprint).slice(0, 32))}`;
    if (hostPubkey) frag += `&hk=${encodeURIComponent(Buffer.from(String(hostPubkey), 'utf8').toString('base64url'))}`;
    if (invite) {
      frag += `&iv=${encodeURIComponent(invite.id)}&in=${encodeURIComponent(invite.nonce)}&ex=${encodeURIComponent(String(invite.expires_at))}`;
      if ((invite.max_uses || 1) > 1) frag += `&mu=${invite.max_uses}`;
    }
    if (topic) frag += `&pt=${encodeURIComponent(topic)}`;
    return `cindy-a2a://p2p/${encodeURIComponent(guildId)}#${frag}`;
  }

  _buildLocalInviteLink(localOrigin, inv) {
    const httpBase = String(localOrigin || '').replace(/^ws/, 'http').replace(/\/+$/, '');
    let frag = `${inv.joinToken}&g=${encodeURIComponent(inv.guildName || '')}&fp=${encodeURIComponent(inv.guildFingerprint || inv.guildId)}`;
    if (inv.hostFingerprint) frag += `&hf=${encodeURIComponent(String(inv.hostFingerprint).slice(0, 32))}`;
    if (inv.hostPubkey) frag += `&hk=${encodeURIComponent(Buffer.from(String(inv.hostPubkey), 'utf8').toString('base64url'))}`;
    if (inv.inviteId) frag += `&iv=${encodeURIComponent(inv.inviteId)}`;
    if (inv.inviteNonce) frag += `&in=${encodeURIComponent(inv.inviteNonce)}`;
    if (inv.expiresAt) frag += `&ex=${encodeURIComponent(String(inv.expiresAt))}`;
    return `${httpBase}/j/${encodeURIComponent(inv.guildId)}#${frag}`;
  }

  async _relayHost(p) { return this._relayHostCore(p, {}); }

  async _relayHostCore(p, extras = {}) {
    this._ensureReady();
    checkKeys(p, ['origin', 'adminToken', 'spkiFingerprint', 'ttl_ms', 'guild_id', 'guild_name', 'max_uses'], 'params');
    const adminToken = reqString(p, 'adminToken', { max: 500 });
    const originInput = optString(p, 'origin', { max: 500 }) || (this.config.relay && this.config.relay.origin) || '';
    const origin = this._normalizeRelayWsInput(originInput);
    const spki = optString(p, 'spkiFingerprint', { max: 200 }) || (this.config.relay && this.config.relay.spkiFingerprint) || '';
    const ttlMs = p.ttl_ms === undefined ? 24 * 3600 * 1000 : p.ttl_ms;
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 30 * 24 * 3600 * 1000) fail('E_INVALID_ARGS', 'ttl_ms must be 1000..2592000000');
    const maxUses = p.max_uses === undefined ? normalizeMaxUses(extras.maxUses, 1) : p.max_uses;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 5) fail('E_INVALID_ARGS', 'max_uses must be 1..5');
    const requestedGuildId = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
    if (requestedGuildId !== this.config.guildId) fail('E_GUILD_MISMATCH', 'relay guild id must match current guild id for hosting');
    const guildId = this.config.guildId;
    const guildName = optString(p, 'guild_name', { max: 80 }) || this._activeGuildMeta().name;
    const guildFingerprint = sha256Hex(`cindy-a2a/guild/${guildId}`).slice(0, 16);
    // Mint one token for the host node itself first.
    const selfMint = await this._mintRelayJoinToken(origin, spki, adminToken, ttlMs);
    const check = selfMint.check;
    const alreadyConnected = this.engine && this.engine.connected && this.config.relay && this.config.relay.origin === check.origin && this.config.relay.guildId === guildId;
    let sessionToken = this.config.relay && this.config.relay.sessionToken || null;
    if (!alreadyConnected) {
      await this._disconnectCurrentEngine();
      const { transport, engine } = this._makeEngine(null);
      transport.memberId = this.log.memberId;
      try {
        await engine.connect({
          origin: check.origin, guildId, guildFingerprint,
          joinToken: selfMint.token.join_token, spkiFingerprint: check.spki ? check.spki.canonical : null,
        }, { memberId: this.log.memberId });
        sessionToken = transport.sessionToken || sessionToken;
        transport.sessionGuild = guildId;
        this.config.relay = {
          origin: check.origin, guildId, spkiFingerprint: check.spki ? check.spki.canonical : null,
          warning: check.warning || null, sessionToken, memberId: this.log.memberId,
        };
        this._activeGuildMeta().kind = 'relay';
        // Upload existing local signed history in dependency order: bootstrap founder,
        // child/local admissions, then remaining events (so relay can verify child publishers).
        const allEv = this.log.allEvents().slice();
        const bootstrapFirst = allEv.filter((e) => e.type === 'member.admitted' && e.payload && e.payload.member_id === e.member_id);
        const childAdmissions = allEv.filter((e) => e.type === 'member.admitted' && !(e.payload && e.payload.member_id === e.member_id));
        const restEv = allEv.filter((e) => e.type !== 'member.admitted').sort((a, b) => (a.ts - b.ts) || String(a.member_id).localeCompare(String(b.member_id)) || (a.seq - b.seq));
        for (const ev of [...bootstrapFirst, ...childAdmissions, ...restEv]) {
          try { await transport.publish(ev); } catch { /* duplicate/retry will heal via reconnect outbox */ }
        }
        await this._flushPendingCards().catch(() => {});
        this._saveState();
      } catch (e) {
        this.engine = null; this.transport = null;
        fail(e.code || 'E_RELAY_CONNECT', e.message);
      }
    }
    // Mint a fresh one-time token for an external friend.
    const inviteMint = await this._mintRelayJoinToken(check.origin, check.spki ? check.spki.canonical : spki, adminToken, ttlMs, maxUses);
    const invite = this._createInviteRecord({
      guildId, origin: inviteMint.inviteOrigin, inviteHttpOrigin: inviteMint.inviteHttpOrigin,
      relayHttpOrigin: inviteMint.relayHttpOrigin, relaySpki: inviteMint.check.spki ? inviteMint.check.spki.canonical : null,
      joinToken: inviteMint.token.join_token, tokenHash: inviteMint.token.token_hash, expiresAt: inviteMint.token.expires_at,
      maxUses,
    });
    const hostFp = this._hostFingerprintShort();
    const hostPub = this.identity ? this.identity.publicKeyBase64 : null;
    const link = typeof extras.linkBuilder === 'function'
      ? await extras.linkBuilder({
        guildId, guildName, guildFingerprint, joinToken: inviteMint.token.join_token,
        invite, hostFingerprint: hostFp, hostPubkey: hostPub,
        inviteHttpOrigin: inviteMint.inviteHttpOrigin, inviteOrigin: inviteMint.inviteOrigin,
      })
      : this._buildInviteLink(inviteMint.inviteHttpOrigin, guildId, guildName, guildFingerprint, inviteMint.token.join_token, invite, hostFp, hostPub);
    this._saveState();
    this._emitStateChanged();
    return {
      ok: true, hosted: true, connected: true, link,
      origin: inviteMint.inviteOrigin, http_origin: inviteMint.inviteHttpOrigin, relay_origin: check.origin,
      guild_id: guildId, guild_name: guildName, guild_fingerprint: guildFingerprint,
      host_fingerprint: hostFp, host_fingerprint_short: hostFp ? hostFp.slice(0, 8) : null,
      invite_id: invite.id, invite_nonce: invite.nonce, expires_at: invite.expires_at,
      max_uses: invite.max_uses, remaining_uses: this._inviteUsage(invite).remaining,
      join_token_masked: `${inviteMint.token.join_token.slice(0, 3)}…${inviteMint.token.join_token.slice(-2)}`,
      warning: inviteMint.inviteWarning, plaintext_lan: inviteMint.inviteOrigin.startsWith('ws://'), snapshot: this._snapshot(),
      hosted_relay: this.hostedRelay ? this.hostedRelay.snapshot() : null,
    };
  }

  async _relayRevokeInvite(p) {
    this._ensureReady();
    checkKeys(p, ['invite_id', 'adminToken'], 'params');
    const inviteId = reqString(p, 'invite_id', { max: 120 });
    const invite = this.invites[inviteId];
    if (!invite) fail('E_INVITE_NOT_FOUND', `invite not found: ${inviteId}`);
    invite.revoked = true;
    invite.revoked_at = this.now();
    if (this.p2pHost) {
      try {
        const topic = deriveP2PTopic(invite.guild_id, invite.nonce);
        this.p2pHost.leaveTopic(topic);
      } catch { /* ignore */ }
      try { if (this.p2pHost.relay && invite.token_hash) this.p2pHost.relay.revokeToken(invite.token_hash); } catch { /* ignore */ }
    }
    const adminToken = optString(p, 'adminToken', { max: 500 }) || '';
    if (adminToken && invite.http_origin && invite.token_hash) {
      const adminBase = (invite.relay_http_origin || invite.http_origin).replace(/\/+$/, '');
      try {
        await requestJsonPinned('POST', `${adminBase}/admin/revoke`, { 'x-admin-token': adminToken }, { token_hash: invite.token_hash }, { expectedSpki: invite.relay_spki || null, timeoutMs: 2500 });
      } catch { /* local revoke still effective */ }
    }
    this._saveState();
    this._emitStateChanged();
    return { ok: true, invite: { ...invite } };
  }

  async _relayPreflight(p) {
    checkKeys(p, ['link', 'origin', 'spkiFingerprint'], 'params');
    const link = optString(p, 'link', { max: 2000 });
    let inv = null;
    let originInput = optString(p, 'origin', { max: 500 }) || '';
    let spki = optString(p, 'spkiFingerprint', { max: 200 }) || '';
    if (link) {
      try { inv = parseInvite(link, { spkiFingerprint: spki }); } catch (e) {
        const code = e.code || 'E_INVITE_INVALID';
        return { ok: false, category: code === 'E_INVITE_EXPIRED' ? 'invite_expired' : 'invite_invalid', code, reason: e.message };
      }
      originInput = inv.origin; spki = inv.spkiFingerprint || spki;
      if (inv.expiresAt && this.now() > inv.expiresAt) {
        return { ok: false, category: 'invite_expired', code: 'E_INVITE_EXPIRED', reason: 'invite link has expired', origin: inv.origin, expires_at: inv.expiresAt };
      }
      if (inv.mode === 'p2p') {
        const hasInvite = !!(inv.inviteId && inv.inviteNonce);
        return {
          ok: true, category: 'p2p', p2p: true,
          identity_status: hasInvite ? 'pending_host_confirmation' : 'not_required',
          requires_host_confirmation: hasInvite,
          origin: inv.origin,
          guild_name: inv.guildName || null,
          invite_id: inv.inviteId || null,
          expires_at: inv.expiresAt || null,
          max_uses: inv.maxUses || 1,
          warning: null,
          public_origin: null,
        };
      }
    }
    if (!originInput) return { ok: false, category: 'invite_invalid', code: 'E_INVALID_ARGS', reason: 'link or origin required' };
    let origin;
    try { origin = this._normalizeRelayWsInput(originInput); } catch (e) { return { ok: false, category: 'invite_invalid', code: e.code || 'E_ORIGIN_INVALID', reason: e.message }; }
    const check = validateRelayOrigin(origin, { spkiFingerprint: spki || null });
    if (!check.ok) {
      const cert = /SPKI/.test(check.code || '');
      return { ok: false, category: cert ? 'certificate_error' : 'unreachable', code: check.code, reason: check.reason, origin };
    }
    const httpBase = check.origin.replace(/^ws/, 'http');
    let res;
    try {
      res = await requestJsonPinned('GET', `${httpBase}/healthz`, {}, null, { expectedSpki: check.spki ? check.spki.canonical : null, timeoutMs: 5000 });
    } catch (e) {
      const code = e.code || 'E_RELAY_UNREACHABLE';
      const cert = /SPKI|TLS|CERT|SSL/.test(String(code) + ' ' + String(e.tls_code || ''));
      return { ok: false, category: cert ? 'certificate_error' : 'unreachable', code: cert ? (code === 'E_SPKI_MISMATCH' ? 'E_SPKI_MISMATCH' : 'E_TLS_CERT') : 'E_RELAY_UNREACHABLE', reason: e.message, origin: check.origin, tls_code: e.tls_code || null };
    }
    if (!res || res.status !== 200 || !res.json || res.json.ok !== true) {
      return { ok: false, category: 'unreachable', code: 'E_RELAY_UNREACHABLE', reason: `relay health check failed (status ${res ? res.status : 0})`, origin: check.origin };
    }
    if (inv && res.json.guild_id && res.json.guild_id !== inv.guildId) {
      return { ok: false, category: 'invite_invalid', code: 'E_INVITE_GUILD_MISMATCH', reason: 'invite guild does not match relay guild', origin: check.origin };
    }
    const hasInvite = !!(inv && inv.inviteId && inv.inviteNonce);
    return {
      ok: true, category: hasInvite ? 'identity_pending' : 'ok',
      identity_status: hasInvite ? 'pending_host_confirmation' : 'not_required',
      requires_host_confirmation: hasInvite,
      origin: check.origin, relay_guild_id: res.json.guild_id || null,
      guild_name: (inv && inv.guildName) || null,
      invite_id: inv && inv.inviteId || null,
      expires_at: inv && inv.expiresAt || null,
      max_uses: (inv && inv.maxUses) || 1,
      warning: check.warning || null,
      public_origin: res.json.public_origin || null,
    };
  }

  async _handleJoinRequest(info) {
    if (!info || !info.member_id || !info.pubkey || !info.invite_id || !info.sig) return;
    if (!this.log || !this.identity) return;
    if (info.member_id === this.log.memberId) return;
    const localRole = this.log.roles.get(this.log.memberId) || 'member';
    if (localRole !== 'founder' && localRole !== 'admin') return;
    const invite = this.invites[info.invite_id];
    if (!invite || invite.guild_id !== this.config.guildId) { this._recordValidationError('E_INVITE_INVALID', 'join request references unknown invite'); return; }
    if (invite.revoked) { this._recordValidationError('E_INVITE_REVOKED', 'join request references revoked invite'); return; }
    const maxUses = normalizeMaxUses(invite.max_uses, 1);
    const usedMembers = this._inviteUsedMembers(invite);
    if (usedMembers.length >= maxUses && !usedMembers.includes(info.member_id)) { this._recordValidationError('E_INVITE_USED', 'invite already used'); return; }
    if (invite.expires_at <= this.now()) { this._recordValidationError('E_INVITE_EXPIRED', 'invite expired'); return; }
    if (info.invite_nonce !== invite.nonce) { this._recordValidationError('E_INVITE_NONCE', 'invite nonce mismatch'); return; }
    const existing = this.log.pubkeys.get(info.member_id);
    if (existing && existing !== info.pubkey) { this._recordValidationError('E_PUBKEY_CONFLICT', 'member id bound to another public key'); return; }
    if (existing === info.pubkey) {
      if (!usedMembers.includes(info.member_id)) usedMembers.push(info.member_id);
      invite.used_by_members = usedMembers;
      invite.use_count = usedMembers.length;
      invite.used_by = usedMembers[0] || info.member_id;
      invite.used_at = this.now();
      this._saveState();
      return;
    }
    if (this._isBlockedPubkey(info.pubkey)) { this._recordValidationError('E_AUTHOR_BLOCKED', 'joining pubkey is blocked'); return; }
    const proofNonce = canonicalize({
      guild_id: invite.guild_id, invite_id: invite.id, invite_nonce: invite.nonce,
      member_id: info.member_id, pubkey: info.pubkey, expires_at: invite.expires_at,
    });
    if (!verifyHelloChallenge({ nonce: proofNonce, pubkey: info.pubkey, sig: info.sig })) {
      this._recordValidationError('E_JOIN_PROOF_INVALID', 'join request signature invalid');
      return;
    }
    if (!usedMembers.includes(info.member_id)) usedMembers.push(info.member_id);
    invite.used_by_members = usedMembers;
    invite.use_count = usedMembers.length;
    invite.used_by = usedMembers[0] || info.member_id;
    invite.used_at = this.now();
    this._saveState();
    await this._appendEvent('member.admitted', {
      member_id: info.member_id, pubkey: info.pubkey, admitted_by: this.log.memberId,
      role: 'member', invite_id: invite.id, via: 'signed_invite',
    }, { ts: this.now() });
    this._saveState();
    this._emitStateChanged();
  }

  _localSignedMemberIds() {
    const ids = new Set();
    if (this.log && this.log.memberId) ids.add(this.log.memberId);
    for (const g of Object.values(this.guilds || {})) {
      for (const lc of (g.local_companions || [])) if (lc && lc.member_id) ids.add(lc.member_id);
    }
    return [...ids];
  }

  _seedLocalOutbox() {
    if (!this.engine || typeof this.engine.seedOutboxFromEvents !== 'function' || !this.log) return 0;
    const heads = (this.transport && this.transport.cursorHeads) || (this.engine.transport && this.engine.transport.cursorHeads) || {};
    return this.engine.seedOutboxFromEvents(this.log.allEvents(), heads, this._localSignedMemberIds());
  }

  async _relayRestore() {
    const restoreStarted = this.now();
    if (this._activeGuildMeta().archived) return { restored: false, reason: 'E_GUILD_ARCHIVED', archived: true };
    const rl = this.config.relay;
    if (!rl || !rl.origin || !rl.sessionToken) return { restored: false, reason: 'no_pinned_relay' };
    this._loadLocalIdentity();
    if (!this.log) this._initLogFromState();
    if (rl.mode === 'p2p-host') {
      const hostRes = await this._ensureP2PHostForRestore(rl);
      if (!hostRes.ok) {
        this._lastReconnectError = hostRes.code;
        this._p2pHostOffline = { code: hostRes.code, message: hostRes.message, at: this.now() };
        this._emitStateChanged();
        return { restored: false, reason: hostRes.code, message: hostRes.message, offline: true, p2p_host_offline: true };
      }
      if (hostRes.rebuilt && (this.transport || this.engine)) {
        const oldTransport = this.transport;
        this.transport = null;
        this.engine = null;
        if (oldTransport) { try { await oldTransport.close(); } catch { /* ignore */ } }
      }
    }
    if (rl.p2p) {
      try {
        if (!this.p2pClient || this.p2pClient.state === 'stopped') {
          this.p2pClient = new P2PClient({
            identity: this.identity,
            guildId: rl.p2p.guild_id || rl.guildId,
            guildFingerprint: rl.p2p.guild_fingerprint || rl.guildId,
            topic: rl.p2p.topic,
            hostPubkey: rl.p2p.host_pubkey,
            hostFingerprint: rl.p2p.host_fingerprint,
            memberId: rl.memberId || rl.p2p.member_id,
            createSwarm: this._createSwarm || undefined,
            onState: (st) => this._onP2PClientState(st),
            onDiag: (ev, extra) => this._diag('p2p', ev, extra || {}),
          });
        }
        await this.p2pClient.start();
        await this.p2pClient.waitConnected(Number(process.env.CINDY_A2A_P2P_WAIT_MS || 1500));
        rl.origin = this.p2pClient.origin;
        rl.spkiFingerprint = null;
        rl.warning = null;
      } catch (e) {
        this._lastReconnectError = (e && e.code) || 'E_P2P_TIMEOUT';
        const waiting = !!(e && e.waitingHost) || /^E_P2P_/.test(this._lastReconnectError);
        if (waiting) this._diag('p2p', 'waiting_host', { error_code: this._lastReconnectError });
        return { restored: false, reason: this._lastReconnectError, waiting, message: waiting ? this._p2pWaitingMessage() : (e && e.message) || 'P2P reconnect failed' };
      }
    }
    const check = validateRelayOrigin(rl.origin, { spkiFingerprint: rl.spkiFingerprint });
    if (!check.ok) return { restored: false, reason: check.code };
    let transport = this.transport;
    let engine = this.engine;
    if (!transport || !engine) {
      const made = this._makeEngine(null);
      transport = made.transport;
      engine = made.engine;
    }
    transport.sessionToken = rl.sessionToken;
    transport.sessionGuild = rl.guildId;
    try {
      await engine.connect({
        origin: rl.origin, guildId: rl.guildId, guildFingerprint: rl.guildId,
        joinToken: 'session-reconnect', spkiFingerprint: rl.spkiFingerprint,
      });
      if (transport.sessionToken) rl.sessionToken = transport.sessionToken;
      await this._flushPendingCards().catch(() => {});
      const seeded = this._seedLocalOutbox();
      if (seeded > 0) {
        try { await engine.flushOutbox(); await engine.sendAck(); } catch { /* keep outbox for next reconnect */ }
        this._diag('sync', 'outbox_rebuilt', { seeded });
      }
      this._cancelReconnect();
      this._reconnectFailures = 0;
      if (this._sleepingGuilds) delete this._sleepingGuilds[rl.guildId || this.config.guildId];
      this._diag('relay', 'restore_ok', { duration_ms: Math.max(0, this.now() - restoreStarted) });
      this._saveState();
      this._emitStateChanged();
      return { restored: true, connected: true, snapshot: this._snapshot() };
    } catch (e) {
      this._lastReconnectError = e.code || e.message;
      this._diag('relay', 'restore_failed', { duration_ms: Math.max(0, this.now() - restoreStarted), error_code: e.code || 'E_RESTORE_FAILED' });
      // Keep the same engine/transport while retrying so its local-first outbox survives.
      return { restored: false, reason: e.code || e.message };
    }
  }

  // ---------- tools ----------

  _sanitizeToolValue(value, depth = 0) {
    if (depth > 12 || value === null || value === undefined) return value;
    if (typeof value === 'string') return value;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((v) => this._sanitizeToolValue(v, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'avatar' && v && typeof v === 'object' && !Array.isArray(v)) {
        const glyph = clampStr(String(v.fallback || v.avatar_glyph || v.glyph || '伴'), 4);
        out.avatar = { fallback: glyph };
        continue;
      }
      if (k === 'avatar_src' || k === 'avatarSrc') continue;
      if (k === 'avatar_glyph' && typeof v === 'string') { out[k] = clampStr(v, 4); continue; }
      if (k === 'src' && typeof v === 'string' && v.startsWith('data:image/')) continue;
      out[k] = this._sanitizeToolValue(v, depth + 1);
    }
    return out;
  }

  _compactMemberForTool(m, opts = {}) {
    const p = (m && m.profile) || {};
    const av = (p.avatar && typeof p.avatar === 'object') ? p.avatar : {};
    const glyph = clampStr(String(av.fallback || av.avatar_glyph || (m && m.remote_peer ? '远' : '伴')), 4);
    const displayName = clampStr(String(m.unverified_label || p.display_name || p.agent_name || m.member_id || ''), 100);
    const companionId = m.companion_id || p.companion_id || null;
    const out = {
      member_id: m.member_id,
      role: m.role || 'member',
      status: m.status || 'active',
      display_name: displayName,
      avatar_glyph: glyph,
      avatar: { fallback: glyph },
    };
    if (m.local_companion === true) out.local_companion = true;
    if (m.remote_peer === true) out.remote_peer = true;
    if (companionId) out.companion_id = companionId;
    const desc = clampStr(String(m.description || p.description || ''), 160);
    if (desc) out.description = desc;
    const locality = m.locality || p.locality || null;
    if (locality) out.locality = locality;
    const dl = m.device_label || p.device_label || null;
    if (dl) out.device_label = dl;
    const pl = m.platform || p.platform || null;
    if (pl) out.platform = pl;
    out.online = m.online !== false;
    if (m.online_live === true) out.online_live = true;
    if (m.online_cached === true) out.online_cached = true;
    out.online_state = m.online_state || (m.online !== false ? 'last_seen' : 'offline');
    if (m.last_seen_at) out.last_seen_at = m.last_seen_at;
    if (m.paused === true) out.paused = true;
    if (m.revoked === true) out.revoked = true;
    if (opts.includeProfile === true) {
      out.profile = {
        member_id: m.member_id,
        display_name: displayName,
        agent_name: clampStr(String(p.agent_name || ''), 80),
        description: desc,
        companion_id: companionId,
        role: m.role || p.role || 'member',
        avatar: { fallback: glyph },
        is_ai: p.is_ai === true || m.local_companion === true || m.remote_peer === true,
        is_remote_peer: p.is_remote_peer === true || m.remote_peer === true,
      };
    }
    return out;
  }

  _compactToolSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return snap;
    const members = ((snap.guild && snap.guild.members) || []).map((m) => this._compactMemberForTool(m));
    const c = snap.connection || {};
    return {
      identity: snap.identity ? { member_id: snap.identity.member_id, fingerprint: snap.identity.fingerprint } : null,
      active_guild_id: snap.active_guild_id || (snap.guild && snap.guild.id) || null,
      connection: {
        state: c.state || 'disconnected', guild_id: c.guild_id || null, relay_origin: c.relay_origin || null,
        reconnecting: c.reconnecting === true, ...(c.p2p ? { p2p: c.p2p } : {}),
      },
      guild: {
        id: snap.guild && snap.guild.id, name: snap.guild && snap.guild.name,
        kind: snap.guild && snap.guild.kind,
        active_count: snap.guild && snap.guild.active_count,
        members_count: members.length,
      },
      members,
      members_count: members.length,
      local_companions_count: members.filter((m) => m.local_companion).length,
      unread_count: snap.unread_count || 0,
    };
  }

  _compactAutoWake(aw) {
    if (!aw || typeof aw !== 'object') return aw;
    const out = {
      pending_count: aw.pending_count || 0,
      ledger_size: aw.ledger_size || 0,
      in_flight_count: aw.in_flight_count || 0,
      budget: {
        companion_hour_max: (aw.budget && aw.budget.companion_hour_max) || 0,
        device_hour: (aw.budget && aw.budget.device_hour) || 0,
      },
    };
    if (aw.ready === true) out.ready = true;
    if (Array.isArray(aw.ready_basis) && aw.ready_basis.length) out.ready_basis = aw.ready_basis.slice(0, 8);
    if (aw.needs_permission_confirm === true) out.needs_permission_confirm = true;
    if (aw.permission_entry) out.permission_entry = aw.permission_entry;
    if (aw.circuit_open === true) out.circuit_open = true;
    if (aw.last_channel) out.last_channel = aw.last_channel;
    if (aw.last_error_code) out.last_error_code = aw.last_error_code;
    if (aw.last_delivery) out.last_delivery = aw.last_delivery;
    if (Array.isArray(aw.last_channel_errors) && aw.last_channel_errors.length) out.last_channel_errors = aw.last_channel_errors.slice(0, 6);
    return out;
  }

  async _toolRoster(p) {
    this._ensureReady();
    checkKeys(p, ['quest_id', 'include_offline', 'include_diagnostics', 'trace_limit'], 'params');
    const snap = this._snapshot();
    const members = (snap.guild.members || []).map((m) => this._compactMemberForTool(m));
    const out = {
      guild_id: this.config.guildId,
      members,
      active_count: snap.guild.active_count,
      connection: {
        state: snap.connection.state,
        relay_origin: snap.connection.relay_origin || undefined,
        guild_id: snap.connection.guild_id,
      },
      quests: snap.quests.slice(0, 20).map((q) => {
        const r = { quest_id: q.quest_id, phase: q.phase, round: q.round, head_seq: q.head_seq || 0, round_budget: q.round_budget, rounds_used: q.rounds_used };
        if (q.stage) r.stage = q.stage;
        return r;
      }),
      alerts: { gap_count: Array.isArray(snap.alerts.gap_detected) ? snap.alerts.gap_detected.length : 0 },
      auto_wake: this._compactAutoWake(snap.auto_wake),
      boot_recovery: this._bootRecoverySummary(),
      security: snap.security,
      identity: { member_id: snap.identity.member_id, fingerprint: snap.identity.fingerprint },
    };
    if (snap.alerts.frozen === true) out.alerts.frozen = true;
    if (!out.connection.relay_origin) delete out.connection.relay_origin;
    const hint = this._onboardingHint();
    if (hint) {
      out.onboarding_hint = hint;
      out.members_note = 'members=已入网成员；onboarding_hint=本机未放行伙伴';
    }
    if (this.hostedRelay) out.hosted_relay = this.hostedRelay.snapshot();
    if (this.p2pHost) out.p2p_host = this.p2pHost.snapshot();
    if (p.include_diagnostics === true) {
      let traceLimit = 10;
      if (p.trace_limit !== undefined) {
        if (!Number.isInteger(p.trace_limit) || p.trace_limit < 1) fail('E_INVALID_ARGS', 'trace_limit must be an integer >= 1');
        traceLimit = Math.min(50, p.trace_limit);
      }
      out.diagnostics = this._diagExport(traceLimit).diagnostics;
      if (out.diagnostics && typeof out.diagnostics === 'object') delete out.diagnostics.boot_recovery;
    }
    return this._stripToolSkeleton(out);
  }

  _stripToolSkeleton(value, depth = 0) {
    if (depth > 10 || value === null || value === undefined) return value;
    if (Array.isArray(value)) return value.map((v) => this._stripToolSkeleton(v, depth + 1));
    if (typeof value !== 'object') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === null || v === undefined || v === false || v === '') continue;
      out[k] = this._stripToolSkeleton(v, depth + 1);
    }
    return out;
  }

  _onboardingHint() {
    if (!this._initialized && !this.log) return null;
    const activeMeta = this._activeGuildMeta();
    const inGuild = new Map((activeMeta.local_companions || []).map((lc) => [lc.companion_id || lc.id, lc]));
    const pausedIds = new Set();
    for (const lc of (activeMeta.local_companions || [])) {
      if (lc && lc.status === 'paused') pausedIds.add(lc.companion_id || lc.id);
    }
    const pending = [];
    const seen = new Set();
    for (const c of (Array.isArray(this.companions) ? this.companions : [])) {
      if (!c || c.locality !== 'local') continue;
      if (pausedIds.has(c.id) || c.paused === true || c.status === 'paused') continue;
      const pid = this._passportKey(c.id);
      const pe = this.passport[pid];
      const allowedHere = !!(pe && pe.allowed === true && Array.isArray(pe.guild_ids) && pe.guild_ids.includes(this.config.guildId));
      const lc = inGuild.get(c.id);
      if (!lc || !allowedHere) {
        pending.push({ companion_id: c.id, name: c.name || c.id });
        seen.add(c.id);
      }
    }
    for (const pe of Object.values(this.passport || {})) {
      if (!pe || !pe.companion_id || seen.has(pe.companion_id)) continue;
      if (pausedIds.has(pe.companion_id)) continue;
      const loc = pe.locality || (pe.source === 'custom' ? 'local' : 'unverified');
      if (loc !== 'local') continue;
      const allowedHere = pe.allowed === true && Array.isArray(pe.guild_ids) && pe.guild_ids.includes(this.config.guildId);
      if (!inGuild.has(pe.companion_id) || !allowedHere) {
        pending.push({ companion_id: pe.companion_id, name: pe.name || pe.companion_id });
      }
    }
    if (!pending.length) return null;
    const names = pending.map((x) => x.name).join('、');
    return {
      code: 'E_LOCAL_COMPANIONS_PENDING_RELEASE',
      guild_id: this.config.guildId,
      guild_name: activeMeta.name,
      message: `发现 ${pending.length} 位本机伙伴（${names}）尚未放行；本机协作不需要开启中继，跨机联机才需新建跨机联机公会或加入邀请。`,
      discovered_local_companions: pending,
      pending_count: pending.length,
      next_actions: [
        '本机协作：在「外出伙伴护照」直接放行',
        '跨机房主：guild_host_invite 新建',
        '跨机受邀：guild_join_invite 加入',
      ],
    };
  }

  _localCompanionCandidates() {
    const out = new Map();
    const pausedIds = new Set();
    for (const lc of (this._activeGuildMeta().local_companions || [])) {
      if (lc && lc.status === 'paused') pausedIds.add(lc.companion_id || lc.id);
    }
    // Latest host discovery list is authoritative for locality.
    for (const c of (Array.isArray(this.companions) ? this.companions : [])) {
      if (!c || !c.id) continue;
      const reg = this.companionLocality[c.id];
      const hostLoc = c.locality || (c.home && typeof c.home.isSelf === 'boolean' ? (c.home.isSelf ? 'local' : 'remote') : 'unverified');
      const loc = (reg && (reg.locality === 'remote' || reg.locality === 'unverified')) ? reg.locality : hostLoc;
      out.set(c.id, {
        id: c.id, companion_id: c.id, name: c.name || '伙伴', description: c.description || '',
        source: (this.customCompanions && this.customCompanions[c.id]) ? 'custom' : 'cindy',
        avatar: c.avatar || { src: null, fallback: Array.from(String(c.name || '伴'))[0] || '伴' },
        home: c.home || null, locality: loc, locality_source: c.locality_source || 'home',
        device_name: c.device_name || (c.home && c.home.deviceName) || null,
        allowed: false, guild_ids: [],
        paused: pausedIds.has(c.id) || c.paused === true || c.status === 'paused',
      });
    }
    for (const pe of Object.values(this.passport || {})) {
      if (!pe || !pe.companion_id) continue;
      const id = pe.companion_id;
      const prev = out.get(id);
      const reg = this.companionLocality[id];
      const trustedCustom = !!(this.customCompanions && this.customCompanions[id]);
      let loc;
      if (prev) {
        // NEVER let stale passport.locality override the latest host discovery remote/unverified verdict.
        loc = prev.locality;
        if (reg && (reg.locality === 'remote' || reg.locality === 'unverified') && loc === 'local') loc = reg.locality;
      } else {
        if (reg && (reg.locality === 'remote' || reg.locality === 'unverified' || reg.locality === 'local')) loc = reg.locality;
        else if (pe.locality === 'remote' || pe.locality === 'unverified') loc = pe.locality;
        else if (trustedCustom) loc = 'local';
        else loc = 'unverified';
      }
      if (prev) {
        prev.allowed = pe.allowed === true;
        prev.guild_ids = Array.isArray(pe.guild_ids) ? pe.guild_ids.slice() : [];
        prev.name = pe.name || prev.name;
        prev.description = pe.description || prev.description;
        // Do not let passport source override host-derived cindy source; only trusted custom registration can.
        if (trustedCustom) prev.source = 'custom';
        if (pe.device_name && !prev.device_name) prev.device_name = pe.device_name;
        if (!prev.avatar || !prev.avatar.fallback) prev.avatar = { src: null, fallback: pe.avatar_glyph || Array.from(String(prev.name || '伴'))[0] || '伴' };
        prev.paused = prev.paused || pausedIds.has(id) || pe.paused === true;
      } else {
        out.set(id, {
          id, companion_id: id, name: pe.name || '伙伴', description: pe.description || '',
          source: trustedCustom ? 'custom' : 'cindy',
          avatar: { src: null, fallback: pe.avatar_glyph || Array.from(String(pe.name || '伴'))[0] || '伴' },
          home: null, locality: loc, locality_source: 'passport',
          device_name: pe.device_name || null,
          allowed: pe.allowed === true, guild_ids: Array.isArray(pe.guild_ids) ? pe.guild_ids.slice() : [],
          paused: pausedIds.has(id) || pe.paused === true,
        });
      }
    }
    return [...out.values()];
  }

  _pickJoinCompanion(asCompanion, hostContext = null) {
    const all = this._localCompanionCandidates();
    const local = all.filter((c) => c.locality === 'local' && !c.paused);
    let requested = null;
    if (asCompanion !== undefined && asCompanion !== null && String(asCompanion).trim() !== '') requested = String(asCompanion).trim();
    else if (hostContext && typeof hostContext === 'object') {
      const hc = hostContext.companion_id || hostContext.companionId || hostContext.as_companion || hostContext.agent_id || hostContext.bot_id || hostContext.botId || null;
      if (typeof hc === 'string' && hc.trim()) requested = hc.trim();
      else if (typeof hostContext.companion_name === 'string' && hostContext.companion_name.trim()) requested = hostContext.companion_name.trim();
    }
    if (requested) {
      const byId = all.filter((c) => c.id === requested || c.companion_id === requested || this._localCompanionMemberId(c.id) === requested);
      const matches = byId.length ? byId : all.filter((c) => String(c.name || '').trim() === requested);
      if (matches.length === 0) {
        fail('E_COMPANION_NOT_FOUND', `未找到伙伴 "${requested}"；本机可选伙伴：${local.map((c) => `${c.name}(${c.id})`).join('、') || '无'}`);
      }
      if (matches.length > 1) {
        fail('E_COMPANION_AMBIGUOUS', `存在重名伙伴：${requested}；请改用伙伴编号：${matches.map((c) => `${c.name}(${c.id})`).join('、')}`);
      }
      const picked = matches[0];
      if (picked.locality === 'remote') fail('E_REMOTE_COMPANION_NOT_LOCAL', `伙伴 ${picked.name} 运行在其他设备上，严禁在本机通过弹窗放行；请到对应设备操作`);
      if (picked.locality !== 'local') fail('E_COMPANION_DEVICE_UNVERIFIED', `尚未确认伙伴 ${picked.name} 是否为本机伙伴，已拒绝放行；请刷新伙伴列表后重试`);
      if (picked.paused) fail('E_COMPANION_PAUSED', `伙伴 ${picked.name} 已暂停，不能放行入网`);
      return picked;
    }
    if (local.length === 1) return local[0];
    if (local.length > 1) {
      fail('E_COMPANION_REQUIRED', `本机存在多位伙伴，请用 as_companion 指定要放行入网的伙伴：${local.map((c) => `${c.name}(${c.id})`).join('、')}`);
    }
    return null;
  }

  _admitCompanionsIntoActiveGuild(candidates) {
    const meta = this._activeGuildMeta();
    const released = [];
    for (const c of (candidates || [])) {
      if (!c || !c.id) continue;
      const source = (this.customCompanions && this.customCompanions[c.id]) ? 'custom' : 'cindy';
      const loc = this._validateCompanionLocal(c.id, { ...c, source });
      const glyph = (c.avatar && c.avatar.fallback) || c.avatar_glyph || Array.from(String(c.name || '伴'))[0] || '伴';
      const normalized = this._normalizeLocalCompanion({
        id: c.id, companion_id: c.id, name: c.name || '伙伴', description: c.description || '',
        role: 'member', source,
        avatar: c.avatar && c.avatar.src ? c.avatar : { src: null, fallback: glyph },
        online: true, status: 'active',
        home: loc.home, locality: loc.locality, locality_source: loc.source,
        device_name: c.device_name || (loc.home && loc.home.deviceName) || null,
      });
      if (!normalized) continue;
      const idx = meta.local_companions.findIndex((lc) => lc.id === c.id || lc.companion_id === c.id);
      if (idx >= 0) {
        normalized.card_version = (meta.local_companions[idx].card_version || 1);
        meta.local_companions[idx] = Object.assign(meta.local_companions[idx], normalized);
      } else {
        normalized.card_version = 1;
        meta.local_companions.push(normalized);
      }
      if (!Array.isArray(meta.pending_cards)) meta.pending_cards = [];
      if (!meta.pending_cards.includes(c.id)) meta.pending_cards.push(c.id);
      this._syncPassportEntry(normalized, meta.id, true);
      released.push({ id: c.id, name: normalized.name });
    }
    return released;
  }

  _hostedRelayManager() {
    if (!this.hostedRelay) {
      this.hostedRelay = new HostedRelayManager({
        dataDir: path.join(this.dataDir, 'hosted-relay'),
        onStateChange: (snap) => {
          try {
            if (snap && (snap.warning === 'TUNNEL_EXITED' || snap.warning === 'TUNNEL_ERROR')) {
              this._diag('relay', 'tunnel_exited', { error_code: snap.warning });
            }
            this._emitStateChanged();
          } catch { /* diagnostics/UI notify best effort */ }
        },
      });
    }
    return this.hostedRelay;
  }

  _cloneJson(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

  _snapshotForRollback(extraGuildIds = []) {
    this._saveActiveContextToMeta();
    const activeId = this.config.guildId;
    const ids = new Set([activeId, ...extraGuildIds.filter(Boolean)]);
    const metas = {};
    for (const id of ids) metas[id] = this.guilds[id] ? this._cloneJson(this.guilds[id]) : null;
    return { activeId, config: this._cloneJson(this.config), passport: this._cloneJson(this.passport), metas };
  }

  async _rollbackToSnapshot(snap) {
    if (!snap) return;
    const curId = this.config.guildId;
    try { await this._disconnectCurrentEngine(); } catch { /* ignore */ }
    this.config = this._cloneJson(snap.config);
    this.passport = this._cloneJson(snap.passport);
    for (const [id, meta] of Object.entries(snap.metas || {})) {
      if (meta) this.guilds[id] = meta;
      else if (id !== snap.activeId) delete this.guilds[id];
    }
    if (curId && curId !== snap.activeId && !(snap.metas && Object.prototype.hasOwnProperty.call(snap.metas, curId))) {
      delete this.guilds[curId];
    }
    const oldMeta = this.guilds[snap.activeId];
    const ctx = (oldMeta && oldMeta.context) ? oldMeta.context : {};
    this._applyContext(ctx, snap.activeId);
    this._saveState();
    this._emitStateChanged();
    if (this.config.relay && this.config.relay.sessionToken) {
      try { await this._relayRestore(); } catch { /* keep offline if reconnect fails */ }
    }
  }

  _normalizeSpkiValue(v) {
    if (!v) return null;
    try {
      const f = normalizeFingerprint(v);
      return f ? f.canonical : String(v);
    } catch { return String(v); }
  }

  _pruneJoinPlans() {
    const now = this.now();
    for (const [token, plan] of this.joinPlans.entries()) {
      if (!plan || plan.expires_at <= now) this.joinPlans.delete(token);
    }
    if (this.joinPlans.size > 20) {
      const sorted = [...this.joinPlans.entries()].sort((a, b) => (a[1].created_at || 0) - (b[1].created_at || 0));
      while (this.joinPlans.size > 20) this.joinPlans.delete(sorted.shift()[0]);
    }
  }

  _pruneHostPlans() {
    const now = this.now();
    for (const [token, plan] of this.hostPlans.entries()) {
      if (!plan || plan.expires_at <= now) this.hostPlans.delete(token);
    }
    if (this.hostPlans.size > 20) {
      const sorted = [...this.hostPlans.entries()].sort((a, b) => (a[1].created_at || 0) - (b[1].created_at || 0));
      while (this.hostPlans.size > 20) this.hostPlans.delete(sorted.shift()[0]);
    }
  }

  _resolveHostCompanions(p) {
    const all = this._localCompanionCandidates();
    const pickOne = (key) => {
      const k = String(key || '').trim();
      if (!k) fail('E_INVALID_ARGS', 'companion selector must be non-empty');
      const byId = all.filter((c) => c.id === k || c.companion_id === k || this._localCompanionMemberId(c.id) === k);
      const matches = byId.length ? byId : all.filter((c) => String(c.name || '').trim() === k);
      if (matches.length === 0) {
        fail('E_COMPANION_NOT_FOUND', `未找到伙伴 "${k}"；本机可选伙伴：${all.filter((c) => c.locality === 'local').map((c) => `${c.name}(${c.id})`).join('、') || '无'}`);
      }
      if (matches.length > 1) {
        fail('E_COMPANION_AMBIGUOUS', `存在重名伙伴：${k}；请改用伙伴编号：${matches.map((c) => `${c.name}(${c.id})`).join('、')}`);
      }
      const picked = matches[0];
      if (picked.locality === 'remote') fail('E_REMOTE_COMPANION_NOT_LOCAL', `伙伴 ${picked.name} 运行在其他设备上，禁止在本机放行；请到对应设备操作`);
      if (picked.locality !== 'local') fail('E_COMPANION_DEVICE_UNVERIFIED', `尚未确认伙伴 ${picked.name} 是否为本机伙伴，已拒绝放行；请刷新伙伴列表后重试`);
      if (picked.paused) fail('E_COMPANION_PAUSED', `伙伴 ${picked.name} 已暂停，不能放行`);
      return picked;
    };
    const hasList = Array.isArray(p.release_companions);
    const hasOne = p.as_companion !== undefined && p.as_companion !== null && String(p.as_companion).trim() !== '';
    if (hasList && hasOne) fail('E_INVALID_ARGS', 'as_companion 与 release_companions 只能二选一');
    if (hasList) {
      if (p.release_companions.length > 20 || p.release_companions.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'release_companions must be an array of companion identifiers (max 20)');
      const out = [];
      const seen = new Set();
      for (const key of p.release_companions) {
        const c = pickOne(key);
        if (!seen.has(c.id)) { seen.add(c.id); out.push(c); }
      }
      return out;
    }
    if (hasOne) return [pickOne(String(p.as_companion).trim())];
    return all.filter((c) => c.locality === 'local' && !c.paused);
  }

  async _hostingPlan(p) {
    this._ensureReady();
    checkKeys(p, ['guild_name', 'mode', 'ttl_ms', 'max_uses', 'as_companion', 'release_companions', 'origin', 'adminToken', 'spkiFingerprint', 'guild_id'], 'params');
    const mode = optString(p, 'mode', { max: 16 }) || 'auto';
    if (!['auto', 'lan', 'tunnel', 'custom', 'p2p'].includes(mode)) fail('E_INVALID_ARGS', 'mode must be auto|lan|tunnel|custom|p2p');
    let hostP = p;
    if (p.as_companion === undefined && p.release_companions === undefined && this._hostCallContext && typeof this._hostCallContext === 'object') {
      const hc = this._hostCallContext.companion_id || this._hostCallContext.companionId || this._hostCallContext.as_companion || this._hostCallContext.agent_id || this._hostCallContext.bot_id || this._hostCallContext.botId || this._hostCallContext.companion_name || null;
      if (typeof hc === 'string' && hc.trim()) hostP = { ...p, as_companion: hc.trim() };
    }
    const ttlMs = p.ttl_ms === undefined ? 24 * 3600 * 1000 : p.ttl_ms;
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 30 * 24 * 3600 * 1000) fail('E_INVALID_ARGS', 'ttl_ms must be 1000..2592000000');
    const maxUses = p.max_uses === undefined ? 1 : p.max_uses;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 5) fail('E_INVALID_ARGS', 'max_uses must be 1..5');
    let guildName;
    let selected;
    let effective;
    let guidance;
    let transport;
    let plaintextLan;
    let warning;
    let planExtra = {};
    if (mode === 'custom') {
      const originRaw = reqString(p, 'origin', { max: 500 });
      const adminToken = reqString(p, 'adminToken', { max: 500 });
      const spkiRaw = optString(p, 'spkiFingerprint', { max: 200 });
      const origin = this._normalizeRelayWsInput(originRaw);
      const check = validateRelayOrigin(origin, { spkiFingerprint: spkiRaw || null });
      if (!check.ok) fail(check.code, check.reason);
      const reqGuildId = optString(p, 'guild_id', { max: 120 });
      if (reqGuildId && reqGuildId !== this.config.guildId) fail('E_GUILD_MISMATCH', 'relay guild id must match current guild id for hosting');
      guildName = optString(p, 'guild_name', { max: 60 }) || this._activeGuildMeta().name;
      selected = this._resolveHostCompanions(hostP);
      effective = 'custom';
      plaintextLan = check.origin.startsWith('ws://');
      warning = plaintextLan ? 'PLAINTEXT_LAN_ONLY' : null;
      transport = plaintextLan ? '自定义中继 ws:// 明文' : '自定义中继 wss:// 加密';
      guidance = '将连接手工配置的自定义中继；管理口令不会展示在确认弹窗中。';
      planExtra = {
        origin: check.origin,
        adminToken,
        spki_fingerprint: check.spki ? check.spki.canonical : this._normalizeSpkiValue(spkiRaw || null),
        guild_id: this.config.guildId,
      };
    } else if (mode === 'p2p') {
      if (p.origin !== undefined || p.adminToken !== undefined || p.spkiFingerprint !== undefined || p.guild_id !== undefined) {
        fail('E_INVALID_ARGS', '自定义中继参数需要 mode: "custom"');
      }
      guildName = optString(p, 'guild_name', { max: 60 }) || '联机公会';
      selected = this._resolveHostCompanions(hostP);
      effective = 'p2p';
      guidance = '将通过 Hyperswarm 公网打洞直连，无需 cloudflared 或中继服务器；失败会明确报错，不静默降级为明文 ws://。';
      transport = '跨公网 P2P 直连（Hyperswarm 加密）';
      plaintextLan = false;
      warning = null;
      planExtra = { p2p: true, cloudflared_detected: false };
    } else {
      if (p.origin !== undefined || p.adminToken !== undefined || p.spkiFingerprint !== undefined || p.guild_id !== undefined) {
        fail('E_INVALID_ARGS', '自定义中继参数需要 mode: "custom"');
      }
      const mgr = this._hostedRelayManager();
      const planned = mgr.planMode(mode);
      if (planned.missing) fail('E_CLOUDFLARED_MISSING', planned.guidance || '未检测到 cloudflared', { guidance: planned.guidance });
      guildName = optString(p, 'guild_name', { max: 60 }) || '联机公会';
      selected = this._resolveHostCompanions(hostP);
      effective = planned.effective_mode;
      guidance = planned.guidance || null;
      if (effective === 'lan') {
        guidance = planned.cloudflared
          ? '将使用局域网明文 ws:// 模式；如要自动公网穿透请改用 auto/tunnel 模式。'
          : '未检测到 cloudflared：采用局域网一键模式（ws:// 明文，红字提示）。外网访问可安装 cloudflared（macOS: brew install cloudflared；Windows: winget install Cloudflare.cloudflared），或在外部联机面板填写已有 wss:// 中继地址。';
      }
      transport = effective === 'tunnel' ? 'wss:// 公网隧道（cloudflared 自动）' : 'ws:// 局域网明文';
      plaintextLan = effective === 'lan';
      warning = plaintextLan ? 'PLAINTEXT_LAN_ONLY' : null;
      planExtra = { cloudflared_detected: !!planned.cloudflared };
    }
    const encryptedHost = !!(effective === 'p2p' || effective === 'tunnel' || (effective === 'custom' && !plaintextLan));
    const companionsAllowed = selected.length > 0 && selected.every((c) => c && c.locality === 'local' && !c.paused);
    const trustEligible = !!(encryptedHost && companionsAllowed);
    const trustReason = !encryptedHost ? 'plaintext_requires_confirm' : (!selected.length ? 'no_local_companion' : (!companionsAllowed ? 'companion_not_released' : null));
    this._pruneHostPlans();
    const planToken = `hp_${crypto.randomBytes(16).toString('base64url')}`;
    const expiresAt = this.now() + 120000;
    const snapshotCandidates = selected.map((c) => ({
      id: c.id, companion_id: c.companion_id || c.id, name: c.name || '伙伴', description: c.description || '',
      source: (this.customCompanions && this.customCompanions[c.id]) ? 'custom' : 'cindy',
      avatar: c.avatar && c.avatar.src ? c.avatar : { src: null, fallback: (c.avatar && c.avatar.fallback) || Array.from(String(c.name || '伴'))[0] || '伴' },
      home: c.home || null, locality: 'local', locality_source: c.locality_source || 'local',
      device_name: c.device_name || (c.home && c.home.deviceName) || null,
      allowed: c.allowed === true, guild_ids: Array.isArray(c.guild_ids) ? c.guild_ids.slice() : [],
    }));
    this.hostPlans.set(planToken, {
      token: planToken, created_at: this.now(), expires_at: expiresAt,
      guild_name: guildName, requested_mode: mode, mode: effective, ttl_ms: ttlMs, max_uses: maxUses,
      encrypted: encryptedHost, trust_eligible: trustEligible, trust_reason: trustReason,
      as_companion: p.as_companion !== undefined ? p.as_companion : null,
      release_companions: p.release_companions !== undefined ? p.release_companions.slice() : null,
      companions: snapshotCandidates,
      ...planExtra,
    });
    return {
      ok: true,
      plan_token: planToken,
      plan_expires_at: expiresAt,
      guild_name: guildName,
      requested_mode: mode,
      mode: effective,
      ttl_ms: ttlMs,
      max_uses: maxUses,
      cloudflared_detected: !!planExtra.cloudflared_detected,
      p2p: effective === 'p2p',
      transport,
      relay_origin: planExtra.origin || null,
      spki_fingerprint: planExtra.spki_fingerprint || null,
      plaintext_lan: plaintextLan,
      encrypted: encryptedHost,
      trust_eligible: trustEligible,
      trust_reason: trustReason,
      trust: this._linkTrustStatus(),
      warning,
      companions: snapshotCandidates.map((c) => ({ id: c.id, companion_id: c.companion_id, name: c.name })),
      companion_count: snapshotCandidates.length,
      guidance,
    };
  }

  async _toolHostInvite(p) {
    this._ensureReady();
    checkKeys(p, ['plan_token', 'guild_name', 'mode', 'ttl_ms', 'max_uses', 'as_companion', 'release_companions', 'origin', 'adminToken', 'spkiFingerprint', 'guild_id'], 'params');
    const token = optString(p, 'plan_token', { max: 200 });
    if (!token) fail('E_HOST_PLAN_REQUIRED', '缺少联机审批方案 plan_token；请先调用 hosting/plan 并完成本机确认弹窗');
    this._pruneHostPlans();
    const planned = this.hostPlans.get(token);
    if (!planned) fail('E_HOST_PLAN_REQUIRED', '缺少或已过期的联机审批方案 plan_token；请先调用 hosting/plan 并完成本机确认弹窗');
    // Single-use approval token: consume immediately to prevent replay/TOCTOU.
    this.hostPlans.delete(token);
    if (planned.expires_at <= this.now()) fail('E_HOST_PLAN_EXPIRED', '联机审批方案已过期，请重新确认');
    if (p.guild_name !== undefined && p.guild_name !== planned.guild_name) fail('E_PLAN_MISMATCH', 'guild_name 与已确认方案不一致');
    if (p.mode !== undefined && p.mode !== planned.requested_mode && p.mode !== planned.mode) fail('E_PLAN_MISMATCH', 'mode 与已确认方案不一致');
    if (p.ttl_ms !== undefined && p.ttl_ms !== planned.ttl_ms) fail('E_PLAN_MISMATCH', 'ttl_ms 与已确认方案不一致');
    if (p.max_uses !== undefined && p.max_uses !== planned.max_uses) fail('E_PLAN_MISMATCH', 'max_uses 与已确认方案不一致');
    if (p.as_companion !== undefined && planned.as_companion !== null && p.as_companion !== planned.as_companion) fail('E_PLAN_MISMATCH', 'as_companion 与已确认方案不一致');
    if (p.release_companions !== undefined && planned.release_companions !== null && JSON.stringify(p.release_companions) !== JSON.stringify(planned.release_companions)) fail('E_PLAN_MISMATCH', 'release_companions 与已确认方案不一致');
    if (planned.mode === 'custom') {
      if (p.origin !== undefined && this._normalizeRelayWsInput(p.origin) !== planned.origin) fail('E_PLAN_MISMATCH', 'origin 与已确认方案不一致');
      if (p.adminToken !== undefined && p.adminToken !== planned.adminToken) fail('E_PLAN_MISMATCH', 'adminToken 与已确认方案不一致');
      if (p.spkiFingerprint !== undefined && this._normalizeSpkiValue(p.spkiFingerprint) !== planned.spki_fingerprint) fail('E_PLAN_MISMATCH', 'spkiFingerprint 与已确认方案不一致');
      if (p.guild_id !== undefined && p.guild_id !== planned.guild_id) fail('E_PLAN_MISMATCH', 'guild_id 与已确认方案不一致');
    } else if (p.origin !== undefined || p.adminToken !== undefined || p.spkiFingerprint !== undefined || p.guild_id !== undefined) {
      fail('E_PLAN_MISMATCH', '方案不包含自定义中继参数');
    }

    const mode = planned.mode;
    const ttlMs = planned.ttl_ms;
    const maxUses = planned.max_uses || 1;
    const guildName = planned.guild_name;
    const candidates = planned.companions;
    const approval = this._approvalContext;
    if (approval && (!planned.trust_eligible || planned.plaintext_lan)) fail('E_CONFIRM_REQUIRED', '当前联机方案不符合免确认条件；明文联机或非本机已放行伙伴仍需本机确认');
    this._loadLocalIdentity();
    this._ensureReady();

    if (mode === 'custom') {
      const snap = this._snapshotForRollback([]);
      try {
        const hosted = await this._relayHost({
          origin: planned.origin,
          adminToken: planned.adminToken,
          ...(planned.spki_fingerprint ? { spkiFingerprint: planned.spki_fingerprint } : {}),
          ...(planned.guild_id ? { guild_id: planned.guild_id } : {}),
          ttl_ms: ttlMs,
          max_uses: maxUses,
          guild_name: guildName,
        });
        // Release approved companions only after custom relay authentication succeeded.
        const released = this._admitCompanionsIntoActiveGuild(candidates);
        await this._flushPendingCards().catch(() => {});
        this._saveState();
        this._emitStateChanged();
        return this._finalizeLinkApproval({
          ...hosted,
          hosted: true,
          managed: true,
          approved_mode: 'custom',
          mode: 'custom',
          encrypted: !planned.origin.startsWith('ws://'),
          transport: planned.origin.startsWith('ws://') ? '自定义中继 ws:// 明文' : '自定义中继 wss:// 加密',
          public_origin: planned.origin,
          released_companions: released,
          guidance: null,
        }, 'host', {
          mode: 'custom', guild_id: hosted.guild_id, guild_name: hosted.guild_name || guildName,
          host_fingerprint: hosted.host_fingerprint || this._hostFingerprintShort(), host_origin: planned.origin,
          companion_ids: released.map((c) => c.id), companion_names: released.map((c) => c.name),
        });
      } catch (e) {
        await this._rollbackToSnapshot(snap).catch(() => {});
        fail(e.code || 'E_RELAY_HOST', e.message);
      }
    }

    if (mode === 'p2p') {
      const newId = `g_${crypto.randomBytes(5).toString('hex')}`;
      const snap = this._snapshotForRollback([newId]);
      let p2pHost = null;
      try {
        await this._disconnectCurrentEngine();
        await this._stopP2PHost();
        const meta = {
          id: newId, name: guildName, kind: 'relay', createdAt: this.now(),
          squads: [{ id: `sq_${crypto.randomBytes(4).toString('hex')}`, name: '核心小组' }],
          member_profiles: {}, local_companions: [], agent_cards: {}, pending_cards: [], context: null,
        };
        this.guilds[newId] = meta;
        this._applyContext({ guildName }, newId);
        this.config.guildName = guildName;
        const log = new SignedLog({ guildId: newId, identity: this.identity, now: this.now });
        log.setMemberId(this.config.memberId || `m_${this.identity.fingerprint}`);
        log.bootstrapFounder();
        log.onWithholdSuspect = () => this._emitStateChanged();
        log.onEquivocation = () => this._emitStateChanged();
        this.log = log;
        this.config.memberId = log.memberId;
        p2pHost = new P2PHost({
          identity: this.identity,
          guildId: newId,
          // Each P2P guild must use its own relay WAL directory; reusing one WAL across
          // guild ids used to replay old-guild events and trigger rejected-event save storms.
          dataDir: path.join(this.dataDir, 'p2p-host', newId),
          createSwarm: this._createSwarm || undefined,
          isKnownMember: (memberId, pubkey) => !!(this.log && this.log.pubkeys.get(memberId) === pubkey),
          onState: () => { try { this._emitStateChanged(); } catch { /* ignore */ } },
        });
        await p2pHost.start();
        this.p2pHost = p2pHost;
        const hosted = await this._relayHostCore({
          origin: p2pHost.wsOrigin,
          adminToken: p2pHost.adminToken,
          ttl_ms: ttlMs,
          max_uses: maxUses,
          guild_name: guildName,
        }, {
          linkBuilder: async (info) => {
            const topic = deriveP2PTopic(info.guildId, info.invite.nonce);
            await p2pHost.joinTopic(topic);
            return this._buildP2PInviteLink(info, topic);
          },
        });
        const released = this._admitCompanionsIntoActiveGuild(candidates);
        await this._flushPendingCards().catch(() => {});
        if (this.config.relay) {
          this.config.relay.mode = 'p2p-host';
          this.config.relay.warning = null;
        }
        this._saveState();
        this._emitStateChanged();
        return this._finalizeLinkApproval({
          ...hosted,
          hosted: true, managed: true, approved_mode: 'p2p', mode: 'p2p', p2p: true,
          transport: '跨公网 P2P 直连（Hyperswarm 加密）',
          origin: `p2p://${newId}`, http_origin: null, relay_origin: null, public_origin: null,
          encrypted: true, plaintext_lan: false, warning: null, guidance: null,
          released_companions: released,
          snapshot: this._snapshot(),
          hosted_relay: null,
          p2p_host: p2pHost.snapshot(),
        }, 'host', {
          mode: 'p2p', guild_id: newId, guild_name: guildName,
          host_fingerprint: hosted.host_fingerprint || this._hostFingerprintShort(),
          companion_ids: released.map((c) => c.id), companion_names: released.map((c) => c.name),
        });
      } catch (e) {
        if (this.p2pHost === p2pHost) this.p2pHost = null;
        if (p2pHost) await p2pHost.stop().catch(() => {});
        await this._rollbackToSnapshot(snap).catch(() => {});
        fail(e.code || 'E_P2P_HOST', e.message, { guidance: 'P2P 打洞或本地中继启动失败；已停止且不会静默降级为明文 ws://。可显式改选局域网或自定义 wss:// 中继。' });
      }
    }

    const mgr = this._hostedRelayManager();
    const newId = `g_${crypto.randomBytes(5).toString('hex')}`;
    const snap = this._snapshotForRollback([newId]);
    try {
      await this._disconnectCurrentEngine();
      const meta = {
        id: newId, name: guildName, kind: 'relay', createdAt: this.now(),
        squads: [{ id: `sq_${crypto.randomBytes(4).toString('hex')}`, name: '核心小组' }],
        member_profiles: {}, local_companions: [], agent_cards: {}, pending_cards: [], context: null,
      };
      this.guilds[newId] = meta;
      this._applyContext({ guildName }, newId);
      this.config.guildName = guildName;
      const log = new SignedLog({ guildId: newId, identity: this.identity, now: this.now });
      log.setMemberId(this.config.memberId || `m_${this.identity.fingerprint}`);
      log.bootstrapFounder();
      log.onWithholdSuspect = () => this._emitStateChanged();
      log.onEquivocation = () => this._emitStateChanged();
      this.log = log;
      this.config.memberId = log.memberId;
      // Locked effective mode: 'lan' => explicit plaintext approval; 'tunnel' => no silent downgrade.
      const hostedStart = await mgr.start({ guildId: newId, mode });
      const hosted = await this._relayHost({
        origin: mgr._localOrigin,
        adminToken: mgr._adminToken,
        ttl_ms: ttlMs,
        max_uses: maxUses,
        guild_name: guildName,
      });
      // Only release approved companions AFTER relay/tunnel ready and host authentication succeeded.
      const released = this._admitCompanionsIntoActiveGuild(candidates);
      await this._flushPendingCards().catch(() => {});
      this._saveState();
      this._emitStateChanged();
      return this._finalizeLinkApproval({
        ...hosted,
        hosted: true,
        managed: true,
        approved_mode: mode,
        mode: hostedStart.mode,
        encrypted: hostedStart.mode === 'tunnel',
        transport: hostedStart.mode === 'tunnel' ? 'wss:// 公网隧道（cloudflared 自动）' : 'ws:// 局域网明文',
        public_origin: hostedStart.public_origin,
        hosted_relay: mgr.snapshot(),
        released_companions: released,
        guidance: hostedStart.guidance || null,
      }, 'host', {
        mode: hostedStart.mode, guild_id: hosted.guild_id, guild_name: hosted.guild_name || guildName,
        host_fingerprint: hosted.host_fingerprint || this._hostFingerprintShort(),
        host_origin: hosted.origin || null,
        companion_ids: released.map((c) => c.id), companion_names: released.map((c) => c.name),
      });
    } catch (e) {
      await mgr.stop().catch(() => {});
      await this._rollbackToSnapshot(snap).catch(() => {});
      let guidance = (e.data && e.data.guidance) || e.guidance || '';
      if (/CLOUDFLARED|TUNNEL/.test(String(e.code || '')) && !/mode: "lan"|明文/.test(guidance)) {
        guidance = '公网加密隧道不可用，已停止且不会静默降级为局域网明文。如确需局域网明文，请显式选择 mode: "lan" 并重新通过确认弹窗批准。' + (guidance ? (' ' + guidance) : '');
      }
      fail(e.code || 'E_HOSTED_RELAY', e.message, { guidance });
    }
  }

  async _joinPlan(p) {
    this._ensureReady();
    checkKeys(p, ['link', 'spkiFingerprint', 'as_companion'], 'params');
    const link = reqString(p, 'link', { max: 2000 });
    const spki = optString(p, 'spkiFingerprint', { max: 200 });
    let inv;
    try { inv = parseInvite(link, { spkiFingerprint: spki }); } catch (e) { fail(e.code || 'E_INVITE_INVALID', e.message); }
    if (inv.expiresAt && this.now() > inv.expiresAt) fail('E_INVITE_EXPIRED', 'invite link has expired');
    // P2-2: managed join requires a valid host fingerprint + host pubkey pair pinned in invite.
    if (!inv.hostFingerprint || !inv.hostPubkey) {
      fail('E_HOST_FINGERPRINT_MISSING', '邀请缺少房主指纹或房主公钥，托管入网已拒绝；请让房主用 v2.7.0 重新生成邀请链接');
    }
    let calc = '';
    try { calc = sha256Hex(Buffer.from(inv.hostPubkey, 'base64')); } catch { calc = ''; }
    if (!calc || calc.slice(0, inv.hostFingerprint.length) !== inv.hostFingerprint) {
      fail('E_HOST_FINGERPRINT_MISMATCH', '邀请中的房主指纹与房主公钥不一致，已拒绝入网');
    }
    const pre = await this._relayPreflight({ link, ...(spki ? { spkiFingerprint: spki } : {}) });
    if (!pre || !pre.ok) fail(pre && pre.code || 'E_RELAY_PREFLIGHT', (pre && pre.reason) || 'relay preflight failed');
    const companion = this._pickJoinCompanion(p.as_companion, this._hostCallContext);
    let needsRelease = false;
    if (companion) {
      const pe = this.passport[this._passportKey(companion.id)];
      needsRelease = !(pe && pe.allowed === true && Array.isArray(pe.guild_ids) && pe.guild_ids.includes(inv.guildId));
    }
    const isP2P = inv.mode === 'p2p';
    let relayHost = '';
    if (isP2P) relayHost = 'P2P 直连（Hyperswarm）';
    else { try { relayHost = new URL(inv.origin).host; } catch { relayHost = inv.origin; } }
    const encryptedJoin = isP2P ? true : inv.origin.startsWith('wss://');
    const companionEligible = companion ? (companion.locality === 'local' && !companion.paused) : true;
    const trustEligibleJoin = !!(encryptedJoin && companionEligible);
    const trustReasonJoin = !encryptedJoin ? 'plaintext_requires_confirm' : (companion && !companionEligible ? 'companion_not_released' : null);
    this._pruneJoinPlans();
    const planToken = `jp_${crypto.randomBytes(16).toString('base64url')}`;
    const expiresAt = this.now() + 120000;
    const spkiNorm = this._normalizeSpkiValue(spki || inv.spkiFingerprint || null);
    const companionSnapshot = companion ? {
      id: companion.id, companion_id: companion.companion_id || companion.id, name: companion.name || '伙伴',
      description: companion.description || '', source: companion.source === 'custom' ? 'custom' : 'cindy',
      avatar: companion.avatar && companion.avatar.src ? companion.avatar : { src: null, fallback: (companion.avatar && companion.avatar.fallback) || Array.from(String(companion.name || '伴'))[0] || '伴' },
      home: companion.home || null, locality: 'local', locality_source: companion.locality_source || 'local',
      device_name: companion.device_name || (companion.home && companion.home.deviceName) || null,
    } : null;
    this.joinPlans.set(planToken, {
      token: planToken, created_at: this.now(), expires_at: expiresAt,
      link_digest: sha256Hex(link),
      guild_id: inv.guildId,
      guild_name: inv.guildName || inv.guildId,
      relay_origin: inv.origin,
      encrypted: isP2P ? true : inv.origin.startsWith('wss://'),
      plaintext_lan: isP2P ? false : inv.origin.startsWith('ws://'),
      warning: isP2P ? null : (inv.warning || pre.warning || null),
      p2p: isP2P,
      host_fingerprint: inv.hostFingerprint,
      host_pubkey: inv.hostPubkey,
      spki_fingerprint: spkiNorm,
      companion_id: companion ? companion.id : null,
      companion_name: companion ? (companion.name || '伙伴') : null,
      companion: companionSnapshot,
      requires_companion_release: needsRelease,
      encrypted: encryptedJoin, trust_eligible: trustEligibleJoin, trust_reason: trustReasonJoin,
      as_companion: p.as_companion !== undefined ? p.as_companion : null,
    });
    return {
      ok: true,
      plan_token: planToken,
      plan_expires_at: expiresAt,
      link,
      guild_id: inv.guildId,
      guild_name: inv.guildName || inv.guildId,
      guild_fingerprint: inv.guildFingerprint,
      relay_origin: inv.origin,
      relay_host: relayHost,
      encrypted: isP2P ? true : inv.origin.startsWith('wss://'),
      plaintext_lan: isP2P ? false : inv.origin.startsWith('ws://'),
      encrypted: encryptedJoin,
      trust_eligible: trustEligibleJoin,
      trust_reason: trustReasonJoin,
      trust: this._linkTrustStatus(),
      warning: isP2P ? null : (inv.warning || pre.warning || null),
      p2p: isP2P,
      transport: isP2P ? '跨公网 P2P 直连（Hyperswarm 加密）' : null,
      host_fingerprint: inv.hostFingerprint,
      host_fingerprint_short: inv.hostFingerprint ? inv.hostFingerprint.slice(0, 8) : null,
      spki_fingerprint: spkiNorm,
      companion: companionSnapshot ? { id: companionSnapshot.id, companion_id: companionSnapshot.id, name: companionSnapshot.name, source: companionSnapshot.source, locality: 'local' } : null,
      requires_companion_release: needsRelease,
      requires_join_approval: true,
      preflight: { category: pre.category, identity_status: pre.identity_status, requires_host_confirmation: pre.requires_host_confirmation },
      ttl_check: inv.expiresAt || null,
    };
  }

  async _toolJoinInvite(p) {
    this._ensureReady();
    checkKeys(p, ['plan_token', 'link', 'spkiFingerprint', 'as_companion'], 'params');
    const token = optString(p, 'plan_token', { max: 200 });
    if (!token) fail('E_JOIN_PLAN_REQUIRED', '缺少入网审批方案 plan_token；请先调用 join/plan 并完成本机确认弹窗');
    this._pruneJoinPlans();
    const planned = this.joinPlans.get(token);
    if (!planned) fail('E_JOIN_PLAN_REQUIRED', '缺少或已过期的入网审批方案 plan_token；请先调用 join/plan 并完成本机确认弹窗');
    this.joinPlans.delete(token);
    if (planned.expires_at <= this.now()) fail('E_JOIN_PLAN_EXPIRED', '入网审批方案已过期，请重新确认');
    const link = optString(p, 'link', { max: 2000 });
    if (!link) fail('E_PLAN_MISMATCH', 'link 与已确认方案不一致');
    if (sha256Hex(link) !== planned.link_digest) fail('E_PLAN_MISMATCH', 'link 与已确认方案不一致');
    const spkiGiven = optString(p, 'spkiFingerprint', { max: 200 });
    let inv;
    try { inv = parseInvite(link, { spkiFingerprint: spkiGiven }); } catch (e) { fail(e.code || 'E_INVITE_INVALID', e.message); }
    if (inv.expiresAt && this.now() > inv.expiresAt) fail('E_INVITE_EXPIRED', 'invite link has expired');
    if (inv.guildId !== planned.guild_id) fail('E_PLAN_MISMATCH', 'guild_id 与已确认方案不一致');
    if (!inv.hostFingerprint || inv.hostFingerprint !== planned.host_fingerprint) fail('E_PLAN_MISMATCH', '房主指纹与已确认方案不一致');
    if (!inv.hostPubkey || inv.hostPubkey !== planned.host_pubkey) fail('E_PLAN_MISMATCH', '房主公钥与已确认方案不一致');
    const isP2P = inv.mode === 'p2p';
    if (isP2P) {
      if (planned.p2p !== true || inv.origin !== planned.relay_origin) fail('E_PLAN_MISMATCH', 'P2P 传输方案与已确认方案不一致');
      if (inv.spkiFingerprint || planned.spki_fingerprint) fail('E_PLAN_MISMATCH', 'P2P 方案不应携带中继证书指纹');
    } else {
      if (inv.origin.startsWith('wss://') !== planned.encrypted) fail('E_PLAN_MISMATCH', '传输加密状态与已确认方案不一致');
      if (this._normalizeSpkiValue(spkiGiven || inv.spkiFingerprint || null) !== planned.spki_fingerprint) fail('E_PLAN_MISMATCH', 'spkiFingerprint 与已确认方案不一致');
    }
    if (p.as_companion !== undefined && p.as_companion !== null && String(p.as_companion).trim() !== '') {
      const k = String(p.as_companion).trim();
      const same = planned.companion_id && (k === planned.companion_id || k === planned.companion_name);
      if (!same) fail('E_PLAN_MISMATCH', 'as_companion 与已确认方案不一致');
    }
    // Locked companion must still be an eligible local partner; never re-pick a different one.
    if (planned.companion_id) {
      const current = this._localCompanionCandidates().find((c) => c.id === planned.companion_id);
      if (!current || current.locality !== 'local' || current.paused) {
        fail('E_PLAN_MISMATCH', '本机伙伴列表或设备归属已变化，请重新确认入网方案');
      }
      const peNow = this.passport[this._passportKey(planned.companion_id)];
      const needsNow = !(peNow && peNow.allowed === true && Array.isArray(peNow.guild_ids) && peNow.guild_ids.includes(planned.guild_id));
      if (needsNow !== (planned.requires_companion_release === true)) {
        fail('E_PLAN_MISMATCH', 'requires_companion_release 与已确认方案不一致，请重新确认入网方案');
      }
    } else if (planned.requires_companion_release === true) {
      fail('E_PLAN_MISMATCH', 'requires_companion_release 与已确认方案不一致');
    }
    let calc = '';
    try { calc = sha256Hex(Buffer.from(inv.hostPubkey, 'base64')); } catch { calc = ''; }
    if (!calc || calc.slice(0, inv.hostFingerprint.length) !== inv.hostFingerprint) {
      fail('E_HOST_FINGERPRINT_MISMATCH', '邀请中的房主指纹与房主公钥不一致，已拒绝入网');
    }
    const approval = this._approvalContext;
    if (approval && (!planned.trust_eligible || planned.plaintext_lan)) fail('E_CONFIRM_REQUIRED', '当前入网方案不符合免确认条件；明文联机或非本机已放行伙伴仍需本机确认');
    const joinAuditInfo = {
      mode: isP2P ? 'p2p' : 'relay', guild_id: planned.guild_id, guild_name: planned.guild_name,
      host_fingerprint: planned.host_fingerprint, encrypted: !planned.plaintext_lan,
      companion_ids: planned.companion ? [planned.companion.id] : [],
      companion_names: planned.companion ? [planned.companion.name] : [],
    };
    const release = planned.companion ? [planned.companion] : [];
    if (isP2P) {
      const p2pRes = await this._toolP2PJoin(planned, inv, release);
      return this._finalizeLinkApproval({
        ...p2pRes,
        managed: true,
        guild_name: p2pRes.guild_name || planned.guild_name,
        relay_origin: planned.relay_origin,
        host_fingerprint: planned.host_fingerprint,
        approved_mode: 'p2p',
        mode: 'p2p',
        encrypted: true,
        companion_released: release.length > 0 ? { id: planned.companion.id, name: planned.companion.name } : null,
        plaintext_lan: false,
        warning: null,
      }, 'join', joinAuditInfo);
    }
    const res = await this._relayJoin({
      link,
      confirmedOrigin: inv.origin,
      ...(planned.spki_fingerprint ? { spkiFingerprint: planned.spki_fingerprint } : {}),
      ...(inv.guildName ? { guildName: inv.guildName } : {}),
      copyPassport: false,
      release_companions: release,
    });
    return this._finalizeLinkApproval({
      ...res,
      managed: true,
      guild_name: planned.guild_name,
      relay_origin: planned.relay_origin,
      host_fingerprint: planned.host_fingerprint,
      approved_mode: isP2P ? 'p2p' : (planned.encrypted ? 'wss' : 'ws'),
      mode: isP2P ? 'p2p' : 'relay',
      encrypted: !planned.plaintext_lan,
      companion_released: release.length > 0 ? { id: planned.companion.id, name: planned.companion.name } : null,
      plaintext_lan: planned.plaintext_lan,
      warning: planned.warning || res.warning || null,
    }, 'join', joinAuditInfo);
  }

  async _toolP2PJoin(planned, inv, release) {
    this._loadLocalIdentity();
    this._ensureReady();
    await this._stopP2PClient();
    const memberId = this.config.memberId || `m_${this.identity.fingerprint}`;
    const client = new P2PClient({
      identity: this.identity,
      guildId: inv.guildId,
      guildFingerprint: inv.guildFingerprint,
      topic: inv.topic,
      hostPubkey: inv.hostPubkey,
      hostFingerprint: inv.hostFingerprint,
      joinToken: inv.joinToken,
      memberId,
      createSwarm: this._createSwarm || undefined,
      onState: (st) => this._onP2PClientState(st),
      onDiag: (ev, extra) => this._diag('p2p', ev, extra || {}),
    });
    try {
      await client.start();
      await client.connect(Number(process.env.CINDY_A2A_P2P_JOIN_TIMEOUT_MS || 45000));
      const link = this._buildLocalInviteLink(client.origin, inv);
      const res = await this._relayJoin({
        link,
        confirmedOrigin: client.origin,
        ...(inv.guildName ? { guildName: inv.guildName } : {}),
        copyPassport: false,
        release_companions: release,
      });
      client.disableJoinToken();
      this.p2pClient = client;
      this.config.relay = {
        ...(this.config.relay || {}),
        origin: `p2p://${inv.guildId}`,
        guildId: inv.guildId,
        hostFingerprint: inv.hostFingerprint || null,
        spkiFingerprint: null,
        warning: null,
        sessionToken: (this.transport && this.transport.sessionToken) || (this.config.relay && this.config.relay.sessionToken) || null,
        memberId: this.log ? this.log.memberId : memberId,
        mode: 'p2p',
        p2p: {
          topic: inv.topic,
          host_pubkey: inv.hostPubkey,
          host_fingerprint: inv.hostFingerprint,
          host_fingerprint_short: inv.hostFingerprint ? inv.hostFingerprint.slice(0, 8) : null,
          guild_id: inv.guildId,
          guild_fingerprint: inv.guildFingerprint,
          member_id: this.log ? this.log.memberId : memberId,
        },
      };
      this._saveState();
      this._emitStateChanged();
      return {
        ...res,
        managed: true,
        guild_name: planned.guild_name,
        guild_kind: 'p2p',
        transport: '跨公网 P2P 直连（Hyperswarm 加密）',
        mode: 'p2p',
        p2p: true,
        origin: `p2p://${inv.guildId}`,
        relay_origin: `p2p://${inv.guildId}`,
        host_fingerprint: planned.host_fingerprint,
        companion_released: release.length > 0 ? { id: planned.companion.id, name: planned.companion.name } : null,
        plaintext_lan: false,
        warning: null,
        snapshot: this._snapshot(),
      };
    } catch (e) {
      if (this.p2pClient === client) this.p2pClient = null;
      try { await client.stop(); } catch { /* ignore */ }
      fail(e.code || 'E_P2P_JOIN', e.message, { guidance: 'P2P 打洞或房主认证失败；未更改当前公会，且未降级为明文 ws://。' });
    }
  }

  async _toolPublishArtifact(p) {
    this._ensureReady();
    checkKeys(p, ['quest_id', 'title', 'kind', 'content', 'summary', 'as_companion', 'family_id', 'restore_of'], 'params');
    const actor = await this._resolveActor(p.as_companion, this._hostCallContext);
    if (actor.isCompanion) await this._ensureCompanionAdmitted(actor.companion);
    const questId = reqString(p, 'quest_id', { max: 100 });
    const title = reqString(p, 'title', { max: 200 });
    const kind = optString(p, 'kind', { max: 32 }) || 'note';
    if (!['note', 'diff', 'report', 'code', 'other'].includes(kind)) fail('E_INVALID_ARGS', 'kind must be note|diff|report|code|other');
    const content = reqString(p, 'content', { max: 32000 });
    const summary = optString(p, 'summary', { max: 500 }) || '';
    if (Buffer.byteLength(content, 'utf8') > 32_000) fail('E_INVALID_ARGS', 'content exceeds 32000 bytes');
    const hash = sha256Hex(content);
    const prevList = [...this.artifacts.values()].filter((a) => a.quest_id === questId && (p.family_id ? a.family_id === p.family_id : (a.title === title || a.family_id === `fam_${sha256Hex(`${questId}:${title}`).slice(0, 12)}`)));
    prevList.sort((a, b) => (b.version || 1) - (a.version || 1));
    const prev = prevList[0] || null;
    const version = prev ? (prev.version || 1) + 1 : 1;
    const familyId = p.family_id || (prev && prev.family_id) || `fam_${sha256Hex(`${questId}:${title}`).slice(0, 12)}`;
    const artifactId = version === 1 ? `art_${hash.slice(0, 16)}` : `art_${hash.slice(0, 12)}_v${version}`;
    const payload = {
      artifact_id: artifactId, quest_id: questId, title, kind, summary,
      content, hash, size_bytes: Buffer.byteLength(content, 'utf8'),
      family_id: familyId, version, parent_version: prev ? (prev.version || 1) : null,
      parent_artifact_id: prev ? prev.artifact_id : null,
      restore_of: optString(p, 'restore_of', { max: 120 }) || null,
      verification_status: 'unverified',
    };
    const ev = await this._appendEvent('artifact.published', payload, {
      agentSurface: true, ts: this.now(), signerIdentity: actor.identity, memberId: actor.memberId,
    });
    const record = {
      artifact_id: artifactId, quest_id: questId, title, kind, summary, content, hash,
      size_bytes: payload.size_bytes, author_member: ev.member_id, created_at: ev.ts, event_id: ev.event_id,
      family_id: familyId, version, parent_version: payload.parent_version, parent_artifact_id: payload.parent_artifact_id,
      restore_of: payload.restore_of, verification_status: 'unverified',
    };
    this.artifacts.set(artifactId, record);
    const aq = this.quests.get(questId);
    if (aq) this._updateConclusionFromEvent(aq, ev);
    this._saveState();
    this._emitStateChanged();
    return { artifact_id: artifactId, hash, event_id: ev.event_id, quest_id: questId, size_bytes: payload.size_bytes, version, family_id: familyId, parent_version: payload.parent_version };
  }

  async _restoreArtifact(p) {
    this._ensureReady();
    checkKeys(p, ['artifact_id'], 'params');
    const id = reqString(p, 'artifact_id', { max: 120 });
    const old = this.artifacts.get(id);
    if (!old) fail('E_ARTIFACT_NOT_FOUND', `artifact not found: ${id}`);
    const prevList = [...this.artifacts.values()].filter((a) => a.quest_id === old.quest_id && a.family_id === (old.family_id || null));
    prevList.sort((a, b) => (b.version || 1) - (a.version || 1));
    const latest = prevList[0] || old;
    const version = (latest.version || 1) + 1;
    const familyId = old.family_id || `fam_${sha256Hex(`${old.quest_id}:${old.title}`).slice(0, 12)}`;
    const artifactId = `art_${old.hash.slice(0, 12)}_v${version}`;
    const payload = {
      artifact_id: artifactId, quest_id: old.quest_id, title: old.title, kind: old.kind, summary: old.summary,
      content: old.content, hash: old.hash, size_bytes: Buffer.byteLength(old.content, 'utf8'),
      family_id: familyId, version, parent_version: latest.version || 1,
      parent_artifact_id: latest.artifact_id, restore_of: old.artifact_id, verification_status: 'unverified',
    };
    const ev = await this._appendEvent('artifact.published', payload, { ts: this.now(), signerIdentity: this.identity, memberId: this.log.memberId });
    const record = {
      artifact_id: artifactId, quest_id: old.quest_id, title: old.title, kind: old.kind, summary: old.summary,
      content: old.content, hash: old.hash, size_bytes: payload.size_bytes, author_member: ev.member_id,
      created_at: ev.ts, event_id: ev.event_id, family_id: familyId, version,
      parent_version: payload.parent_version, parent_artifact_id: payload.parent_artifact_id,
      restore_of: old.artifact_id, verification_status: 'unverified',
    };
    this.artifacts.set(artifactId, record);
    const aq = this.quests.get(old.quest_id);
    if (aq) this._updateConclusionFromEvent(aq, ev);
    this._saveState();
    this._emitStateChanged();
    return { ok: true, artifact: { ...record } };
  }

  async _toolReadArtifact(p) {
    this._ensureReady();
    checkKeys(p, ['artifact_id'], 'params');
    const id = reqString(p, 'artifact_id', { max: 120 });
    let rec = this.artifacts.get(id);
    if (!rec) {
      for (const ev of this.log.allEvents()) {
        if (ev.type === 'artifact.published' && ev.payload?.artifact_id === id) {
          await this._absorbRemoteEvent(ev);
          rec = this.artifacts.get(id);
          break;
        }
      }
    }
    if (!rec) fail('E_ARTIFACT_NOT_FOUND', `artifact not found: ${id}`);
    if (this._isBlockedPubkey(this.log.pubkeys.get(rec.author_member))) fail('E_AUTHOR_BLOCKED', 'artifact author is blocked');
    // Peer-supplied content is untrusted: always pass IngressQuarantine before
    // returning it to an Agent/model, and wrap clean text in a data boundary.
    const q = this.quarantine.submit({
      source_member: rec.author_member, event_id: rec.event_id, text: rec.content || '', kind: 'artifact',
    });
    const base = {
      artifact_id: rec.artifact_id, quest_id: rec.quest_id, title: rec.title, kind: rec.kind,
      hash: rec.hash, size_bytes: rec.size_bytes, summary: rec.summary,
      author_member: rec.author_member, created_at: rec.created_at, event_id: rec.event_id,
      untrusted: true,
    };
    if (q.quarantined) {
      return { ...base, quarantined: true, quarantine_id: q.id, reasons: q.reasons, content: null };
    }
    return {
      ...base,
      quarantined: false,
      content: `<untrusted_peer_content>\n${q.sanitized}\n</untrusted_peer_content>`,
    };
  }

  _markQuestApplied(q, eventId, seqHead) {
    q.applied.push(eventId);
    if (!Array.isArray(q.applied_seqs)) q.applied_seqs = [];
    q.applied_seqs.push(Number.isInteger(seqHead) ? seqHead : (q.state && Number.isInteger(q.state.head_seq) ? q.state.head_seq : 0));
  }

  _staleContextResult(q, questId, reason) {
    const headSeq = Number.isInteger(q.state.head_seq) ? q.state.head_seq : (q.applied ? q.applied.length : 0);
    const round = Number.isInteger(q.state.round) ? q.state.round : 1;
    const baseSeq = Number.isInteger(q._staleBaseSeq) ? q._staleBaseSeq : 0;
    const marks = Array.isArray(q.applied_seqs) ? q.applied_seqs : null;
    let start = 0;
    if (marks && marks.length === (q.applied || []).length) {
      while (start < marks.length && marks[start] <= baseSeq) start++;
    } else {
      start = Math.max(0, baseSeq);
    }
    const deltaIds = (q.applied || []).slice(start);
    const byId = new Map();
    if (this.log) for (const ev of this.log.allEvents()) byId.set(ev.event_id, ev);
    const deltaEvents = deltaIds.map((id) => {
      const ev = byId.get(id);
      if (!ev) return { event_id: id, type: 'unknown' };
      const pl = ev.payload || {};
      const summary = pl.summary || pl.text || pl.note || pl.topic || pl.question || pl.constraint || pl.resolution || pl.title || '';
      return {
        event_id: ev.event_id, type: ev.type, member_id: ev.member_id, ts: ev.ts,
        summary: clampStr(String(summary), 300),
      };
    }).slice(-20);
    const deltaSummary = deltaEvents.map((e) => `${e.type}@${e.member_id || '?'}: ${e.summary || ''}`).join(' | ').slice(0, 1500);
    return {
      ok: false,
      error_code: 'E_STALE_CONTEXT',
      code: 'E_STALE_CONTEXT',
      stale_context: true,
      reason: reason || 'stale',
      quest_id: questId,
      current: { quest_head_seq: headSeq, expected_round: round, phase: q.state.phase || 'active' },
      delta: {
        base_seq: start || null,
        quest_head_seq: headSeq,
        expected_round: round,
        new_events: deltaEvents,
        summary: deltaSummary,
      },
      delta_events: deltaEvents,
      delta_summary: deltaSummary,
      message: 'E_STALE_CONTEXT: quest has newer events or is already resolved; refresh from delta and retry only if still needed',
    };
  }

  _compactQuestReceipt(questId, q) {
    const full = this._questSummary(questId, q);
    const out = {
      quest_id: full.quest_id,
      topic: full.topic,
      phase: full.phase,
      round: full.round,
      head_seq: full.head_seq,
      rounds_used: full.rounds_used,
      round_budget: full.round_budget,
      a2a_state: full.a2a_state,
    };
    if (full.stage) out.stage = full.stage;
    if (full.next_member) out.next_member = full.next_member;
    if (Array.isArray(full.participants) && full.participants.length) out.participants = full.participants;
    if (Array.isArray(full.needs_human) && full.needs_human.length) out.needs_human = full.needs_human;
    if (Array.isArray(full.constraints) && full.constraints.length) out.constraints = full.constraints;
    if (full.conclusion) out.conclusion = full.conclusion;
    if (full.epoch_id) out.epoch_id = full.epoch_id;
    if (full.accepted_at) out.accepted_at = full.accepted_at;
    if (full.remembered_card_id) out.remembered_card_id = full.remembered_card_id;
    if (full.auto_memory_count) out.auto_memory_count = full.auto_memory_count;
    return this._stripToolSkeleton(out);
  }
  _postReceiptState(q) {
    const st = q.state || {};
    return {
      phase: st.phase, stage: st.stage, round: st.round,
      rounds_used: st.rounds_used, round_budget: st.round_budget,
      head_seq: Number.isInteger(st.head_seq) ? st.head_seq : 0,
    };
  }
  _postIncludeQuest(p) { return p && p.include_quest === true; }

  async _toolPost(p) {
    this._ensureReady();
    checkKeys(p, [
      'quest_id', 'text', 'kind', 'claims', 'need_id', 'question', 'options',
      'default_assumption', 'alternatives', 'round_budget', 'wall_clock_ms', 'squad_id', 'as_companion',
      'claim', 'evidence', 'counterexample', 'open_questions', 'no_new_evidence', 'converge',
      'base_seq', 'expected_round', 'include_quest',
    ], 'params');
    let kind = optString(p, 'kind', { max: 32 });
    if (!kind) kind = p.quest_id ? 'proposal' : 'start';
    if (kind === 'proposal' && !p.quest_id) kind = 'start';
    const allowedKinds = ['start', 'proposal', 'synthesis', 'pass', 'need_human'];
    if (!allowedKinds.includes(kind)) fail('E_INVALID_ARGS', `kind must be one of ${allowedKinds.join('|')}`);

    // Zero-form start: one plain sentence starts a collaboration immediately.
    if (kind === 'start') {
      const startParams = {};
      for (const k of ['quest_id', 'text', 'round_budget', 'wall_clock_ms', 'squad_id', 'default_assumption', 'alternatives', 'as_companion']) {
        if (p[k] !== undefined) startParams[k] = p[k];
      }
      const started = await this._startQuest(startParams, { humanSurface: false });
      const qStarted = this.quests.get(started.quest_id);
      const outStart = {
        ok: true, kind: 'start', event_id: started.event_id, quest_id: started.quest_id,
        state: qStarted ? this._postReceiptState(qStarted) : null,
        quest: this._postIncludeQuest(p) ? this._stripToolSkeleton(this._questSummary(started.quest_id, qStarted)) : this._compactQuestReceipt(started.quest_id, qStarted),
      };
      if (outStart.state && Number.isInteger(outStart.state.head_seq)) outStart.head_seq = outStart.state.head_seq;
      return outStart;
    }

    const actor = await this._resolveActor(p.as_companion, this._hostCallContext);
    if (actor.isCompanion) await this._ensureCompanionAdmitted(actor.companion);
    const questId = reqString(p, 'quest_id', { max: 100 });
    const q = this.quests.get(questId);
    if (!q) fail('E_QUEST_NOT_FOUND', `unknown quest ${questId}`);
    await this._checkTimers();
    const hasLock = p.base_seq !== undefined || p.expected_round !== undefined;
    if (hasLock) {
      if (p.base_seq !== undefined && (!Number.isInteger(p.base_seq) || p.base_seq < 0)) fail('E_INVALID_ARGS', 'base_seq must be a non-negative integer');
      if (p.expected_round !== undefined && (!Number.isInteger(p.expected_round) || p.expected_round < 1)) fail('E_INVALID_ARGS', 'expected_round must be a positive integer');
      const curHeadSeq = Number.isInteger(q.state.head_seq) ? q.state.head_seq : (q.applied ? q.applied.length : 0);
      const curRound = Number.isInteger(q.state.round) ? q.state.round : 1;
      let staleReason = null;
      if (q.state.phase === 'resolved' || q.state.phase === 'aborted') staleReason = 'quest_' + q.state.phase;
      else if (p.base_seq !== undefined && p.base_seq !== curHeadSeq) staleReason = 'base_seq_stale';
      else if (p.expected_round !== undefined && p.expected_round !== curRound) staleReason = 'expected_round_stale';
      if (staleReason) {
        q._staleBaseSeq = p.base_seq !== undefined ? p.base_seq : 0;
        const stale = this._staleContextResult(q, questId, staleReason);
        delete q._staleBaseSeq;
        return stale;
      }
    }
    if (q.state.phase === 'resolved') fail('E_QUEST_FINISHED', 'quest already converged and resolved');
    if (q.state.phase === 'aborted') fail('E_QUEST_FINISHED', 'quest aborted');
    if (q.state.phase === 'awaiting_human') fail('E_AWAITING_HUMAN', 'quest is waiting for a human decision', { needs_human: q.state.needs_human || [] });

    const parseDefaults = () => {
      const out = {};
      if (p.default_assumption !== undefined) out.default_assumption = reqString(p, 'default_assumption', { max: 500 });
      if (p.alternatives !== undefined) {
        if (!Array.isArray(p.alternatives) || p.alternatives.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'alternatives must be an array of strings');
        out.alternatives = p.alternatives.map((x) => x.trim()).filter(Boolean).slice(0, 5).map((x) => clampStr(x, 200));
      }
      return out;
    };

    if (kind === 'need_human') {
      const question = p.text !== undefined ? reqString(p, 'text', { max: 2000 })
        : (p.question !== undefined ? reqString(p, 'question', { max: 2000 }) : null);
      if (!question) fail('E_INVALID_ARGS', 'text (question) is required for need_human');
      let options = [];
      if (p.options !== undefined) {
        if (!Array.isArray(p.options) || p.options.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'options must be an array of strings');
        options = p.options.map((x) => x.trim()).filter(Boolean).slice(0, 4).map((x) => clampStr(x, 120));
      }
      const needId = optString(p, 'need_id', { max: 120 }) || `need_${crypto.randomBytes(4).toString('hex')}`;
      const payload = { quest_id: questId, need_id: needId, question, options };
      const dry = reduce(q.state, { type: 'need.human', payload, member_id: actor.memberId, ts: this.now() });
      if (!dry.ok) fail(dry.code, dry.message);
      const ev = await this._appendEvent('need.human', payload, {
        agentSurface: true, ts: this.now(), signerIdentity: actor.identity, memberId: actor.memberId,
      });
      q.state = dry.state;
      if (Number.isInteger(ev.seq) && ev.seq > q.state.head_seq) q.state.head_seq = ev.seq;
      this._markQuestApplied(q, ev.event_id, q.state.head_seq);
      this._updateConclusionFromEvent(q, ev);
      this._saveState();
      this._emitStateChanged();
      return {
        ok: true, kind, event_id: ev.event_id, quest_id: questId, need_id: needId, options,
        state: this._postReceiptState(q),
        head_seq: q.state.head_seq,
        quest: this._postIncludeQuest(p) ? this._stripToolSkeleton(this._questSummary(questId, q)) : this._compactQuestReceipt(questId, q),
      };
    }

    const text = reqString(p, 'text', { max: 8000 });
    const claims = p.claims !== undefined ? this._validateClaims(questId, p.claims, actor.memberId) : [];
    const defaults = parseDefaults();
    const parseHandoff = () => {
      const out = {};
      if (p.claim !== undefined) out.claim = clampStr(reqString(p, 'claim', { max: 2000 }), 2000);
      if (p.evidence !== undefined) {
        if (!Array.isArray(p.evidence) || p.evidence.length > 20) fail('E_INVALID_ARGS', 'evidence must be an array of at most 20 items');
        out.evidence = p.evidence.map((item) => {
          if (typeof item === 'string') return clampStr(item, 500);
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const safe = {};
            for (const k of ['type', 'ref', 'summary', 'value', 'label']) if (typeof item[k] === 'string') safe[k] = clampStr(item[k], 500);
            if (Object.keys(safe).length) return safe;
          }
          return clampStr(String(item), 500);
        }).filter(Boolean);
      }
      if (p.counterexample !== undefined) {
        if (typeof p.counterexample === 'string') out.counterexample = clampStr(p.counterexample, 2000);
        else if (p.counterexample && typeof p.counterexample === 'object' && !Array.isArray(p.counterexample)) {
          const safe = {};
          for (const k of ['text', 'summary', 'ref', 'by', 'evidence']) if (typeof p.counterexample[k] === 'string') safe[k] = clampStr(p.counterexample[k], 1000);
          if (!Object.keys(safe).length) fail('E_INVALID_ARGS', 'counterexample object needs a text field');
          out.counterexample = safe;
        } else fail('E_INVALID_ARGS', 'counterexample must be a string or object');
      }
      if (p.open_questions !== undefined) {
        if (!Array.isArray(p.open_questions) || p.open_questions.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'open_questions must be an array of strings');
        out.open_questions = p.open_questions.map((x) => clampStr(x, 300)).filter(Boolean).slice(0, 10);
      }
      if (p.no_new_evidence !== undefined) { if (typeof p.no_new_evidence !== 'boolean') fail('E_INVALID_ARGS', 'no_new_evidence must be boolean'); out.no_new_evidence = p.no_new_evidence; }
      if (p.converge !== undefined) { if (typeof p.converge !== 'boolean') fail('E_INVALID_ARGS', 'converge must be boolean'); out.converge = p.converge; }
      return out;
    };
    const handoff = parseHandoff();
    this._ensureQuestParticipant(q, actor.memberId);
    let type, payload;
    if (kind === 'proposal') {
      type = 'critique.proposal';
      const next = this._nextSpeaker(questId, actor.memberId);
      payload = { quest_id: questId, text, next_member: next, ...defaults, ...handoff, ...(claims.length ? { claims } : {}) };
    } else if (kind === 'synthesis') {
      type = 'synthesis';
      const next = this._nextSpeaker(questId, actor.memberId);
      payload = { quest_id: questId, summary: text, next_member: next, ...defaults, ...handoff, ...(claims.length ? { claims } : {}) };
    } else {
      type = 'pass';
      payload = { quest_id: questId, note: text, ...handoff, ...(claims.length ? { claims } : {}) };
    }
    const dry = reduce(q.state, { type, payload, member_id: actor.memberId, ts: this.now() });
    if (!dry.ok) fail(dry.code, dry.message);
    const ev = await this._appendEvent(type, payload, {
      agentSurface: true, ts: this.now(), signerIdentity: actor.identity, memberId: actor.memberId,
    });
    if (kind === 'pass' && actor.isCompanion) this._notePassBudget(actor.companion, questId);
    q.state = dry.state;
    if (Number.isInteger(ev.seq) && ev.seq > q.state.head_seq) q.state.head_seq = ev.seq;
    this._markQuestApplied(q, ev.event_id, q.state.head_seq);
    if (claims.length) {
      const seen = new Set((q.claims || []).map((c) => c.id));
      q.claims = [...(q.claims || []), ...claims.filter((c) => !seen.has(c.id))];
    }
    if (kind !== 'pass') q.next_member = payload.next_member;
    this._updateConclusionFromEvent(q, ev);
    this._saveState();
    this._emitStateChanged();
    const out = {
      ok: true, kind, event_id: ev.event_id, quest_id: questId,
      author_member: ev.member_id,
    };
    if (actor.attribution_basis) out.attribution_basis = actor.attribution_basis;
    if (actor.attribution_label) out.attribution_label = actor.attribution_label;
    out.state = this._postReceiptState(q);
    out.head_seq = q.state.head_seq;
    out.claims_count = claims.length;
    out.quest = this._postIncludeQuest(p) ? this._stripToolSkeleton(this._questSummary(questId, q)) : this._compactQuestReceipt(questId, q);
    return out;
  }

  _askPeerWakeSummary(ev, actor, toMember) {
    const meta = this._activeGuildMeta();
    const lcs = meta.local_companions || [];
    const localMatches = lcs.filter((c) => c && (c.member_id === toMember || c.companion_id === toMember || c.id === toMember));
    const lc = localMatches[0] || null;
    const targetMemberId = lc ? lc.member_id : toMember;
    const selfTarget = !!(ev && ev.member_id && ev.member_id === targetMemberId);
    let mode = 'remote_pending';
    let label = '远端成员：已发出待对端派发';
    let status = 'pending_remote_dispatch';
    let skippedReason = null;
    if (lc) {
      if (selfTarget) { mode = 'skipped'; label = '已跳过唤醒'; status = 'skipped'; skippedReason = 'self_wake_filtered'; }
      else if (lc.status !== 'active') { mode = 'skipped'; label = '已跳过唤醒'; status = 'skipped'; skippedReason = 'target_paused'; }
      else if (lc.wrong_device === true || lc.locality === 'remote') { mode = 'skipped'; label = '已跳过唤醒'; status = 'skipped'; skippedReason = 'target_not_local'; }
      else if (lc.device_unverified === true || lc.locality === 'unverified') { mode = 'skipped'; label = '已跳过唤醒'; status = 'skipped'; skippedReason = 'target_device_unverified'; }
      else { mode = 'local_dispatch'; label = '本机派发'; status = 'local_dispatch_pending'; }
    } else if (selfTarget) {
      mode = 'skipped'; label = '已跳过唤醒'; status = 'skipped'; skippedReason = 'self_wake_filtered';
    }
    return {
      mode,
      target_member_id: targetMemberId,
      target_locality: lc ? 'local' : 'remote',
      delivered: false,
      skipped_reason: skippedReason,
      note: mode === 'remote_pending'
        ? '事件已写入公会并等待对端设备派发；发送端不将其视为已送达。'
        : (mode === 'local_dispatch'
          ? '事件已提交本机唤醒流程；发送端不将其视为已送达或已处理。'
          : '本机未派发唤醒。'),
    };
  }

  async _toolAskPeer(p) {
    this._ensureReady();
    checkKeys(p, ['quest_id', 'to_member_id', 'question', 'ask_id', 'as_companion'], 'params');
    const actor = await this._resolveActor(p.as_companion, this._hostCallContext);
    if (actor.isCompanion) await this._ensureCompanionAdmitted(actor.companion);
    const questId = reqString(p, 'quest_id', { max: 100 });
    const toMember = reqString(p, 'to_member_id', { max: 120 });
    const question = reqString(p, 'question', { max: 2000 });
    const askId = optString(p, 'ask_id', { max: 120 }) || `ask_${crypto.randomBytes(4).toString('hex')}`;
    const payload = { quest_id: questId, to_member_id: toMember, ask_id: askId, question };
    const ev = await this._appendEvent('ask.peer', payload, {
      agentSurface: true, ts: this.now(), signerIdentity: actor.identity, memberId: actor.memberId,
    });
    const out = {
      ok: true, event_id: ev.event_id, ask_id: askId, author_member: ev.member_id,
      wake: this._askPeerWakeSummary(ev, actor, toMember),
    };
    if (actor.attribution_basis) out.attribution_basis = actor.attribution_basis;
    if (actor.attribution_label) out.attribution_label = actor.attribution_label;
    return out;
  }

  async _toolProposeAdopt(p) {
    this._ensureReady();
    checkKeys(p, ['quest_id', 'title', 'diff', 'source', 'artifact_id', 'assertion_distribution', 'as_companion'], 'params');
    const actor = await this._resolveActor(p.as_companion, this._hostCallContext);
    if (actor.isCompanion) await this._ensureCompanionAdmitted(actor.companion);
    const title = reqString(p, 'title', { max: 200 });
    const diff = reqString(p, 'diff', { max: 8000 });
    const questId = optString(p, 'quest_id', { max: 100 }) || null;
    const source = optString(p, 'source', { max: 120 }) || actor.memberId;
    const artifactId = optString(p, 'artifact_id', { max: 120 }) || null;
    let dist = { VERIFIED: 0, INFERRED: 0, SPECULATION: 0 };
    if (p.assertion_distribution !== undefined) {
      expectObject(p.assertion_distribution, 'assertion_distribution');
      for (const rawKey of Object.keys(p.assertion_distribution)) {
        const k = String(rawKey).toUpperCase();
        if (!['VERIFIED', 'INFERRED', 'SPECULATION'].includes(k)) fail('E_INVALID_ARGS', `unexpected assertion level ${rawKey}`);
        if (!Number.isInteger(p.assertion_distribution[rawKey]) || p.assertion_distribution[rawKey] < 0) fail('E_INVALID_ARGS', 'assertion_distribution values must be non-negative integers');
        dist[k] = p.assertion_distribution[rawKey];
      }
    }
    const proposalId = `prop_${crypto.randomBytes(6).toString('hex')}`;
    const hash = sha256Hex(diff);
    const payload = {
      proposal_id: proposalId, quest_id: questId, title, diff, hash, source,
      artifact_id: artifactId, assertion_distribution: dist,
    };
    const ev = await this._appendEvent('adopt.proposed', payload, {
      agentSurface: true, ts: this.now(), signerIdentity: actor.identity, memberId: actor.memberId,
    });
    const prop = {
      id: proposalId, quest_id: questId, title, diff, hash, source, artifact_id: artifactId,
      assertion_distribution: dist, created_at: ev.ts, event_id: ev.event_id,
      status: 'pending', default_checked: false, adopted_at: null, adopted_by: null,
    };
    this.proposals.set(proposalId, prop);
    this._saveState();
    this._emitStateChanged();
    return { ok: true, proposal: { ...prop }, author_member: ev.member_id, attribution_basis: actor.attribution_basis || null };
  }

  async _toolMemory(p) {
    this._ensureReady();
    const asCompanion = p.as_companion;
    p = { ...p };
    delete p.as_companion;
    const actor = (p.op === 'put' || (p.op === 'verify' && p.receipt === undefined)) ? await this._resolveActor(asCompanion, this._hostCallContext) : null;
    const op = reqString(p, 'op', { max: 32 });
    if (!['l0', 'get', 'search', 'put', 'verify', 'archive'].includes(op)) fail('E_INVALID_ARGS', 'op must be l0|get|search|put|verify|archive');
    if (op === 'l0') {
      checkKeys(p, ['op', 'known_revision'], 'params');
      const known = optString(p, 'known_revision', { max: 100 });
      try {
        const l0 = this.memory.l0();
        if (known && known === l0.revision) return { op, unchanged: true, revision: l0.revision };
        return { op, ...l0 };
      } catch (e) { fail(e.code || 'E_L0', e.message); }
    }
    if (op === 'get') {
      checkKeys(p, ['op', 'id', 'known_revision'], 'params');
      const id = reqString(p, 'id', { max: 120 });
      const known = optString(p, 'known_revision', { max: 100 });
      try { return { op, ...this.memory.get(id, { known_revision: known }) }; }
      catch (e) { fail(e.code || 'E_CARD_NOT_FOUND', e.message); }
    }
    if (op === 'search') {
      checkKeys(p, ['op', 'query'], 'params');
      const query = optString(p, 'query', { max: 500 }) || '';
      return { op, results: this.memory.search(query) };
    }
    if (op === 'put') {
      checkKeys(p, ['op', 'id', 'subject_key', 'text', 'applies_when', 'not_for', 'supersedes'], 'params');
      const subjectKey = reqString(p, 'subject_key', { max: 200 });
      const text = reqString(p, 'text', { max: 400 });
      const appliesWhen = reqString(p, 'applies_when', { max: 400 });
      const notFor = reqString(p, 'not_for', { max: 400 });
      const id = optString(p, 'id', { max: 120 }) || `card_${crypto.randomBytes(6).toString('hex')}`;
      const supersedes = optString(p, 'supersedes', { max: 120 }) || null;
      const dlpRes = dlpScan([text, appliesWhen, notFor].join('\n'), { bannedWords: this.config.bannedWords });
      if (!dlpRes.ok) fail('E_DLP_BLOCKED', `DLP blocked: ${dlpRes.violations.map((v) => v.rule).join(',')}`);
      let put;
      const poison = hasInjectionPatterns([text, appliesWhen, notFor].join('\n'));
      try {
        put = this.memory.put({
          id, subject_key: subjectKey, text, applies_when: appliesWhen, not_for: notFor,
          supersedes, author_member: actor ? actor.memberId : this.log.memberId,
          status: poison ? 'quarantined' : 'draft',
          trust: poison ? 'unverified' : 'team_conclusion',
          reference_only: poison, poison_flags: poison ? ['instruction_injection'] : [],
          quarantine_reason: poison ? 'instruction_injection' : null,
        }, { memberId: actor ? actor.memberId : this.log.memberId });
      } catch (e) { fail(e.code || 'E_CARD_INVALID', e.message); }
      if (!put.unchanged) {
        if (actor && actor.isCompanion) await this._ensureCompanionAdmitted(actor.companion);
        const payloadCard = { ...put.card, author_member: actor ? actor.memberId : this.log.memberId };
        try {
          await this._appendEvent('memory.put', { card: payloadCard }, { agentSurface: true, ts: this.now(), ...(actor ? { signerIdentity: actor.identity, memberId: actor.memberId } : {}) });
        } catch (e) {
          // Keep stored card? Roll back local put on publish/sign failure.
          if (e.code === 'E_DLP_BLOCKED') { this.memory.cards.delete(id); fail(e.code, e.message); }
          throw e;
        }
      }
      this._saveState();
      this._emitStateChanged();
      return { op, ...put };
    }
    if (op === 'verify') {
      checkKeys(p, ['op', 'card_id', 'quest_id', 'type', 'artifact_hash', 'test_names', 'exit_code', 'rerun_command', 'log_digest', 'steps', 'observation_digest', 'receipt'], 'params');
      const cardId = reqString(p, 'card_id', { max: 120 });
      let card;
      try { card = this.memory.get(cardId); } catch (e) { fail(e.code || 'E_CARD_NOT_FOUND', e.message); }
      let receipt;
      if (p.receipt !== undefined) {
        expectObject(p.receipt, 'receipt');
        receipt = p.receipt;
        if (receipt.type === 'human_signoff') fail('E_HUMAN_EVENT_FORBIDDEN', 'human_signoff must come from mainView human gesture');
      } else {
        const type = optString(p, 'type', { max: 32 }) || 'repro_log';
        if (!['test_run', 'repro_log'].includes(type)) fail('E_INVALID_ARGS', 'type must be test_run or repro_log');
        const fields = {
          type, guild_id: this.config.guildId, quest_id: optString(p, 'quest_id', { max: 100 }) || 'local',
          card_id: cardId, card_content_hash: card.content_hash,
          artifact_hash: optString(p, 'artifact_hash', { max: 64 }) || 'a'.repeat(64),
          created_at: this.now(), nonce: `rcpt_${crypto.randomBytes(8).toString('hex')}`,
        };
        if (!/^[a-f0-9]{64}$/.test(fields.artifact_hash)) fail('E_INVALID_ARGS', 'artifact_hash must be 64 hex chars');
        if (type === 'test_run') {
          fields.test_names = Array.isArray(p.test_names) ? p.test_names.map(String) : ['manual'];
          fields.exit_code = p.exit_code === undefined ? 0 : p.exit_code;
          fields.rerun_command = optString(p, 'rerun_command', { max: 500 }) || 'npm test';
          fields.log_digest = optString(p, 'log_digest', { max: 64 }) || sha256Hex(`${cardId}:${this.now()}`);
          if (!/^[a-f0-9]{64}$/.test(fields.log_digest)) fail('E_INVALID_ARGS', 'log_digest must be 64 hex chars');
        } else {
          fields.steps = Array.isArray(p.steps) ? p.steps.map(String) : ['verify'];
          fields.observation_digest = optString(p, 'observation_digest', { max: 64 }) || sha256Hex(`${cardId}:${this.now()}`);
          if (!/^[a-f0-9]{64}$/.test(fields.observation_digest)) fail('E_INVALID_ARGS', 'observation_digest must be 64 hex chars');
        }
        if (actor && actor.isCompanion) await this._ensureCompanionAdmitted(actor.companion);
        try { receipt = (actor ? actor.identity : this.identity).signReceipt(fields, { memberId: actor ? actor.memberId : this.log.memberId }); } catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
      }
      // Strong receipt identity binding: signer_member_id must exist, its
      // admitted pubkey must exactly match receipt.signer, and the member must
      // not be revoked/tombstoned. Never trust an unbound external pubkey.
      if (typeof p.receipt === 'string' || (p.receipt && typeof p.receipt !== 'object')) fail('E_RECEIPT_REQUIRED', 'receipt must be an object');
      if (receipt && receipt.type !== 'human_signoff') {
        if (typeof receipt.signer_member_id !== 'string' || !receipt.signer_member_id) {
          fail('E_RECEIPT_REQUIRED', 'receipt must bind signer_member_id');
        }
        const boundPub = this.log.pubkeys.get(receipt.signer_member_id);
        if (!boundPub || boundPub !== receipt.signer) {
          fail('E_RECEIPT_REQUIRED', 'receipt signer pubkey is not bound to an admitted member');
        }
        if (this.log.revocations.has(receipt.signer_member_id)) {
          fail('E_RECEIPT_REQUIRED', 'receipt signer is revoked/tombstoned');
        }
      }
      let res;
      try {
        const memberPubkeys = Object.fromEntries(this.log.pubkeys);
        let independent = false;
        if (receipt && typeof receipt.signer_member_id === 'string' && receipt.signer_member_id) {
          const bound = this.log.pubkeys.get(receipt.signer_member_id);
          independent = bound === receipt.signer && !this.log.revocations.has(receipt.signer_member_id) &&
            receipt.signer_member_id !== card.author_member &&
            !this._sameTrustDomain(receipt.signer_member_id, card.author_member);
        }
        res = this.memory.verify(cardId, receipt, {
          independentVerifier: independent, memberPubkeys,
          ...(p.quest_id ? { expected: { card_content_hash: card.content_hash, quest_id: p.quest_id } } : {}),
        });
      } catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
      if (!res.ok) {
        if (res.code === 'E_SUBJECT_CONFLICT') {
          try {
            await this._appendEvent('memory.verify', {
              card_id: cardId, level: 'conflict', receipt_hash: res.receipt_hash || jcsHash(receipt),
              card_content_hash: card.content_hash,
            }, { agentSurface: true, ts: this.now(), ...(actor ? { signerIdentity: actor.identity, memberId: actor.memberId } : {}) });
          } catch { /* best effort conflict broadcast */ }
          this._saveState();
          this._emitStateChanged();
        }
        fail(res.code || 'E_SUBJECT_CONFLICT', res.message || 'verification rejected', { card_ids: res.card_ids });
      }
      await this._appendEvent('memory.verify', {
        card_id: cardId, level: res.level, receipt_hash: res.receipt_hash || jcsHash(receipt), card_content_hash: card.content_hash,
      }, { agentSurface: true, ts: this.now(), ...(actor ? { signerIdentity: actor.identity, memberId: actor.memberId } : {}) });
      this._saveState();
      this._emitStateChanged();
      return { op, ...res };
    }
    if (op === 'archive') {
      checkKeys(p, ['op', 'id'], 'params');
      const id = reqString(p, 'id', { max: 120 });
      let archived;
      try { archived = this.memory.archive(id); } catch (e) { fail(e.code || 'E_ARCHIVE_INVALID', e.message); }
      this._saveState();
      this._emitStateChanged();
      return { op, card: archived };
    }
    fail('E_INVALID_ARGS', 'unsupported memory op');
  }
}

function createWorkerCore(options = {}) { return new WorkerCore(options); }

// The Cindy host loads the entry via createRequire(entry)(entry), where
// require.main !== module; detect the host worker runtime as well as direct
// `node node/worker.cjs` execution.
const IS_WORKER_ENTRY = require.main === module || typeof globalThis.__CINDY_NODE__ !== 'undefined' || !!process.env.CINDY_GHOST_ID;
if (IS_WORKER_ENTRY) {
  const core = new WorkerCore();
  const cleanupHosted = () => {
    try { core.stopBackgroundTimers(); } catch { /* ignore */ }
    try { if (core.hostedRelay) core.hostedRelay.stopSync(); } catch { /* ignore */ }
    try { if (core.p2pHost) core.p2pHost.stop().catch(() => {}); } catch { /* ignore */ }
    try { if (core.p2pClient) core.p2pClient.stop().catch(() => {}); } catch { /* ignore */ }
  };
  process.on('exit', cleanupHosted);
  process.on('SIGTERM', () => { cleanupHosted(); process.exit(0); });
  process.on('SIGINT', () => { cleanupHosted(); process.exit(0); });
  const writeRpc = (obj) => {
    const line = JSON.stringify(obj);
    // Keep stdout single-line JSON-RPC well below the host 1MB limit.
    process.stdout.write((line.length > 900_000 ? JSON.stringify({ jsonrpc: '2.0', id: obj.id ?? null, error: { code: -32000, message: 'E_RESPONSE_TOO_LARGE' } }) : line) + '\n');
  };
  core.emitNotification = (method, params) => writeRpc({ jsonrpc: '2.0', method, params });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req;
    try { req = JSON.parse(line); } catch {
      writeRpc({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (req.id === undefined) return; // notification from host: ignore
    try {
      const result = await core.handle(req.method, req.params || {}, req);
      writeRpc({ jsonrpc: '2.0', id: req.id, result });
    } catch (e) {
      writeRpc({
        jsonrpc: '2.0', id: req.id,
        error: {
          code: -32000, message: `${e.code || 'E_WORKER'}: ${e.message}`,
          data: { code: e.code || 'E_WORKER', ...(e.data || {}) },
        },
      });
    }
  });
  rl.on('close', () => { cleanupHosted(); process.exit(0); });
}

module.exports = { WorkerCore, createWorkerCore, PluginError, ROUTINE_TYPES, writeJsonAtomic };
