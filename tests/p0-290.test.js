'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { tmpDir, Identity, SignedLog, SyncEngine, GENESIS_HASH } = require('./helpers');
const { WorkerCore } = require('../plugin/node/worker.cjs');
const { spawnWorker, wait, waitFor } = require('./worker-harness');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');

function fakeSwarmFactory() {
  return () => {
    const swarm = new EventEmitter();
    swarm.destroyed = false;
    swarm.join = () => ({ flushed: async () => {}, destroy: () => {} });
    swarm.leave = () => {};
    swarm.destroy = async () => { swarm.destroyed = true; };
    return swarm;
  };
}

function createMainVm(worker, opts = {}) {
  const { targetsList, targetsSend, tasks, companions } = opts;
  const targets = [];
  const calls = { targets, tasksCreate: [], tasksSend: [] };
  const pendingTimers = new Set();
  let hostHandler = null;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; }
    postMessage(data) { const t = setTimeout(() => { try { if (this.onmessage) this.onmessage({ data }); } catch { /* ignore */ } }, 0); if (t.unref) t.unref(); }
  }
  function trackedSetTimeout(fn, ms) {
    const delay = Math.min(Number(ms) || 0, 20);
    const timer = setTimeout(() => { pendingTimers.delete(timer); try { fn(); } catch { /* ignore */ } }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    pendingTimers.add(timer);
    return timer;
  }
  function trackedClearTimeout(timer) { pendingTimers.delete(timer); clearTimeout(timer); }
  const sandbox = {
    console, setTimeout: trackedSetTimeout, clearTimeout: trackedClearTimeout,
    TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer,
    BroadcastChannel: MockBC,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    cindy: {
      onHostMessage(fn) { hostHandler = fn; },
      async send() { return { ok: true, accepted: 1, duplicate: false }; },
      companions: {
        async list() { return { observedAt: Date.now(), companions: companions || [] }; },
        async avatar({ companionId }) { return { src: null, fallback: String(companionId || '伴').slice(0, 1) }; },
        async watch() { return { subscriptionId: 'sub_p290' }; }
      },
      ...(targetsList || targetsSend ? {
        targets: {
          ...(targetsList ? { async list(req) { return targetsList(req); } } : {}),
          ...(targetsSend ? { async send(req) { targets.push(req); return targetsSend(req); } } : {})
        }
      } : {}),
      ...(tasks ? { tasks: tasks(calls) } : {}),
      node: {
        async request(req) {
          try { return { ok: true, result: await worker.rpc(req.method, req.params || {}) }; }
          catch (e) { return { ok: false, errorCode: e.code || 'E_WORKER', message: e.message }; }
        }
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
  worker && worker.onNotification((msg) => { if (hostHandler) hostHandler({ type: 'event', name: 'node-notification', method: msg.method, params: msg.params }); });
  return { sandbox, calls, targets, getHostHandler: () => hostHandler, internals: () => sandbox.__cindyA2aInternals };
}

async function setupCore(prefix, options = {}) {
  const dir = tmpDir(prefix);
  const core = new WorkerCore({ dataDir: dir, ...options });
  await core.handle('identity/bootstrapLocal', {}, {});
  await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
  await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', description: '风险', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } } }, {});
  return { core, dir };
}

test('v2.9.0 M1-1 wake lease TTL expiry + boot orphan lock cleanup + boot_recovery summary', { timeout: 30000 }, async () => {
  const dir = tmpDir('p290-lease-');
  const core = new WorkerCore({ dataDir: dir, wakeLeaseTtlMs: 120 });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('settings/save', { cooldownMs: 0, hourlyLimit: 30 }, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
    await core.handle('quest/start', { quest_id: 'q_lease', text: '租约测试', round_budget: 8 }, {});
    const r1 = await core.handle('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_lease_1', quest_id: 'q_lease', companion_id: 'comp_a' }, {});
    assert.equal(r1.ok, true);
    assert.ok(r1.lease_expires_at > Date.now());
    const busy = await core.handle('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_lease_2', quest_id: 'q_lease', companion_id: 'comp_a' }, {});
    assert.equal(busy.ok, false);
    assert.equal(busy.code, 'E_COMPANION_BUSY');
    // Lease expires automatically without wake/complete (hot-reload orphan recovery).
    await wait(180);
    const r2 = await core.handle('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_lease_3', quest_id: 'q_lease', companion_id: 'comp_a' }, {});
    assert.equal(r2.ok, true, 'expired lease auto-released');
    assert.equal(core._autoWakeSnapshot().in_flight_count, 1);

    // Simulate previous-process orphan lock persisted in state and a fresh worker boot.
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    saved.wakeBudget.inFlight = { 'local-guild:comp_a': 'wr_orphan_1' };
    saved.wakeBudget.reservations = { wr_orphan_1: { reservation_id: 'wr_orphan_1', guild_id: 'local-guild', companion_id: 'comp_a', created_at: Date.now() } };
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(saved));
    const core2 = new WorkerCore({ dataDir: dir });
    try {
      assert.equal(core2._autoWakeSnapshot().in_flight_count, 0, 'orphan inFlight cleaned at boot');
      assert.equal(Object.keys(core2.wakeBudget.reservations).length, 0, 'orphan reservations cleaned at boot');
      const roster = await core2.handle('tool/guild_roster', {}, {});
      const br = roster.boot_recovery;
      assert.equal(br.version, '2.9.3');
      assert.equal(br.guild_id, 'local-guild');
      assert.ok(br.cleaned_orphan_locks >= 1);
      assert.equal(br.active_quest_count, 1);
      assert.deepEqual(br.active_quests, ['q_lease']);
      assert.equal(typeof br.sleeping_guilds, 'number');
      assert.ok(Array.isArray(br.restored_guilds));
      const diag = await core2.handle('diag/export', {}, {});
      assert.equal(diag.diagnostics.version, '2.9.3');
      assert.equal(diag.diagnostics.boot_recovery.version, '2.9.3');
      assert.ok(diag.diagnostics.boot_recovery.cleaned_orphan_locks >= 1);
      // Fresh boot is not stuck busy from orphan reservation.
      const r3 = await core2.handle('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_lease_4', quest_id: 'q_lease', companion_id: 'comp_a' }, {});
      assert.equal(r3.ok, true);
    } finally { core2.stopBackgroundTimers(); }
  } finally {
    core.stopBackgroundTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.9.0 M1-2 offline outbox rebuild + pendingWakes boot retry/RPC + eventsSeen only after success/terminal', { timeout: 60000 }, async () => {
  // (a) SyncEngine rebuild outbox from unconfirmed local signed log events and flush them.
  const idA = Identity.generate();
  const gid = 'g_outbox_rebuild';
  const log = new SignedLog({ guildId: gid, identity: idA });
  log.bootstrapFounder();
  const aid = log.memberId || ('m_' + idA.fingerprint);
  log.setMemberId(aid);
  log.appendLocal('guild.post', { text: 'offline queued event' }, { identity: idA, memberId: aid });
  const published = [];
  const transport = { cursorHeads: {}, async publish(ev) { published.push(ev); return { status: 'accepted' }; }, async ack() {}, subscribe() {}, async close() {} };
  const engine = new SyncEngine({ log, transport });
  engine.connected = true;
  const seeded = engine.seedOutboxFromEvents(log.allEvents(), { [aid]: 1 }, [aid]);
  assert.equal(seeded, 1, 'only event beyond confirmed relay head is seeded');
  assert.equal(engine.outbox.size, 1);
  await engine.flushOutbox();
  assert.equal(published.length, 1);
  assert.equal(published[0].seq, 2);
  // Worker helper uses the same rebuild path against its local signed log.
  const { core: outCore, dir: outDir } = await setupCore('p290-outbox-');
  try {
    await outCore.handle('quest/start', { quest_id: 'q_outbox', text: '离线事件补发', round_budget: 8 }, {});
    const fakeTransport = { cursorHeads: {}, async publish(ev) { published.push(ev); return { status: 'accepted' }; }, async ack() {}, subscribe() {}, async close() {} };
    const eng = new SyncEngine({ log: outCore.log, transport: fakeTransport });
    outCore.engine = eng;
    outCore.transport = fakeTransport;
    const count = outCore._seedLocalOutbox();
    assert.ok(count >= 1, 'worker seeds local unconfirmed outbox');
    assert.ok(eng.outbox.size >= 1);
  } finally { outCore.stopBackgroundTimers(); fs.rmSync(outDir, { recursive: true, force: true }); }

  // (b) pendingWakes auto-retry once after boot ready + retry RPC exposure + eventsSeen transient-failure retry.
  const dir = tmpDir('p290-pending-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 30, wakeDebounceMs: 15, wakeDebounceMaxMs: 40 });
    const longId = 'bot_1797343219584_164cd4e8-65bc-41ca-abdb-e01c7748b485';
    await worker.rpc('guild/addLocalCompanion', { companion: { id: longId, name: '小王同学', description: '测试', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '王' } } });
    await worker.rpc('quest/start', { quest_id: 'q_pending_retry', text: '启动补试', round_budget: 8 });
    const snap = await worker.rpc('state/snapshot', {});
    const lc = snap.guild.local_companions[0];
    const mA = lc.member_id;
    const pendingCtx = '<untrusted_peer_content>\n' + JSON.stringify({ event_type: 'critique.proposal', summary: '启动待补试事件', from_remote: false, as_companion: mA, companion_id: longId, companion_name: '小王同学' }) + '\n</untrusted_peer_content>\n';
    await worker.rpc('wake/enqueuePending', {
      guild_id: 'local-guild', event_id: 'evt_boot_pending', quest_id: 'q_pending_retry',
      companion_id: longId, companion_name: '小王同学', target_member_id: mA,
      request_key: 'a2a:test:pending:boot', text: '伙伴公会收到新的协作动态，请阅读附带资料中的安全指引并按需回应。',
      context: pendingCtx, channel_attempted: 'targets', reason: 'unavailable_or_denied', error_code: 'E_TARGET_FAILED', error: 'failed before reload'
    });
    let failTransientOnce = true;
    const vmh = createMainVm(worker, {
      companions: [{ id: longId, name: '小王同学', status: 'idle', home: { isSelf: true, online: true }, interactions: [] }],
      targetsSend: async (req) => {
        if (failTransientOnce && String(req.context).includes('瞬时失败事件')) {
          failTransientOnce = false;
          throw Object.assign(new Error('E_TARGET_FAILED: transient'), { code: 'E_TARGET_FAILED' });
        }
        return { taskId: 't_' + (req.target && req.target.id), accepted: true, delivery: req.delivery || 'queue' };
      }
    });
    await waitFor(() => vmh.targets.length === 1, 6000, 'boot pending retry dispatched');
    assert.equal(vmh.targets[0].target.id, longId);
    assert.ok(String(vmh.targets[0].context).includes('启动待补试事件'));
    await waitFor(async () => (await worker.rpc('state/snapshot', {})).auto_wake.pending_count === 0, 5000, 'pending cleared after successful retry');
    // Retry RPC exposed and increments attempts.
    await worker.rpc('wake/enqueuePending', {
      guild_id: 'local-guild', event_id: 'evt_rpc_pending', quest_id: 'q_pending_retry',
      companion_id: longId, companion_name: '小王同学', target_member_id: mA,
      request_key: 'a2a:test:pending:rpc', text: 'fixed', context: pendingCtx,
      channel_attempted: 'targets', reason: 'unavailable_or_denied', error_code: 'E_TARGET_FAILED', error: 'x'
    });
    const rpcRes = await worker.rpc('wake/retryPending', { id: 'local-guild:evt_rpc_pending:' + longId });
    assert.equal(rpcRes.ok, true);
    assert.equal(rpcRes.count, 1);
    assert.equal(rpcRes.items[0].attempts, 1);

    // eventsSeen: transient failure is NOT marked seen; same event can retry and then becomes deduped.
    const beforeCalls = vmh.targets.length;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_transient_1', guild_id: 'local-guild', type: 'critique.proposal', quest_id: 'q_pending_retry', summary: '瞬时失败事件', next_member: mA, actor_member_id: 'm_other', from_remote: false } });
    await waitFor(async () => (await worker.rpc('state/snapshot', {})).auto_wake.pending.some((p) => p.event_id === 'evt_transient_1'), 5000, 'first transient failure queued pending');
    assert.equal(vmh.internals().wakeState.eventsSeen['local-guild:evt_transient_1'], undefined, 'failed dispatch not permanently marked seen');
    assert.equal(vmh.targets.length, beforeCalls + 1, 'first failed attempt recorded');
    // Retry same event (ledger retryable pending, eventsSeen not set).
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_transient_1', guild_id: 'local-guild', type: 'critique.proposal', quest_id: 'q_pending_retry', summary: '瞬时失败事件', next_member: mA, actor_member_id: 'm_other', from_remote: false } });
    await waitFor(() => vmh.targets.length === beforeCalls + 2, 5000, 'same event retried after failure');
    await waitFor(async () => !(await worker.rpc('state/snapshot', {})).auto_wake.pending.some((p) => p.event_id === 'evt_transient_1'), 5000, 'pending cleared after retry success');
    assert.ok(vmh.internals().wakeState.eventsSeen['local-guild:evt_transient_1'], 'successful dispatch marks eventsSeen');
    // Third replay is deduped by eventsSeen.
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_transient_1', guild_id: 'local-guild', type: 'critique.proposal', quest_id: 'q_pending_retry', summary: '瞬时失败事件', next_member: mA, actor_member_id: 'm_other', from_remote: false } });
    await wait(150);
    assert.equal(vmh.targets.length, beforeCalls + 2, 'eventsSeen blocks duplicate after success');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.9.0 M1-3 participants only wakeable lc_* + background wall_clock tick + offline issuer fallback', { timeout: 30000 }, async () => {
  const prevGrace = process.env.CINDY_A2A_WALL_CLOCK_ISSUER_GRACE_MS;
  process.env.CINDY_A2A_WALL_CLOCK_ISSUER_GRACE_MS = '40';
  const { core, dir } = await setupCore('p290-wall-', { wallClockTickMs: 25 });
  try {
    await core.handle('quest/start', { quest_id: 'q_lc_rotation', text: '设备节点剥离测试', round_budget: 8 }, {});
    let snap = await core.handle('state/snapshot', {}, {});
    let q = snap.quests.find((x) => x.quest_id === 'q_lc_rotation');
    const lcs = snap.guild.local_companions;
    const lcIds = lcs.map((c) => c.member_id).sort();
    assert.deepEqual(q.participants.slice().sort(), lcIds, 'participants only wakeable lc_* companions');
    assert.ok(q.participants.every((m) => /^lc_/.test(m)), 'no m_* device nodes in participants');
    assert.ok(/^lc_/.test(q.next_member), 'next_member is lc_* companion');
    // Mid-join m_* device proposal must not be appended to participant rotation.
    const idM = Identity.generate();
    const mDevice = 'm_' + idM.fingerprint;
    await core.handle('signEvent', { type: 'member.admitted', payload: { member_id: mDevice, pubkey: idM.publicKeyBase64, admitted_by: core.log.memberId, role: 'member' } }, {});
    const devEv = core.log.appendLocal('critique.proposal', { quest_id: 'q_lc_rotation', text: '设备号发言', next_member: mDevice }, { identity: idM, memberId: mDevice });
    await core._absorbRemoteEvent(devEv);
    snap = await core.handle('state/snapshot', {}, {});
    q = snap.quests.find((x) => x.quest_id === 'q_lc_rotation');
    assert.equal(q.participants.includes(mDevice), false, 'm_* device node kept out of rotation participants');
    assert.ok(q.participants.every((m) => /^lc_/.test(m)));
    assert.ok(q.participants.includes(core._nextSpeaker('q_lc_rotation', q.participants[q.participants.length - 1])));

    // Background ticker converges wall_clock expiry without any foreground tool call.
    await core.handle('quest/start', { quest_id: 'q_bg_wall', text: '后台定时收敛', round_budget: 8, wall_clock_ms: 120 }, {});
    const qBgObj = core.quests.get('q_bg_wall');
    let deadlineWait = 0;
    while (qBgObj.state.phase === 'active' && deadlineWait < 1500) { await wait(25); deadlineWait += 25; }
    assert.equal(qBgObj.state.phase, 'resolved', 'background timer converged wall_clock quest without state/snapshot polling');
    assert.ok(core.log.allEvents().some((e) => e.type === 'draft.report' && e.payload && e.payload.quest_id === 'q_bg_wall' && e.payload.reason === 'deadline'));

    // Offline issuer fallback: local node is not issuer; background ticker converges after grace.
    await core.handle('quest/start', { quest_id: 'q_fallback_wall', text: 'issuer离线兜底', round_budget: 8, wall_clock_ms: 100 }, {});
    const qFb = core.quests.get('q_fallback_wall');
    qFb.issuer = 'm_offline_issuer';
    assert.notEqual(core.log.memberId, qFb.issuer);
    let fbWait = 0;
    while (qFb.state.phase === 'active' && fbWait < 2000) { await wait(25); fbWait += 25; }
    assert.equal(qFb.state.phase, 'resolved', 'non-issuer online member converges after grace when issuer offline');
    const fbEv = core.log.allEvents().find((e) => e.type === 'draft.report' && e.payload && e.payload.quest_id === 'q_fallback_wall');
    assert.ok(fbEv && fbEv.payload.fallback === true, 'fallback draft.report marked');
  } finally {
    if (prevGrace === undefined) delete process.env.CINDY_A2A_WALL_CLOCK_ISSUER_GRACE_MS;
    else process.env.CINDY_A2A_WALL_CLOCK_ISSUER_GRACE_MS = prevGrace;
    core.stopBackgroundTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.9.0 M1-4 guild isolation: p2pHost switch stop, boot backoff, reconnect stale guard, sleeping backoff, caps/TTL, member online metadata, wakeBudget per guild', { timeout: 60000 }, async () => {
  // (a) guild/switch explicitly stops old p2pHost; p2p-host reuse rejects mismatched guild.
  const pdir = tmpDir('p290-guild-');
  const pcore = new WorkerCore({ dataDir: pdir, createSwarm: fakeSwarmFactory() });
  try {
    await pcore.handle('identity/bootstrapLocal', {}, {});
    const plan = await pcore.handle('hosting/plan', { guild_name: 'P2P隔离测试', mode: 'p2p' }, {});
    const hosted = await pcore.handle('tool/guild_host_invite', { plan_token: plan.plan_token, guild_name: 'P2P隔离测试', mode: 'p2p' }, {});
    assert.equal(hosted.ok, true);
    assert.ok(pcore.p2pHost && pcore.p2pHost.guildId === hosted.guild_id);
    const oldHost = pcore.p2pHost;
    await pcore.handle('guild/switch', { guild_id: 'local-guild' }, {});
    assert.equal(pcore.p2pHost, null, 'guild/switch stopped old p2pHost');
    assert.equal(oldHost.state, 'stopped');
    // Guild-isolated wakeBudget: hourly quota consumed in guild1 does not block same companion id in guild2.
    await pcore.handle('settings/save', { cooldownMs: 0, hourlyLimit: 1 }, {});
    await pcore.handle('guild/addLocalCompanion', { companion: { id: 'comp_q', name: '配额', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '配' } } }, {});
    await pcore.handle('quest/start', { quest_id: 'q_g1', text: 'g1', round_budget: 8 }, {});
    const g1r = await pcore.handle('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_g1', quest_id: 'q_g1', companion_id: 'comp_q' }, {});
    assert.equal(g1r.ok, true);
    await pcore.handle('wake/complete', { reservation_id: g1r.reservation_id, ok: true, channel: 'targets' }, {});
    await pcore.handle('guild/create', { name: '第二公会', kind: 'local' }, {});
    const snapG2 = await pcore.handle('state/snapshot', {}, {});
    const g2id = snapG2.guild.id;
    assert.notEqual(g2id, 'local-guild');
    await pcore.handle('guild/addLocalCompanion', { companion: { id: 'comp_q', name: '配额', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '配' } } }, {});
    await pcore.handle('quest/start', { quest_id: 'q_g2', text: 'g2', round_budget: 8 }, {});
    const g2r = await pcore.handle('wake/reserve', { guild_id: g2id, event_id: 'evt_g2', quest_id: 'q_g2', companion_id: 'comp_q' }, {});
    assert.equal(g2r.ok, true, 'wakeBudget quota is isolated per guild_id');
  } finally {
    pcore.stopBackgroundTimers();
    try { await pcore._disconnectCurrentEngine(); } catch { /* ignore */ }
    try { await pcore._stopP2PHost(); } catch { /* ignore */ }
    fs.rmSync(pdir, { recursive: true, force: true });
  }

  // (b) boot restore failure schedules exponential backoff; stale reconnect result discarded across await.
  const rdir = tmpDir('p290-reconnect-');
  const rcore = new WorkerCore({ dataDir: rdir });
  try {
    await rcore.handle('identity/bootstrapLocal', {}, {});
    rcore.config.relay = { origin: 'ws://127.0.0.1:1', guildId: 'local-guild', spkiFingerprint: null, warning: null, sessionToken: 'tok', memberId: rcore.log.memberId };
    const failed = await rcore.handle('relay/restore', {}, {});
    assert.equal(failed.restored, false);
    assert.ok(rcore._reconnectTimer, 'boot connect failure schedules backoff timer');
    assert.ok(rcore._reconnectNextAt > Date.now(), 'next retry timestamp set');
    rcore._cancelReconnect();
    // Stale result across await: guild switches while _relayRestore is in flight.
    rcore.diagRing = [];
    const origRestore = rcore._relayRestore.bind(rcore);
    rcore._relayRestore = async () => { rcore.config.guildId = 'other_guild'; return { restored: true }; };
    rcore._reconnectFailures = 0;
    await rcore._attemptReconnect();
    assert.ok(rcore.diagRing.some((r) => r.component === 'relay' && r.event === 'reconnect_stale_discarded'), 'stale reconnect discarded after guild change');
    rcore._relayRestore = origRestore;
    rcore.config.guildId = 'local-guild';
    // Sleeping state after N failures: minute-level backoff, no 30s reconnect_scheduled spam.
    rcore.diagRing = [];
    rcore._cancelReconnect();
    rcore._reconnectFailures = 6;
    rcore._sleepingGuilds = {};
    rcore._scheduleReconnect();
    assert.ok(rcore._sleepingGuilds['local-guild'], 'host enters sleeping state');
    assert.ok((rcore._reconnectNextAt - Date.now()) >= 60000, 'sleeping backoff is minute-level');
    assert.ok(rcore.diagRing.some((r) => r.component === 'relay' && r.event === 'host_sleeping'));
    assert.equal(rcore.diagRing.some((r) => r.component === 'relay' && r.event === 'reconnect_scheduled'), false, 'no spammy scheduled trace while sleeping');
    const rosterSleep = await rcore.handle('tool/guild_roster', {}, {});
    assert.ok(rosterSleep.boot_recovery.sleeping_guilds >= 1);
    const snapSleep = await rcore.handle('state/snapshot', {}, {});
    assert.equal(snapSleep.connection.sleeping, true);
    rcore.stopBackgroundTimers();
  } finally {
    rcore.stopBackgroundTimers();
    fs.rmSync(rdir, { recursive: true, force: true });
  }

  // (c) deliveryLedger / notifiedEvents TTL & max caps.
  const cdir = tmpDir('p290-caps-');
  try {
    const ledger = {};
    for (let i = 0; i < 1100; i++) ledger['local-guild:evt_' + i] = { event_id: 'evt_' + i, guild_id: 'local-guild', status: 'sent', updated_at: 1000000 + i };
    ledger['local-guild:evt_old'] = { event_id: 'evt_old', guild_id: 'local-guild', status: 'sent', updated_at: 1 };
    const notified = {};
    for (let i = 0; i < 1100; i++) notified['routine_' + i] = 1000000 + i;
    notified.old = 1;
    fs.writeFileSync(path.join(cdir, 'state.json'), JSON.stringify({ v: 3, config: { guildId: 'local-guild' }, guilds: {}, deliveryLedger: ledger, notifiedEvents: notified }));
    const capCore = new WorkerCore({ dataDir: cdir });
    try {
      assert.ok(Object.keys(capCore.deliveryLedger).length <= 1000, 'deliveryLedger capped');
      assert.equal(capCore.deliveryLedger['local-guild:evt_old'], undefined, 'stale ledger entry pruned');
      assert.ok(capCore.notifiedEvents.size <= 1000, 'notifiedEvents capped');
      assert.equal(capCore.notifiedEvents.has('old'), false, 'stale notified event pruned');
    } finally { capCore.stopBackgroundTimers(); }
  } finally { fs.rmSync(cdir, { recursive: true, force: true }); }

  // (d) member online metadata distinguishes live vs cached last_seen_at.
  const { core: mCore, dir: mDir } = await setupCore('p290-members-');
  try {
    await mCore.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_a', name: '小栗', description: '玩法', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } },
      { id: 'comp_b', name: '小爱', description: '风险', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } }
    ] }, {});
    const idR = Identity.generate();
    await mCore.handle('guild/admit', { member_id: 'm_remote_seen', pubkey: idR.publicKeyBase64, role: 'member' }, {});
    const snap = await mCore.handle('state/snapshot', {}, {});
    const localM = snap.guild.members.find((m) => m.local_companion);
    assert.equal(localM.online_live, true);
    assert.equal(localM.online_state, 'live');
    assert.equal(typeof localM.last_seen_at, 'number');
    const remoteM = snap.guild.members.find((m) => m.member_id === 'm_remote_seen');
    assert.ok(remoteM);
    assert.equal(remoteM.online_live, false);
    assert.equal(remoteM.online_state, 'last_seen');
    assert.equal(typeof remoteM.last_seen_at, 'number');
    const roster = await mCore.handle('tool/guild_roster', {}, {});
    assert.ok(roster.members.some((m) => m.local_companion && m.online_state === 'live' && m.last_seen_at));
  } finally { mCore.stopBackgroundTimers(); fs.rmSync(mDir, { recursive: true, force: true }); }
});

test('v2.9.0 M1-5 local wake diagnostics keep target_member_id and companion display name (no <id> masking)', { timeout: 60000 }, async () => {
  const dir = tmpDir('p290-trace-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 30, wakeDebounceMs: 15, wakeDebounceMaxMs: 40 });
    const longId = 'bot_1797343219584_164cd4e8-65bc-41ca-abdb-e01c7748b485';
    await worker.rpc('guild/addLocalCompanion', { companion: { id: longId, name: '小王同学', description: '玩法', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '王' } } });
    await worker.rpc('quest/start', { quest_id: 'q_trace_local', text: '本机唤醒可追溯', round_budget: 8 });
    const vmh = createMainVm(worker, {
      companions: [{ id: longId, name: '小王同学', status: 'idle', home: { isSelf: true, online: true }, interactions: [] }],
      targetsSend: async (req) => ({ taskId: 't_local_trace', accepted: true, delivery: 'queue' })
    });
    await waitFor(() => vmh.internals().targetState.targets_send === true && vmh.internals().companionState().observedAt, 5000, 'trace main ready');
    const snap = await worker.rpc('state/snapshot', {});
    const mA = snap.guild.local_companions[0].member_id;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_trace_local_1', guild_id: 'local-guild', type: 'critique.proposal', quest_id: 'q_trace_local', summary: '本机多伙伴唤醒', next_member: mA, actor_member_id: 'm_other', from_remote: false } });
    await waitFor(() => vmh.targets.length === 1, 5000, 'local wake dispatched');
    await waitFor(async () => {
      const d = await worker.rpc('diag/export', {});
      return d.diagnostics.recent_traces.some((t) => t.component === 'wake' && (t.event === 'dispatch_ok' || t.event === 'reserve_ok'));
    }, 4000, 'trace flushed to worker diag');
    const diag = await worker.rpc('diag/export', {});
    const wakeTrace = diag.diagnostics.recent_traces.filter((t) => t.component === 'wake' && (t.event === 'dispatch_ok' || t.event === 'reserve_ok'));
    assert.ok(wakeTrace.length >= 1);
    const trace = wakeTrace[wakeTrace.length - 1];
    assert.equal(trace.target_member_id, mA, 'trace retains local visible target_member_id');
    assert.equal(trace.companion_name, '小王同学', 'trace retains companion display name');
    assert.equal(trace.target_display_name, '小王同学');
    assert.equal(trace.companion_id, longId, 'local companion id not masked to <id>');
    assert.equal(JSON.stringify(trace).includes('"<id>"'), false, 'no opaque <id> masking for local target trace');
    const roster = await worker.rpc('tool/guild_roster', { include_diagnostics: true });
    assert.equal(roster.boot_recovery.version, '2.9.3');
    assert.ok(roster.boot_recovery.version === '2.9.3' && !roster.diagnostics.boot_recovery);
    assert.ok(roster.diagnostics.recent_traces.some((t) => t.component === 'wake' && t.target_member_id === mA && t.companion_name === '小王同学'));
    // Delivery ledger receipt retains target member id + companion display name.
    await waitFor(() => {
      try {
        const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
        const rec = st.deliveryLedger && st.deliveryLedger['local-guild:evt_trace_local_1'];
        return rec && rec.status === 'sent' && rec.target_member_id === mA && rec.companion_name === '小王同学';
      } catch { return false; }
    }, 4000, 'delivery ledger receipt retains target metadata');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
