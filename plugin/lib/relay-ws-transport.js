'use strict';
// TransportAdapter implementation over the self-hosted relay WebSocket protocol.
// Frames: server challenge -> hello{sig} -> welcome; publish/pull/ack/event/replay.
const { connectWs } = require('./ws-client');
const { parseInvite } = require('./invite');
const { validateRelayOrigin } = require('./origin-validator');

function makeErr(code, message, extra = {}) {
  const e = new Error(`${code}: ${message}`);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

class RelayWsTransport {
  constructor({ identity, connectTimeoutMs = 5000, requestTimeoutMs = 5000, maxFrameBytes = 1_048_576, onMemberJoined = null, onJoinRequest = null } = {}) {
    if (!identity) throw makeErr('E_TRANSPORT', 'identity required');
    this.identity = identity;
    this.connectTimeoutMs = connectTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxFrameBytes = maxFrameBytes;
    this.ws = null;
    this.state = 'disconnected';
    this.invite = null;
    this.sessionToken = null;
    this.pinned = null; // {origin, spki}
    this.cursorHeads = {};
    this.ackedCursor = null;
    this.onEvent = null;
    this.onState = null;
    this.onMemberJoined = onMemberJoined;
    this.onJoinRequest = onJoinRequest;
    this.pendingPublish = new Map();
    this.pendingPulls = [];
    this.pendingConnect = null;
    this.lastError = null;
  }

  _setState(s) {
    this.state = s;
    try { if (this.onState) this.onState(s); } catch { /* ignore */ }
  }

  _rejectPending(err) {
    for (const [, p] of this.pendingPublish) { clearTimeout(p.timer); p.reject(err); }
    this.pendingPublish.clear();
    for (const p of this.pendingPulls) { clearTimeout(p.timer); p.reject(err); }
    this.pendingPulls = [];
  }

  async connect(inviteInput, opts = {}) {
    const invite = typeof inviteInput === 'string' ? parseInvite(inviteInput, opts) : inviteInput;
    if (!invite || !invite.origin) throw makeErr('E_INVITE_INVALID', 'invite object required');
    const check = validateRelayOrigin(invite.origin, {
      spkiFingerprint: invite.spkiFingerprint || (this.pinned && this.pinned.spki) || opts.spkiFingerprint,
    });
    if (!check.ok) throw makeErr(check.code, check.reason);
    if (this.pinned && !opts.allowRepin) {
      if (this.pinned.origin !== check.origin || this.pinned.spki !== (check.spki ? check.spki.canonical : null)) {
        throw makeErr('E_ORIGIN_PINNED', 'relay origin/SPKI differs from the pinned origin');
      }
    } else if (opts.allowRepin) {
      this.pinned = { origin: check.origin, spki: check.spki ? check.spki.canonical : null };
    } else {
      this.pinned = { origin: check.origin, spki: check.spki ? check.spki.canonical : null };
    }
    if (this.state === 'connected' || this.state === 'connecting') throw makeErr('E_TRANSPORT_STATE', `already ${this.state}`);
    this._setState('connecting');
    this.invite = invite;
    this.lastError = null;
    let ws;
    try {
      ws = await connectWs(check.origin, {
        spkiFingerprint: check.spki ? check.spki.canonical : undefined,
        timeoutMs: this.connectTimeoutMs,
        maxFrameBytes: this.maxFrameBytes,
      });
    } catch (e) {
      this._setState('disconnected');
      throw e;
    }
    this.ws = ws;
    const useSession = !!this.sessionToken && !opts.forceJoinToken &&
      this.sessionGuild === (invite.guildId || invite.guildFingerprint);
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.pendingConnect = null;
        this.close().catch(() => {});
        reject(makeErr('E_HELLO_TIMEOUT', 'relay hello timed out'));
      }, this.connectTimeoutMs);
      const finish = (err, welcome) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.pendingConnect = null;
        if (err) {
          this._setState('disconnected');
          try { ws.close(1008); } catch { /* ignore */ }
          reject(err);
        } else {
          this._setState('connected');
          resolve(welcome);
        }
      };
      this.pendingConnect = { resolve: (w) => finish(null, w), reject: (e) => finish(e) };

      ws.on('message', (text) => this._onMessage(text));
      ws.on('close', () => {
        this.ws = null;
        if (this.pendingConnect) this.pendingConnect.reject(makeErr('E_DISCONNECTED', 'connection closed during hello'));
        this._rejectPending(makeErr('E_DISCONNECTED', 'connection closed'));
        if (this.state !== 'disconnected') this._setState('disconnected');
      });
      ws.on('error', (err) => {
        this.lastError = err;
        if (this.pendingConnect) this.pendingConnect.reject(err);
      });

      const challengeHandler = (msg) => {
        if (msg.type !== 'challenge') return;
        const auth = useSession ? { session_token: this.sessionToken } : { join_token: invite.joinToken };
        const sig = this.identity.signHelloChallenge(msg.nonce);
        ws.sendJson({
          type: 'hello',
          guild_id: invite.guildId || invite.guildFingerprint,
          member_id: opts.memberId || this.memberId || `m_${this.identity.fingerprint}`,
          pubkey: this.identity.publicKeyBase64,
          auth,
          sig,
        });
      };
      this._challengeHandler = challengeHandler;
    });
  }

  _onMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.type === 'challenge') {
      if (this._challengeHandler) this._challengeHandler(msg);
      return;
    }
    if (msg.type === 'welcome') {
      this.cursorHeads = msg.cursor_heads || {};
      this.ackedCursor = msg.acked_cursor || null;
      if (msg.session_token) this.sessionToken = msg.session_token;
      this.sessionGuild = msg.guild_id;
      this.memberId = msg.member_id;
      if (this.pendingConnect) this.pendingConnect.resolve(msg);
      return;
    }
    if (msg.type === 'event') {
      this._pendingEventConflict = !!msg.conflict;
      if (this.onEvent) this.onEvent(msg.event, { conflict: !!msg.conflict });
      return;
    }
    if (msg.type === 'member_joined') {
      try { if (this.onMemberJoined) this.onMemberJoined({ member_id: msg.member_id, pubkey: msg.pubkey }); } catch { /* ignore */ }
      return;
    }
    if (msg.type === 'join_request') {
      try { if (this.onJoinRequest) this.onJoinRequest({
        guild_id: msg.guild_id, invite_id: msg.invite_id, invite_nonce: msg.invite_nonce,
        member_id: msg.member_id, pubkey: msg.pubkey, sig: msg.sig,
      }); } catch { /* ignore */ }
      return;
    }
    if (msg.type === 'ack') {
      const p = this.pendingPublish.get(msg.event_id);
      if (p) {
        clearTimeout(p.timer);
        this.pendingPublish.delete(msg.event_id);
        p.resolve({ status: msg.status, seq: msg.seq, event_id: msg.event_id, conflict: msg.status === 'conflict' });
      }
      return;
    }
    if (msg.type === 'replay') {
      const idx = this.pendingPulls.findIndex((p) => p.stream_member === msg.stream_member && p.from_seq === msg.from_seq);
      const p = idx >= 0 ? this.pendingPulls.splice(idx, 1)[0] : this.pendingPulls.shift();
      if (p) {
        clearTimeout(p.timer);
        p.resolve(msg.events || []);
      }
      return;
    }
    if (msg.type === 'error') {
      const err = makeErr(msg.code || 'E_RELAY', msg.detail || msg.code || 'relay error', { retryable: !!msg.retryable });
      this.lastError = err;
      if (this.pendingConnect) {
        this.pendingConnect.reject(err);
      } else if (this.pendingPublish.size > 0) {
        for (const [, p] of this.pendingPublish) { clearTimeout(p.timer); p.reject(err); }
        this.pendingPublish.clear();
      } else if (this.pendingPulls.length > 0) {
        for (const p of this.pendingPulls) { clearTimeout(p.timer); p.reject(err); }
        this.pendingPulls = [];
      }
    }
  }

  publish(ev) {
    if (!this.ws || this.state !== 'connected') return Promise.reject(makeErr('E_NOT_CONNECTED', 'transport not connected'));
    if (!ev || !ev.event_id) return Promise.reject(makeErr('E_EVENT_INVALID', 'event_id required'));
    if (this.pendingPublish.has(ev.event_id)) return Promise.reject(makeErr('E_DUPLICATE_PUBLISH', 'publish already in flight'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPublish.delete(ev.event_id);
        reject(makeErr('E_PUBLISH_TIMEOUT', 'publish ack timed out'));
      }, this.requestTimeoutMs);
      this.pendingPublish.set(ev.event_id, { resolve, reject, timer });
      try {
        this.ws.sendJson({ type: 'publish', event: ev });
      } catch (e) {
        clearTimeout(timer);
        this.pendingPublish.delete(ev.event_id);
        reject(e);
      }
    });
  }

  pull(streamMember, fromSeq, limit = 200) {
    if (!this.ws || this.state !== 'connected') return Promise.reject(makeErr('E_NOT_CONNECTED', 'transport not connected'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.pendingPulls.findIndex((p) => p.resolve === resolve);
        if (i >= 0) this.pendingPulls.splice(i, 1);
        reject(makeErr('E_PULL_TIMEOUT', 'pull timed out'));
      }, this.requestTimeoutMs);
      this.pendingPulls.push({ stream_member: streamMember, from_seq: fromSeq, resolve, reject, timer });
      try {
        this.ws.sendJson({ type: 'pull', stream_member: streamMember, from_seq: fromSeq, limit });
      } catch (e) {
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  subscribe(onEvent, onState) {
    this.onEvent = onEvent || null;
    this.onState = onState || null;
    return () => {
      if (this.onEvent === onEvent) this.onEvent = null;
      if (this.onState === onState) this.onState = null;
    };
  }

  ack(cursor) {
    if (!this.ws || this.state !== 'connected') return Promise.reject(makeErr('E_NOT_CONNECTED', 'transport not connected'));
    this.ws.sendJson({ type: 'ack', cursor });
    return Promise.resolve();
  }

  async close() {
    this._challengeHandler = null;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try { ws.close(1000); } catch { /* ignore */ }
    }
    this._rejectPending(makeErr('E_DISCONNECTED', 'transport closed'));
    if (this.pendingConnect) {
      this.pendingConnect.reject(makeErr('E_DISCONNECTED', 'transport closed'));
      this.pendingConnect = null;
    }
    this._setState('disconnected');
  }
}

module.exports = { RelayWsTransport };
