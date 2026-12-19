'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { tmpDir } = require('./helpers');
const { WorkerCore } = require('../plugin/node/worker.cjs');
const { spawnWorker, wait, waitFor } = require('./worker-harness');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');
const BIG_AVATAR = 'data:image/png;base64,' + Buffer.alloc(6000, 65).toString('base64');

function createMainVm(worker, opts = {}) {
  const { companions, targetsList, targetsSend, tasks, snapshot } = opts;
  const sent = [];
  const calls = { targets: [], ensureLane: [], tasksCreate: [], tasksSend: [], diag: [] };
  let hostHandler = null;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; }
    postMessage(data) { setTimeout(() => { try { if (this.onmessage) this.onmessage({ data }); } catch { /* ignore */ } }, 0); }
  }
  const sandbox = {
    console,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 20)),
    clearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer,
    BroadcastChannel: MockBC,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    cindy: {
      onHostMessage(fn) { hostHandler = fn; },
      async send(msg) { sent.push(msg); return { ok: true, accepted: 1, duplicate: false }; },
      companions: {
        async list() { return { observedAt: Date.now(), companions: typeof companions === 'function' ? companions() : (companions || []) }; },
        async avatar({ companionId }) { return { src: null, fallback: String(companionId || '伴').slice(0, 1) }; },
        async watch() { return { subscriptionId: 'sub_p0' }; }
      },
      ...(targetsList || targetsSend ? {
        targets: {
          ...(targetsList ? { async list(req) { return targetsList(req); } } : {}),
          ...(targetsSend ? { async send(req) { calls.targets.push(req); return targetsSend(req); } } : {})
        }
      } : {}),
      ...(tasks ? { tasks: tasks(calls) } : {}),
      node: {
        async request(req) {
          if (req.method === 'diag/log') calls.diag.push(req.params);
          if (!worker) {
            if (req.method === 'state/snapshot') return { ok: true, result: snapshot };
            if (req.method === 'identity/bootstrapHost') return { ok: true, result: { identity_loaded: true, identity: snapshot && snapshot.identity } };
            return { ok: true, result: { ok: true, identity_loaded: true, restored: false, items: [], pending: 0 } };
          }
          try { return { ok: true, result: await worker.rpc(req.method, req.params || {}) }; }
          catch (e) { return { ok: false, errorCode: e.code || 'E_WORKER', message: e.message }; }
        }
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
  worker && worker.onNotification((msg) => { if (hostHandler) hostHandler({ type: 'event', name: 'node-notification', method: msg.method, params: msg.params }); });
  return { sandbox, sent, calls, getHostHandler: () => hostHandler, internals: () => sandbox.__cindyA2aInternals };
}

function hostStrictTasks(calls, caps, opts = {}) {
  const fail = (msg) => { const e = new Error(`Invalid task request: ${msg}`); e.code = 'INVALID_REQUEST'; throw e; };
  const reqKey = (v) => typeof v === 'string' && v.trim() && v.length <= 128;
  const contextOk = (text, context) => {
    if (context !== undefined && (typeof context !== 'string' || context.length > 32768)) return false;
    return (text.length + (context ? context.length : 0)) <= 64000;
  };
  return {
    async capabilities() { return caps; },
    ...(caps.companionImLanes ? {
      async ensureLane(req) {
        calls.ensureLane.push(req);
        if (opts.ensureLaneError) throw Object.assign(new Error(opts.ensureLaneError), { code: opts.ensureLaneError });
        return { sessionId: opts.sessionId || 'sess_lane_1', revision: 2 };
      }
    } : {}),
    ...(opts.forceCreateFail ? { async create() { throw Object.assign(new Error('E_TASKS_FAILED: create denied'), { code: 'E_TASKS_FAILED' }); } } : {
      async create(req) {
        calls.tasksCreate.push(req);
        const allowed = ['requestKey', 'title', 'autoTitle', 'route', 'permissionMode', 'isolatedWorkspace', 'callId', 'hidden', 'imProject', 'imOverride'];
        for (const k of Object.keys(req)) if (!allowed.includes(k)) fail('create unknown key ' + k);
        if (!reqKey(req.requestKey)) fail('create requestKey');
        if (typeof req.title !== 'string' || !req.title.trim() || req.title.length > 100) fail('create title');
        if (req.permissionMode !== undefined && !['ask', 'auto', 'bypassPermissions'].includes(req.permissionMode)) fail('create permissionMode');
        return { taskId: opts.taskId || 'task_p0_1', revision: 1 };
      }
    }),
    ...(opts.forceSendFail ? { async send() { throw Object.assign(new Error(opts.forceSendFail), { code: opts.forceSendFail }); } } : {
      async send(req) {
        calls.tasksSend.push(req);
        const allowed = ['taskId', 'requestKey', 'expectedRevision', 'text', 'context', 'attachments', 'contextAttachments', 'invocationId', 'relay', 'followUps'];
        for (const k of Object.keys(req)) if (!allowed.includes(k)) fail('send unknown key ' + k);
        if (!reqKey(req.requestKey)) fail('send requestKey');
        if (typeof req.taskId !== 'string' || !req.taskId) fail('send taskId');
        if (!Number.isInteger(req.expectedRevision) || req.expectedRevision < 0) fail('send expectedRevision');
        if (typeof req.text !== 'string' || !req.text.trim() || req.text.length > 32768) fail('send text');
        if (!contextOk(req.text, req.context)) fail('send context');
        if (req.relay !== undefined) {
          const r = req.relay;
          if (!r || typeof r !== 'object' || Object.keys(r).some((k) => !['platform', 'chatType', 'chatName', 'sender'].includes(k))) fail('relay keys');
          if (typeof r.platform !== 'string' || !r.platform.trim() || r.platform.length > 32) fail('relay platform');
          if (r.chatType !== 'group' && r.chatType !== 'direct') fail('relay chatType');
          if (r.chatName !== undefined && (typeof r.chatName !== 'string' || r.chatName.length > 100)) fail('relay chatName');
          const s = r.sender;
          if (!s || typeof s !== 'object' || Object.keys(s).some((k) => !['id', 'name', 'isOwner'].includes(k))) fail('relay sender keys');
          if (typeof s.id !== 'string' || !s.id.trim() || s.id.length > 128) fail('relay sender.id');
          if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 64) fail('relay sender.name');
          if (typeof s.isOwner !== 'boolean') fail('relay sender.isOwner');
        }
        return { taskId: req.taskId, accepted: true, delivery: 'queue' };
      }
    }),
    async cancel() { return { ok: true }; }
  };
}

async function setupWorkerWithCompanions(dir) {
  const worker = spawnWorker(dir);
  await worker.rpc('identity/bootstrapLocal', {});
  await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 30, wakeDebounceMs: 20, wakeDebounceMaxMs: 120 });
  await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } });
  await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', description: '风险', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } } });
  return worker;
}

test('P0-1 tasks.send exact host contract: remote wake succeeds (no Invalid task request), diagnostics preserved, B2 respected', { timeout: 60000 }, async () => {
  // (a) legacy/tasks fallback with strict host validator and very long ids (requestKey >128 raw)
  const dir = tmpDir('p0-1-tasks-');
  const worker = await setupWorkerWithCompanions(dir);
  try {
    const calls = { targets: [], ensureLane: [], tasksCreate: [], tasksSend: [], diag: [] };
    const caps = { companionImLanes: false, createPermissionMode: false, messageContext: true, messageRelay: false };
    const vmh = createMainVm(worker, {
      targetsSend: async () => { throw new Error('remote must not use targets.send(bot)'); },
      tasks: (c) => hostStrictTasks(c, caps)
    });
    // Use the shared calls object for assertions.
    const origTargets = vmh.sandbox.cindy.targets.send;
    vmh.sandbox.cindy.targets.send = async (req) => { calls.targets.push(req); return origTargets(req); };
    await waitFor(() => vmh.internals().targetState.tasks_capabilities_ok === true && vmh.internals().companionState().observedAt, 5000, 'probe');
    const longEventId = 'evt_' + 'x'.repeat(160);
    const ctx = vmh.internals();
    ctx.wakeState.debounceMs = 20;
    const snap = await worker.rpc('state/snapshot', {});
    const memberA = snap.guild.local_companions.find((c) => c.id === 'comp_a').member_id;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: longEventId, guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: '远端新进展', next_member: memberA, from_remote: true } });
    await waitFor(() => vmh.calls.tasksSend.length === 1, 5000, 'tasks send');
    const created = vmh.calls.tasksCreate[0];
    const sentReq = vmh.calls.tasksSend[0];
    assert.equal(created.permissionMode, undefined, 'permissionMode omitted when capability not advertised');
    assert.equal(Object.prototype.hasOwnProperty.call(sentReq, 'delivery'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sentReq, 'lane'), false);
    assert.ok(sentReq.requestKey.length <= 128);
    assert.ok(created.requestKey.length <= 128);
    assert.equal(vmh.calls.targets.length, 0, 'B2 remote event never targets bot main conversation');
    await waitFor(async () => {
      const s = await worker.rpc('state/snapshot', {});
      const d = await worker.rpc('diag/export', {});
      return s.auto_wake.last_channel === 'tasks' && s.auto_wake.pending_count === 0 && d.diagnostics.stats.wake_sent >= 1;
    }, 5000, 'wake_sent>=1 pending_count===0');

    // (b) lane channel: strict send validator (no lane/delivery), relay sender.id capped to 128
    const lCalls = { targets: [], ensureLane: [], tasksCreate: [], tasksSend: [], diag: [] };
    const lCaps = { companionImLanes: true, createPermissionMode: true, messageContext: true, messageRelay: true };
    const lvm = createMainVm(worker, {
      targetsSend: async (req) => { lCalls.targets.push(req); return { accepted: true, delivery: 'queue' }; },
      tasks: (c) => hostStrictTasks(c, lCaps, { sessionId: 'sess_lane_ok' })
    });
    lvm.sandbox.cindy.node.request = (function (orig) {
      return async (req) => {
        if (req.method === 'ui/syncCompanions') req.params = { ...(req.params || {}), companions: [] };
        return orig(req);
      };
    })(lvm.sandbox.cindy.node.request);
    await waitFor(() => lvm.internals().targetState.companion_im_lanes === true, 5000, 'lane probe');
    lvm.internals().wakeState.debounceMs = 20;
    lvm.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_lane_ok', guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: 'lane remote', next_member: memberA, from_remote: true } });
    await waitFor(() => lvm.calls.tasksSend.length === 1, 5000, 'lane send');
    const lanePayload = lvm.calls.tasksSend[0];
    assert.equal(Object.prototype.hasOwnProperty.call(lanePayload, 'lane'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(lanePayload, 'delivery'), false);
    assert.equal(lanePayload.relay.sender.id.length <= 128, true);
    const mainSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8');
    assert.ok(mainSrc.includes("first.lane.routeKey || cid"), 'lane relay sender fallback must use cid, never undefined companionId');
    assert.equal(/first\.lane\.routeKey \|\| companionId/.test(mainSrc), false);
    assert.equal(lvm.calls.targets.length, 0, 'B2 lane remote never targets.send');

    // (c) diagnostics preserved independently when lane and tasks both fail
    const fCalls = { targets: [], ensureLane: [], tasksCreate: [], tasksSend: [], diag: [] };
    const fvm = createMainVm(worker, {
      targetsSend: async (req) => { fCalls.targets.push(req); return { accepted: true, delivery: 'queue' }; },
      tasks: (c) => hostStrictTasks(c, lCaps, { ensureLaneError: 'E_LANE_PROBE_FAIL', forceCreateFail: true })
    });
    await waitFor(() => fvm.internals().targetState.companion_im_lanes === true, 5000, 'fail probe');
    fvm.internals().wakeState.debounceMs = 20;
    fvm.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_both_fail', guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: 'both fail', next_member: memberA, from_remote: true } });
    await waitFor(async () => {
      const s = await worker.rpc('state/snapshot', {});
      return s.auto_wake.pending.some((p) => p.event_id === 'evt_both_fail');
    }, 5000, 'pending both fail');
    const snapFail = await worker.rpc('state/snapshot', {});
    const item = snapFail.auto_wake.pending.find((p) => p.event_id === 'evt_both_fail');
    assert.equal(fCalls.targets.length, 0, 'B2 still respected on failure');
    const chans = (item.channel_errors || []).map((x) => x.channel);
    assert.ok(chans.includes('im_lane'), 'lane failure diagnostic preserved');
    assert.ok(chans.includes('tasks'), 'tasks failure diagnostic preserved');
    assert.ok((item.channel_errors || []).some((x) => x.code === 'E_LANE_PROBE_FAIL'), 'lane error code not overwritten');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-2 debounce coalescing, single-baton routing, terminal silence, cooldown retention and steer', { timeout: 60000 }, async () => {
  const dir = tmpDir('p0-2-sched-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 30, wakeDebounceMs: 60, wakeDebounceMaxMs: 200 });
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } });
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', description: '风险', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } } });
    const calls = { targets: [] };
    const resolvers = [];
    let firstPending = true;
    const vmh = createMainVm(worker, {
      targetsList: async () => ({ targets: [{ id: 'comp_a' }, { id: 'comp_b' }] }),
      targetsSend: async (req) => {
        calls.targets.push(req);
        if (req.delivery === 'steer') return { taskId: 't1', accepted: true, delivery: 'steer' };
        if (firstPending && req.target.kind === 'bot') {
          firstPending = false;
          return new Promise((resolve) => resolvers.push(() => resolve({ taskId: 't1', accepted: true, delivery: 'queue' })));
        }
        return { taskId: 't' + calls.targets.length, accepted: true, delivery: 'queue' };
      }
    });
    await waitFor(() => vmh.internals().targetState.targets_send === true && vmh.internals().companionState().observedAt, 5000, 'ready');
    const snap = await worker.rpc('state/snapshot', {});
    const lcs = snap.guild.local_companions;
    const mA = lcs.find((c) => c.id === 'comp_a').member_id;
    const mB = lcs.find((c) => c.id === 'comp_b').member_id;
    await worker.rpc('quest/start', { quest_id: 'q_p0', text: 'P0 调度测试', round_budget: 6 });
    await waitFor(() => calls.targets.length === 1, 5000, 'first target wake');
    assert.equal(calls.targets[0].target.kind, 'bot');
    assert.equal(calls.targets[0].delivery, 'queue');
    assert.equal(calls.targets[0].target.id, 'comp_a');
    // Ordinary supplements during in-flight must not start new rounds; they merge in pending box.
    const beforeOrdinary = calls.targets.length;
    for (let i = 0; i < 2; i++) {
      vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_ord_' + i, guild_id: 'local-guild', type: 'critique.proposal', quest_id: 'q_p0', summary: '普通补充' + i, next_member: mA, from_remote: false } });
    }
    await wait(120);
    assert.equal(calls.targets.length, beforeOrdinary, 'ordinary supplements do not start a new round while working');
    // High-priority counterexample during in-flight uses delivery:steer to the same target and records actual delivery.
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_high_1', guild_id: 'local-guild', type: 'critique.proposal', quest_id: 'q_p0', summary: '关键反例', next_member: mA, from_remote: false, counterexample: '反例命中' } });
    await waitFor(() => calls.targets.some((c) => c.delivery === 'steer'), 4000, 'steer injection');
    const steerCall = calls.targets.find((c) => c.delivery === 'steer');
    assert.equal(steerCall.target.kind, 'bot');
    assert.equal(steerCall.target.id, 'comp_a');
    await waitFor(async () => (await worker.rpc('state/snapshot', {})).auto_wake.last_delivery === 'steer', 3000, 'actual delivery recorded');
    // Release the in-flight call: ordinary pending box flushes as ONE merged follow-up.
    while (resolvers.length) resolvers.shift()();
    await waitFor(() => calls.targets.length >= 3, 6000, 'merged follow-up wake');
    const follow = calls.targets.filter((c) => c.target.id === 'comp_a').slice(-1)[0];
    assert.ok(follow.context.includes('普通补充0') && follow.context.includes('普通补充1'), 'ordinary supplements merged into one follow-up digest');
    // Finish any in-flight + wait for quiescence.
    await wait(150);
    while (resolvers.length) resolvers.shift()();
    // Single-baton ask_peer only wakes specified target; terminal events stay silent.
    await worker.rpc('settings/save', { cooldownMs: 0 });
    await wait(100);
    const beforeAsk = calls.targets.length;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_ask_b', guild_id: 'local-guild', type: 'ask.peer', quest_id: 'q_p0', summary: '问小爱', to_member_id: mB, from_remote: false } });
    await waitFor(() => calls.targets.length > beforeAsk, 5000, 'ask target wake');
    const askCall = calls.targets[calls.targets.length - 1];
    assert.equal(askCall.target.id, 'comp_b', 'ask.peer wakes only its specified target');
    await wait(150);
    while (resolvers.length) resolvers.shift()();
    const beforeTerminal = calls.targets.length;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_term_pass', guild_id: 'local-guild', type: 'pass', quest_id: 'q_p0', summary: 'pass', next_member: mA, from_remote: false } });
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_term_syn', guild_id: 'local-guild', type: 'synthesis', quest_id: 'q_p0', summary: 'converge', next_member: mA, converge: true, from_remote: false } });
    await wait(300);
    assert.equal(calls.targets.length, beforeTerminal, 'pass/converge synthesis terminal events never trigger reverse wake');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Cooldown retention: new signal during cooldown is coalesced/retried, never silently skipped.
  const cdir = tmpDir('p0-2-cool-');
  const cWorker = await setupWorkerWithCompanions(cdir);
  try {
    await cWorker.rpc('settings/save', { cooldownMs: 900, hourlyLimit: 30, wakeDebounceMs: 15, wakeDebounceMaxMs: 60 });
    const cCalls = [];
    const cvm = createMainVm(cWorker, {
      targetsList: async () => ({ targets: [{ id: 'comp_a' }, { id: 'comp_b' }] }),
      targetsSend: async (req) => { cCalls.push(req); return { taskId: 't' + cCalls.length, accepted: true, delivery: 'queue' }; }
    });
    await waitFor(() => cvm.internals().targetState.targets_send === true, 5000, 'cool ready');
    const csnap = await cWorker.rpc('state/snapshot', {});
    const cmA = csnap.guild.local_companions.find((c) => c.id === 'comp_a').member_id;
    cvm.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_cool_1', guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: '第一条', next_member: cmA, from_remote: false } });
    await waitFor(() => cCalls.length === 1, 4000, 'first cool wake');
    cvm.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_cool_2', guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: '冷却期新信号', next_member: cmA, from_remote: false } });
    await wait(150);
    assert.equal(cCalls.length, 1, 'still in cooldown');
    await waitFor(() => cCalls.length >= 2, 4000, 'cooldown deferred wake delivered');
    assert.ok(cCalls[1].context.includes('冷却期新信号'), 'cooldown-period signal retained and merged');
    assert.equal(cvm.internals().wakeState.totalSkipped, 0, 'cooldown signal must not be silently skipped');
  } finally {
    await cWorker.close().catch(() => {});
    fs.rmSync(cdir, { recursive: true, force: true });
  }
});

test('P0-2 optimistic lock base_seq/expected_round + E_STALE_CONTEXT incremental diff + resolved/pass terminal silence', { timeout: 30000 }, async () => {
  const dir = tmpDir('p0-2-lock-');
  const core = new WorkerCore({ dataDir: dir });
  const notifications = [];
  core.emitNotification = (method, params) => { notifications.push({ method, params }); };
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } } }, {});
    await core.handle('quest/start', { quest_id: 'q_lock', text: '乐观锁测试', round_budget: 6 }, {});
    const snap0 = await core.handle('state/snapshot', {}, {});
    const q0 = snap0.quests.find((q) => q.quest_id === 'q_lock');
    const okPost = await core.handle('tool/guild_post', { quest_id: 'q_lock', kind: 'proposal', text: '第一版观点', base_seq: q0.head_seq, expected_round: q0.round, as_companion: 'comp_a' }, {});
    assert.equal(okPost.ok, true);
    // stale base_seq -> E_STALE_CONTEXT + only incremental new event summary
    const stale = await core.handle('tool/guild_post', { quest_id: 'q_lock', kind: 'proposal', text: '基于旧上下文', base_seq: q0.head_seq, expected_round: q0.round, as_companion: 'comp_b' }, {});
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'E_STALE_CONTEXT');
    assert.equal(stale.error_code, 'E_STALE_CONTEXT');
    assert.equal(stale.delta_events.length, 1, 'only incremental new events are returned');
    assert.equal(stale.delta_events[0].summary, '第一版观点');
    assert.ok(stale.current.quest_head_seq > q0.head_seq);
    // expected_round stale
    const staleRound = await core.handle('tool/guild_post', { quest_id: 'q_lock', kind: 'proposal', text: '错误回合', base_seq: okPost.quest.head_seq, expected_round: 99, as_companion: 'comp_b' }, {});
    assert.equal(staleRound.code, 'E_STALE_CONTEXT');
    assert.equal(staleRound.reason, 'expected_round_stale');
    // Wake digest carries quest_head_seq/round
    const wakeNotes = notifications.filter((n) => n.method === 'wake.event').map((n) => n.params);
    assert.ok(wakeNotes.length >= 1);
    assert.ok(wakeNotes.some((n) => typeof n.quest_head_seq === 'number' && typeof n.expected_round === 'number'));
    // Terminal signal passthrough: pass emits no wake.event; converge=true emits terminal:true so main can stop active tasks,
    // while idle main silently ignores it (tested in the dedicated main test below).
    notifications.length = 0;
    const passRes = await core.handle('tool/guild_post', { quest_id: 'q_lock', kind: 'pass', text: '无新增', as_companion: 'comp_b' }, {});
    assert.equal(passRes.ok, true);
    assert.equal(notifications.filter((n) => n.method === 'wake.event').length, 0, 'pass stays silent');
    const convRes = await core.handle('tool/guild_post', { quest_id: 'q_lock', kind: 'synthesis', text: '收敛完成', converge: true, as_companion: 'comp_a' }, {});
    assert.equal(convRes.ok, true);
    assert.equal(convRes.quest.phase, 'resolved');
    const termNotes = notifications.filter((n) => n.method === 'wake.event').map((n) => n.params);
    assert.ok(termNotes.some((n) => n.terminal === true && n.converge === true), 'converge terminal signal is forwarded');
    const snapResolved = await core.handle('state/snapshot', {}, {});
    const qr = snapResolved.quests.find((q) => q.quest_id === 'q_lock');
    const late = await core.handle('tool/guild_post', { quest_id: 'q_lock', kind: 'pass', text: '迟到写入', base_seq: 1, expected_round: 1, as_companion: 'comp_b' }, {});
    assert.equal(late.code, 'E_STALE_CONTEXT');
    assert.equal(late.reason, 'quest_resolved');
    assert.ok(late.delta_events.length >= 1);
    assert.equal((await core.handle('state/snapshot', {}, {})).quests.find((q) => q.quest_id === 'q_lock').head_seq, qr.head_seq);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-3 tool returns stripped of avatar base64 and <=5KB; member duplication removed; idle trace does not flood', { timeout: 60000 }, async () => {
  const dir = tmpDir('p0-3-');
  const core = new WorkerCore({ dataDir: dir });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    for (const [id, name] of [['comp_a', '小栗'], ['comp_b', '小爱']]) {
      await core.handle('guild/addLocalCompanion', { companion: { id, name, description: '描述'.repeat(12), source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: BIG_AVATAR, fallback: name[0] } } }, {});
    }
    await core.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_a', name: '小栗', description: '描述'.repeat(12), status: 'idle', home: { isSelf: true, online: true }, avatar: { src: BIG_AVATAR, fallback: '栗' } },
      { id: 'comp_b', name: '小爱', description: '描述'.repeat(12), status: 'idle', home: { isSelf: true, online: true }, avatar: { src: BIG_AVATAR, fallback: '爱' } }
    ] }, {});
    const roster = await core.handle('tool/guild_roster', {}, {});
    const rosterStr = JSON.stringify(roster);
    assert.ok(Buffer.byteLength(rosterStr, 'utf8') <= 5120, `roster too large: ${Buffer.byteLength(rosterStr, 'utf8')}`);
    assert.equal(rosterStr.includes('data:image'), false, 'tool return must strip avatar.src base64');
    assert.ok(roster.members[0].avatar.fallback && roster.members[0].avatar_glyph);
    assert.equal(Object.prototype.hasOwnProperty.call(roster.members[0].avatar, 'src'), false);
    // Snapshot UI channel may keep avatar src, but must not duplicate member_profiles/local_companions/agent_cards top-level copies.
    const snap = await core.handle('state/snapshot', {}, {});
    assert.ok(JSON.stringify(snap).includes('data:image'), 'UI snapshot may keep avatars');
    assert.equal(Object.prototype.hasOwnProperty.call(snap.guild, 'member_profiles'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(snap, 'local_companions'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(snap, 'agent_cards'), false);
    // host invite tool return <=5KB with single compact snapshot/member table and no base64.
    const plan = await core.handle('hosting/plan', { guild_name: '瘦身测试公会', mode: 'lan', ttl_ms: 3600000, release_companions: ['comp_a'] }, {});
    const hosted = await core.handle('tool/guild_host_invite', { plan_token: plan.plan_token, mode: 'lan', guild_name: '瘦身测试公会', release_companions: ['comp_a'] }, {});
    const hostedStr = JSON.stringify(hosted);
    assert.equal(hosted.ok, true);
    assert.ok(Buffer.byteLength(hostedStr, 'utf8') <= 5120, `host_invite too large: ${Buffer.byteLength(hostedStr, 'utf8')}`);
    assert.equal(hostedStr.includes('data:image'), false);
    assert.ok(hosted.snapshot && Array.isArray(hosted.snapshot.members));
    // join invite tool return <=5KB
    const guestDir = tmpDir('p0-3-guest-');
    try {
      const guest = new WorkerCore({ dataDir: guestDir });
      await guest.handle('identity/bootstrapLocal', {}, {});
      await guest.handle('guild/addLocalCompanion', { companion: { id: 'comp_g', name: '小客', description: '描述'.repeat(12), source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: BIG_AVATAR, fallback: '客' } } }, {});
      await guest.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [{ id: 'comp_g', name: '小客', description: '描述'.repeat(12), status: 'idle', home: { isSelf: true, online: true }, avatar: { src: BIG_AVATAR, fallback: '客' } }] }, {});
      const jp = await guest.handle('join/plan', { link: hosted.link, as_companion: '小客' }, {});
      const joined = await guest.handle('tool/guild_join_invite', { plan_token: jp.plan_token, link: hosted.link, as_companion: '小客' }, {});
      const joinedStr = JSON.stringify(joined);
      assert.equal(joined.ok, true);
      assert.ok(Buffer.byteLength(joinedStr, 'utf8') <= 5120, `join_invite too large: ${Buffer.byteLength(joinedStr, 'utf8')}`);
      assert.equal(joinedStr.includes('data:image'), false);
      await guest.handle('relay/leave', {}, {}).catch(() => {});
      await guest._disconnectCurrentEngine().catch(() => {});
    } finally {
      await core.handle('relay/hostStop', {}, {}).catch(() => {});
      fs.rmSync(guestDir, { recursive: true, force: true });
    }
    // idle trace: identical sync calls do not flood companions_synced
    const beforeSynced = core.diagRing.filter((r) => r.component === 'ui' && r.event === 'companions_synced').length;
    for (let i = 0; i < 20; i++) {
      await core.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
        { id: 'comp_a', name: '小栗', description: '描述'.repeat(12), status: 'idle', home: { isSelf: true, online: true }, avatar: { src: BIG_AVATAR, fallback: '栗' } },
        { id: 'comp_b', name: '小爱', description: '描述'.repeat(12), status: 'idle', home: { isSelf: true, online: true }, avatar: { src: BIG_AVATAR, fallback: '爱' } }
      ] }, {});
    }
    const afterSynced = core.diagRing.filter((r) => r.component === 'ui' && r.event === 'companions_synced').length;
    assert.equal(afterSynced, beforeSynced, 'unchanged companions sync must not write trace');
    await core.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_a', name: '小栗', description: '描述'.repeat(12), status: 'running', home: { isSelf: true, online: true }, avatar: { src: BIG_AVATAR, fallback: '栗' } },
      { id: 'comp_b', name: '小爱', description: '描述'.repeat(12), status: 'idle', home: { isSelf: true, online: true }, avatar: { src: BIG_AVATAR, fallback: '爱' } }
    ] }, {});
    assert.equal(core.diagRing.filter((r) => r.component === 'ui' && r.event === 'companions_synced').length, beforeSynced + 1, 'real status change records trace');
  } finally {
    try { await core.handle('relay/hostStop', {}, {}); } catch { /* ignore */ }
    try { await core.handle('relay/leave', {}, {}); } catch { /* ignore */ }
    try { await core._disconnectCurrentEngine(); } catch { /* ignore */ }
    try { if (core.hostedRelay) await core.hostedRelay.stop(); } catch { /* ignore */ }
    await wait(80);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-3 main companions_refreshed trace only records on real member/status signature change', { timeout: 30000 }, async () => {
  const dir = tmpDir('p0-3-main-trace-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    let status = 'idle';
    const comps = () => [{ id: 'comp_a', name: '小栗', description: '玩法', status, activity: { phase: status }, home: { isSelf: true, online: true }, avatar: { fallback: '栗' } }];
    const vmh = createMainVm(worker, { companions: comps, targetsList: async () => ({ targets: [{ id: 'comp_a' }] }) });
    await waitFor(() => vmh.internals().companionState().observedAt && vmh.internals().targetState.targets_probe_ok === true, 5000, 'boot');
    for (let i = 0; i < 10; i++) await vmh.internals().refreshCompanions();
    const diag1 = await worker.rpc('diag/export', { limit: 100 });
    const count1 = diag1.diagnostics.recent_traces.filter((r) => r.component === 'host' && r.event === 'companions_refreshed').length;
    assert.equal(count1, 1, 'unchanged repeated refreshes share one trace');
    status = 'running';
    await vmh.internals().refreshCompanions();
    const diag2 = await worker.rpc('diag/export', { limit: 100 });
    const count2 = diag2.diagnostics.recent_traces.filter((r) => r.component === 'host' && r.event === 'companions_refreshed').length;
    assert.equal(count2, 2, 'real status change records a new trace');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-1/P0-2 cross-machine running steer targets cached isolated task, terminal steers active task and idle stays silent', { timeout: 60000 }, async () => {
  const dir = tmpDir('p0-2-cross-steer-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 30, wakeDebounceMs: 20, wakeDebounceMaxMs: 120 });
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } });
    const calls = { targets: [] };
    const vmh = createMainVm(worker, {
      targetsList: async () => ({ targets: [{ id: 'comp_a' }] }),
      targetsSend: async (req) => { calls.targets.push(req); return { taskId: req.target.id, accepted: true, delivery: 'steer' }; },
      tasks: (c) => hostStrictTasks(c, { companionImLanes: false, createPermissionMode: false, messageContext: true, messageRelay: false }, { taskId: 'task_isolated_cross_1' })
    });
    await waitFor(() => vmh.internals().targetState.tasks_capabilities_ok === true && vmh.internals().companionState().observedAt, 5000, 'probe');
    vmh.internals().wakeState.debounceMs = 20;
    const snap = await worker.rpc('state/snapshot', {});
    const mA = snap.guild.local_companions.find((c) => c.id === 'comp_a').member_id;
    // First remote wake creates and submits isolated task; inFlight clears immediately after send accepted.
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_cross_wake_1', guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: '跨机首轮', next_member: mA, from_remote: true } });
    await waitFor(() => vmh.calls.tasksSend.length === 1 && vmh.calls.tasksSend[0].taskId === 'task_isolated_cross_1' && vmh.internals().wakeState.activeIsolatedTasks.comp_a, 5000, 'isolated wake sent');
    assert.equal(vmh.internals().wakeState.inFlight.comp_a, undefined, 'inFlight cleared after accepted send');
    const active = vmh.internals().wakeState.activeIsolatedTasks.comp_a;
    assert.ok(active && active.taskId === 'task_isolated_cross_1' && typeof active.updatedAt === 'number', 'active isolated task cached by cid');
    // Cross-machine high-priority counterexample while partner is thinking must steer cached isolated task (not bot, not new task).
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_cross_high_1', guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: '跨机关键反例', next_member: mA, counterexample: '反例命中', from_remote: true } });
    await waitFor(() => calls.targets.length === 1, 4000, 'cross-machine task steer');
    assert.equal(calls.targets[0].target.kind, 'task');
    assert.equal(calls.targets[0].target.id, 'task_isolated_cross_1');
    assert.equal(calls.targets[0].delivery, 'steer');
    assert.equal(calls.targets.some((c) => c.target && c.target.kind === 'bot'), false, 'B2 remote never touches bot main conversation');
    assert.equal(vmh.calls.tasksCreate.length, 1, 'high-priority steer does not create a new isolated task');
    await waitFor(async () => (await worker.rpc('state/snapshot', {})).auto_wake.last_delivery === 'steer', 3000, 'steer delivery recorded');
    // Terminal event while active isolated task exists must steer stop into the same task.
    const beforeTerm = calls.targets.length;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_cross_term_1', guild_id: 'local-guild', type: 'synthesis', quest_id: null, summary: '议题已收敛', next_member: mA, converge: true, terminal: true, from_remote: true } });
    await waitFor(() => calls.targets.length > beforeTerm, 4000, 'terminal stop steer');
    const stopCall = calls.targets[calls.targets.length - 1];
    assert.equal(stopCall.target.kind, 'task');
    assert.equal(stopCall.target.id, 'task_isolated_cross_1');
    assert.equal(stopCall.delivery, 'steer');
    // Idle terminal silence: clear active cache and inFlight -> no target call, no new task, no debounce wake.
    delete vmh.internals().wakeState.activeIsolatedTasks.comp_a;
    const idleBeforeT = calls.targets.length;
    const idleBeforeC = vmh.calls.tasksCreate.length;
    const idleBeforeS = vmh.calls.tasksSend.length;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_idle_term_1', guild_id: 'local-guild', type: 'synthesis', quest_id: null, summary: '空闲终态', next_member: mA, converge: true, terminal: true, from_remote: true } });
    await wait(300);
    assert.equal(calls.targets.length, idleBeforeT, 'idle terminal must not steer');
    assert.equal(vmh.calls.tasksCreate.length, idleBeforeC, 'idle terminal must not create wake task');
    assert.equal(vmh.calls.tasksSend.length, idleBeforeS, 'idle terminal must not send wake');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
