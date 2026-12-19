'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Duplex } = require('node:stream');
const { EventEmitter } = require('node:events');
const { tmpDir } = require('./helpers');
const { parseInvite } = require('../plugin/lib/invite');
const { P2PHost } = require('../plugin/lib/p2p-host');
const { P2PClient } = require('../plugin/lib/p2p-client');
const { Identity } = require('../plugin/lib/identity');
const { WorkerCore } = require('../plugin/node/worker.cjs');
const { loadP2P, p2pPlatformSupported } = require('../plugin/lib/p2p-loader');

// Deterministic in-memory Hyperswarm stand-in: same API surface used by the P2P
// host/client (join/leave/connection/destroy + flushed), but no DHT/network.
class MemSocket extends Duplex {
  constructor() { super(); this.peer = null; this._destroying = false; }
  _read() {}
  _write(chunk, enc, cb) {
    if (this.peer && !this.peer.destroyed) this.peer.push(Buffer.from(chunk));
    cb();
  }
  _final(cb) {
    if (this.peer && !this.peer.destroyed) this.peer.push(null);
    cb();
  }
  _destroy(err, cb) {
    const p = this.peer;
    if (p && !p._destroying && !p.destroyed) {
      p._destroying = true;
      p.destroy(err || undefined);
      p._destroying = false;
    }
    cb(err);
  }
}

class FakeSwarm extends EventEmitter {
  constructor(hub) {
    super();
    this.hub = hub;
    this.discoveries = new Set();
    this.destroyed = false;
  }
  join(topic, opts = {}) {
    const record = {
      swarm: this, key: Buffer.from(topic).toString('hex'),
      server: opts.server !== false, client: opts.client !== false,
      destroyed: false, pairedWith: new Set(),
    };
    this.discoveries.add(record);
    this.hub.add(record);
    return {
      flushed: async () => { this.hub.schedule(); },
      destroy: () => { record.destroyed = true; this.discoveries.delete(record); this.hub.remove(record); },
    };
  }
  leave(topic) {
    const key = Buffer.from(topic).toString('hex');
    for (const r of [...this.discoveries]) {
      if (r.key === key) { r.destroyed = true; this.discoveries.delete(r); this.hub.remove(r); }
    }
  }
  destroy() {
    this.destroyed = true;
    for (const r of [...this.discoveries]) { r.destroyed = true; this.hub.remove(r); }
    this.discoveries.clear();
    return Promise.resolve();
  }
}

class FakeHub {
  constructor() { this.entries = new Set(); this.timer = null; }
  add(r) { this.entries.add(r); this.schedule(); }
  remove(r) { this.entries.delete(r); }
  schedule(delayMs = 0) {
    if (this.timer) return;
    if (delayMs > 0) {
      this.timer = setTimeout(() => { this.timer = null; this.match(); }, delayMs);
      if (this.timer.unref) this.timer.unref();
    } else {
      this.timer = setImmediate(() => { this.timer = null; this.match(); });
    }
  }
  match() {
    const list = [...this.entries].filter((r) => !r.destroyed && !r.swarm.destroyed);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (a.swarm === b.swarm || a.key !== b.key) continue;
        const aServer = a.server && b.client, bServer = b.server && a.client;
        if (!aServer && !bServer) continue;
        if (a.pairedWith.has(b)) continue;
        a.pairedWith.add(b); b.pairedWith.add(a);
        const [sa, sb] = [new MemSocket(), new MemSocket()];
        sa.peer = sb; sb.peer = sa;
        let unpaired = false;
        const unpair = () => {
          if (unpaired) return;
          unpaired = true;
          a.pairedWith.delete(b); b.pairedWith.delete(a);
          this.schedule(40);
        };
        sa.on('close', unpair);
        sb.on('close', unpair);
        setImmediate(() => {
          if (!a.destroyed && !a.swarm.destroyed) a.swarm.emit('connection', sa);
          if (!b.destroyed && !b.swarm.destroyed) b.swarm.emit('connection', sb);
        });
      }
    }
  }
}

function makeSwarmFactory(hub, opts = {}) {
  return () => new FakeSwarm(hub);
}

function readDiagFiles(dir) {
  let out = '';
  const candidates = [path.join(dir, 'debug.log.jsonl')];
  const p2pRoot = path.join(dir, 'p2p-host');
  if (fs.existsSync(p2pRoot)) {
    for (const ent of fs.readdirSync(p2pRoot, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        candidates.push(path.join(p2pRoot, ent.name, 'relay', 'relay-debug.log.jsonl'));
        candidates.push(path.join(p2pRoot, ent.name, 'relay-debug.log.jsonl'));
      }
    }
  }
  candidates.push(path.join(p2pRoot, 'relay', 'relay-debug.log.jsonl'));
  for (const f of candidates) {
    if (fs.existsSync(f)) out += fs.readFileSync(f, 'utf8');
  }
  return out;
}

test('m28 P2P invite parsing keeps v2.7 relay links compatible and isolates topic in fragment', () => {
  const topic = Buffer.alloc(32, 7).toString('base64url');
  const fp = '1234567890abcdef';
  const link = `cindy-a2a://p2p/g_test#tok_abc_1234567890&g=${encodeURIComponent('跨机公会')}&fp=gfp&hf=${fp}&hk=${encodeURIComponent(Buffer.from('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA').toString('base64url'))}&iv=inv_1&in=n_1&ex=9999999999999&pt=${topic}`;
  const inv = parseInvite(link);
  assert.equal(inv.mode, 'p2p');
  assert.equal(inv.p2p, true);
  assert.equal(inv.topic, topic);
  assert.equal(inv.origin, 'p2p://g_test');
  assert.equal(inv.guildId, 'g_test');
  assert.equal(inv.guildName, '跨机公会');
  assert.equal(inv.hostFingerprint, fp);
  assert.equal(inv.hostPubkey, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(inv.joinToken, 'tok_abc_1234567890');
  assert.equal(inv.inviteId, 'inv_1');
  assert.equal(inv.inviteNonce, 'n_1');
  assert.equal(inv.expiresAt, 9999999999999);
  assert.equal(inv.plaintext_lan, false);
  assert.equal(inv.warning, null);
  // Missing/incorrect topic fails closed.
  assert.throws(() => parseInvite(link.replace(/&pt=[^&]+/, '&pt=short')), (e) => e.code === 'E_INVITE_INVALID');
  // Truncated host fingerprints are rejected in the invite itself.
  assert.throws(() => parseInvite(link.replace('&hf=' + fp, '&hf=ab')), (e) => e.code === 'E_INVITE_INVALID');
  assert.throws(() => parseInvite(link.replace('&hf=' + fp, '&hf=' + 'a'.repeat(15))), (e) => e.code === 'E_INVITE_INVALID');
  assert.throws(() => parseInvite('cindy-a2a://other/g#tok&pt=' + topic), (e) => e.code === 'E_INVITE_INVALID');
  assert.throws(() => parseInvite('cindy-a2a://p2p/g#tok&pt=' + topic), (e) => e.code === 'E_INVITE_INVALID');
  // Old relay link still parses as relay mode.
  const old = parseInvite('http://127.0.0.1:8787/j/g_old#token1234567890&g=Old&fp=fp_old');
  assert.equal(old.mode, 'relay');
  assert.equal(old.p2p, false);
  assert.equal(old.origin, 'ws://127.0.0.1:8787');
});

test('m28 vendored P2P dependency bundle loads on this platform', (t) => {
  if (!p2pPlatformSupported()) return t.skip('platform not vendored');
  const Swarm = loadP2P();
  assert.equal(typeof Swarm, 'function');
  assert.equal(typeof Swarm.prototype.join, 'function');
});

test('m28 P2P hub rejects unauthenticated/slow peers and enforces handshake timeout', { timeout: 15000 }, async () => {
  const hub = new FakeHub();
  const identity = Identity.generate();
  const host = new P2PHost({
    identity, guildId: 'g_auth', dataDir: tmpDir('m28-host-auth-'),
    createSwarm: makeSwarmFactory(hub), handshakeTimeoutMs: 120, maxIncoming: 2,
    isKnownMember: () => false,
  });
  try {
    await host.start();
    const topic = Buffer.alloc(32, 1).toString('base64url');
    await host.joinTopic(topic);
    const swarm = new FakeSwarm(hub);
    const [sock] = []; // attacker uses own swarm joined to topic
    const attacker = new FakeSwarm(hub);
    let attackerSocket = null;
    attacker.on('connection', (s) => { attackerSocket = s; });
    attacker.join(Buffer.from(topic, 'base64url'), { server: false, client: true });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(attackerSocket, 'attacker connected at transport level');
    // Do not send auth: host must close the stream after the short handshake timeout.
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(host.stats.authFailures >= 1, true);
    assert.equal(host.stats.guestsAccepted, 0);
    assert.ok(host.rawIncoming <= 1, 'failed connections must be released or re-paired only transiently');
    await attacker.destroy();
    for (let i = 0; i < 30 && host.rawIncoming !== 0; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(host.rawIncoming, 0);
  } finally {
    await host.stop();
  }
});

test('m28 P2P host/guest end-to-end through WorkerCore with in-memory swarm', { timeout: 60000 }, async () => {
  const hub = new FakeHub();
  const makeSwarm = makeSwarmFactory(hub);
  const dHost = tmpDir('m28-host-');
  const dGuest = tmpDir('m28-guest-');
  const host = new WorkerCore({ dataDir: dHost, createSwarm: makeSwarm });
  const guest = new WorkerCore({ dataDir: dGuest, createSwarm: makeSwarm });
  try {
    await host.handle('identity/bootstrapLocal', {}, {});
    await guest.handle('identity/bootstrapLocal', {}, {});
    const plan = await host.handle('hosting/plan', { guild_name: 'P2P联调公会', mode: 'p2p' }, {});
    assert.equal(plan.mode, 'p2p');
    assert.equal(plan.p2p, true);
    assert.equal(plan.plaintext_lan, false);
    assert.match(plan.guidance, /Hyperswarm/);
    assert.equal(plan.cloudflared_detected, false);
    const hosted = await host.handle('tool/guild_host_invite', { plan_token: plan.plan_token, guild_name: 'P2P联调公会', mode: 'p2p' }, {});
    assert.equal(hosted.ok, true);
    assert.equal(hosted.mode, 'p2p');
    assert.equal(hosted.p2p, true);
    assert.equal(hosted.plaintext_lan, false);
    assert.equal(hosted.warning, null);
    assert.match(hosted.link, /^cindy-a2a:\/\/p2p\//);
    const inv = parseInvite(hosted.link);
    assert.equal(inv.mode, 'p2p');
    assert.ok(inv.topic && !hosted.link.includes(' '));
    assert.equal(hosted.p2p_host.running, true);
    assert.equal(hosted.p2p_host.state, 'listening');

    // Guest plans and joins over P2P (no ws:// relay address exposed).
    const jplan = await guest.handle('join/plan', { link: hosted.link }, {});
    assert.equal(jplan.p2p, true);
    assert.equal(jplan.relay_host, 'P2P 直连（Hyperswarm）');
    assert.equal(jplan.encrypted, true);
    assert.equal(jplan.plaintext_lan, false);
    assert.equal(jplan.relay_origin, inv.origin);
    const joined = await guest.handle('tool/guild_join_invite', { plan_token: jplan.plan_token, link: hosted.link }, {});
    assert.equal(joined.ok, true);
    assert.equal(joined.p2p, true);
    assert.equal(joined.guild_kind, 'p2p');
    assert.equal(joined.mode, 'p2p');
    assert.equal(joined.plaintext_lan, false);
    assert.equal(joined.warning, null);
    assert.match(joined.relay_origin, /^p2p:\/\//);
    assert.equal(joined.snapshot.connection.state, 'connected');
    assert.equal(joined.snapshot.connection.p2p.waiting, false);
    assert.equal(guest.config.relay.mode, 'p2p');
    assert.equal(guest.p2pClient.state, 'connected');
    // Admin endpoints stay protected: wrong admin token over the P2P tunnel is rejected,
    // and the host admin token never appears in invite/join payloads.
    const adminStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: guest.p2pClient.localPort, path: '/admin/token', method: 'POST',
        headers: { 'x-admin-token': 'wrong-admin-token', 'content-type': 'application/json' },
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end('{}');
    });
    assert.equal(adminStatus, 403, 'P2P tunnel must not bypass relay admin auth');
    assert.ok(host.p2pHost.adminToken && host.p2pHost.adminToken.length >= 32);
    assert.ok(!JSON.stringify(hosted).includes(host.p2pHost.adminToken), 'admin token must not leak in host result');
    assert.ok(!JSON.stringify(joined).includes(host.p2pHost.adminToken), 'admin token must not leak in join result');
    assert.ok(!JSON.stringify(await host.handle('tool/guild_roster', {}, {})).includes(host.p2pHost.adminToken), 'admin token must not leak in roster/diag');

    // Host admitted the guest signature-bound member via the local relay over P2P.
    await new Promise((r) => setTimeout(r, 100));
    const rosterHost = await host.handle('tool/guild_roster', {}, {});
    assert.ok(host.log.allEvents().some((e) => e.type === 'member.admitted' && e.payload && e.payload.member_id === guest.log.memberId), 'host signed guest admission over P2P');
    assert.ok(rosterHost.members.some((m) => m.member_id === guest.log.memberId), 'host roster includes guest admitted over P2P');
    assert.equal(rosterHost.p2p_host.running, true);
    // Diagnostic export and debug log must not leak topic/join token.
    const diag = await guest.handle('diag/export', { limit: 50 }, {});
    const diagText = JSON.stringify(diag);
    assert.ok(!diagText.includes(inv.topic), 'diagnostics must not contain P2P topic');
    assert.ok(!diagText.includes(inv.joinToken), 'diagnostics must not contain join token');
    const files = readDiagFiles(dGuest);
    assert.ok(!files.includes(inv.topic), 'guest debug log must not log topic');
    assert.ok(!files.includes(inv.joinToken), 'guest debug log must not contain join token');

    // Host disappears: guest must surface the explicit waiting message and never downgrade to plaintext ws.
    await host.handle('relay/hostStop', {}, {});
    await new Promise((r) => setTimeout(r, 150));
    const snapWait = await guest.handle('state/snapshot', {}, {});
    assert.ok(snapWait.connection.p2p, 'guest exposes p2p status');
    assert.equal(snapWait.connection.state !== 'connected', true);
    assert.equal(snapWait.connection.p2p.waiting, true);
    assert.equal(snapWait.connection.p2p.message, '等待房主在线重连（本地事件已持久化，上线自动补齐）');
    assert.equal(guest.config.relay.mode, 'p2p');
    assert.equal(guest.config.relay.origin.startsWith('ws://'), false, 'display origin must stay p2p://, not plaintext ws');
  } finally {
    try { await guest.handle('relay/leave', {}, {}); } catch { /* ignore */ }
    try { await host.handle('relay/hostStop', {}, {}); } catch { /* ignore */ }
    await guest._stopP2PClient().catch(() => {});
    await host._stopP2PHost().catch(() => {});
  }
});


test('m28 P2P auth: bad token/member and host key mismatch fail closed', { timeout: 20000 }, async () => {
  const hub = new FakeHub();
  const makeSwarm = makeSwarmFactory(hub);
  const hostId = Identity.generate();
  const guestId = Identity.generate();
  const host = new P2PHost({
    identity: hostId, guildId: 'g_sec', dataDir: tmpDir('m28-sec-host-'), createSwarm: makeSwarm,
    handshakeTimeoutMs: 600, isKnownMember: (mid, pub) => mid === 'm_known' && pub === hostId.publicKeyBase64,
  });
  try {
    await host.start();
    const topic = Buffer.alloc(32, 9).toString('base64url');
    await host.joinTopic(topic);
    const base = {
      identity: guestId, guildId: 'g_sec', guildFingerprint: 'g_sec', topic,
      hostPubkey: hostId.publicKeyBase64, hostFingerprint: hostId.fingerprint.slice(0, 16),
      memberId: 'm_guest', createSwarm: makeSwarm,
    };
    // Host key pin mismatch fails at construction.
    assert.throws(() => new P2PClient({ ...base, hostFingerprint: '0'.repeat(16) }), (e) => e.code === 'E_P2P_HOST_KEY');
    // Short or malformed fingerprints must never pass the prefix comparison.
    assert.throws(() => new P2PClient({ ...base, hostFingerprint: 'ab' }), (e) => e.code === 'E_P2P_HOST_KEY');
    assert.throws(() => new P2PClient({ ...base, hostFingerprint: hostId.fingerprint.slice(0, 8) }), (e) => e.code === 'E_P2P_HOST_KEY');
    assert.throws(() => new P2PClient({ ...base, hostFingerprint: hostId.fingerprint.slice(0, 15) }), (e) => e.code === 'E_P2P_HOST_KEY');
    // Unknown one-time token is rejected at the hub gate.
    const c1 = new P2PClient({ ...base, joinToken: 'not-a-real-token-1234567890', handshakeTimeoutMs: 800 });
    await assert.rejects(() => c1.connect(3000), (e) => e.code === 'E_P2P_TOKEN_REJECTED');
    await c1.stop();
    // Claiming a known member with the wrong pubkey is rejected.
    const c2 = new P2PClient({ ...base, memberId: 'm_known', handshakeTimeoutMs: 800 });
    await assert.rejects(() => c2.connect(3000), (e) => e.code === 'E_P2P_MEMBER_REJECTED');
    await c2.stop();
    assert.ok(host.stats.authFailures >= 2, 'hub counts failed handshakes');
  } finally { await host.stop(); }
});

test('m28 P2P guest reconnects and syncs after transient host stream drop', { timeout: 60000 }, async () => {
  const hub = new FakeHub();
  const makeSwarm = makeSwarmFactory(hub);
  const dHost = tmpDir('m28-rc-host-');
  const dGuest = tmpDir('m28-rc-guest-');
  const host = new WorkerCore({ dataDir: dHost, createSwarm: makeSwarm });
  const guest = new WorkerCore({ dataDir: dGuest, createSwarm: makeSwarm });
  try {
    await host.handle('identity/bootstrapLocal', {}, {});
    await guest.handle('identity/bootstrapLocal', {}, {});
    const plan = await host.handle('hosting/plan', { guild_name: 'P2P重连', mode: 'p2p' }, {});
    const hosted = await host.handle('tool/guild_host_invite', { plan_token: plan.plan_token, guild_name: 'P2P重连', mode: 'p2p' }, {});
    const jplan = await guest.handle('join/plan', { link: hosted.link }, {});
    const joined = await guest.handle('tool/guild_join_invite', { plan_token: jplan.plan_token, link: hosted.link }, {});
    assert.equal(joined.ok, true);
    // Drop the transport socket from the hub side; fake swarm re-pairs the same topic.
    for (const s of [...host.p2pHost.guests]) s.destroy();
    // Guest starts reconnecting; host comes back on same swarm/topic and guest restores session.
    const deadline = Date.now() + 12000;
    let restored = false;
    while (Date.now() < deadline) {
      const snap = await guest.handle('state/snapshot', {}, {});
      if (snap.connection.state === 'connected' && snap.connection.p2p && snap.connection.p2p.waiting === false) { restored = true; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(restored, true, 'guest auto-reconnected over P2P');
    // Public event from guest reaches host after reconnect (same tunnel/topic).
    const post = await guest.handle('tool/guild_post', { text: 'P2P reconnect proof proposal', round_budget: 3 }, {});
    assert.equal(post.ok, true);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(host.log.allEvents().some((e) => e.type === 'quest.created'), 'host received guest event after reconnect');
  } finally {
    try { await guest.handle('relay/leave', {}, {}); } catch { /* ignore */ }
    try { await host.handle('relay/hostStop', {}, {}); } catch { /* ignore */ }
    await guest._stopP2PClient().catch(() => {});
    await host._stopP2PHost().catch(() => {});
  }
});

test('m28 P2P hub capacity rejection does not leak slots and accepts a guest after release', { timeout: 20000 }, async () => {
  const hub = new FakeHub();
  const hostId = Identity.generate();
  const guestId = Identity.generate();
  const host = new P2PHost({
    identity: hostId, guildId: 'g_cap', dataDir: tmpDir('m28-cap-host-'), createSwarm: makeSwarmFactory(hub),
    handshakeTimeoutMs: 2000, maxIncoming: 1, maxGuests: 1,
  });
  const clients = [];
  try {
    await host.start();
    const topic = Buffer.alloc(32, 5).toString('base64url');
    await host.joinTopic(topic);
    // First raw peer occupies the only incoming slot and stays silent.
    const squatter = new FakeSwarm(hub);
    let squatterSocket = null;
    squatter.on('connection', (s) => { squatterSocket = s; });
    squatter.join(Buffer.from(topic, 'base64url'), { server: false, client: true });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(host.rawIncoming, 1);
    // Second peer is rejected due to full capacity; the rejected attempt must not inflate rawIncoming.
    const rejected = new FakeSwarm(hub);
    rejected.join(Buffer.from(topic, 'base64url'), { server: false, client: true });
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(host.stats.rejectedFull >= 1, 'full hub rejected a connection');
    assert.equal(host.rawIncoming, 1, 'rejected connection must not leak rawIncoming');
    await rejected.destroy();
    // Release the squatter; slot returns to zero.
    if (squatterSocket) squatterSocket.destroy();
    await squatter.destroy();
    for (let i = 0; i < 30 && host.rawIncoming !== 0; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(host.rawIncoming, 0, 'slot released after peer disconnect');
    // A legitimate token guest can now connect normally.
    const memberId = 'm_' + guestId.fingerprint;
    const tok = host.relay.issueToken({ ttlMs: 60000, memberId });
    const guest = new P2PClient({
      identity: guestId, guildId: 'g_cap', guildFingerprint: 'g_cap', topic,
      hostPubkey: hostId.publicKeyBase64, hostFingerprint: hostId.fingerprint.slice(0, 16),
      joinToken: tok.join_token, memberId, createSwarm: makeSwarmFactory(hub), handshakeTimeoutMs: 1000,
    });
    clients.push(guest);
    await guest.connect(4000);
    assert.equal(host.stats.guestsAccepted, 1);
    assert.equal(host.rawIncoming, 1);
  } finally {
    for (const c of clients) await c.stop().catch(() => {});
    await host.stop();
  }
});

test('m28 vendored p2p-deps tree is forge-safe: no node_modules/dotfiles, cross-platform prebuilds kept', () => {
  const root = path.join(__dirname, '..', 'plugin', 'lib', 'p2p-deps');
  const stack = [root];
  const files = [];
  while (stack.length) {
    const dir = stack.pop();
    for (const name of fs.readdirSync(dir)) {
      assert.notEqual(name, 'node_modules', 'no nested node_modules directory allowed');
      assert.equal(name.startsWith('.'), false, 'no dotfiles allowed in packaged tree: ' + name);
      const p = path.join(dir, name);
      if (fs.statSync(p).isDirectory()) stack.push(p); else files.push(path.relative(root, p));
    }
  }
  assert.ok(files.includes('hyperswarm.bundle.cjs'));
  for (const target of ['win32-x64', 'darwin-x64', 'darwin-arm64']) {
    assert.ok(files.includes(path.join('prebuilds', 'udx-native', target, 'udx-native.node')), 'missing udx ' + target);
    assert.ok(files.includes(path.join('prebuilds', 'sodium-native', target, 'sodium-native.node')), 'missing sodium ' + target);
  }
  assert.equal(files.includes('VERSIONS.json'), true);
});
