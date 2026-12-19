'use strict';
// Host-side P2P hub. It runs the existing loopback relay in-process and exposes
// it to invited guests through Hyperswarm's Noise-encrypted UDP streams. Every
// incoming stream must pass a short Ed25519 challenge handshake (existing
// member key or unused join token) before it can open multiplexed TCP streams.
const crypto = require('node:crypto');
const path = require('node:path');
const { createRelay } = require('./relay-server');
const { createSwarm: defaultCreateSwarm } = require('./p2p-loader');
const { sha256HexString, buildAuthNonce, buildOkNonce, proofIdForMember, proofIdForJoinToken, verifyHelloSig, P2P_PROTOCOL_VERSION } = require('./p2p-auth');
const { attachFrameReader, encodeFrame, sendJsonFrame, parseJsonFrame, MuxHost } = require('./p2p-mux');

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

class P2PHost {
  constructor(options = {}) {
    if (!options.identity || !options.guildId) throw makeErr('E_P2P_HOST', 'identity and guildId required');
    this.identity = options.identity;
    this.guildId = options.guildId;
    this.dataDir = options.dataDir || path.join(process.cwd(), '.cindy-a2a-p2p');
    this.createRelayImpl = options.createRelay || createRelay;
    this.createSwarmImpl = options.createSwarm || defaultCreateSwarm;
    this.isKnownMember = typeof options.isKnownMember === 'function' ? options.isKnownMember : (() => false);
    this.handshakeTimeoutMs = Number(options.handshakeTimeoutMs) > 0 ? Number(options.handshakeTimeoutMs) : 5000;
    this.maxIncoming = Number(options.maxIncoming) > 0 ? Number(options.maxIncoming) : 64;
    this.maxGuests = Number(options.maxGuests) > 0 ? Number(options.maxGuests) : 16;
    this.maxStreamsPerGuest = Number(options.maxStreamsPerGuest) > 0 ? Number(options.maxStreamsPerGuest) : 32;
    this.now = options.now || (() => Date.now());
    this.onState = typeof options.onState === 'function' ? options.onState : null;
    this.relay = null;
    this.swarm = null;
    this.relayPort = 0;
    this.origin = null;
    this.wsOrigin = null;
    this.adminToken = null;
    this.topics = new Map();
    this.rawIncoming = 0;
    this.guests = new Set();
    this.state = 'stopped';
    this.lastError = null;
    this.stats = { rawConnections: 0, authFailures: 0, rejectedFull: 0, guestsAccepted: 0, activeGuests: 0 };
  }

  _setState(s) {
    this.state = s;
    try { if (this.onState) this.onState(this.snapshot()); } catch { /* ignore */ }
  }

  async start() {
    if (this.relay) return this.snapshot();
    this.adminToken = crypto.randomBytes(24).toString('base64url');
    const relay = this.createRelayImpl({
      guildId: this.guildId,
      dataDir: path.join(this.dataDir, 'relay'),
      adminToken: this.adminToken,
      host: '127.0.0.1',
      port: 0,
      now: this.now,
    });
    let addr;
    try {
      addr = await relay.listen(0, '127.0.0.1');
    } catch (e) {
      try { await relay.close(); } catch { /* ignore */ }
      throw makeErr(e.code || 'E_P2P_RELAY', e.message || 'failed to start loopback relay');
    }
    this.relay = relay;
    this.relayPort = addr.port;
    const httpOrigin = (addr.origin || `http://127.0.0.1:${addr.port}`).replace(/\/+$/, '');
    this.origin = httpOrigin.replace(/^http/, 'ws');
    this.wsOrigin = this.origin;
    this.swarm = this.createSwarmImpl({});
    this.swarm.on('connection', (socket) => this._onConnection(socket));
    this.swarm.on('error', (e) => { this.lastError = (e && e.code) || 'E_P2P_SWARM'; try { if (this.onState) this.onState(this.snapshot()); } catch { /* ignore */ } });
    this._setState('starting');
    return this.snapshot();
  }

  async joinTopic(topicB64) {
    if (!this.relay || !this.swarm) throw makeErr('E_P2P_STATE', 'P2P host not started');
    const buf = topicBuffer(topicB64);
    if (this.topics.has(topicB64)) return topicB64;
    const discovery = this.swarm.join(buf, { server: true, client: false });
    this.topics.set(topicB64, discovery);
    if (discovery && typeof discovery.flushed === 'function') {
      // Wait for the DHT announce before handing out an invite link; otherwise a
      // guest joining immediately may finish its lookup before we are announced.
      const flushed = Promise.resolve(discovery.flushed()).catch(() => {});
      const timeoutMs = Number(process.env.CINDY_A2A_P2P_ANNOUNCE_TIMEOUT_MS || 20000);
      await Promise.race([flushed, new Promise((r) => { const t = setTimeout(r, timeoutMs); if (t.unref) t.unref(); })]);
    }
    this._setState('listening');
    return topicB64;
  }

  leaveTopic(topicB64) {
    const discovery = this.topics.get(topicB64);
    if (!discovery) return;
    this.topics.delete(topicB64);
    try { if (typeof discovery.destroy === 'function') discovery.destroy(); } catch { /* ignore */ }
    try { if (this.swarm && typeof this.swarm.leave === 'function') this.swarm.leave(topicBuffer(topicB64)); } catch { /* ignore */ }
  }

  _snapshotGuest(g) {
    return { member_id: g.memberId || null, pubkey_fp: g.pubkey ? sha256HexString(g.pubkey).slice(0, 12) : null, connected_at: g.connectedAt };
  }

  snapshot() {
    return {
      running: !!this.relay,
      state: this.state,
      transport: 'p2p',
      topic_count: this.topics.size,
      raw_incoming: this.rawIncoming,
      active_guests: this.guests.size,
      stats: { ...this.stats },
      last_error: this.lastError || null,
    };
  }

  _authorizeJoinToken(token, memberId, pubkey) {
    if (typeof token !== 'string' || !token) return false;
    if (!this.relay || !this.relay.tokens) return false;
    const t = this.relay.tokens.get(sha256HexString(token));
    if (!t) return false;
    const maxUses = Number.isInteger(t.max_uses) && t.max_uses >= 1 ? t.max_uses : 1;
    const uses = Number.isInteger(t.uses) ? t.uses : (t.used ? 1 : 0);
    if (t.revoked || uses >= maxUses) return false;
    if (t.expires_at <= this.now()) return false;
    if (t.member_id && memberId && t.member_id !== memberId) return false;
    if (!memberId || !pubkey) return false;
    return true;
  }

  _onConnection(socket) {
    if (!socket || typeof socket.on !== 'function') return;
    this.stats.rawConnections++;
    // Check capacity BEFORE reserving a slot; otherwise rejected connections
    // would leak rawIncoming and permanently lock out legitimate guests.
    if (this.rawIncoming >= this.maxIncoming || this.guests.size >= this.maxGuests) {
      this.stats.rejectedFull++;
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    this.rawIncoming++;
    const challenge = crypto.randomBytes(18).toString('base64url');
    let settled = false;
    let guest = null;
    let mux = null;
    let frames = null;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.rawIncoming = Math.max(0, this.rawIncoming - 1);
      if (guest) {
        this.guests.delete(socket);
        this.stats.activeGuests = this.guests.size;
      }
      clearTimeout(timer);
    };
    const fail = (code) => {
      if (settled) return;
      settled = true;
      this.stats.authFailures++;
      this.lastError = code;
      if (socket && !socket.destroyed) {
        try { sendJsonFrame(socket, { t: 'error', v: P2P_PROTOCOL_VERSION, code }); } catch { /* ignore */ }
        try { socket.destroy(); } catch { /* ignore */ }
      }
      release();
    };
    const timer = setTimeout(() => fail('E_P2P_HANDSHAKE_TIMEOUT'), this.handshakeTimeoutMs);
    if (timer.unref) timer.unref();
    socket.on('error', () => { release(); });
    socket.on('close', () => {
      if (frames) frames.detach();
      if (mux) mux.close();
      release();
    });

    frames = attachFrameReader(socket, (frame) => {
      if (settled) return;
      const msg = parseJsonFrame(frame);
      if (!msg || msg.t !== 'auth' || msg.v !== P2P_PROTOCOL_VERSION) return fail('E_P2P_BAD_FRAME');
      if (msg.guild_id !== this.guildId) return fail('E_P2P_GUILD_MISMATCH');
      if (typeof msg.pubkey !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(msg.pubkey)) return fail('E_P2P_AUTH');
      const pubkey = msg.pubkey;
      const memberId = typeof msg.member_id === 'string' ? msg.member_id.slice(0, 120) : '';
      const proofType = msg.proof_type === 'join' ? 'join' : (msg.proof_type === 'member' ? 'member' : '');
      if (!proofType) return fail('E_P2P_AUTH');
      let proofId;
      if (proofType === 'join') {
        if (!this._authorizeJoinToken(msg.join_token, memberId, pubkey)) return fail('E_P2P_TOKEN_REJECTED');
        proofId = proofIdForJoinToken(msg.join_token);
      } else {
        if (!memberId || !this.isKnownMember(memberId, pubkey)) return fail('E_P2P_MEMBER_REJECTED');
        proofId = proofIdForMember(memberId);
      }
      const authNonce = buildAuthNonce({
        guildId: this.guildId, challenge, hostPubkey: this.identity.publicKeyBase64, guestPubkey: pubkey, proofId,
      });
      if (!verifyHelloSig({ nonce: authNonce, pubkey, sig: msg.sig })) return fail('E_P2P_AUTH_SIGNATURE');
      if (this.guests.size >= this.maxGuests) return fail('E_P2P_BUSY');
      const okNonce = buildOkNonce({
        guildId: this.guildId, challenge, guestPubkey: pubkey, hostPubkey: this.identity.publicKeyBase64,
      });
      const hostSig = this.identity.signHelloChallenge(okNonce);
      const okSent = sendJsonFrame(socket, {
        t: 'ok', v: P2P_PROTOCOL_VERSION, guild_id: this.guildId,
        host_pubkey: this.identity.publicKeyBase64, sig: hostSig,
      });
      if (!okSent) return fail('E_P2P_AUTH');
      settled = true;
      clearTimeout(timer);
      guest = { socket, memberId: memberId || null, pubkey, connectedAt: this.now() };
      this.guests.add(socket);
      this.stats.guestsAccepted++;
      this.stats.activeGuests = this.guests.size;
      mux = new MuxHost({
        send: (payload) => {
          try { if (!socket.destroyed) socket.write(encodeFrame(payload)); } catch { /* ignore */ }
        },
        frameStream: frames,
        relayPort: this.relayPort,
        maxStreams: this.maxStreamsPerGuest,
      });
      try { if (this.onState) this.onState(this.snapshot()); } catch { /* ignore */ }
    });
    sendJsonFrame(socket, {
      t: 'hello', v: P2P_PROTOCOL_VERSION, guild_id: this.guildId,
      host_pubkey: this.identity.publicKeyBase64, challenge,
    });
  }

  async stop() {
    if (!this.relay && !this.swarm) { this._setState('stopped'); return; }
    this._setState('stopping');
    for (const topic of [...this.topics.keys()]) this.leaveTopic(topic);
    this.topics.clear();
    for (const socket of [...this.guests]) { try { socket.destroy(); } catch { /* ignore */ } }
    this.guests.clear();
    this.rawIncoming = 0;
    try { if (this.swarm && typeof this.swarm.destroy === 'function') await this.swarm.destroy(); } catch { /* ignore */ }
    this.swarm = null;
    try { if (this.relay) await this.relay.close(); } catch { /* ignore */ }
    this.relay = null;
    this.relayPort = 0;
    this.origin = null;
    this.wsOrigin = null;
    this.adminToken = null;
    this.stats.activeGuests = 0;
    this._setState('stopped');
  }
}

module.exports = { P2PHost, topicBuffer };
