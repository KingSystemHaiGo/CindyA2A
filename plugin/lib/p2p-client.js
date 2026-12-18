'use strict';
// Guest-side P2P tunnel. It joins the invite's rendezvous topic as a client,
// authenticates the host key pinned by the invite, and exposes a loopback TCP
// port that the existing RelayWsTransport connects to as if it were a local
// relay. All HTTP/WS frames (join-request included) then travel over P2P.
const net = require('node:net');
const { createSwarm: defaultCreateSwarm } = require('./p2p-loader');
const { verifyHostKey, buildOkNonce, proofIdForMember, proofIdForJoinToken, verifyHelloSig, P2P_PROTOCOL_VERSION } = require('./p2p-auth');
const { attachFrameReader, encodeFrame, sendJsonFrame, parseJsonFrame, MuxClient } = require('./p2p-mux');

function makeErr(code, message, extra = {}) {
  const e = new Error(code + ': ' + message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

function topicBuffer(topicB64) {
  try {
    const b = Buffer.from(String(topicB64 || ''), 'base64url');
    if (b.length !== 32) throw new Error('bad length');
    return b;
  } catch {
    throw makeErr('E_P2P_TOPIC_INVALID', 'P2P topic must be 32 bytes base64url');
  }
}

class P2PClient {
  constructor(options = {}) {
    if (!options.identity) throw makeErr('E_P2P_CLIENT', 'identity required');
    if (!options.guildId || !options.topic) throw makeErr('E_P2P_CLIENT', 'guildId and topic required');
    if (!verifyHostKey({ hostPubkey: options.hostPubkey, hostFingerprint: options.hostFingerprint })) {
      throw makeErr('E_P2P_HOST_KEY', 'host key does not match host fingerprint');
    }
    this.identity = options.identity;
    this.guildId = options.guildId;
    this.guildFingerprint = options.guildFingerprint || options.guildId;
    this.topic = options.topic;
    this.hostPubkey = options.hostPubkey;
    this.hostFingerprint = options.hostFingerprint;
    this.joinToken = options.joinToken || null;
    this.memberId = options.memberId || `m_${options.identity.fingerprint}`;
    this.createSwarmImpl = options.createSwarm || defaultCreateSwarm;
    this.handshakeTimeoutMs = Number(options.handshakeTimeoutMs) > 0 ? Number(options.handshakeTimeoutMs) : 5000;
    this.waitTimeoutMs = Number(options.waitTimeoutMs) > 0 ? Number(options.waitTimeoutMs) : 8000;
    this.onState = typeof options.onState === 'function' ? options.onState : null;
    this.onDiag = typeof options.onDiag === 'function' ? options.onDiag : null;
    this.swarm = null;
    this.discovery = null;
    this.server = null;
    this.localPort = 0;
    this.origin = null;
    this.active = null;
    this.mux = null;
    this.state = 'stopped';
    this.lastError = null;
    this.waiters = [];
    this.pendingSockets = new Set();
    this.stats = { swarmConnections: 0, authenticated: 0, authFailures: 0, replaced: 0 };
  }

  _setState(s) {
    this.state = s;
    try { if (this.onState) this.onState(s); } catch { /* ignore */ }
  }

  _diag(event, extra = {}) {
    try { if (this.onDiag) this.onDiag(event, extra); } catch { /* ignore */ }
  }

  snapshot() {
    return {
      enabled: !!this.swarm,
      state: this.state,
      connected: !!(this.active && !this.active.destroyed),
      origin: this.origin,
      last_error: this.lastError || null,
      stats: { ...this.stats },
    };
  }

  async start() {
    if (this.swarm && this.server) return this;
    if (this.server) { await this._closeServer(); }
    this.server = net.createServer((socket) => this._onLocalSocket(socket));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        this.localPort = this.server.address().port;
        resolve();
      });
    });
    this.origin = `ws://127.0.0.1:${this.localPort}`;
    this.swarm = this.createSwarmImpl({});
    this.swarm.on('connection', (socket) => this._onConnection(socket));
    this.swarm.on('error', (e) => {
      this.lastError = (e && e.code) || 'E_P2P_SWARM';
      this._diag('swarm_error', { error_code: this.lastError });
    });
    this._setState('connecting');
    this.discovery = this.swarm.join(topicBuffer(this.topic), { server: false, client: true });
    if (this.discovery && typeof this.discovery.flushed === 'function') {
      const flushed = Promise.resolve(this.discovery.flushed()).catch(() => {});
      const timeoutMs = Number(process.env.CINDY_A2A_P2P_LOOKUP_TIMEOUT_MS || 15000);
      await Promise.race([flushed, new Promise((r) => { const t = setTimeout(r, timeoutMs); if (t.unref) t.unref(); })]);
    }
    if (this.state !== 'connected') this._setState('connecting');
    return this;
  }

  waitConnected(timeoutMs) {
    if (this.active && !this.active.destroyed) return Promise.resolve(this.origin);
    const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.waitTimeoutMs;
    return new Promise((resolve, reject) => {
      let done = false;
      const waiter = { resolve: (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); }, reject: (e) => { if (done) return; done = true; clearTimeout(timer); reject(e); } };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.waiters = this.waiters.filter((w) => w !== waiter);
        this._setState('waiting');
        const e = makeErr('E_P2P_TIMEOUT', '等待房主在线重连（本地事件已持久化，上线自动补齐）');
        e.waitingHost = true;
        reject(e);
      }, ms);
      if (timer.unref) timer.unref();
      this.waiters.push(waiter);
    });
  }

  async connect(timeoutMs) {
    await this.start();
    await this.waitConnected(timeoutMs);
    return { origin: this.origin, state: this.state };
  }

  _resolveWaiters() {
    if (!this.waiters.length) return;
    const waiters = this.waiters; this.waiters = [];
    for (const w of waiters) w.resolve(this.origin);
  }

  _rejectWaiters(err) {
    if (!this.waiters.length) return;
    const waiters = this.waiters; this.waiters = [];
    for (const w of waiters) w.reject(err);
  }

  _onLocalSocket(socket) {
    if (!this.active || !this.mux || this.state !== 'connected') {
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    this.mux.accept(socket);
  }

  _onConnection(socket) {
    if (!socket || typeof socket.on !== 'function') return;
    this.stats.swarmConnections++;
    if (this.active && !this.active.destroyed) {
      this.stats.replaced++;
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    if (this.pendingSockets.size >= 4) { try { socket.destroy(); } catch { /* ignore */ } return; }
    this.pendingSockets.add(socket);
    const challengeRef = { challenge: null };
    let settled = false;
    let frames = null;
    let timer = null;
    const cleanupPending = () => { this.pendingSockets.delete(socket); if (timer) clearTimeout(timer); };
    const fail = (code) => {
      if (settled) return;
      settled = true;
      this.stats.authFailures++;
      this.lastError = code;
      if (frames) frames.detach();
      cleanupPending();
      try { socket.destroy(); } catch { /* ignore */ }
      this._diag('handshake_failed', { error_code: code });
      this._rejectWaiters(makeErr(code, 'P2P handshake failed: ' + code));
    };
    timer = setTimeout(() => fail('E_P2P_HANDSHAKE_TIMEOUT'), this.handshakeTimeoutMs);
    if (timer.unref) timer.unref();
    socket.on('error', () => { cleanupPending(); });
    socket.on('close', () => { cleanupPending(); });

    frames = attachFrameReader(socket, (frame) => {
      if (settled) return;
      const msg = parseJsonFrame(frame);
      if (!msg || msg.v !== P2P_PROTOCOL_VERSION) return fail('E_P2P_BAD_FRAME');
      if (!challengeRef.challenge) {
        if (msg.t !== 'hello') return fail('E_P2P_BAD_FRAME');
        if (msg.guild_id !== this.guildId) return fail('E_P2P_GUILD_MISMATCH');
        if (typeof msg.host_pubkey !== 'string' || msg.host_pubkey !== this.hostPubkey) return fail('E_P2P_HOST_KEY');
        if (!verifyHostKey({ hostPubkey: msg.host_pubkey, hostFingerprint: this.hostFingerprint })) return fail('E_P2P_HOST_KEY');
        if (typeof msg.challenge !== 'string' || msg.challenge.length < 8) return fail('E_P2P_BAD_FRAME');
        challengeRef.challenge = msg.challenge;
        const joinMode = !!(this.joinToken && String(this.joinToken).length > 0);
        const proofId = joinMode ? proofIdForJoinToken(this.joinToken) : proofIdForMember(this.memberId);
        const authNonce = buildAuthNonceSafe({
          guildId: this.guildId, challenge: msg.challenge, hostPubkey: this.hostPubkey,
          guestPubkey: this.identity.publicKeyBase64, proofId,
        });
        let sig;
        try { sig = this.identity.signHelloChallenge(authNonce); } catch (e) { return fail(e && e.code || 'E_P2P_AUTH'); }
        const auth = {
          t: 'auth', v: P2P_PROTOCOL_VERSION, guild_id: this.guildId,
          pubkey: this.identity.publicKeyBase64, member_id: this.memberId,
          proof_type: joinMode ? 'join' : 'member',
          ...(joinMode ? { join_token: this.joinToken } : {}),
          sig,
        };
        if (!sendJsonFrame(socket, auth)) return fail('E_P2P_SEND');
        return;
      }
      if (msg.t === 'error') return fail(msg.code || 'E_P2P_AUTH');
      if (msg.t !== 'ok') return fail('E_P2P_BAD_FRAME');
      if (msg.guild_id !== this.guildId) return fail('E_P2P_GUILD_MISMATCH');
      if (msg.host_pubkey !== this.hostPubkey) return fail('E_P2P_HOST_KEY');
      const okNonce = buildOkNonce({
        guildId: this.guildId, challenge: challengeRef.challenge,
        guestPubkey: this.identity.publicKeyBase64, hostPubkey: this.hostPubkey,
      });
      if (!verifyHelloSig({ nonce: okNonce, pubkey: this.hostPubkey, sig: msg.sig })) return fail('E_P2P_HOST_SIGNATURE');
      settled = true;
      clearTimeout(timer);
      this.pendingSockets.delete(socket);
      this.stats.authenticated++;
      const entry = { socket };
      this.active = socket;
      const mux = new MuxClient({
        send: (payload) => {
          try { if (!socket.destroyed) socket.write(encodeFrame(payload)); } catch { /* ignore */ }
        },
        frameStream: frames,
        flushData: () => !!(this.active === socket && !socket.destroyed),
      });
      this.mux = mux;
      socket.on('close', () => {
        if (this.active === socket) {
          this.active = null;
          try { mux.close(); } catch { /* ignore */ }
          if (this.mux === mux) this.mux = null;
          this._setState('waiting');
          this._diag('stream_closed', {});
        } else {
          try { mux.close(); } catch { /* ignore */ }
        }
      });
      this._setState('connected');
      this._resolveWaiters();
      this._diag('connected', {});
    });

    // Wait for the host hello first. The host sends it immediately on connect.
  }

  disableJoinToken() {
    this.joinToken = null;
  }

  async _closeServer() {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise((resolve) => { try { srv.close(() => resolve()); } catch { resolve(); } });
  }

  async stop() {
    this._setState('stopping');
    this._rejectWaiters(makeErr('E_P2P_STOPPED', 'P2P client stopped'));
    for (const socket of [...this.pendingSockets]) { try { socket.destroy(); } catch { /* ignore */ } }
    this.pendingSockets.clear();
    if (this.mux) { try { this.mux.close(); } catch { /* ignore */ } this.mux = null; }
    if (this.active) { try { this.active.destroy(); } catch { /* ignore */ } this.active = null; }
    if (this.discovery && typeof this.discovery.destroy === 'function') { try { this.discovery.destroy(); } catch { /* ignore */ } }
    this.discovery = null;
    if (this.swarm && typeof this.swarm.destroy === 'function') { try { await this.swarm.destroy(); } catch { /* ignore */ } }
    this.swarm = null;
    await this._closeServer();
    this.localPort = 0;
    this.origin = null;
    this._setState('stopped');
  }
}

// Local helper avoids an extra import cycle in the handshake path.
const { buildAuthNonce: buildAuthNonceSafe } = require('./p2p-auth');

module.exports = { P2PClient, topicBuffer };
