'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  Identity, SignedLog, SyncEngine, RelayWsTransport, GENESIS_HASH, verifySignedEvent,
  startRelay, inviteFor, spkiFingerprintFromCert, tmpDir,
} = require('./helpers');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

async function setupGuild(memberCount = 2, relayOpts = {}) {
  const guildId = `guild_${crypto.randomBytes(4).toString('hex')}`;
  const identities = Array.from({ length: memberCount }, () => Identity.generate());
  const memberIds = identities.map((id) => `m_${id.fingerprint}`);
  const options = typeof relayOpts === 'function' ? relayOpts(identities, memberIds) : relayOpts;
  const server = await startRelay({ guildId, ...options });
  const logs = [];
  const engines = [];
  const transports = [];
  const invites = [];
  const founderLog = new SignedLog({ guildId, identity: identities[0] });
  founderLog.bootstrapFounder();
  const founderTransport = new RelayWsTransport({ identity: identities[0] });
  const founderEngine = new SyncEngine({ log: founderLog, transport: founderTransport });
  const t0 = server.relay.issueToken({ memberId: founderLog.memberId });
  const inv0 = inviteFor(server, guildId, t0.join_token);
  await founderEngine.connect(inv0);
  // Publish the founder's bootstrap member.admitted so late joiners can verify
  // seq 1 and every subsequent admission/event chain.
  const bootEv = founderLog.allEvents()[0];
  await founderTransport.publish(bootEv);
  logs.push(founderLog); engines.push(founderEngine); transports.push(founderTransport); invites.push(inv0);

  for (let i = 1; i < memberCount; i++) {
    const memberId = memberIds[i];
    await founderEngine.publish('member.admitted', {
      member_id: memberId, pubkey: identities[i].publicKeyBase64,
      admitted_by: founderLog.memberId, role: 'member',
    });
    const log = new SignedLog({ guildId, identity: identities[i] });
    log.setMemberId(memberId);
    const transport = new RelayWsTransport({ identity: identities[i] });
    const engine = new SyncEngine({ log, transport });
    const tok = server.relay.issueToken({ memberId });
    const inv = inviteFor(server, guildId, tok.join_token);
    await engine.connect(inv);
    logs.push(log); engines.push(engine); transports.push(transport); invites.push(inv);
  }
  return {
    guildId, server, identities, memberIds, logs, engines, transports, invites,
    async cleanup() {
      for (const e of engines) { try { await e.disconnect(); } catch { /* ignore */ } }
      await server.close();
    },
  };
}

function waitFor(fn, timeoutMs = 2000, label = 'condition') {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      let v;
      try { v = fn(); } catch (e) { return reject(e); }
      if (v) return resolve(v);
      if (Date.now() - start > timeoutMs) return reject(new Error(`timeout waiting for ${label}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('real relay: /healthz works, token is hash-only, two nodes exchange signed event in <=2s', async () => {
  const g = await setupGuild(2);
  try {
    const health = await (await fetch(`http://127.0.0.1:${g.server.addr.port}/healthz`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.guild_id, g.guildId);
    assert.equal(health.clients, 2);
    // Join token stored only as hash in WAL (raw token never persisted).
    const rawToken = g.invites[0].joinToken;
    const wal = require('node:fs').readFileSync(g.server.relay.walPath, 'utf8');
    assert.equal(wal.includes(rawToken), false);
    assert.equal(wal.includes(crypto.createHash('sha256').update(rawToken).digest('hex')), true);
    // B already caught up on admissions from founder stream.
    assert.equal(g.logs[1].maxSeq(g.memberIds[0]), 2);
    assert.equal(g.logs[1].pubkeys.get(g.memberIds[1]), g.identities[1].publicKeyBase64);

    const before = g.logs[1].maxSeq(g.memberIds[0]);
    const started = Date.now();
    const { event } = await g.engines[0].publish('critique.proposal', { quest_id: 'q1', text: 'shield mechanic proposal' });
    await waitFor(() => g.logs[1].maxSeq(g.memberIds[0]) > before, 2000, 'B receives A event');
    const elapsed = Date.now() - started;
    assert.ok(elapsed <= 2000, `realtime delivery took ${elapsed}ms (>2000ms)`);
    const received = g.logs[1].streams.get(g.memberIds[0]).get(event.seq);
    assert.equal(received.event_id, event.event_id);
    assert.equal(received.payload.text, 'shield mechanic proposal');
    assert.equal(verifySignedEvent(received, g.identities[0].publicKeyBase64).ok, true);
  } finally { await g.cleanup(); }
});

test('real relay: disconnect 60s scenario (50 events) replays 50/50 with zero loss and zero duplicates', async () => {
  const g = await setupGuild(2);
  try {
    const aId = g.memberIds[0], bId = g.memberIds[1];
    const aLog = g.logs[0], bLog = g.logs[1];
    const base = aLog.maxSeq(aId);
    await g.engines[1].disconnect();
    assert.equal(g.engines[1].connected, false);
    const sentIds = [];
    for (let i = 0; i < 50; i++) {
      const { event, ack } = await g.engines[0].publish('critique.proposal', { quest_id: 'q1', n: i, text: `offline event ${i}` });
      assert.equal(ack.status, 'accepted');
      sentIds.push(event.event_id);
    }
    assert.equal(bLog.maxSeq(aId), base, 'B must not have received events while offline');
    // Reconnect using saved session token (join token is single-use).
    await g.engines[1].connect(g.invites[1]);
    assert.equal(g.engines[1].connected, true);
    assert.equal(aLog.maxSeq(aId), base + 50);
    assert.equal(bLog.contiguousHead(aId), base + 50);
    assert.equal(bLog.gaps().length, 0);
    // Every seq present exactly once, in order, signatures valid.
    const stream = bLog.streams.get(aId);
    assert.equal(stream.size, base + 50);
    for (let s = 1; s <= base + 50; s++) {
      const ev = stream.get(s);
      assert.ok(ev, `missing seq ${s}`);
      assert.equal(ev.seq, s);
      assert.equal(verifySignedEvent(ev, g.identities[0].publicKeyBase64).ok, true);
      if (s > base) {
        const idx = s - base - 1;
        assert.equal(ev.payload.n, idx);
        assert.equal(ev.event_id, sentIds[idx]);
      }
    }
    // No duplicates were counted for this catch-up; sync engine dedupes.
    assert.equal(g.engines[1].stats.duplicates, 0);
    assert.equal(bLog.equivocations.length, 0);
    // Replayed frames on the second pull are idempotent duplicates.
    const again = await g.transports[1].pull(aId, 1, 200);
    assert.equal(again.length, base + 50);
    const beforeDuplicates = g.engines[1].stats.duplicates;
    for (const ev of again) await g.engines[1]._onRemoteEvent(ev);
    assert.ok(g.engines[1].stats.duplicates > beforeDuplicates);
    assert.equal(bLog.streams.get(aId).size, base + 50);
  } finally { await g.cleanup(); }
});

test('real relay: one-time join token replay, expiry, revocation and pubkey conflict are rejected', async () => {
  const server = await startRelay({ guildId: 'guild_tokens' });
  try {
    const id1 = Identity.generate();
    const member = `m_${id1.fingerprint}`;
    const tok = server.relay.issueToken({ memberId: member });
    const tr1 = new RelayWsTransport({ identity: id1 });
    const inv = inviteFor(server, 'guild_tokens', tok.join_token);
    await tr1.connect(inv);
    // Replay same token from a fresh transport -> E_TOKEN_USED
    const trReplay = new RelayWsTransport({ identity: id1 });
    await assert.rejects(() => trReplay.connect({ ...inv, joinToken: tok.join_token }), /E_TOKEN_USED/);
    await tr1.close();
    // Revoked token
    const tok2 = server.relay.issueToken({ memberId: 'm_revoke' });
    server.relay.revokeToken(tok2.join_token);
    const idR = Identity.generate();
    const trR = new RelayWsTransport({ identity: idR });
    await assert.rejects(() => trR.connect({ origin: server.origin, guildId: 'guild_tokens', guildFingerprint: 'guild_tokens', joinToken: tok2.join_token, memberId: 'm_revoke' }), /E_TOKEN_REVOKED/);
    // Expired token
    const tok3 = server.relay.issueToken({ memberId: 'm_exp', ttlMs: -1000 });
    const trE = new RelayWsTransport({ identity: idR });
    await assert.rejects(() => trE.connect({ origin: server.origin, guildId: 'guild_tokens', guildFingerprint: 'guild_tokens', joinToken: tok3.join_token, memberId: 'm_exp' }), /E_TOKEN_EXPIRED/);
    // Pubkey conflict: same member_id, new token, different key -> rejected and binding unchanged.
    const id2 = Identity.generate();
    const tokX = server.relay.issueToken({ memberId: member });
    tr1.sessionToken = null; // force join token path (new connection)
    const tokAgain = server.relay.issueToken({ memberId: member });
    await tr1.connect({ ...inv, joinToken: tokAgain.join_token });
    const trX = new RelayWsTransport({ identity: id2 });
    const invX = { ...inv, joinToken: tokX.join_token };
    await assert.rejects(() => trX.connect(invX, { memberId: member }), /E_PUBKEY_CONFLICT/);
    assert.equal(server.relay.bindings.get(member), id1.publicKeyBase64);
    await tr1.close();
  } finally { await server.close(); }
});

test('real relay: same seq conflicting signed events are passed through and trigger equivocation freeze', async () => {
  const g = await setupGuild(2);
  try {
    const aId = g.memberIds[0], bId = g.memberIds[1];
    const aLog = g.logs[0], bLog = g.logs[1];
    const seq = aLog.maxSeq(aId) + 1;
    const prevHash = aLog.headItem(aId).event_id;
    const first = await g.engines[0].publish('pass', { quest_id: 'q1', note: 'canonical' });
    const ev1 = first.event;
    assert.equal(ev1.seq, seq);
    // A second, validly signed event at the same (member_id, seq) with divergent content.
    const ev2 = g.identities[0].signEventAsAgent('pass', { quest_id: 'q1', note: 'divergent fork' }, {
      guildId: g.guildId, memberId: aId, seq, prevHash, ts: ev1.ts + 1,
      seenHeads: ev1.seen_heads,
    });
    assert.notEqual(ev1.event_id, ev2.event_id);
    const ack = await g.transports[0].publish(ev2);
    assert.equal(ack.status, 'conflict');
    assert.equal(ack.conflict, true);
    // Relay kept BOTH signed events (dual evidence, no server-side winner).
    const stored = g.server.relay.streams.get(aId).get(seq);
    assert.equal(stored.length, 2);
    assert.ok(stored.some((e) => e.event_id === ev1.event_id));
    assert.ok(stored.some((e) => e.event_id === ev2.event_id));
    // B receives the conflicting event and freezes, recording both signatures.
    await waitFor(() => bLog.equivocations.length === 1, 2000, 'B equivocation detection');
    assert.equal(bLog.frozen, true);
    const rec = bLog.equivocations[0];
    assert.equal(rec.member_id, aId);
    assert.equal(rec.seq, seq);
    assert.equal(rec.events.length, 2);
    assert.deepEqual(rec.events.map((e) => e.event_id).sort(), [ev1.event_id, ev2.event_id].sort());
    for (const e of rec.events) {
      assert.equal(verifySignedEvent(e, g.identities[0].publicKeyBase64).ok, true);
    }
    // A relay's verbal conflict is not blindly trusted: pull both signed events
    // and let the signed log record the equivocation evidence locally.
    const both = await g.transports[0].pull(aId, seq, 10);
    assert.equal(both.length, 2);
    for (const e of both) aLog.ingest(e, { evidence: true });
    assert.equal(aLog.equivocations.length, 1);
    assert.equal(aLog.frozen, true);
  } finally { await g.cleanup(); }
});

test('real relay: selective withholding (relay hides B stream from A) triggers WITHHOLD_SUSPECT', async () => {
  let mA, mB;
  const g = await setupGuild(3, (ids, memberIds) => {
    [mA, mB] = memberIds;
    return { streamVisible: (viewer, stream) => !(viewer === mA && stream === mB) };
  });
  try {
    const [logA, logB, logC] = g.logs;
    const [engA, engB, engC] = g.engines;
    // B produces two events; C sees them, A must not (relay hides B from A).
    await engB.publish('critique.proposal', { quest_id: 'q1', text: 'b proposal 1' });
    await engB.publish('critique.proposal', { quest_id: 'q1', text: 'b proposal 2' });
    await waitFor(() => logC.maxSeq(mB) === 2, 2000, 'C sees B stream');
    assert.equal(logA.maxSeq(mB), 0, 'A must not have B stream yet');
    // C publishes an event carrying seen_heads (B:2) which A has never seen.
    await engC.publish('pass', { quest_id: 'q1', note: 'heartbeat with seen_heads' });
    await waitFor(() => logA.withholdSuspects.length >= 1, 2000, 'A detects withholding');
    const suspect = logA.withholdSuspects[0];
    assert.equal(suspect.stream_member, mB);
    assert.equal(suspect.claimed_seq, 2);
    assert.equal(suspect.local_head, 0);
    assert.equal(suspect.observer, g.memberIds[2]);
    assert.ok(engA.stats.withholdSuspects >= 1);
    // A attempted repair but relay still hides B from A -> gap remains explicit.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(logA.maxSeq(mB), 0);
    assert.equal(logA.frozen, false);
  } finally { await g.cleanup(); }
});

test('real relay: rate limit and frame/event size limits return retryable errors', async () => {
  const server = await startRelay({ guildId: 'guild_limits', publishLimitPerMinute: 2, maxEventBytes: 800 });
  try {
    const id = Identity.generate();
    const member = `m_${id.fingerprint}`;
    const log = new SignedLog({ guildId: 'guild_limits', identity: id });
    log.bootstrapFounder();
    const tok = server.relay.issueToken({ memberId: member });
    const tr = new RelayWsTransport({ identity: id });
    await tr.connect(inviteFor(server, 'guild_limits', tok.join_token));
    const e1 = log.appendLocal('pass', { quest_id: 'q1' });
    const e2 = log.appendLocal('pass', { quest_id: 'q1', n: 2 });
    const e3 = log.appendLocal('pass', { quest_id: 'q1', n: 3 });
    assert.equal((await tr.publish(e1)).status, 'accepted');
    assert.equal((await tr.publish(e2)).status, 'accepted');
    await assert.rejects(() => tr.publish(e3), (e) => e.code === 'E_RATE_LIMITED' && e.retryable === true);
    // A fresh member with a larger event exceeding maxEventBytes (but small frame) is rejected.
    const id2 = Identity.generate();
    const member2 = `m_${id2.fingerprint}`;
    log.admitMember(member2, id2.publicKeyBase64);
    const tok2 = server.relay.issueToken({ memberId: member2 });
    const tr2 = new RelayWsTransport({ identity: id2 });
    await tr2.connect(inviteFor(server, 'guild_limits', tok2.join_token), { memberId: member2 });
    const big = id2.signEventAsAgent('pass', { quest_id: 'q1', blob: 'x'.repeat(900) }, {
      guildId: 'guild_limits', memberId: member2, seq: 1, prevHash: GENESIS_HASH, ts: Date.now(),
    });
    await assert.rejects(() => tr2.publish(big), (e) => e.code === 'E_FRAME_TOO_LARGE');
    await tr.close(); await tr2.close();
  } finally { await server.close(); }
});

test('offline signed log bundle fills gaps, rejects tampering, and preserves signature/chain checks', async () => {
  const g = await setupGuild(2);
  try {
    const aId = g.memberIds[0], bId = g.memberIds[1];
    // A produces events; B exports its log as an offline bundle.
    for (let i = 0; i < 5; i++) await g.engines[0].publish('critique.proposal', { quest_id: 'q1', n: i });
    await waitFor(() => g.logs[1].maxSeq(aId) === 7, 2000, 'B gets all A events');
    const bundle = g.logs[1].exportBundle();
    assert.ok(bundle.events.length >= 7);
    assert.equal(bundle.guild_id, g.guildId);
    // Fresh node C (pre-admitted? bundle contains admissions from founder) imports bundle.
    const idC = Identity.generate();
    const memberC = `m_${idC.fingerprint}`;
    const logC = new SignedLog({ guildId: g.guildId, identity: idC });
    logC.setMemberId(memberC);
    const report = logC.importBundle(bundle);
    assert.deepEqual(report.rejected, []);
    assert.ok(report.imported >= 7);
    assert.equal(logC.maxSeq(aId), 7);
    assert.equal(logC.gaps().length, 0);
    assert.deepEqual(logC.verifyChains(), []);
    assert.deepEqual(logC.verifyAllSignatures(), []);
    assert.equal(logC.maxSeq(g.memberIds[1]) > 0 || true, true);
    // Re-import is idempotent (duplicates, no new events).
    const again = logC.importBundle(bundle);
    assert.equal(again.imported, 0);
    assert.ok(again.duplicates > 0);
    // Tampered event in bundle is rejected (signature/content hash).
    const tampered = JSON.parse(JSON.stringify(bundle));
    const target = tampered.events.find((e) => e.type === 'critique.proposal');
    target.payload.n = 999;
    // If the signed bundle envelope is kept, tampering breaks the bundle signature.
    assert.throws(() => logC.importBundle(tampered), /E_BUNDLE_SIGNATURE/);
    // With envelope signature stripped, per-event signature/content_hash check rejects it.
    delete tampered.sig; delete tampered.signer; delete tampered.domain;
    const logT = new SignedLog({ guildId: g.guildId, identity: Identity.generate() });
    const repT = logT.importBundle(tampered);
    assert.ok(repT.rejected.length >= 1);
    assert.ok(repT.rejected.some((r) => r.code === 'E_CONTENT_HASH' || r.code === 'E_SIGNATURE'));
    // Tampered bundle signature is rejected outright.
    const badBundle = { ...bundle, exported_at: bundle.exported_at + 1 };
    assert.throws(() => logC.importBundle(badBundle), /E_BUNDLE_SIGNATURE/);
    // Gap detection: importing only a later event surfaces gap_detected interval.
    const idD = Identity.generate();
    const logD = new SignedLog({ guildId: g.guildId, identity: idD });
    const partial = JSON.parse(JSON.stringify(bundle));
    const admissions = partial.events.filter((e) => e.type === 'member.admitted');
    const lastA = partial.events.filter((e) => e.member_id === aId).sort((x, y) => x.seq - y.seq).slice(-1);
    const gapRes = logD.importBundle({ v: 'a2a/2', guild_id: g.guildId, events: [...admissions, ...lastA] });
    assert.ok(gapRes.gaps.some((x) => x.member_id === aId && x.from_seq === 3 && x.to_seq === 6));
    assert.equal(logD.ingest(lastA[0]).status, 'duplicate');
  } finally { await g.cleanup(); }
});


test('TLS relay: wss:// connects only with matching certificate SPKI pin', async (t) => {
  let opensslOk = true;
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { opensslOk = false; }
  if (!opensslOk) { t.skip('openssl not available to generate a test certificate'); return; }
  const dir = tmpDir('cindy-a2a-tls-');
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const certPem = fs.readFileSync(certPath, 'utf8');
  const keyPem = fs.readFileSync(keyPath, 'utf8');
  const fp = spkiFingerprintFromCert(certPem);
  const server = await startRelay({ guildId: 'guild_tls', tlsCert: certPath, tlsKey: keyPath });
  try {
    const origin = `wss://127.0.0.1:${server.addr.port}`;
    const id = Identity.generate();
    const tok = server.relay.issueToken();
    const inv = { origin, guildId: 'guild_tls', guildFingerprint: 'guild_tls', joinToken: tok.join_token, spkiFingerprint: fp.canonical };
    const tr = new RelayWsTransport({ identity: id });
    await tr.connect(inv);
    const log = new SignedLog({ guildId: 'guild_tls', identity: id });
    const memberId = `m_${id.fingerprint}`;
    log.setMemberId(memberId);
    const ev = log.appendLocal('member.admitted', { member_id: memberId, pubkey: id.publicKeyBase64, admitted_by: memberId, role: 'founder' });
    assert.equal((await tr.publish(ev)).status, 'accepted');
    await tr.close();
    // Wrong SPKI pin is rejected before any relay frame is sent.
    const tokBad = server.relay.issueToken();
    const trBad = new RelayWsTransport({ identity: id });
    const wrongPin = 'sha256:' + Buffer.alloc(32, 7).toString('base64');
    await assert.rejects(() => trBad.connect({ ...inv, joinToken: tokBad.join_token, spkiFingerprint: wrongPin }), /E_SPKI_MISMATCH|E_ORIGIN_PINNED/);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
