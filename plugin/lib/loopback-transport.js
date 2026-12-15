'use strict';
// In-memory TransportAdapter used for deterministic protocol tests and for
// future non-network transports. Mirrors the relay's dedup/conflict/replay
// semantics without sockets.
function makeErr(code, message) {
  const e = new Error(`${code}: ${message}`);
  e.code = code;
  return e;
}

class LoopbackBroker {
  constructor({ guildId = 'guild_loopback', maxEventsPerStream = 10000 } = {}) {
    this.guildId = guildId;
    this.maxEventsPerStream = maxEventsPerStream;
    this.streams = new Map(); // `${member}` -> Map(seq -> [events])
    this.clients = new Set();
    this.tokens = new Map(); // hash -> {used, revoked, expiresAt}
    this.acks = new Map();
  }

  issueToken({ ttlMs = 86400000, token = null } = {}) {
    const raw = token || require('node:crypto').randomBytes(24).toString('base64url');
    const hash = require('node:crypto').createHash('sha256').update(raw).digest('hex');
    this.tokens.set(hash, { used: false, revoked: false, expiresAt: Date.now() + ttlMs });
    return { join_token: raw, token_hash: hash };
  }

  revokeToken(raw) {
    const hash = require('node:crypto').createHash('sha256').update(raw).digest('hex');
    const t = this.tokens.get(hash);
    if (t) t.revoked = true;
    return !!t;
  }

  cursorHeads() {
    const out = {};
    for (const [m, stream] of this.streams) {
      let max = 0;
      for (const s of stream.keys()) if (s > max) max = s;
      if (max > 0) out[m] = max;
    }
    return out;
  }

  broadcast(conn, frame) {
    for (const c of this.clients) {
      if (c === conn || !c.connected) continue;
      if (frame.type === 'event' && c.memberId !== frame.event.member_id) {
        queueMicrotask(() => { if (c.connected && c.onEvent) c.onEvent(frame.event, { conflict: !!frame.conflict }); });
      }
    }
  }
}

class LoopbackTransport {
  constructor({ identity, broker, guildId, memberId, connectDelayMs = 0 } = {}) {
    this.identity = identity;
    this.broker = broker || new LoopbackBroker({ guildId: guildId || 'guild_loopback' });
    this.memberId = memberId || `m_${identity.fingerprint}`;
    this.connected = false;
    this.onEvent = null;
    this.onState = null;
    this.sessionToken = null;
    this.connectDelayMs = connectDelayMs;
    this.cursorHeads = {};
  }

  async connect(invite = {}, opts = {}) {
    const broker = this.broker;
    const tokenRaw = opts.joinToken || invite.joinToken || this._pendingJoinToken || null;
    if (!opts.forceJoinToken && this.sessionToken) {
      // session reconnect: no token consumption
    } else if (tokenRaw) {
      const hash = require('node:crypto').createHash('sha256').update(tokenRaw).digest('hex');
      const t = broker.tokens.get(hash);
      if (!t) throw makeErr('E_TOKEN_UNKNOWN', 'unknown join token');
      if (t.revoked) throw makeErr('E_TOKEN_REVOKED', 'join token revoked');
      if (t.used) throw makeErr('E_TOKEN_USED', 'join token already consumed');
      if (t.expiresAt <= Date.now()) throw makeErr('E_TOKEN_EXPIRED', 'join token expired');
      t.used = true;
      this.sessionToken = require('node:crypto').randomBytes(16).toString('base64url');
    }
    if (this.connectDelayMs > 0) await new Promise((r) => setTimeout(r, this.connectDelayMs));
    this.connected = true;
    this.cursorHeads = broker.cursorHeads();
    broker.clients.add(this);
    this.onState?.('connected');
    return { type: 'welcome', cursor_heads: this.cursorHeads };
  }

  publish(ev) {
    if (!this.connected) return Promise.reject(makeErr('E_NOT_CONNECTED', 'not connected'));
    const broker = this.broker;
    if (!broker.streams.has(ev.member_id)) broker.streams.set(ev.member_id, new Map());
    const stream = broker.streams.get(ev.member_id);
    const existing = stream.get(ev.seq) || [];
    if (existing.some((e) => e.event_id === ev.event_id)) {
      return Promise.resolve({ status: 'duplicate', seq: ev.seq, event_id: ev.event_id });
    }
    if (existing.length > 0) {
      if (!existing.some((e) => e.event_id === ev.event_id)) existing.push(ev);
      stream.set(ev.seq, existing);
      broker.broadcast(this, { type: 'event', event: ev, conflict: true });
      return Promise.resolve({ status: 'conflict', conflict: true, seq: ev.seq, event_id: ev.event_id });
    }
    stream.set(ev.seq, [ev]);
    broker.broadcast(this, { type: 'event', event: ev });
    return Promise.resolve({ status: 'accepted', seq: ev.seq, event_id: ev.event_id });
  }

  async pull(streamMember, fromSeq, limit = 200) {
    if (!this.connected) throw makeErr('E_NOT_CONNECTED', 'not connected');
    const stream = this.broker.streams.get(streamMember);
    const out = [];
    if (stream) {
      for (const s of [...stream.keys()].filter((x) => x >= fromSeq).sort((a, b) => a - b)) {
        for (const ev of stream.get(s) || []) {
          out.push(ev);
          if (out.length >= limit) return out;
        }
      }
    }
    return out;
  }

  subscribe(onEvent, onState) {
    this.onEvent = onEvent || null;
    this.onState = onState || null;
    return () => {
      if (this.onEvent === onEvent) this.onEvent = null;
      if (this.onState === onState) this.onState = null;
    };
  }

  async ack(cursor) {
    const merged = { ...(this.broker.acks.get(this.memberId) || {}), ...cursor };
    this.broker.acks.set(this.memberId, merged);
  }

  async close() {
    this.connected = false;
    this.broker.clients.delete(this);
    this.onState?.('disconnected');
  }
}

module.exports = { LoopbackTransport, LoopbackBroker };
