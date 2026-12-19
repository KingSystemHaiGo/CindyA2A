#!/usr/bin/env node
'use strict';
// CindyA2A minimal self-hosted realtime relay (single script, zero external deps).
// Store-and-forward zero-trust relay: it only validates/forwards/stores SIGNED
// events. It can delay or hide, but cannot forge or mutate member chains.
// Persistence: append-only JSONL WAL (fs.appendFileSync + fsync-like ordering
// per mutation, single process, zero database).
//
// Run:
//   node relay/relay.js --host 0.0.0.0 --port 8787 --data-dir ./.relay-data
//   node relay/relay.js --host 0.0.0.0 --port 8787 --tls-cert cert.pem --tls-key key.pem
// The admin token is printed on startup; POST /admin/token with header
// `x-admin-token` to mint one-time join tokens (also available via API).
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// --- Self-contained crypto verification (relay can be deployed alone) ---
const PROTOCOL_VERSION = 'a2a/2';
const DOMAINS = {
  event: 'cindy-a2a/event/v2\u0000',
  humanEvent: 'cindy-a2a/human-event/v2\u0000',
  hello: 'cindy-a2a/hello/v2\u0000',
};
const EVENT_TYPES = new Set([
  'member.admitted', 'member.revoked', 'member.tombstoned', 'quest.created',
  'critique.proposal', 'synthesis', 'need.human', 'pass', 'human.decision',
  'human.constraint', 'quest.abort', 'human.signoff', 'presence.heartbeat',
  'presence.status', 'ask.peer', 'round.advanced', 'draft.report', 'memory.put',
  'memory.verify', 'verification.receipt', 'artifact.published', 'guild.post',
  'adopt.proposed', 'agent.card', 'security.ban', 'memory.delete',
  'guild.deleted',
]);
const HUMAN_EVENT_TYPES = new Set(['human.decision', 'human.constraint', 'quest.abort', 'human.signoff']);

function relayCanonicalize(v) {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'string' || t === 'boolean') return JSON.stringify(v);
  if (t === 'number') { if (!Number.isFinite(v)) throw new TypeError('non-finite'); return JSON.stringify(v); }
  if (t !== 'object') throw new TypeError('unsupported');
  if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) throw new TypeError('binary not canonicalizable');
  if (Array.isArray(v)) return `[${v.map(relayCanonicalize).join(',')}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${relayCanonicalize(v[k])}`).join(',')}}`;
}
const relayJcsHash = (v) => sha256Hex(Buffer.from(relayCanonicalize(v), 'utf8'));

function verifyHelloChallenge({ nonce, pubkey, sig }) {
  try {
    if (typeof nonce !== 'string' || typeof pubkey !== 'string' || typeof sig !== 'string') return false;
    const key = crypto.createPublicKey({ key: Buffer.from(pubkey, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') return false;
    const bytes = Buffer.concat([
      Buffer.from(DOMAINS.hello, 'utf8'),
      Buffer.from(relayCanonicalize({ v: PROTOCOL_VERSION, nonce, pubkey }), 'utf8'),
    ]);
    return crypto.verify(null, bytes, key, Buffer.from(sig, 'base64'));
  } catch { return false; }
}

function verifySignedEvent(event, publicKeyBase64) {
  try {
    if (!event || typeof event !== 'object') return { ok: false, code: 'E_EVENT_INVALID' };
    if (event.v !== PROTOCOL_VERSION) return { ok: false, code: 'E_EVENT_INVALID' };
    if (!EVENT_TYPES.has(event.type)) return { ok: false, code: 'E_EVENT_TYPE' };
    if (!Number.isInteger(event.seq) || event.seq < 1) return { ok: false, code: 'E_EVENT_INVALID' };
    if (typeof event.prev_hash !== 'string' || !/^[a-f0-9]{64}$/.test(event.prev_hash)) return { ok: false, code: 'E_EVENT_INVALID' };
    const unsigned = {
      v: event.v, guild_id: event.guild_id, member_id: event.member_id, seq: event.seq, ts: event.ts,
      type: event.type, payload: event.payload, prev_hash: event.prev_hash, seen_heads: event.seen_heads,
    };
    const contentHash = relayJcsHash(unsigned);
    if (contentHash !== event.content_hash) return { ok: false, code: 'E_CONTENT_HASH' };
    const expectedId = sha256Hex(`${event.guild_id}|${event.member_id}|${event.seq}|${contentHash}`);
    if (expectedId !== event.event_id) return { ok: false, code: 'E_EVENT_ID' };
    if (!publicKeyBase64) return { ok: false, code: 'E_KEY_MISSING' };
    const key = crypto.createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') return { ok: false, code: 'E_KEY_INVALID' };
    const domain = HUMAN_EVENT_TYPES.has(event.type) ? DOMAINS.humanEvent : DOMAINS.event;
    const bytes = Buffer.concat([Buffer.from(domain, 'utf8'), Buffer.from(relayCanonicalize(unsigned), 'utf8')]);
    const ok = crypto.verify(null, bytes, key, Buffer.from(event.sig, 'base64'));
    if (!ok) return { ok: false, code: 'E_SIGNATURE' };
    return { ok: true };
  } catch (e) {
    return { ok: false, code: e.code || 'E_EVENT_INVALID' };
  }
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const sha256Hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function encodeWsFrame(opcode, payload, { mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  if (mask) {
    header[1] |= 0x80;
    const key = crypto.randomBytes(4);
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = data[i] ^ key[i % 4];
    return Buffer.concat([header, key, masked]);
  }
  return Buffer.concat([header, data]);
}

class WireConnection {
  /**
   * Minimal RFC6455 endpoint. Server side expects masked client frames and
   * sends unmasked frames; client side is the opposite. Fragmentation is
   * supported for text frames; binary frames are refused.
   */
  constructor(socket, { isServer, maxFrameBytes = 1_048_576, onText, onClose, onError }) {
    this.socket = socket;
    this.isServer = isServer;
    this.maxFrameBytes = maxFrameBytes;
    this.onText = onText || (() => {});
    this.onClose = onClose || (() => {});
    this.onError = onError || (() => {});
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.closed = false;
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._finish());
    socket.on('error', (err) => { this.onError(err); this._finish(); });
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    try {
      while (this.buf.length >= 2) {
        const b0 = this.buf[0];
        const b1 = this.buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (this.buf.length < 4) return;
          len = this.buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (this.buf.length < 10) return;
          const big = this.buf.readBigUInt64BE(2);
          if (big > BigInt(this.maxFrameBytes)) throw Object.assign(new Error('frame too large'), { code: 'E_FRAME_TOO_LARGE' });
          len = Number(big);
          offset = 10;
        }
        if (len > this.maxFrameBytes) throw Object.assign(new Error('frame too large'), { code: 'E_FRAME_TOO_LARGE' });
        if (this.isServer && !masked) throw Object.assign(new Error('client frames must be masked'), { code: 'E_WS_PROTOCOL' });
        if (!this.isServer && masked) throw Object.assign(new Error('server frames must not be masked'), { code: 'E_WS_PROTOCOL' });
        const maskLen = masked ? 4 : 0;
        if (this.buf.length < offset + maskLen + len) return;
        let payload = this.buf.subarray(offset + maskLen, offset + maskLen + len);
        if (masked) {
          const mask = this.buf.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(len);
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i % 4];
          payload = unmasked;
        } else {
          payload = Buffer.from(payload);
        }
        this.buf = this.buf.subarray(offset + maskLen + len);
        this._handleFrame(fin, opcode, payload);
        if (this.closed) return;
      }
    } catch (e) {
      this.onError(e);
      this.close(1009);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) { // close
      if (!this.closed) {
        try { this.socket.write(encodeWsFrame(0x8, Buffer.alloc(0), { mask: !this.isServer })); } catch { /* ignore */ }
      }
      this.socket.end();
      this._finish();
      return;
    }
    if (opcode === 0x9) { // ping -> pong
      try { this.socket.write(encodeWsFrame(0xa, payload, { mask: !this.isServer })); } catch { /* ignore */ }
      return;
    }
    if (opcode === 0xa) return; // pong
    if (opcode === 0x2) { this.close(1003); return; } // binary unsupported
    if (opcode === 0x1 || opcode === 0x0) {
      if (opcode === 0x1) this.fragments = [];
      this.fragments.push(payload);
      if (this.fragments.reduce((n, b) => n + b.length, 0) > this.maxFrameBytes) {
        this.onError(Object.assign(new Error('message too large'), { code: 'E_FRAME_TOO_LARGE' }));
        this.close(1009);
        return;
      }
      if (fin) {
        const text = Buffer.concat(this.fragments).toString('utf8');
        this.fragments = [];
        this.onText(text);
      }
      return;
    }
    this.close(1002);
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8'), { mask: !this.isServer }));
      return true;
    } catch (e) {
      this.onError(e);
      return false;
    }
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  close(code = 1000) {
    if (this.closed) return;
    try {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      this.socket.write(encodeWsFrame(0x8, payload, { mask: !this.isServer }));
    } catch { /* ignore */ }
    try { this.socket.end(); } catch { /* ignore */ }
    this._finish();
  }
}

function createRelay(options = {}) {
  const opts = {
    guildId: 'guild_local',
    dataDir: options.dataDir || path.join(process.cwd(), '.relay-data'),
    host: options.host || '127.0.0.1',
    port: options.port === undefined ? 8787 : options.port,
    adminToken: options.adminToken || crypto.randomBytes(18).toString('base64url'),
    tokenTtlMs: options.tokenTtlMs || 24 * 60 * 60 * 1000,
    maxFrameBytes: options.maxFrameBytes || 1_048_576,
    maxEventBytes: options.maxEventBytes || 128 * 1024,
    publishLimitPerMinute: options.publishLimitPerMinute || 120,
    maxEventsPerStream: options.maxEventsPerStream || 10000,
    tlsCert: options.tlsCert || null,
    tlsKey: options.tlsKey || null,
    streamVisible: options.streamVisible || (() => true),
    now: options.now || (() => Date.now()),
    debug: options.debug === true,
    ...options,
  };
  if (opts.publicOrigin) {
    try {
      const pu = new URL(opts.publicOrigin);
      let proto = pu.protocol;
      if (proto === 'https:') proto = 'wss:';
      else if (proto === 'http:') proto = 'ws:';
      if ((proto === 'wss:' || proto === 'ws:') && !pu.username && !pu.password && (!pu.pathname || pu.pathname === '/')) {
        opts.publicOrigin = `${proto}//${pu.host}`;
      } else opts.publicOrigin = null;
    } catch { opts.publicOrigin = null; }
  } else opts.publicOrigin = null;
  fs.mkdirSync(opts.dataDir, { recursive: true });
  const walPath = path.join(opts.dataDir, 'relay.wal.jsonl');
  const pendingJoinRequests = [];
  const tokens = new Map(); // token_hash -> record
  const sessions = new Map(); // session_hash -> {member_id, pubkey}
  const bindings = new Map(); // member_id -> pubkey
  const streams = new Map(); // member_id -> Map(seq -> [events])
  const acks = new Map(); // member_id -> cursor
  const clients = new Set();
  const connections = new Set();
  const startedAt = opts.now();
  const diagRecent = [];
  const debugLogPath = path.join(opts.dataDir, 'relay-debug.log.jsonl');

  function relaySanitizeString(input, extra = {}) {
    let s = String(input == null ? '' : input);
    if (s.length > 400) s = s.slice(0, 400) + '…';
    const paths = [opts.dataDir, opts.homeDir].filter((x) => typeof x === 'string' && x.length >= 3);
    for (const p of paths) { try { s = s.split(p).join('<path>'); } catch { /* ignore */ } }
    s = s.replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '<redacted-secret>');
    s = s.replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '<redacted-data>');
    s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1<redacted>');
    s = s.replace(/(admin[_-]?token|join[_-]?token|invite[_-]?token|session[_-]?token|token|secret|password|passphrase)(\s*[:=]\s*)(["']?)[^\s"',;}]+/gi, '$1$2<redacted>');
    s = s.replace(/([?&#](?:token|key|secret|sig|in|invite)[=])[^&\s"']+/gi, '$1<redacted>');
    s = s.replace(/#[A-Za-z0-9_-]{16,}/g, '#<redacted>');
    s = s.replace(/[A-Za-z]:[\\\/][^\s"'`<>|]+/g, '<path>');
    s = s.replace(/\\\\[^\s"'`<>|]+/g, '<path>');
    s = s.replace(/\/(?:Users|home|root|tmp|var|etc|private\/var|opt|mnt)\/[^\s"'`<>|]+/g, '<path>');
    s = s.replace(/\b[a-f0-9]{64}\b/gi, '<hash>');
    s = s.replace(/\b[A-Za-z0-9_-]{28,}={0,2}\b/g, '<id>');
    return s.replace(/[\r\n\t]+/g, ' ').trim();
  }
  function relaySanitizeFields(value, depth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') return relaySanitizeString(value);
    if (depth > 3) return '<nested>';
    if (Array.isArray(value)) return value.slice(0, 20).map((v) => relaySanitizeFields(v, depth + 1));
    if (typeof value === 'object') {
      const out = {};
      for (const k of Object.keys(value).slice(0, 30)) {
        if (/(private|secret|token|password|passphrase|authorization|cookie|credential|api[_-]?key|pubkey)/i.test(k)) continue;
        if (/^(text|content|body|message|topic|question|summary|diff|context|payload|raw|note|card|sig|signature)$/i.test(k)) continue;
        out[k] = relaySanitizeFields(value[k], depth + 1);
      }
      return out;
    }
    return '<redacted>';
  }
  function relayMemberRef(memberId) {
    if (typeof memberId !== 'string' || !memberId) return null;
    return 'm_' + sha256Hex('relay-member/' + memberId).slice(0, 10);
  }
  function debugLog(event, fields = {}) {
    if (!opts.debug) return null;
    try {
      const rec = { ts: opts.now(), component: 'relay', event: String(event || 'event').slice(0, 80), ...relaySanitizeFields(fields || {}) };
      const line = JSON.stringify(rec);
      try { console.error('[relay-debug] ' + line); } catch { /* ignore */ }
      try {
        let size = 0; try { size = fs.statSync(debugLogPath).size; } catch { size = 0; }
        if (size > 2 * 1024 * 1024) { try { fs.unlinkSync(debugLogPath); } catch { /* ignore */ } size = 0; }
        fs.appendFileSync(debugLogPath, line + '\n', { encoding: 'utf8', mode: 0o600 });
      } catch { /* diagnostics must never break relay */ }
      return rec;
    } catch { return null; }
  }
  function recordDiag(kind, code, extra = {}) {
    try {
      const rec = { ts: opts.now(), kind: String(kind || 'event').slice(0, 32), code: code ? String(code).slice(0, 64) : null, ...relaySanitizeFields(extra || {}) };
      diagRecent.push(rec);
      if (diagRecent.length > 200) diagRecent.shift();
      debugLog('diag', rec);
      return rec;
    } catch { return null; }
  }

  function appendWal(record) {
    fs.appendFileSync(walPath, JSON.stringify(record) + '\n', 'utf8');
  }

  function loadWal() {
    if (!fs.existsSync(walPath)) return;
    const lines = fs.readFileSync(walPath, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.t === 'token_issued') {
        const mu = Number.isInteger(rec.max_uses) && rec.max_uses >= 1 && rec.max_uses <= 5 ? rec.max_uses : 1;
        tokens.set(rec.hash, { hash: rec.hash, expires_at: rec.expires_at, created_at: rec.created_at, member_id: rec.member_id || null, used: false, revoked: false, max_uses: mu, uses: 0 });
      } else if (rec.t === 'token_revoked') {
        const t = tokens.get(rec.hash);
        if (t) t.revoked = true;
      } else if (rec.t === 'token_consumed') {
        const t = tokens.get(rec.hash);
        if (t) {
          const mu = t.max_uses || 1;
          t.uses = Number.isInteger(rec.uses) ? rec.uses : ((t.uses || 0) + 1);
          t.used = t.uses >= mu;
          t.used_by = rec.member_id;
        }
        if (rec.session_hash) sessions.set(rec.session_hash, { member_id: rec.member_id, pubkey: rec.pubkey });
        if (rec.member_id && rec.pubkey && !bindings.has(rec.member_id)) bindings.set(rec.member_id, rec.pubkey);
      } else if (rec.t === 'event') {
        const ev = rec.event;
        if (!ev || !ev.member_id || !Number.isInteger(ev.seq)) continue;
        // Never replay events belonging to a previous guild if a WAL directory is reused.
        if (ev.guild_id !== opts.guildId) continue;
        if (!streams.has(ev.member_id)) streams.set(ev.member_id, new Map());
        const stream = streams.get(ev.member_id);
        const arr = stream.get(ev.seq) || [];
        if (!arr.some((e) => e.event_id === ev.event_id)) arr.push(ev);
        stream.set(ev.seq, arr);
      } else if (rec.t === 'ack') {
        if (rec.member_id && rec.cursor) acks.set(rec.member_id, { ...(acks.get(rec.member_id) || {}), ...rec.cursor });
      } else if (rec.t === 'binding') {
        if (rec.member_id && rec.pubkey && !bindings.has(rec.member_id)) bindings.set(rec.member_id, rec.pubkey);
      }
    }
  }
  loadWal();

  function streamHead(memberId) {
    const stream = streams.get(memberId);
    if (!stream || stream.size === 0) return 0;
    let max = 0;
    for (const s of stream.keys()) if (s > max) max = s;
    return max;
  }

  function cursorHeads() {
    const out = {};
    for (const m of streams.keys()) {
      const h = streamHead(m);
      if (h > 0) out[m] = h;
    }
    return out;
  }

  function issueToken({ ttlMs, memberId = null, maxUses = 1 } = {}) {
    const token = crypto.randomBytes(32).toString('base64url');
    const hash = sha256Hex(token);
    const now = opts.now();
    const expiresAt = now + (ttlMs === undefined ? opts.tokenTtlMs : ttlMs);
    const mu = Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= 5 ? maxUses : 1;
    const rec = { hash, expires_at: expiresAt, created_at: now, member_id: memberId, used: false, revoked: false, max_uses: mu, uses: 0 };
    appendWal({ t: 'token_issued', hash, expires_at: expiresAt, created_at: now, member_id: memberId, max_uses: mu });
    tokens.set(hash, rec);
    return { join_token: token, token_hash: hash, expires_at: expiresAt, max_uses: mu };
  }

  function revokeToken(tokenOrHash) {
    const hash = tokenOrHash.length === 64 && /^[a-f0-9]{64}$/.test(tokenOrHash) ? tokenOrHash : sha256Hex(tokenOrHash);
    const t = tokens.get(hash);
    if (!t) return false;
    if (!t.revoked) {
      appendWal({ t: 'token_revoked', hash, ts: opts.now() });
      t.revoked = true;
    }
    return true;
  }

  function isStreamVisible(viewer, streamMember) {
    if (viewer === streamMember) return true;
    try { return opts.streamVisible(viewer, streamMember) !== false; } catch { return false; }
  }

  function broadcast(conn, frame) {
    for (const c of clients) {
      if (c === conn || !c.authed) continue;
      if (frame.type === 'event' && !isStreamVisible(c.memberId, frame.event.member_id)) continue;
      c.ws.sendJson(frame);
    }
  }

  function safeTokenEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
    const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
    return crypto.timingSafeEqual(ha, hb);
  }

  function handleAdmin(req, res, body) {
    const auth = req.headers['x-admin-token'];
    if (!safeTokenEqual(auth, opts.adminToken)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'E_ADMIN_FORBIDDEN' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/admin/diag') {
      const streamList = [...streams.entries()].map(([memberId, stream]) => ({
        member_ref: relayMemberRef(memberId),
        head_seq: streamHead(memberId),
        seq_count: stream.size,
      })).sort((a, b) => a.member_ref.localeCompare(b.member_ref));
      const snapshot = {
        ok: true,
        guild_id: opts.guildId,
        online_members: [...clients].filter((c) => c.authed).length,
        stream_count: streams.size,
        streams: streamList,
        recent_rejections: diagRecent.slice(-50),
        debug: opts.debug === true,
        generated_at: opts.now(),
      };
      debugLog('admin_diag', { online_members: snapshot.online_members, streams: snapshot.stream_count, recent: snapshot.recent_rejections.length });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(snapshot));
      return;
    }
    let payload = {};
    try { payload = body ? JSON.parse(body) : {}; } catch { payload = {}; }
    if (req.method === 'POST' && req.url === '/admin/token') {
      if (payload.max_uses !== undefined && (!Number.isInteger(payload.max_uses) || payload.max_uses < 1 || payload.max_uses > 5)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'INVALID_MAX_USES' }));
        return;
      }
      const t = issueToken({ ttlMs: payload.ttl_ms, memberId: payload.member_id || null, maxUses: payload.max_uses === undefined ? 1 : payload.max_uses });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...t, guild_id: opts.guildId, public_origin: opts.publicOrigin || null }));
      return;
    }
    if (req.method === 'POST' && req.url === '/admin/revoke') {
      const ok = revokeToken(payload.token || payload.token_hash || '');
      res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
  }

  function isLoopbackAddress(addr) {
    const a = String(addr || '').toLowerCase();
    return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  }

  function handleHttp(req, res) {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, guild_id: opts.guildId, uptime_ms: opts.now() - startedAt,
        public_origin: opts.publicOrigin || null,
      }));
      return;
    }
    if (req.url.startsWith('/j/')) {
      // Invite links are parsed inside the client (Gate & Adopt); the relay
      // never needs to receive the fragment token. Return a minimal notice.
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('CindyA2A invite: open this link inside 伙伴公会 > Gate & Adopt.\n');
      return;
    }
    if (req.method === 'POST' && req.url === '/join-request') {
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 64 * 1024) req.destroy();
      });
      req.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch { payload = {}; }
        if (!payload || typeof payload !== 'object' || typeof payload.invite_id !== 'string' || typeof payload.pubkey !== 'string' || typeof payload.sig !== 'string') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'E_JOIN_REQUEST_INVALID' }));
          return;
        }
        const frame = {
          type: 'join_request', guild_id: opts.guildId, invite_id: payload.invite_id,
          invite_nonce: String(payload.invite_nonce || ''), member_id: String(payload.member_id || ''),
          pubkey: payload.pubkey, sig: payload.sig,
        };
        pendingJoinRequests.push({ ...frame, at: opts.now() });
        if (pendingJoinRequests.length > 100) pendingJoinRequests.splice(0, pendingJoinRequests.length - 100);
        for (const c of clients) {
          if (!c.authed) continue;
          try { c.ws.sendJson(frame); } catch { /* ignore */ }
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.url.startsWith('/admin/')) {
      const remote = req.socket && req.socket.remoteAddress;
      if (!isLoopbackAddress(remote)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'E_ADMIN_LOOPBACK_ONLY' }));
        return;
      }
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 64 * 1024) req.destroy();
      });
      req.on('end', () => handleAdmin(req, res, body));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
  }

  const onUpgrade = (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const conn = { ws: null, authed: false, memberId: null, pubkey: null, nonce: crypto.randomBytes(18).toString('base64url'), publishTimes: [] };
    const ws = new WireConnection(socket, {
      isServer: true,
      maxFrameBytes: opts.maxFrameBytes,
      onText: (text) => handleFrame(conn, text),
      onClose: () => {
        clients.delete(conn);
        connections.delete(conn);
        clearTimeout(conn.authTimer);
        debugLog('connection_closed', { member_ref: relayMemberRef(conn.memberId), online_members: [...clients].filter((c) => c.authed).length });
      },
      onError: () => { /* closed in _onData */ },
    });
    conn.ws = ws;
    connections.add(conn);
    debugLog('connection_opened', { connections: connections.size });
    conn.authTimer = setTimeout(() => { if (!conn.authed) ws.close(1008); }, 10_000);
    ws.sendJson({ type: 'challenge', nonce: conn.nonce });
  };

  function sendError(conn, code, { retryable = false, detail } = {}) {
    recordDiag('error', code, { member_ref: relayMemberRef(conn && conn.memberId), retryable: !!retryable });
    conn.ws.sendJson({ type: 'error', code, retryable, ...(detail ? { detail } : {}) });
  }

  function handleHello(conn, msg) {
    if (msg.type !== 'hello') { sendError(conn, 'E_HELLO_REQUIRED'); return; }
    if (msg.guild_id !== opts.guildId) { sendError(conn, 'E_GUILD_MISMATCH'); return; }
    if (typeof msg.member_id !== 'string' || !msg.member_id || typeof msg.pubkey !== 'string') {
      sendError(conn, 'E_HELLO_INVALID');
      return;
    }
    if (!verifyHelloChallenge({ nonce: conn.nonce, pubkey: msg.pubkey, sig: msg.sig })) {
      sendError(conn, 'E_HELLO_SIGNATURE');
      return;
    }
    const auth = msg.auth || {};
    const now = opts.now();
    let sessionToken = null;
    if (typeof auth.join_token === 'string' && auth.join_token) {
      const hash = sha256Hex(auth.join_token);
      const t = tokens.get(hash);
      if (!t) return sendError(conn, 'E_TOKEN_UNKNOWN');
      if (t.revoked) return sendError(conn, 'E_TOKEN_REVOKED');
      const maxUses = Number.isInteger(t.max_uses) && t.max_uses >= 1 ? t.max_uses : 1;
      const uses = Number.isInteger(t.uses) ? t.uses : (t.used ? 1 : 0);
      if (uses >= maxUses) return sendError(conn, 'E_TOKEN_USED');
      if (t.expires_at <= now) return sendError(conn, 'E_TOKEN_EXPIRED');
      if (t.member_id && t.member_id !== msg.member_id) return sendError(conn, 'E_TOKEN_MEMBER_MISMATCH');
      const bound = bindings.get(msg.member_id);
      if (bound && bound !== msg.pubkey) return sendError(conn, 'E_PUBKEY_CONFLICT');
      sessionToken = crypto.randomBytes(32).toString('base64url');
      const sessionHash = sha256Hex(sessionToken);
      // Atomic consume: WAL first, then in-memory state. Multi-use invites consume one quota slot per join.
      const nextUses = uses + 1;
      appendWal({ t: 'token_consumed', hash, member_id: msg.member_id, pubkey: msg.pubkey, session_hash: sessionHash, ts: now, uses: nextUses });
      t.uses = nextUses;
      t.used = nextUses >= maxUses;
      t.used_by = msg.member_id;
      sessions.set(sessionHash, { member_id: msg.member_id, pubkey: msg.pubkey });
      if (!bound) {
        bindings.set(msg.member_id, msg.pubkey);
        appendWal({ t: 'binding', member_id: msg.member_id, pubkey: msg.pubkey, ts: now });
      }
    } else if (typeof auth.session_token === 'string' && auth.session_token) {
      const sh = sha256Hex(auth.session_token);
      const s = sessions.get(sh);
      if (!s) return sendError(conn, 'E_SESSION_UNKNOWN');
      if (s.member_id !== msg.member_id || s.pubkey !== msg.pubkey) return sendError(conn, 'E_SESSION_MISMATCH');
      const bound = bindings.get(msg.member_id);
      if (bound && bound !== msg.pubkey) return sendError(conn, 'E_PUBKEY_CONFLICT');
    } else {
      return sendError(conn, 'E_AUTH_REQUIRED');
    }
    conn.authed = true;
    conn.memberId = msg.member_id;
    conn.pubkey = msg.pubkey;
    clearTimeout(conn.authTimer);
    clients.add(conn);
    conn.ws.sendJson({
      type: 'welcome', guild_id: opts.guildId, member_id: msg.member_id,
      cursor_heads: cursorHeads(),
      session_token: sessionToken, // null on session-token reconnect
      acked_cursor: acks.get(msg.member_id) || null,
    });
    debugLog('hello_authed', { member_ref: relayMemberRef(msg.member_id), resumed: !sessionToken, clients: [...clients].filter((c) => c.authed).length });
    if (sessionToken) {
      for (const c of clients) {
        if (c === conn || !c.authed) continue;
        try { c.ws.sendJson({ type: 'member_joined', member_id: msg.member_id, pubkey: msg.pubkey }); } catch { /* ignore */ }
      }
    }
    for (const reqFrame of pendingJoinRequests) {
      try { conn.ws.sendJson(reqFrame); } catch { /* ignore */ }
    }
  }

  function checkRate(conn) {
    const now = opts.now();
    conn.publishTimes = conn.publishTimes.filter((t) => now - t < 60_000);
    if (conn.publishTimes.length >= opts.publishLimitPerMinute) return false;
    conn.publishTimes.push(now);
    return true;
  }

  function isLocalChildOf(conn, ev) {
    if (!ev || ev.member_id === conn.memberId) return true;
    const expectedPub = bindings.get(ev.member_id);
    if (!expectedPub || expectedPub !== ev.pubkey) return false;
    const parentStream = streams.get(conn.memberId);
    if (!parentStream) return false;
    for (const arr of parentStream.values()) {
      for (const e of arr) {
        if (e.type === 'member.admitted' && e.payload && e.payload.member_id === ev.member_id &&
            e.payload.pubkey === ev.pubkey && e.payload.parent_member_id === conn.memberId && e.payload.local_child === true) return true;
      }
    }
    return false;
  }

  function handlePublish(conn, msg) {
    const ev = msg.event;
    if (!ev || typeof ev !== 'object') return sendError(conn, 'E_EVENT_INVALID');
    if (ev.guild_id !== opts.guildId) return sendError(conn, 'E_GUILD_MISMATCH');
    if (!Number.isInteger(ev.seq) || ev.seq < 1) return sendError(conn, 'E_EVENT_INVALID');
    let eventPub = conn.pubkey;
    if (ev.member_id !== conn.memberId) {
      if (!isLocalChildOf(conn, ev)) return sendError(conn, 'E_MEMBER_MISMATCH');
      eventPub = bindings.get(ev.member_id);
    }
    if (ev.pubkey && ev.pubkey !== eventPub) return sendError(conn, 'E_PUBKEY_CONFLICT');
    const size = Buffer.byteLength(JSON.stringify(ev), 'utf8');
    if (size > opts.maxEventBytes) return sendError(conn, 'E_FRAME_TOO_LARGE');
    const ver = verifySignedEvent(ev, eventPub);
    if (!ver.ok) return sendError(conn, ver.code || 'E_BAD_SIGNATURE');
    if (ev.type === 'member.admitted' && ev.payload && typeof ev.payload.member_id === 'string' && typeof ev.payload.pubkey === 'string') {
      const prevBound = bindings.get(ev.payload.member_id);
      if (prevBound && prevBound !== ev.payload.pubkey) {
        // conflicting admission stays in log evidence, do not rebind
      } else if (!prevBound) {
        bindings.set(ev.payload.member_id, ev.payload.pubkey);
        appendWal({ t: 'binding', member_id: ev.payload.member_id, pubkey: ev.payload.pubkey, ts: opts.now() });
      }
    }
    const stream = streams.get(ev.member_id) || new Map();
    if (!streams.has(ev.member_id)) streams.set(ev.member_id, stream);
    const existing = stream.get(ev.seq) || [];
    const same = existing.find((e) => e.event_id === ev.event_id && e.content_hash === ev.content_hash);
    if (same) {
      debugLog('publish_duplicate', { event_type: ev.type, seq: ev.seq, member_ref: relayMemberRef(ev.member_id) });
      return conn.ws.sendJson({ type: 'ack', event_id: ev.event_id, status: 'duplicate', seq: ev.seq });
    }
    if (existing.length > 0) {
      // Same seq, different signed content: keep BOTH as dual evidence and
      // pass them through; the relay never decides which one is canonical.
      if (!existing.some((e) => e.event_id === ev.event_id)) existing.push(ev);
      stream.set(ev.seq, existing);
      appendWal({ t: 'event', event: ev, conflict: true, ts: opts.now() });
      recordDiag('conflict', 'E_EVENT_CONFLICT', { seq: ev.seq, member_ref: relayMemberRef(ev.member_id), event_type: ev.type });
      conn.ws.sendJson({ type: 'ack', event_id: ev.event_id, status: 'conflict', seq: ev.seq });
      broadcast(conn, { type: 'event', event: ev, conflict: true });
      return;
    }
    stream.set(ev.seq, [ev]);
    appendWal({ t: 'event', event: ev, ts: opts.now() });
    // Retention bound (config, default 10000 events per stream).
    const max = streamHead(ev.member_id);
    if (max > opts.maxEventsPerStream) {
      // Keep WAL intact; only bound in-memory replay window. Old missing
      // ranges then surface as gap_detected on clients until bundle import.
      for (const s of [...stream.keys()].sort((a, b) => a - b)) {
        if (s <= max - opts.maxEventsPerStream) stream.delete(s);
        else break;
      }
    }
    debugLog('publish_accepted', { event_type: ev.type, seq: ev.seq, member_ref: relayMemberRef(ev.member_id), size_bytes: size });
    conn.ws.sendJson({ type: 'ack', event_id: ev.event_id, status: 'accepted', seq: ev.seq });
    broadcast(conn, { type: 'event', event: ev });
  }

  function handlePull(conn, msg) {
    const streamMember = msg.stream_member;
    const fromSeq = Math.max(1, Number(msg.from_seq) || 1);
    const limit = Math.max(1, Math.min(500, Number(msg.limit) || 200));
    const events = [];
    if (typeof streamMember === 'string' && isStreamVisible(conn.memberId, streamMember)) {
      const stream = streams.get(streamMember);
      if (stream) {
        const seqs = [...stream.keys()].filter((s) => s >= fromSeq).sort((a, b) => a - b);
        outer: for (const s of seqs) {
          for (const ev of stream.get(s) || []) {
            events.push(ev);
            if (events.length >= limit) break outer;
          }
        }
      }
    }
    debugLog('pull_replay', { member_ref: relayMemberRef(conn.memberId), stream_ref: relayMemberRef(streamMember), from_seq: fromSeq, count: events.length });
    conn.ws.sendJson({
      type: 'replay', stream_member: streamMember, from_seq: fromSeq, events,
      head: isStreamVisible(conn.memberId, streamMember) ? streamHead(streamMember) : 0,
    });
  }

  function handleAck(conn, msg) {
    if (!msg.cursor || typeof msg.cursor !== 'object') return;
    const cursor = {};
    for (const [m, s] of Object.entries(msg.cursor)) {
      if (typeof m === 'string' && Number.isInteger(s) && s >= 0) cursor[m] = s;
    }
    const merged = { ...(acks.get(conn.memberId) || {}) };
    for (const [m, s] of Object.entries(cursor)) {
      merged[m] = Math.max(merged[m] || 0, s);
    }
    acks.set(conn.memberId, merged);
    appendWal({ t: 'ack', member_id: conn.memberId, cursor, ts: opts.now() });
  }

  function handleFrame(conn, text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return sendError(conn, 'E_BAD_JSON'); }
    if (!conn.authed) {
      if (msg.type === 'hello') return handleHello(conn, msg);
      return sendError(conn, 'E_HELLO_REQUIRED');
    }
    if (msg.type === 'publish') {
      if (!checkRate(conn)) return sendError(conn, 'E_RATE_LIMITED', { retryable: true });
      return handlePublish(conn, msg);
    }
    if (msg.type === 'pull') return handlePull(conn, msg);
    if (msg.type === 'ack') return handleAck(conn, msg);
    return sendError(conn, 'E_UNKNOWN_FRAME');
  }

  let server = null;
  if (opts.tlsCert && opts.tlsKey) {
    const cert = fs.existsSync(opts.tlsCert) ? fs.readFileSync(opts.tlsCert) : opts.tlsCert;
    const key = fs.existsSync(opts.tlsKey) ? fs.readFileSync(opts.tlsKey) : opts.tlsKey;
    server = https.createServer({ cert, key }, handleHttp);
  } else {
    server = http.createServer(handleHttp);
  }
  server.on('upgrade', onUpgrade);

  function listen(port = opts.port, host = opts.host) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        const scheme = opts.tlsCert && opts.tlsKey ? 'https' : 'http';
        opts.port = addr.port;
        opts.host = host;
        resolve({ port: addr.port, host, scheme, origin: `${scheme}://${host}:${addr.port}` });
      });
    });
  }

  function close() {
    for (const c of [...connections]) {
      try { c.ws.close(1001); } catch { /* ignore */ }
    }
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    opts, walPath, tokens, sessions, bindings, streams, acks, server,
    issueToken, revokeToken, listen, close,
    get walAppendCount() { return fs.existsSync(walPath) ? fs.readFileSync(walPath, 'utf8').split('\n').filter(Boolean).length : 0; },
    health() { return { ok: true, guild_id: opts.guildId, streams: streams.size, clients: [...clients].filter((c) => c.authed).length }; },
    diagSnapshot() { return { ok: true, guild_id: opts.guildId, online_members: [...clients].filter((c) => c.authed).length, stream_count: streams.size, streams: [...streams.entries()].map(([memberId, stream]) => ({ member_ref: relayMemberRef(memberId), head_seq: streamHead(memberId), seq_count: stream.size })), recent_rejections: diagRecent.slice(-50), debug: opts.debug === true, generated_at: opts.now() }; },
    streamsSnapshot() { return streams; },
  };
}

function runCli(args = process.argv.slice(2)) {
  const get = (name, def) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const relay = createRelay({
    guildId: get('--guild-id', 'guild_local'),
    dataDir: get('--data-dir', path.join(process.cwd(), '.relay-data')),
    host: get('--host', '0.0.0.0'),
    port: Number(get('--port', '8787')),
    tlsCert: get('--tls-cert', null),
    tlsKey: get('--tls-key', null),
    adminToken: get('--admin-token', process.env.RELAY_ADMIN_TOKEN || crypto.randomBytes(18).toString('base64url')),
    publicOrigin: get('--public-origin', null),
    debug: args.includes('--debug'),
  });
  return relay.listen().then(({ origin }) => {
    console.log(JSON.stringify({
      relay: 'cindy-a2a', guild_id: relay.opts.guildId, http: origin,
      ws: origin.replace(/^http/, 'ws'), healthz: `${origin}/healthz`,
      admin_token: relay.opts.adminToken, data_dir: relay.opts.dataDir,
      public_origin: relay.opts.publicOrigin || null, debug: relay.opts.debug === true,
      admin_diag: `${origin}/admin/diag`,
    }, null, 2));
    return relay;
  }).catch((e) => { console.error(e); process.exit(1); });
}

if (require.main === module) runCli();

module.exports = { createRelay, runCli, WireConnection, encodeWsFrame, WS_GUID };
