'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Identity, HumanGestureRegistry, verifySignedEvent, verifyHelloChallenge,
  canonicalize, jcsHash, GENESIS_HASH, SignedLog, makeErr,
} = require('./helpers');

test('Ed25519 identity auto-generates with zero manual input and persists/reloads', () => {
  const id = Identity.generate();
  assert.equal(id.describe().algorithm, 'Ed25519');
  assert.match(id.describe().fingerprint, /^[a-f0-9]{32}$/);
  assert.equal(typeof id.signRaw, 'undefined');
  assert.equal(typeof id.signDigest, 'undefined');
  assert.equal(typeof id.signBytes, 'undefined');
  const priv = id.exportPrivateKey();
  const id2 = Identity.fromPrivateKeyBase64(priv);
  assert.equal(id2.publicKeyBase64, id.publicKeyBase64);
});

test('logical domain separation: hello/event/receipt signatures are not interchangeable', () => {
  const id = Identity.generate();
  const nonce = 'challenge-nonce-123';
  const hello = id.signHelloChallenge(nonce);
  assert.equal(verifyHelloChallenge({ nonce, pubkey: id.publicKeyBase64, sig: hello }), true);
  assert.equal(verifyHelloChallenge({ nonce: 'other-nonce-123', pubkey: id.publicKeyBase64, sig: hello }), false);
  const receipt = id.signReceipt({ a: 1 });
  // A receipt signature must not verify as an event signature and vice versa.
  const log = new SignedLog({ guildId: 'g', identity: id });
  log.bootstrapFounder();
  const ev = log.appendLocal('pass', { quest_id: 'q1' });
  assert.equal(verifySignedEvent({ ...ev, sig: receipt.sig }, id.publicKeyBase64).ok, false);
  assert.equal(verifySignedEvent(ev, id.publicKeyBase64).ok, true);
});

test('signEvent strictly rejects raw bytes, arbitrary digest fields, unknown types, and forged human decisions', () => {
  const id = Identity.generate();
  const log = new SignedLog({ guildId: 'g', identity: id });
  log.bootstrapFounder();
  const mkCtx = (extra = {}) => ({ guildId: 'g', memberId: log.memberId, seq: 2, prevHash: log.allEvents()[0].event_id, ...extra });
  assert.throws(() => id.signEvent('human.decision', { target: 't', resolution: 'yes' }, { ...mkCtx(), agentSurface: true, humanGestures: new HumanGestureRegistry(), gesture: 'x' }), /E_HUMAN_GESTURE|E_HUMAN_EVENT/);
  assert.throws(() => id.signEventAsAgent('human.decision', { target: 't', resolution: 'yes' }, mkCtx()), /E_HUMAN_EVENT_FORBIDDEN/);
  assert.throws(() => id.signEvent('pass', { raw_bytes: [1, 2, 3] }, mkCtx()), /E_RAW_BYTES_REFUSED/);
  assert.throws(() => id.signEvent('pass', { digest: '00'.repeat(32) }, mkCtx()), /E_RAW_BYTES_REFUSED/);
  assert.throws(() => id.signEvent('pass', { nested: { rawBytes: Buffer.from('x') } }, mkCtx()), /E_RAW_BYTES_REFUSED/);
  assert.throws(() => id.signEvent('not.a.real.type', { a: 1 }, mkCtx()), /E_EVENT_TYPE/);
  // Raw Buffer payload is rejected.
  assert.throws(() => id.signEvent('pass', Buffer.from('hello'), mkCtx()), /E_FIELD_INVALID/);
});

test('human_* events require a one-time mainView gesture nonce bound to payload_hash', () => {
  const id = Identity.generate();
  const gestures = new HumanGestureRegistry();
  const log = new SignedLog({ guildId: 'g', identity: id });
  log.bootstrapFounder();
  const ctxBase = () => ({ guildId: 'g', memberId: log.memberId, seq: log.allEvents().length + 1, prevHash: log.allEvents().at(-1).event_id, humanGestures: gestures });
  const payload = { target: 'need_1', resolution: 'accept' };
  // No gesture -> rejected
  assert.throws(() => id.signEvent('human.decision', payload, ctxBase()), /E_HUMAN_GESTURE/);
  const g = gestures.issueForPayload(payload);
  // Wrong payload with same nonce -> rejected and nonce burned
  const badPayload = { target: 'need_1', resolution: 'reject' };
  const gWrong = gestures.issueForPayload(payload);
  assert.throws(() => id.signEvent('human.decision', badPayload, { ...ctxBase(), gesture: gWrong.nonce }), /E_HUMAN_GESTURE/);
  // Valid once
  const ev = id.signEvent('human.decision', payload, { ...ctxBase(), gesture: g.nonce });
  assert.equal(ev.type, 'human.decision');
  assert.equal(verifySignedEvent(ev, id.publicKeyBase64).ok, true);
  // Replay of the consumed nonce -> rejected
  assert.throws(() => id.signEvent('human.decision', payload, { ...ctxBase(), gesture: g.nonce }), /E_HUMAN_GESTURE/);
  // Expired gesture rejected
  const gestures2 = new HumanGestureRegistry({ now: () => 1000 });
  const gExp = gestures2.issueForPayload(payload, { ttlMs: 10 });
  gestures2.now = () => 5000;
  assert.throws(() => id.signEvent('human.decision', payload, { ...ctxBase(), humanGestures: gestures2, gesture: gExp.nonce }), /E_HUMAN_GESTURE/);
});

test('tampered event payload/signature is rejected and JCS is deterministic', () => {
  const id = Identity.generate();
  const log = new SignedLog({ guildId: 'g', identity: id });
  log.bootstrapFounder();
  const ev = log.appendLocal('pass', { quest_id: 'q1', b: 2, a: 1 });
  assert.equal(verifySignedEvent(ev, id.publicKeyBase64).ok, true);
  assert.equal(verifySignedEvent({ ...ev, payload: { ...ev.payload, a: 9 } }, id.publicKeyBase64).ok, false);
  assert.equal(verifySignedEvent({ ...ev, sig: 'AAAA' }, id.publicKeyBase64).ok, false);
  assert.equal(canonicalize({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
  assert.throws(() => canonicalize({ a: NaN }), /non-finite/);
  assert.throws(() => canonicalize({ a: Buffer.from('x') }), /binary|non-plain/);
});

test('DLP runs before signing and blocks obfuscated banned words / secrets', () => {
  const id = Identity.generate();
  const log = new SignedLog({ guildId: 'g', identity: id });
  log.bootstrapFounder();
  assert.throws(() => log.appendLocal('pass', { text: 'contains hiddenWORD here' }, { dlpBannedWords: ['hiddenword'] }), /E_DLP_BLOCKED/);
  assert.throws(() => log.appendLocal('pass', { text: 'sk-abcdefghijklmnopqrstuvwxyz123456' }, {}), /E_DLP_BLOCKED/);
  const ok = log.appendLocal('pass', { text: 'normal summary' }, { dpBannedWords: undefined, dlpBannedWords: [] });
  assert.equal(ok.type, 'pass');
});

test('member.admitted binds pubkey; public-key conflict, revocation and tombstone are enforced', () => {
  const founder = Identity.generate();
  const log = new SignedLog({ guildId: 'g', identity: founder });
  log.bootstrapFounder();
  const mB = Identity.generate();
  const memberB = `m_${mB.fingerprint}`;
  const admit = log.admitMember(memberB, mB.publicKeyBase64);
  assert.equal(admit.type, 'member.admitted');
  // Conflict admission for same member id with different pubkey -> rejected.
  const attacker = Identity.generate();
  const evil = founder.signEvent('member.admitted', { member_id: memberB, pubkey: attacker.publicKeyBase64, admitted_by: log.memberId }, {
    guildId: 'g', memberId: log.memberId, seq: log.maxSeq(log.memberId) + 1,
    prevHash: log.allEvents().at(-1).event_id, agentSurface: true,
  });
  const r = log.ingest(evil);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_PUBKEY_CONFLICT');
  // Events signed by a non-admitted key with a claimed member id are rejected.
  const forged = attacker.signEvent('pass', { quest_id: 'q1' }, {
    guildId: 'g', memberId: memberB, seq: 1, prevHash: GENESIS_HASH, agentSurface: true,
  });
  assert.equal(log.ingest(forged).code, 'E_PUBKEY_CONFLICT');
  // Revocation: after revocation B's new events are rejected.
  log.appendLocal('member.revoked', { member_id: memberB, reason: 'test' });
  const bLog = new SignedLog({ guildId: 'g', identity: mB });
  bLog.ingest(admit); // B has admission? chain not its own; test via fresh appended event signed by B
  const bEv = mB.signEvent('pass', { quest_id: 'q1' }, {
    guildId: 'g', memberId: memberB, seq: 2, prevHash: GENESIS_HASH, ts: Date.now() + 60_000, agentSurface: true,
  });
  const rr = log.ingest(bEv);
  assert.equal(rr.ok, false);
  assert.equal(rr.code, 'E_MEMBER_REVOKED');
  // Tombstone event accepted.
  const founderLog2 = new SignedLog({ guildId: 'g2', identity: founder });
  founderLog2.bootstrapFounder();
  founderLog2.admitMember(memberB, mB.publicKeyBase64);
  const tomb = founderLog2.appendLocal('member.tombstoned', { member_id: memberB, reason: 'gone' });
  assert.equal(tomb.type, 'member.tombstoned');
  assert.equal(founderLog2.revocations.get(memberB).type, 'member.tombstoned');
});


test('roles: only founder/admin admit or revoke others; ordinary member can only tombstone self', () => {
  const founderId = Identity.generate();
  const adminId = Identity.generate();
  const normalId = Identity.generate();
  const victimId = Identity.generate();
  const newId = Identity.generate();
  const adminMember = `m_${adminId.fingerprint}`;
  const normalMember = `m_${normalId.fingerprint}`;
  const victimMember = `m_${victimId.fingerprint}`;
  const newMember = `m_${newId.fingerprint}`;
  const founderLog = new SignedLog({ guildId: 'g_roles', identity: founderId });
  founderLog.bootstrapFounder();
  const founderMember = founderLog.memberId;
  founderLog.admitMember(adminMember, adminId.publicKeyBase64, { role: 'admin' });
  founderLog.admitMember(normalMember, normalId.publicKeyBase64);
  founderLog.admitMember(victimMember, victimId.publicKeyBase64);
  assert.equal(founderLog.roles.get(founderMember), 'founder');
  assert.equal(founderLog.roles.get(adminMember), 'admin');
  assert.equal(founderLog.roles.get(normalMember), 'member');
  assert.equal(founderLog.roles.get(victimMember), 'member');
  const sharedEvents = founderLog.allEvents();

  // Ordinary member: cannot admit (越权拉人), cannot revoke/tombstone others (越权踢人).
  const normalLog = new SignedLog({ guildId: 'g_roles', identity: normalId });
  normalLog.setMemberId(normalMember);
  for (const ev of sharedEvents) assert.equal(normalLog.ingest(ev).ok, true);
  assert.throws(() => normalLog.admitMember(newMember, newId.publicKeyBase64), /E_ADMISSION_UNAUTHORIZED/);
  assert.throws(() => normalLog.appendLocal('member.revoked', { member_id: victimMember, reason: 'kick' }), /E_MODERATION_FORBIDDEN/);
  assert.throws(() => normalLog.appendLocal('member.tombstoned', { member_id: victimMember, reason: 'kick' }), /E_MODERATION_FORBIDDEN/);
  // Self-tombstone is allowed for ordinary member (own member id).
  const selfTomb = normalLog.appendLocal('member.tombstoned', { member_id: normalMember, reason: 'leaving' });
  assert.equal(selfTomb.type, 'member.tombstoned');
  assert.equal(normalLog.revocations.get(normalMember).revoker, normalMember);

  // Admin: may admit ordinary members and revoke ordinary members,
  // but cannot grant admin nor touch founder.
  const adminLog = new SignedLog({ guildId: 'g_roles', identity: adminId });
  adminLog.setMemberId(adminMember);
  for (const ev of sharedEvents) assert.equal(adminLog.ingest(ev).ok, true);
  const admittedByAdmin = adminLog.admitMember(newMember, newId.publicKeyBase64);
  assert.equal(admittedByAdmin.payload.role, 'member');
  assert.equal(adminLog.roles.get(newMember), 'member');
  assert.throws(() => adminLog.admitMember('m_other', Identity.generate().publicKeyBase64, { role: 'admin' }), /E_ADMISSION_UNAUTHORIZED/);
  assert.throws(() => adminLog.appendLocal('member.revoked', { member_id: founderMember, reason: 'coup' }), /E_MODERATION_FORBIDDEN/);
  const kickVictim = adminLog.appendLocal('member.revoked', { member_id: victimMember, reason: 'spam' });
  assert.equal(kickVictim.type, 'member.revoked');

  // Founder may grant admin role (explicitly authorized admin).
  const founderLog2 = new SignedLog({ guildId: 'g_roles2', identity: founderId });
  founderLog2.bootstrapFounder();
  const adm = founderLog2.admitMember(adminMember, adminId.publicKeyBase64, { role: 'admin' });
  assert.equal(adm.payload.role, 'admin');
  assert.equal(founderLog2.roles.get(adminMember), 'admin');
  // Roles survive bundle import (payload.role is signed and replayed).
  const imported = new SignedLog({ guildId: 'g_roles2', identity: Identity.generate() });
  imported.importBundle(founderLog2.exportBundle());
  assert.equal(imported.roles.get(adminMember), 'admin');
  assert.equal(imported.roles.get(founderLog2.memberId), 'founder');
});
