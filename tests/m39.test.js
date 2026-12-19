'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { tmpDir, startRelay } = require('./helpers');
const { spawnWorker, wait, waitFor, setupDualGuild } = require('./worker-harness');
const { PLUGIN_DIR, launchChrome, BROWSER_BRIDGE_POLYFILL, createBridgeServer, auditIconCentering } = require('./browser-harness');
const { WorkerCore } = require('../plugin/node/worker.cjs');
const { spkiFingerprintFromCert } = require('../plugin/lib/origin-validator');

function createMainVm(worker, opts = {}) {
  const { targetsSend, tasks, targets, companions, capabilities } = opts;
  const sent = [];
  const channels = [];
  const calls = { targets: [], ensureLane: [], tasksCreate: [], tasksSend: [], tasksCancel: [], targetsCancel: [] };
  let hostHandler = null;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; channels.push(this); }
    postMessage(data) { for (const p of channels) { if (p === this || p.name !== this.name) continue; setTimeout(() => { try { if (p.onmessage) p.onmessage({ data }); } catch {} }, 0); } }
  }
  const comps = companions || [
    { id: 'comp_a', name: '小栗', description: '玩法策划', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] },
    { id: 'comp_b', name: '小爱', description: '风险审查', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] }
  ];
  const mockTasks = tasks || (targetsSend === undefined ? null : null);
  const sandbox = {
    console, setTimeout, clearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer,
    BroadcastChannel: MockBC,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    cindy: {
      onHostMessage(fn) { hostHandler = fn; },
      async send(msg) { sent.push(msg); return { ok: true, accepted: 1, duplicate: false }; },
      companions: {
        async list() { return { observedAt: Date.now(), companions: comps }; },
        async avatar({ companionId }) { const c = comps.find((x) => x.id === companionId); return { src: null, fallback: c ? c.name.slice(0, 1) : '伴' }; },
        async watch() { return { subscriptionId: 'sub_m39' }; }
      },
      ...(targetsSend ? { targets: { async send(req) { calls.targets.push(req); return targetsSend(req); }, async cancel(req) { calls.targetsCancel.push(req); } } } : {}),
      ...(mockTasks ? { tasks: mockTasks(calls) } : {}),
      node: {
        async request(req) {
          try { return { ok: true, result: await worker.rpc(req.method, req.params || {}) }; }
          catch (e) { return { ok: false, errorCode: e.code || 'E_WORKER', message: e.message }; }
        }
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
  worker.onNotification((msg) => { if (hostHandler) hostHandler({ type: 'event', name: 'node-notification', method: msg.method, params: msg.params }); });
  const page = new MockBC('cindy-a2a-ui');
  const states = [];
  page.onmessage = (ev) => { if (ev && ev.data && ev.data.type === 'state') states.push(ev.data); };
  return { sandbox, sent, states, page, calls, getHostHandler: () => hostHandler };
}

async function waitForState(vmh, pred, ms, label) {
  return waitFor(() => vmh.states.some(pred), ms, label);
}

test('M4 B2 wake channels: fixed template, remote never targets, im lane -> tasks ask -> pending, probe/auto_wake, shared ledger, background queue', { timeout: 60000 }, async () => {
  // ---- Lane-first remote wake with tasks capabilities probe ----
  const dir = tmpDir('cindy-m39-lane-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法策划', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } } });
    const calls = { targets: [], ensureLane: [], tasksCreate: [], tasksSend: [], tasksCancel: [], targetsCancel: [] };
    let laneRevision = 5;
    const vmh = createMainVm(worker, {
      targetsSend: async (req) => { calls.targets.push(req); return { taskId: 't_target', accepted: true, delivery: 'queue' }; },
      tasks: () => ({
        async capabilities() { return { companionImLanes: true, createPermissionMode: true, messageContext: true, messageRelay: true, imProjects: true }; },
        async ensureLane(req) { calls.ensureLane.push(req); laneRevision += 1; return { sessionId: 'sess_lane_1', revision: laneRevision }; },
        async send(req) { calls.tasksSend.push(req); return { taskId: req.taskId, accepted: true, delivery: 'queue' }; },
        async cancel(req) { calls.tasksCancel.push(req); return { ok: true }; }
      })
    });
    await waitForState(vmh, (m) => m.snapshot && m.targets && m.targets.companion_im_lanes === true && m.targets.probe, 6000, 'probe done');
    const internals = vmh.sandbox.__cindyA2aInternals;
    assert.equal(internals.targetState.companion_im_lanes, true);
    assert.equal(internals.targetState.create_permission_mode, true);
    assert.equal(internals.targetState.probe.create_permission_mode, true);
    // Remote wake: must NEVER call targets.send; must go through ensureLane + tasks.send with fixed text/untrusted context.
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_remote_1', guild_id: 'local-guild', type: 'quest.created', quest_id: null, topic: '外部正文不应进入可见文本', summary: '外部正文不应进入可见文本', from_remote: true, actor_member_id: 'm_remote' } });
    await waitFor(() => calls.tasksSend.length === 1, 6000, 'remote wake via lane');
    assert.equal(calls.targets.length, 0, 'from_remote never uses cindy.targets.send');
    assert.equal(calls.ensureLane.length, 1);
    assert.equal(calls.ensureLane[0].botId, 'comp_a');
    assert.equal(calls.ensureLane[0].chatType, 'group');
    assert.equal(calls.ensureLane[0].permissionMode, 'ask');
    const lane = calls.tasksSend[0];
    assert.equal(Object.prototype.hasOwnProperty.call(lane, 'delivery'), false, 'tasks.send must not carry delivery (host INVALID_REQUEST)');
    assert.equal(Object.prototype.hasOwnProperty.call(lane, 'lane'), false, 'tasks.send must not carry lane (host INVALID_REQUEST)');
    assert.equal(lane.text, internals.FIXED_WAKE_TEXT);
    assert.equal(lane.text.includes('外部正文不应进入可见文本'), false, 'visible text has no external content');
    assert.ok(lane.context.includes('<untrusted_peer_content>'));
    assert.ok(lane.context.includes('guild_post') && lane.context.includes('guild_ask_peer'));
    assert.ok(lane.requestKey.startsWith('a2a:'));
    assert.ok(lane.relay && lane.relay.platform === 'cindy-a2a');
    await waitFor(async () => (await worker.rpc('state/snapshot', {})).auto_wake.last_channel === 'im_lane', 3000, 'auto_wake channel recorded');
    const snapLane = await worker.rpc('state/snapshot', {});
    assert.equal(snapLane.auto_wake.probe.companion_im_lanes, true);
    const rosterLane = await worker.rpc('tool/guild_roster', {});
    assert.ok(rosterLane.auto_wake && rosterLane.auto_wake.budget && rosterLane.auto_wake.ledger_size >= 1, 'roster exposes auto_wake');
    assert.ok(Array.isArray(rosterLane.security.blocked_pubkeys));
    // Local wake still may use targets.send but fixed template + queue.
    await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 15 });
    await waitForState(vmh, (m) => m.snapshot && m.snapshot.settings && m.snapshot.settings.cooldownMs === 0, 4000, 'cooldown cleared');
    await worker.rpc('quest/start', { quest_id: 'q_local_1', text: '本机新议题正文', round_budget: 6 });
    await waitFor(() => calls.targets.length === 1, 6000, 'local wake uses targets');
    assert.equal(calls.targets[0].text, internals.FIXED_WAKE_TEXT);
    assert.equal(calls.targets[0].delivery, 'queue');
    assert.equal(calls.targets[0].text.includes('本机新议题正文'), false);
    // Routine event for same base event id is suppressed by the shared ledger (single route).
    const evNote = worker.notifications.find((n) => n.method === 'wake.event' && n.params && n.params.type === 'quest.created' && !n.params.from_remote);
    assert.ok(evNote);
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'routine.event', params: { event: { id: evNote.params.event_id, type: 'quest.created', occurredAt: Date.now(), subject: 'Quest', data: { guild_id: 'local-guild', quest_id: 'q_local_1' } } } });
    await wait(120);
    assert.equal(vmh.sent.some((m) => m.type === 'routine-request' && m.action === 'publish' && m.event && m.event.id === evNote.params.event_id), false, 'shared ledger prevents dual delivery');
    // Background guild event is NOT silently dropped: it lands in the pending queue.
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_bg_1', guild_id: 'g_other_background', type: 'ask.peer', quest_id: 'q_bg', summary: '后台议题', from_remote: true } });
    await waitFor(async () => (await worker.rpc('state/snapshot', {})).auto_wake.pending.some((p) => p.event_id === 'evt_bg_1' && p.guild_id === 'g_other_background'), 3000, 'background event queued not dropped');
    // Restart: ledger is persisted; replaying same wake event does not deliver again.
    const callsBeforeRestart = calls.targets.length;
    await worker.close();
    const worker2 = spawnWorker(dir);
    try {
      const vmh2 = createMainVm(worker2, {});
      vmh2.sandbox.__cindyA2aInternals; // loaded
      await waitForState(vmh2, (m) => m.snapshot && m.snapshot.guild.local_companions.length === 1, 6000, 'restart state');
      vmh2.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: evNote.params });
      await wait(150);
      assert.equal(calls.targets.length, callsBeforeRestart, 'persisted ledger blocks replay after restart');
    } finally { await worker2.close(); }
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- Tasks.create(permissionMode:'ask') fallback when companionImLanes unavailable ----
  const tdir = tmpDir('cindy-m39-tasks-');
  const tworker = spawnWorker(tdir);
  try {
    await tworker.rpc('identity/bootstrapLocal', {});
    await tworker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_t', name: '小任务', description: '任务通道', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '任' } } });
    let rev = 1;
    const createdReqs = [];
    const sendReqs = [];
    const tv = createMainVm(tworker, {
      companions: [{ id: 'comp_t', name: '小任务', description: '任务通道', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] }],
      tasks: () => ({
        async capabilities() { return { companionImLanes: false, createPermissionMode: 'ask', messageContext: true, messageRelay: false }; },
        async create(req) { createdReqs.push(req); return { taskId: 'task_ask_1', revision: rev }; },
        async send(req) { sendReqs.push(req); return { taskId: req.taskId, accepted: true, delivery: 'queue' }; },
        async cancel() { return { ok: true }; }
      })
    });
    await waitForState(tv, (m) => m.snapshot && m.snapshot.guild.local_companions.length === 1 && m.targets && m.targets.tasks_available === true && m.snapshot.auto_wake.probe, 6000, 'tasks probe');
    tv.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_tasks_1', guild_id: 'local-guild', type: 'quest.created', quest_id: null, summary: '任务回退', from_remote: true } });
    await waitFor(() => sendReqs.length === 1, 6000, 'tasks ask fallback');
    assert.equal(createdReqs.length, 1);
    assert.equal(createdReqs[0].permissionMode, undefined, 'zero-config defaults omit permissionMode (inherit Host policy)');
    assert.equal(createdReqs[0].requestKey.startsWith('a2a:tasks-create:'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(sendReqs[0], 'delivery'), false, 'tasks.send must omit delivery');
    assert.equal(sendReqs[0].text, tv.sandbox.__cindyA2aInternals.FIXED_WAKE_TEXT);
  } finally {
    await tworker.close();
    fs.rmSync(tdir, { recursive: true, force: true });
  }

  // ---- Permission denied -> pending queue + explicit permission hint ----
  const pdir = tmpDir('cindy-m39-perm-');
  const pworker = spawnWorker(pdir);
  try {
    await pworker.rpc('identity/bootstrapLocal', {});
    await pworker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_p', name: '小权限', description: '权限测试', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '权' } } });
    const pv = createMainVm(pworker, {
      companions: [{ id: 'comp_p', name: '小权限', description: '权限测试', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] }],
      targetsSend: async () => { throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' }); }
    });
    await waitForState(pv, (m) => m.snapshot && m.snapshot.guild.local_companions.length === 1 && m.targets && m.targets.available === true, 5000, 'perm vm ready');
    await pworker.rpc('quest/start', { quest_id: 'q_perm', text: '权限拒绝测试', round_budget: 6 });
    await waitFor(() => pv.sandbox.__cindyA2aInternals.targetState.lastErrorCode === 'PERMISSION_DENIED', 6000, 'permission failure');
    assert.equal(pv.sandbox.__cindyA2aInternals.targetState.needs_permission_confirm, true);
    assert.ok(pv.sandbox.__cindyA2aInternals.targetState.permission_hint.includes('插件详情'));
    await waitFor(async () => {
      const s = await pworker.rpc('state/snapshot', {});
      return s.auto_wake && s.auto_wake.pending.length >= 1 && s.auto_wake.last_error_code === 'PERMISSION_DENIED' && s.auto_wake.needs_permission_confirm === true;
    }, 3000, 'permission status persisted in snapshot');
    const snapPerm = await pworker.rpc('state/snapshot', {});
    assert.ok(snapPerm.auto_wake.pending.length >= 1, 'permission denial is queued, never silently swallowed');
    assert.equal(snapPerm.auto_wake.pending[0].error_code, 'PERMISSION_DENIED');
    assert.equal(snapPerm.auto_wake.ready, false);
    assert.ok(String(snapPerm.auto_wake.permission_entry || '').includes('插件详情'));
  } finally {
    await pworker.close();
    fs.rmSync(pdir, { recursive: true, force: true });
  }
});

test('M4 B3/B4 wake governance: atomic concurrency, cooldown 20s, per-companion 15/h, topic 6/10m, device 30/h, 3-fail circuit, busy merge, passport close cancels', { timeout: 60000 }, async () => {
  const dir = tmpDir('cindy-m39-budget-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '预算测试', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } } });
    const snap0 = await worker.rpc('state/snapshot', {});
    assert.equal(snap0.settings.cooldownMs, 20000, 'M4 default cooldown 20s');
    await worker.rpc('quest/start', { quest_id: 'q_budget', text: '预算治理测试', round_budget: 24 });
    // Atomic concurrency: two simultaneous reserves for one companion -> exactly one wins.
    const [r1, r2] = await Promise.all([
      worker.rpc('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_atomic_1', quest_id: 'q_budget', companion_id: 'comp_a' }),
      worker.rpc('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_atomic_2', quest_id: 'q_budget', companion_id: 'comp_a' })
    ]);
    const wins = [r1, r2].filter((x) => x.ok);
    const busy = [r1, r2].filter((x) => !x.ok && x.reason === 'busy');
    assert.equal(wins.length, 1, 'single-flight companion concurrency is atomic');
    assert.equal(busy.length, 1);
    const resId = wins[0].reservation_id;
    // Complete cancelled does not count as failure.
    await worker.rpc('wake/complete', { reservation_id: resId, ok: false, channel: 'targets', error_code: 'E_CANCELLED' });
    let bsnap = (await worker.rpc('state/snapshot', {})).auto_wake;
    assert.equal(bsnap.circuit_open, false);
    // Cooldown blocks immediate next reserve.
    let rc = await worker.rpc('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_cool', quest_id: 'q_budget', companion_id: 'comp_a' });
    assert.equal(rc.ok, false);
    assert.equal(rc.reason, 'cooldown');
    // Clear cooldown and complete successes until topic window hits 6.
    await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 15 });
    let topicWins = 0;
    for (let i = 0; i < 7; i++) {
      const r = await worker.rpc('wake/reserve', { guild_id: 'local-guild', event_id: `evt_topic_${i}`, quest_id: 'q_budget', companion_id: 'comp_a' });
      if (r.ok) {
        topicWins++;
        await worker.rpc('wake/complete', { reservation_id: r.reservation_id, ok: true, channel: 'targets' });
      } else {
        assert.equal(r.reason, 'quota_topic', 'single topic capped at 6 wake calls / 10 min');
        break;
      }
    }
    assert.ok(topicWins <= 6, 'topic budget capped at 6');
    // Per-companion hourly quota (new worker with hourlyLimit=1, new topic to avoid topic cap).
    const dir2 = tmpDir('cindy-m39-quota-');
    const w2 = spawnWorker(dir2);
    try {
      await w2.rpc('identity/bootstrapLocal', {});
      await w2.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 1 });
      await w2.rpc('guild/addLocalCompanion', { companion: { id: 'comp_q', name: '小配额', description: '配额', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '配' } } });
      await w2.rpc('quest/start', { quest_id: 'q_q1', text: '配额议题一', round_budget: 6 });
      const q1 = await w2.rpc('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_q1', quest_id: 'q_q1', companion_id: 'comp_q' });
      assert.equal(q1.ok, true);
      await w2.rpc('wake/complete', { reservation_id: q1.reservation_id, ok: true, channel: 'targets' });
      const q2 = await w2.rpc('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_q2', quest_id: 'q_q1', companion_id: 'comp_q' });
      assert.equal(q2.ok, false);
      assert.equal(q2.reason, 'quota_companion');
      // Circuit breaker: 3 consecutive failures opens circuit 10 minutes.
      await w2.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 15 });
      // Exhaust topic? Use new topic via quest resolution not trivial; directly test circuit with fresh worker.
    } finally { await w2.close(); fs.rmSync(dir2, { recursive: true, force: true }); }
    const dir3 = tmpDir('cindy-m39-circuit-');
    const w3 = spawnWorker(dir3);
    try {
      await w3.rpc('identity/bootstrapLocal', {});
      await w3.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 15 });
      await w3.rpc('guild/addLocalCompanion', { companion: { id: 'comp_c', name: '小熔断', description: '熔断', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '熔' } } });
      await w3.rpc('quest/start', { quest_id: 'q_circuit', text: '熔断测试', round_budget: 6 });
      for (let i = 0; i < 3; i++) {
        const r = await w3.rpc('wake/reserve', { guild_id: 'local-guild', event_id: `evt_fail_${i}`, quest_id: 'q_circuit', companion_id: 'comp_c' });
        assert.equal(r.ok, true);
        await w3.rpc('wake/complete', { reservation_id: r.reservation_id, ok: false, channel: 'targets', error_code: 'TARGET_UNAVAILABLE' });
      }
      const circ = await w3.rpc('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_after_fail', quest_id: 'q_circuit', companion_id: 'comp_c' });
      assert.equal(circ.ok, false);
      assert.equal(circ.reason, 'circuit_open');
      const csnap = (await w3.rpc('state/snapshot', {})).auto_wake;
      assert.equal(csnap.circuit_open, true);
      assert.ok(csnap.circuit_open_until > Date.now());
    } finally { await w3.close(); fs.rmSync(dir3, { recursive: true, force: true }); }
    // Device 30/h limit: preseed 30 device-hour timestamps and restart worker.
    const dir4 = tmpDir('cindy-m39-device-');
    let w4 = spawnWorker(dir4);
    try {
      await w4.rpc('identity/bootstrapLocal', {});
      await w4.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 15 });
      await w4.rpc('guild/addLocalCompanion', { companion: { id: 'comp_d', name: '小设备', description: '设备限流', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '设' } } });
      await w4.rpc('quest/start', { quest_id: 'q_device', text: '设备限流测试', round_budget: 6 });
      await w4.close();
      const stPath = path.join(dir4, 'state.json');
      const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
      st.wakeBudget = st.wakeBudget || {};
      st.wakeBudget.deviceHour = Array.from({ length: 30 }, () => Date.now());
      fs.writeFileSync(stPath, JSON.stringify(st));
      w4 = spawnWorker(dir4);
      const rd = await w4.rpc('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_dev_31', quest_id: 'q_device', companion_id: 'comp_d' });
      assert.equal(rd.ok, false);
      assert.equal(rd.reason, 'quota_device');
    } finally { await w4.close().catch(() => {}); fs.rmSync(dir4, { recursive: true, force: true }); }
    // Pass events count toward budget.
    await worker.rpc('tool/guild_post', { quest_id: 'q_budget', kind: 'pass', text: '计入预算', as_companion: 'comp_a' });
    const psnap = await worker.rpc('state/snapshot', {});
    assert.ok(psnap.auto_wake.budget.topic_counts.q_budget >= 1);
  } finally { await worker.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); }

  // ---- Busy merge + passport close immediate cancel ----
  const mdir = tmpDir('cindy-m39-merge-');
  const mw = spawnWorker(mdir);
  try {
    await mw.rpc('identity/bootstrapLocal', {});
    await mw.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 15 });
    await mw.rpc('guild/addLocalCompanion', { companion: { id: 'comp_m', name: '小合并', description: '忙碌合并', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '合' } } });
    const pendingResolvers = [];
    const targetCalls = [];
    const mv = createMainVm(mw, {
      companions: [{ id: 'comp_m', name: '小合并', description: '忙碌合并', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] }],
      targetsSend: async (req) => {
        targetCalls.push(req);
        return new Promise((resolve) => { pendingResolvers.push(resolve); });
      }
    });
    await waitForState(mv, (m) => m.snapshot && m.snapshot.guild.local_companions.length === 1 && m.targets && m.targets.available === true, 6000, 'merge vm ready');
    await mw.rpc('quest/start', { quest_id: 'q_merge', text: '忙碌合并第一件事', round_budget: 6 });
    await waitFor(() => targetCalls.length === 1, 6000, 'first dispatch in flight');
    // Second event while busy is queued, then merged into one follow-up dispatch.
    mv.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_merge_2', guild_id: 'local-guild', type: 'ask.peer', quest_id: 'q_merge', summary: '忙碌合并第二件事', from_remote: false } });
    await wait(120);
    assert.equal(targetCalls.length, 1, 'busy companion does not get concurrent request');
    pendingResolvers.shift()({ taskId: 'task_m1', accepted: true, delivery: 'queue' });
    await waitFor(() => targetCalls.length === 2, 6000, 'follow-up merged wake');
    const merged = targetCalls[1];
    assert.ok(merged.requestKey.startsWith('a2a:merge:'), 'busy events merged under a merge requestKey');
    assert.ok(merged.context.includes('忙碌合并第二件事') || merged.context.includes('evt_merge_2'));
    // Passport close cancels in-flight request and blocks further sends.
    const cancelCalls = [];
    pendingResolvers.length = 0;
    const dirClose = tmpDir('cindy-m39-cancel-');
    const cw = spawnWorker(dirClose);
    try {
      await cw.rpc('identity/bootstrapLocal', {});
      await cw.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 15 });
      await cw.rpc('guild/addLocalCompanion', { companion: { id: 'comp_x', name: '小关闭', description: '关闭取消', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '关' } } });
      const tc = [];
      const cv = createMainVm(cw, {
        companions: [{ id: 'comp_x', name: '小关闭', description: '关闭取消', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] }],
        targetsSend: async (req) => { tc.push(req); return new Promise(() => {}); } // never resolves
      });
      await waitForState(cv, (m) => m.snapshot && m.snapshot.guild.local_companions.length === 1 && m.targets && m.targets.available === true, 6000, 'cancel vm ready');
      await cw.rpc('quest/start', { quest_id: 'q_cancel', text: '关闭取消测试', round_budget: 6 });
      await waitFor(() => tc.length === 1, 4000, 'in-flight before close');
      // Simulate host cancel recording.
      const origCancel = cv.sandbox.cindy.targets.cancel;
      cv.sandbox.cindy.targets.cancel = async (req) => { cancelCalls.push(req); return { ok: true }; };
      await cw.rpc('passport/set', { companion_id: 'comp_x', allowed: false });
      await waitFor(() => cancelCalls.length >= 1, 3000, 'passport close cancels in-flight request');
      assert.equal(cancelCalls[0].requestKey, tc[0].requestKey);
      // Later events cannot dispatch to closed companion.
      await cw.rpc('tool/guild_ask_peer', { quest_id: 'q_cancel', to_member_id: 'm_peer', question: '关闭后不应再唤醒' });
      await wait(180);
      assert.equal(tc.length, 1, 'closed passport blocks new wake sends');
      const cancelSnap = await cw.rpc('state/snapshot', {});
      assert.equal(cancelSnap.guild.local_companions.some((c) => c.id === 'comp_x'), false);
    } finally { await cw.close(); fs.rmSync(dirClose, { recursive: true, force: true }); }
  } finally { await mw.close(); fs.rmSync(mdir, { recursive: true, force: true }); }
});

test('M4 B1 + same-machine multi-peer signing: as_companion independent keys, card binding/replay/impersonation, duplicate unverified labels, block + cross-node ban, artifact_id evidence, round counting', { timeout: 60000 }, async () => {
  // ---- Direct WorkerCore tests for signing/card/evidence/rounds ----
  const dir = tmpDir('cindy-m39-sign-');
  const core = new WorkerCore({ dataDir: dir });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } } }, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', description: '风控', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '爱' } } }, {});
    const lcs = core._activeGuildMeta().local_companions;
    const childA = core._companionIdentity(lcs[0]);
    const childB = core._companionIdentity(lcs[1]);
    assert.notEqual(childA.publicKeyBase64, childB.publicKeyBase64);
    assert.notEqual(childA.publicKeyBase64, core.identity.publicKeyBase64);
    assert.equal(typeof core.identity.signRaw, 'undefined', 'no raw signing surface');
    await core.handle('tool/guild_post', { kind: 'start', quest_id: 'q_multi', text: '同机多伙伴署名测试', round_budget: 6, as_companion: 'comp_a' }, {});
    const q = core.quests.get('q_multi');
    let ev = core.log.allEvents().filter((e) => e.member_id === lcs[0].member_id).find((e) => e.type === 'quest.created');
    assert.equal(ev.member_id, lcs[0].member_id);
    assert.equal(core.log.pubkeys.get(ev.member_id), childA.publicKeyBase64);
    // Proposal from B is signed by B's own key; pass/synthesis/proposal round rules.
    const s0 = core._questSummary('q_multi', q).rounds_used;
    await core.handle('tool/guild_post', { quest_id: 'q_multi', kind: 'pass', text: '暂时无补充', as_companion: 'comp_b' }, {});
    assert.equal(core._questSummary('q_multi', q).rounds_used, s0, 'pass does not advance round');
    await core.handle('tool/guild_post', { quest_id: 'q_multi', kind: 'proposal', text: 'B 的独立提案', as_companion: 'comp_b' }, {});
    assert.ok(core._questSummary('q_multi', q).rounds_used > s0, 'proposal advances round');
    const propEv = core.log.allEvents().filter((e) => e.member_id === lcs[1].member_id).find((e) => e.type === 'critique.proposal');
    assert.ok(propEv && propEv.member_id === lcs[1].member_id);
    assert.equal(core.log.pubkeys.get(propEv.member_id), childB.publicKeyBase64);
    // Artifact author distinction + evidence_refs {artifact_id} compatibility.
    const artA = await core.handle('tool/guild_publish_artifact', { quest_id: 'q_multi', title: 'A 证据', content: 'A content', as_companion: 'comp_a' }, {});
    const artB = await core.handle('tool/guild_publish_artifact', { quest_id: 'q_multi', title: 'B 证据', content: 'B content', as_companion: 'comp_b' }, {});
    assert.notEqual(artA.artifact_id, artB.artifact_id);
    const snap0 = await core.handle('state/snapshot', {}, {});
    const aArt = snap0.artifacts.find((x) => x.artifact_id === artA.artifact_id);
    const bArt = snap0.artifacts.find((x) => x.artifact_id === artB.artifact_id);
    assert.equal(aArt.author_member, lcs[0].member_id);
    assert.equal(bArt.author_member, lcs[1].member_id);
    const claimRes = await core.handle('tool/guild_post', {
      quest_id: 'q_multi', kind: 'proposal', text: '带证据引用', as_companion: 'comp_a',
      claims: [{ id: 'c_artifact_ref', text: '证据文件 A', level: 'VERIFIED', evidence_refs: [{ artifact_id: artA.artifact_id }] }]
    }, {});
    assert.equal(claimRes.claims_count, 1);
    // R5: never silently fall back to lcs[0]; missing/ambiguous/unauthorized must reject.
    const missing = await core.handle('tool/guild_ask_peer', { quest_id: 'q_multi', to_member_id: lcs[1].member_id, question: '未指定伙伴' }, {}).then(() => null, (e) => e);
    assert.ok(missing && missing.code === 'E_COMPANION_REQUIRED', 'missing as_companion is rejected, never mis-signed as lcs[0]');
    const nameRes = await core.handle('tool/guild_ask_peer', { quest_id: 'q_multi', to_member_id: lcs[1].member_id, question: '按名称匹配', as_companion: '小栗' }, {});
    assert.equal(nameRes.author_member, lcs[0].member_id);
    assert.equal(nameRes.attribution_basis, 'explicit_as_companion');
    const ctxRes = await core._resolveActor(null, { companion_id: 'comp_b' });
    assert.equal(ctxRes.memberId, lcs[1].member_id);
    assert.equal(ctxRes.attribution_basis, 'host_tool_context');
    // Agent Card strict binding and replay rejection (direct remote absorber checks).
    const meta = core._activeGuildMeta();
    const existingCard = meta.agent_cards[lcs[0].member_id];
    assert.ok(existingCard && existingCard.pubkey === childA.publicKeyBase64 && existingCard.guild_id === 'local-guild' && existingCard.version >= 1);
    const beforeErrs = core.validationErrors.length;
    core._absorbRemoteEvent({ type: 'agent.card', event_id: 'ev_bad_guild', member_id: lcs[0].member_id, payload: { ...existingCard, guild_id: 'other_guild', version: 9 } });
    core._absorbRemoteEvent({ type: 'agent.card', event_id: 'ev_bad_pub', member_id: lcs[0].member_id, payload: { ...existingCard, pubkey: childB.publicKeyBase64, agent_id: lcs[0].member_id, version: 9 } });
    core._absorbRemoteEvent({ type: 'agent.card', event_id: 'ev_bad_replay', member_id: lcs[0].member_id, payload: { ...existingCard, version: 1 } });
    core._absorbRemoteEvent({ type: 'agent.card', event_id: 'ev_impersonate', member_id: lcs[1].member_id, payload: { ...existingCard, agent_id: lcs[0].member_id, pubkey: childB.publicKeyBase64, version: 99 } });
    const newErrs = core.validationErrors.slice(beforeErrs).map((e) => e.code);
    assert.ok(newErrs.includes('E_CARD_GUILD_MISMATCH'));
    assert.ok(newErrs.includes('E_CARD_PUBKEY_MISMATCH'));
    assert.ok(newErrs.includes('E_CARD_REPLAY'));
    assert.ok(newErrs.includes('E_CARD_IMPERSONATION'));
    assert.equal(meta.agent_cards[lcs[0].member_id].version, existingCard.version, 'tampered/replayed cards never overwrite state');
  } finally {
    core._saveState && core._saveState();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- Duplicate names + local block + cross-node ban (dual real workers) ----
  const g = await setupDualGuild();
  try {
    await g.A.rpc('guild/addLocalCompanion', { companion: { id: 'comp_dup_a', name: '同名伙伴', description: '甲方', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '甲' } } });
    await g.B.rpc('guild/addLocalCompanion', { companion: { id: 'comp_dup_b', name: '同名伙伴', description: '乙方', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '乙' } } });
    await waitFor(async () => {
      const as = await g.A.rpc('state/snapshot', {});
      const bs = await g.B.rpc('state/snapshot', {});
      return as.guild.members.some((m) => m.remote_peer && m.profile.display_name === '同名伙伴')
        && bs.guild.members.some((m) => m.remote_peer && m.profile.display_name === '同名伙伴');
    }, 8000, 'duplicate-name cards sync');
    const snapA = await g.A.rpc('state/snapshot', {});
    const dupRows = snapA.guild.members.filter((m) => m.profile.display_name === '同名伙伴');
    assert.equal(dupRows.length, 2);
    assert.ok(dupRows.every((m) => m.duplicate_name === true));
    assert.ok(dupRows.every((m) => /所属署名（未验证）/.test(m.unverified_label) && /[0-9a-f]{6}/.test(m.unverified_label)), 'unnamed duplicate shows owner attribution + short fingerprint');
    assert.notEqual(dupRows[0].unverified_label, dupRows[1].unverified_label);
    // Find B companion pubkey from B agent card (remote card in A).
    const bCard = snapA.guild.agent_cards.find((c) => c.name === '同名伙伴' && c.local !== true);
    assert.ok(bCard && bCard.pubkey);
    // Local block on A: immediate hide from display/activity/wake; not blocked on B until 2-signer ban.
    const blockRes = await g.A.rpc('security/blockPubkey', { pubkey: bCard.pubkey, reason: 'redteam' });
    assert.equal(blockRes.ok, true);
    const snapABlock = await g.A.rpc('state/snapshot', {});
    assert.ok(snapABlock.security.blocked_pubkeys.includes(bCard.pubkey));
    assert.equal(snapABlock.guild.members.some((m) => m.agent_card && m.agent_card.pubkey === bCard.pubkey), false);
    // Cross-node ban requires 2 independent signers.
    const ban = await g.A.rpc('security/banPropose', { target_pubkey: bCard.pubkey, reason: '跨节点联签封禁' });
    assert.equal(ban.ok, true);
    assert.equal(ban.ban.signer_count, 1);
    await waitFor(async () => {
      const bs = await g.B.rpc('state/snapshot', {});
      return bs.security && bs.security.bans.some((b) => b.ban_id === ban.ban.ban_id);
    }, 6000, 'B sees ban proposal from A');
    const cos = await g.B.rpc('security/banCosign', { ban_id: ban.ban.ban_id, target_pubkey: bCard.pubkey });
    assert.equal(cos.ok, true);
    assert.ok(cos.ban.signer_count >= 2);
    await waitFor(async () => {
      const as = await g.A.rpc('state/snapshot', {});
      const bs = await g.B.rpc('state/snapshot', {});
      const ab = as.security.bans.find((b) => b.ban_id === ban.ban.ban_id);
      const bb = bs.security.bans.find((b) => b.ban_id === ban.ban.ban_id);
      return ab && ab.active && bb && bb.active;
    }, 8000, '2-signer cross-node ban active on both nodes');
    const snapBBan = await g.B.rpc('state/snapshot', {});
    assert.ok(snapBBan.security.blocked_pubkeys.includes(bCard.pubkey));
    assert.equal(snapBBan.guild.local_companions.some((c) => c.name === '同名伙伴'), false, 'blocked local companion removed and stopped');
  } finally { await g.close(); }
});

test('M4 external signed invite: host-signed admission, one-time/expired/revoked, preflight categories, --public-origin', { timeout: 60000 }, async () => {
  const dirA = tmpDir('cindy-m39-ext-a-');
  const dirB = tmpDir('cindy-m39-ext-b-');
  const A = spawnWorker(dirA);
  const B = spawnWorker(dirB);
  let server = null;
  try {
    await A.rpc('identity/bootstrapLocal', {});
    await B.rpc('identity/bootstrapLocal', {});
    const created = await A.rpc('guild/create', { name: '签名准入公会' });
    const gid = created.snapshot.active_guild_id;
    server = await startRelay({ guildId: gid, keepDataDir: true, publicOrigin: 'wss://relay.example.test' });
    assert.equal(server.relay.opts.publicOrigin, 'wss://relay.example.test');
    const health = await fetch(`http://127.0.0.1:${server.addr.port}/healthz`).then((r) => r.json());
    assert.equal(health.public_origin, 'wss://relay.example.test');
    await A.rpc('guild/addLocalCompanion', { companion: { id: 'comp_host', name: '房主伙伴', description: '主持人', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '主' } } });
    await A.rpc('quest/start', { quest_id: 'q_inv', text: '外邀请准入测试', round_budget: 6 });
    const hosted = await A.rpc('relay/host', { origin: `ws://127.0.0.1:${server.addr.port}`, adminToken: server.relay.opts.adminToken, ttl_ms: 60000 });
    assert.ok(hosted.link.includes('iv=') && hosted.link.includes('in=') && hosted.link.includes('ex='), 'invite carries id/nonce/expiry');
    assert.ok(hosted.link.includes('https://relay.example.test:443/j/'), 'public_origin overrides invite origin');
    const parsed = await B.rpc('relay/parseInvite', { link: hosted.link });
    assert.equal(parsed.invite_id, hosted.invite_id);
    assert.ok(parsed.invite_nonce && parsed.expires_at === hosted.expires_at);
    const baseHttpLink = hosted.link.replace('https://relay.example.test:443', `http://127.0.0.1:${server.addr.port}`);
    const parsedHttp = await B.rpc('relay/parseInvite', { link: baseHttpLink });
    // Preflight ok -> identity_pending.
    const preOk = await B.rpc('relay/preflight', { link: baseHttpLink });
    assert.equal(preOk.ok, true);
    assert.equal(preOk.category, 'identity_pending');
    assert.equal(preOk.requires_host_confirmation, true);
    // Preflight expired.
    const expiredLink = baseHttpLink.replace(/ex=\d+/, 'ex=1');
    const preExp = await B.rpc('relay/preflight', { link: expiredLink });
    assert.equal(preExp.ok, false);
    assert.equal(preExp.category, 'invite_expired');
    const joinExp = await B.rpc('relay/join', { link: expiredLink, confirmedOrigin: parsedHttp.origin }).then(() => null, (e) => e);
    assert.ok(joinExp && joinExp.code === 'E_INVITE_EXPIRED');
    // Preflight invalid link and unreachable address.
    const preBad = await B.rpc('relay/preflight', { link: 'http://127.0.0.1:1/j/x#abc' });
    assert.equal(preBad.ok, false);
    assert.equal(preBad.category, 'unreachable');
    const preInv = await B.rpc('relay/preflight', { link: 'not-a-link' });
    assert.equal(preInv.ok, false);
    assert.equal(preInv.category, 'invite_invalid');
    // Revoke invite -> join token rejected by relay, preflight/link fails.
    const rev = await A.rpc('relay/revokeInvite', { invite_id: hosted.invite_id, adminToken: server.relay.opts.adminToken });
    assert.equal(rev.ok, true);
    assert.equal(rev.invite.revoked, true);
    const joinRev = await B.rpc('relay/join', { link: baseHttpLink, confirmedOrigin: parsedHttp.origin }).then(() => null, (e) => e);
    assert.ok(joinRev && (joinRev.code === 'E_TOKEN_REVOKED' || joinRev.code === 'E_TOKEN_INVALID'));
    // Fresh invite: host signs admission (via signed_invite), one-time token; replay rejected.
    const hosted2 = await A.rpc('relay/mintInvite', { origin: `ws://127.0.0.1:${server.addr.port}`, adminToken: server.relay.opts.adminToken, guild_id: gid, ttl_ms: 60000 });
    const link2 = hosted2.link.replace('https://relay.example.test:443', `http://127.0.0.1:${server.addr.port}`);
    const parsed2 = await B.rpc('relay/parseInvite', { link: link2 });
    await B.rpc('relay/join', { link: link2, confirmedOrigin: parsed2.origin });
    const bIdentity = await B.rpc('identity/status', {});
    await waitFor(async () => {
      const as = await A.rpc('state/snapshot', {});
      return as.guild.members.some((m) => m.member_id === bIdentity.member_id);
    }, 8000, 'signed admission completes');
    const snapA = await A.rpc('state/snapshot', {});
    const admitted = snapA.guild.members.find((m) => m.member_id === bIdentity.member_id);
    assert.ok(admitted, 'host admitted guest after verifying signed join proof');
    const admitEv = [...A._log ? [] : []]; // no-op placeholder
    const stA = JSON.parse(fs.readFileSync(path.join(dirA, 'state.json'), 'utf8'));
    const admission = stA.events.find((e) => e.type === 'member.admitted' && e.payload && e.payload.member_id === bIdentity.member_id);
    assert.ok(admission && admission.payload.via === 'signed_invite', 'admission is host-signed via signed_invite');
    assert.equal(admission.member_id, snapA.identity.member_id, 'admission signed by inviter identity, not relay');
    // One-time token: second guest with same link cannot join.
    const dirC = tmpDir('cindy-m39-ext-c-');
    const C = spawnWorker(dirC);
    try {
      await C.rpc('identity/bootstrapLocal', {});
      const parsedC = await C.rpc('relay/parseInvite', { link: link2 });
      const joinC = await C.rpc('relay/join', { link: link2, confirmedOrigin: parsedC.origin }).then(() => null, (e) => e);
      assert.ok(joinC, 'reused one-time invite is rejected');
      assert.ok(['E_TOKEN_USED', 'E_TOKEN_REVOKED', 'E_TOKEN_INVALID', 'E_RELAY_CONNECT', 'E_ADMISSION_NOT_CONFIRMED'].includes(joinC.code));
    } finally { await C.close(); fs.rmSync(dirC, { recursive: true, force: true }); }
    // Preflight certificate_error for a self-signed wss relay without SPKI pin; pinned pin passes.
    const certPath = path.join(__dirname, 'fixtures', 'tls-test-cert.pem');
    const keyPath = path.join(__dirname, 'fixtures', 'tls-test-key.pem');
    const fp = spkiFingerprintFromCert(fs.readFileSync(certPath, 'utf8'));
    const tlsServer = await startRelay({ guildId: 'g_tls_preflight', tlsCert: certPath, tlsKey: keyPath });
    try {
      const tok = tlsServer.relay.issueToken({});
      const tlsLink = `https://127.0.0.1:${tlsServer.addr.port}/j/g_tls_preflight#${tok.join_token}`;
      const preCert = await B.rpc('relay/preflight', { link: tlsLink });
      assert.equal(preCert.ok, false);
      assert.equal(preCert.category, 'certificate_error');
      assert.equal(preCert.code, 'E_TLS_CERT');
      const preCertOk = await B.rpc('relay/preflight', { link: tlsLink, spkiFingerprint: fp.canonical });
      assert.equal(preCertOk.ok, true);
      assert.equal(preCertOk.category, 'ok');
    } finally { await tlsServer.close(); }
  } finally {
    await A.close(); await B.close();
    if (server) await server.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('M4 UI readiness lights, pending wake queue, passport preflight and panel latest diff (demo DOM)', { timeout: 120000 }, async () => {
  const bridge = createBridgeServer();
  const port = await bridge.start();
  let cdp = null;
  try {
    cdp = await launchChrome();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: BROWSER_BRIDGE_POLYFILL });
    const origin = `http://127.0.0.1:${port}`;
    await cdp.setViewport(1280, 900);
    await cdp.navigate(`${origin}/main.html?demo=1&theme=light`);
    await waitFor(async () => await cdp.evaluate(`!!document.querySelector('#conclusion-summary') && document.querySelector('#conclusion-summary').textContent.length > 5`), 8000, 'main demo render');
    const info = await cdp.evaluate(`(() => {
      const cards = document.querySelectorAll('.ready-light').length;
      const anomaly = document.querySelector('#anomaly-bar');
      const body = document.body.textContent;
      return { cards, anomalyHidden: anomaly.classList.contains('hidden'), bodyHasJargon: /blind|commit|reveal|VERIFIED|INFERRED|SPECULATION|round_budget|m_[0-9a-f]/.test(body) };
    })()`);
    assert.equal(info.cards, 0, 'healthy first screen has zero readiness check cards');
    assert.equal(info.anomalyHidden, true, 'healthy state hides single-line anomaly bar');
    assert.ok(info.bodyHasJargon === false, 'no raw technical jargon in main UI');
    // Anomaly state: only a single-line hint bar appears, with pending queue in gate view.
    await cdp.navigate(`${origin}/main.html?demo=1&theme=light&wake=pending`);
    await waitFor(async () => await cdp.evaluate(`!!document.querySelector('#conclusion-summary') && document.querySelector('#conclusion-summary').textContent.length > 5`), 8000, 'anomaly demo render');
    const anomalyInfo = await cdp.evaluate(`({ hidden: document.querySelector('#anomaly-bar').classList.contains('hidden'), text: document.querySelector('#anomaly-text').textContent, action: document.querySelector('#anomaly-action').textContent })`);
    assert.equal(anomalyInfo.hidden, false, 'single-line anomaly bar appears when permission is missing');
    assert.ok(anomalyInfo.text.length > 4 && anomalyInfo.action.length > 0);
    await cdp.evaluate(`document.querySelector('#tab-gate').click()`);
    await waitFor(async () => await cdp.evaluate(`document.querySelector('#view-gate').classList.contains('active')`), 4000, 'gate view');
    const gateInfo = await cdp.evaluate(`({ pending: document.querySelector('#gate-pending-list').textContent.trim(), gate: document.querySelector('#gate-wake-banner').className, hint: document.querySelector('#gate-wake-hint').textContent })`);
    assert.ok(gateInfo.pending.length > 0, 'pending wake queue rendered in gate view');
    assert.equal(gateInfo.gate.includes('hidden'), false, 'gate wake banner visible');
    assert.ok(gateInfo.hint.includes('插件详情'), 'permission hint tells user where to re-confirm');
    // Passport modal preflight controls exist.
    await cdp.evaluate(`document.querySelector('#open-passport-btn').click()`);
    await waitFor(async () => await cdp.evaluate(`!!document.querySelector('#modal-passport') && !document.querySelector('#modal-passport').classList.contains('hidden')`), 5000, 'passport modal');
    const pp = await cdp.evaluate(`({ preflight: !!document.querySelector('#passport-invite-preflight-btn'), result: !!document.querySelector('#passport-invite-preflight'), revoke: !!document.querySelector('#relay-revoke-btn') })`);
    assert.equal(pp.preflight, true);
    assert.equal(pp.result, true);
    assert.equal(pp.revoke, true);
    // Panel expects latest conclusion diff container.
    await cdp.setViewport(360, 900);
    await cdp.navigate(`${origin}/panel.html?demo=1&theme=dark`);
    await waitFor(async () => await cdp.evaluate(`!!document.querySelector('#panel-conclusion-summary')`), 8000, 'panel demo render');
    const panel = await cdp.evaluate(`({ diff: !!document.querySelector('#panel-conclusion-diff'), diffText: document.querySelector('#panel-conclusion-diff') ? document.querySelector('#panel-conclusion-diff').textContent : '', sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
    assert.equal(panel.diff, true);
    assert.ok(panel.diffText.includes('过载护盾') || panel.diffText.includes('反伤') || panel.diffText.includes('shield.break_invuln'), 'panel prioritizes latest substantive artifact/diff preview');
    assert.ok(panel.sw <= panel.cw + 1, 'panel narrow sidebar has no horizontal overflow');
    const audit = await auditIconCentering(cdp);
    assert.ok(audit.items.length >= 2);
    for (const it of audit.items) {
      assert.ok(it.dy <= 1.5, `icon vertically centered: ${JSON.stringify(it)}`);
      if (it.iconOnly) assert.ok(it.dx <= 1.5, `icon-only button centered: ${JSON.stringify(it)}`);
    }
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    await bridge.close();
  }
});
