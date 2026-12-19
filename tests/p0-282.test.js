'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { tmpDir } = require('./helpers');
const { WorkerCore } = require('../plugin/node/worker.cjs');
const { spawnWorker, wait, waitFor } = require('./worker-harness');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');

function fakeSwarmFactory(tracker) {
  return () => {
    const swarm = new EventEmitter();
    swarm.destroyed = false;
    swarm.join = (buf) => {
      if (tracker) tracker.joined.push(Buffer.from(buf).toString('base64url'));
      return { flushed: async () => {}, destroy: () => {} };
    };
    swarm.leave = () => {};
    swarm.destroy = async () => { swarm.destroyed = true; };
    return swarm;
  };
}

function createMainVm(worker, opts = {}) {
  const { targetsList, targetsSend, tasks, companions } = opts;
  const calls = { targets: [], tasksCreate: [], tasksSend: [], ensureLane: [], projects: [] };
  const pendingTimers = new Set();
  let hostHandler = null;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; }
    postMessage(data) { setTimeout(() => { try { if (this.onmessage) this.onmessage({ data }); } catch { /* ignore */ } }, 0); }
  }
  function trackedSetTimeout(fn, ms) {
    const delay = Math.min(Number(ms) || 0, 20);
    const timer = setTimeout(() => { pendingTimers.delete(timer); try { fn(); } catch { /* ignore */ } }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    pendingTimers.add(timer);
    return timer;
  }
  function trackedClearTimeout(timer) {
    pendingTimers.delete(timer);
    clearTimeout(timer);
  }
  const sandbox = {
    console,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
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
        async watch() { return { subscriptionId: 'sub_p282' }; }
      },
      ...(targetsList || targetsSend ? {
        targets: {
          ...(targetsList ? { async list(req) { calls.projects.push(req); return targetsList(req); } } : {}),
          ...(targetsSend ? { async send(req) { calls.targets.push(req); return targetsSend(req); } } : {})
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
  return { sandbox, calls, getHostHandler: () => hostHandler, internals: () => sandbox.__cindyA2aInternals };
}

function strictTasks(calls, caps) {
  const reqKey = (v) => typeof v === 'string' && v.trim() && v.length <= 128;
  return {
    async capabilities() { return caps; },
    async create(req) {
      calls.tasksCreate.push(req);
      if (!reqKey(req.requestKey)) throw Object.assign(new Error('bad requestKey'), { code: 'INVALID_REQUEST' });
      if (req.permissionMode !== undefined && !['ask', 'auto', 'bypassPermissions'].includes(req.permissionMode)) throw Object.assign(new Error('bad permissionMode'), { code: 'INVALID_REQUEST' });
      return { taskId: 'task_' + calls.tasksCreate.length, revision: 1 };
    },
    async send(req) {
      calls.tasksSend.push(req);
      if (!reqKey(req.requestKey)) throw Object.assign(new Error('bad requestKey'), { code: 'INVALID_REQUEST' });
      return { taskId: req.taskId, accepted: true, delivery: 'queue' };
    },
    async cancel() { return { ok: true }; }
  };
}

async function setupWorker(dir, opts = {}) {
  const worker = spawnWorker(dir);
  await worker.rpc('identity/bootstrapLocal', {});
  await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 30, wakeDebounceMs: 20, wakeDebounceMaxMs: 100, ...(opts.settings || {}) });
  await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } });
  if (opts.second) await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', description: '风险', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } } });
  return worker;
}

test('v2.8.2 P0-1 project binding + permission ceiling + non-null companion context + no bot main for remote', { timeout: 60000 }, async () => {
  const dir = tmpDir('p282-p01-');
  const worker = await setupWorker(dir);
  try {
    const bound = await worker.rpc('guild/setProjectTarget', { project: { kind: 'project', id: '/projects/demo-repo', label: '演示项目' } });
    assert.equal(bound.ok, true);
    assert.equal(bound.project_target.kind, 'project');
    assert.equal(bound.project_target.id, '/projects/demo-repo');
    await worker.rpc('settings/save', { wakePermissionMode: 'auto' });
    const snap0 = await worker.rpc('state/snapshot', {});
    assert.equal(snap0.guild.project_target.id, '/projects/demo-repo');
    assert.equal(snap0.settings.wakePermissionMode, 'auto');

    const vmh = createMainVm(worker, {
      companions: [{ id: 'comp_a', name: '小栗', description: '玩法', status: 'idle', home: { isSelf: true, online: true }, interactions: [] }],
      targetsList: async (req) => req && req.targetKind === 'project'
        ? { targets: [{ kind: 'project', id: '/projects/demo-repo', label: '演示项目', detail: '/projects/demo-repo' }] }
        : { targets: [{ kind: 'bot', id: 'comp_a' }] },
      targetsSend: async (req) => {
        assert.equal(req.target.kind, 'project', 'remote wake must never target bot main conversation');
        assert.equal(req.target.id, '/projects/demo-repo');
        return { taskId: 'task_proj_1', accepted: true, delivery: 'queue' };
      },
      tasks: (c) => strictTasks(c, { companionImLanes: false, createPermissionMode: true, messageContext: true, messageRelay: false })
    });
    await waitFor(() => vmh.internals().targetState.targets_send === true && vmh.internals().companionState().observedAt, 5000, 'main ready');
    assert.equal(vmh.internals().targetState.projects_probe_ok, false, 'project list is probed on demand, not by capability probe');
    const projects = await vmh.internals().probeProjectTargets();
    assert.equal(projects.length, 1);
    assert.equal(projects[0].id, '/projects/demo-repo');
    assert.ok(vmh.calls.projects.some((r) => r && r.targetKind === 'project'), 'uses cindy.targets.list({targetKind:"project"})');

    const snap = await worker.rpc('state/snapshot', {});
    const mA = snap.guild.local_companions.find((c) => c.id === 'comp_a').member_id;
    vmh.internals().wakeState.debounceMs = 20;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_proj_1', guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: '项目工作区测试', next_member: mA, from_remote: true } });
    await waitFor(() => vmh.calls.targets.length === 1, 5000, 'project channel wake');
    const req = vmh.calls.targets[0];
    assert.equal(req.target.kind, 'project');
    assert.equal(req.permissionMode, 'auto', 'explicit wake permission ceiling is forwarded to project target');
    assert.equal(req.text, vmh.internals().FIXED_WAKE_TEXT);
    assert.ok(req.context.includes('<untrusted_peer_content>'));
    assert.ok(req.context.includes('"companion_id":"comp_a"'), 'context carries non-null companion_id');
    assert.ok(req.context.includes('"companion_name":"小栗"'));
    assert.ok(req.context.includes('"as_companion":"' + mA + '"'));
    assert.equal(req.context.includes('"companion_id":null'), false);
    assert.equal(vmh.calls.targets.some((c) => c.target && c.target.kind === 'bot'), false, 'B2: remote event never hits bot main conversation');
    assert.equal(vmh.calls.tasksCreate.length, 0, 'project target does not fall back to tasks.create');
    await waitFor(() => vmh.internals().wakeState.activeIsolatedTasks.comp_a && vmh.internals().wakeState.activeIsolatedTasks.comp_a.taskId === 'task_proj_1', 3000, 'active project task cached');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Non-default permission ceiling also forwards to tasks.create fallback; default remains conservative.
  const dir2 = tmpDir('p282-p01-tasks-');
  const worker2 = await setupWorker(dir2, { settings: { wakePermissionMode: 'bypassPermissions' } });
  try {
    const vm2 = createMainVm(worker2, {
      companions: [{ id: 'comp_a', name: '小栗', description: '玩法', status: 'idle', home: { isSelf: true, online: true }, interactions: [] }],
      targetsSend: async () => { throw new Error('remote must not targets.send bot'); },
      tasks: (c) => strictTasks(c, { companionImLanes: false, createPermissionMode: true, messageContext: true, messageRelay: false })
    });
    await waitFor(() => vm2.internals().targetState.tasks_capabilities_ok === true && vm2.internals().companionState().observedAt, 5000, 'tasks main ready');
    const snap2 = await worker2.rpc('state/snapshot', {});
    const mA2 = snap2.guild.local_companions.find((c) => c.id === 'comp_a').member_id;
    vm2.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_tasks_perm_1', guild_id: 'local-guild', type: 'quest.created', quest_id: null, summary: '任务回退权限', next_member: mA2, from_remote: true } });
    await waitFor(() => vm2.calls.tasksSend.length === 1, 5000, 'tasks fallback send');
    assert.equal(vm2.calls.tasksCreate[0].permissionMode, 'bypassPermissions');
    assert.ok(String(vm2.calls.tasksSend[0].context).includes('"companion_id":"comp_a"'));
    assert.equal(vm2.calls.targets.some((c) => c.target && c.target.kind === 'bot'), false, 'B2 holds on tasks fallback');
  } finally {
    await worker2.close().catch(() => {});
    fs.rmSync(dir2, { recursive: true, force: true });
  }

  // Manifest permissions were not expanded.
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
  assert.deepEqual(manifest.agent, { companions: true, tasks: true, targets: true, hostTools: ['discovery'] });
});

test('v2.8.2 P0-2 cooldown resend steers existing isolated task, never opens a second task', { timeout: 60000 }, async () => {
  const dir = tmpDir('p282-p02-steer-');
  const worker = await setupWorker(dir, { settings: { cooldownMs: 350, wakeDebounceMs: 10, wakeDebounceMaxMs: 40 } });
  try {
    await worker.rpc('quest/start', { quest_id: 'q_cool_steer', text: '冷却补发不双开', round_budget: 6 });
    const vmh = createMainVm(worker, {
      companions: [{ id: 'comp_a', name: '小栗', description: '玩法', status: 'idle', home: { isSelf: true, online: true }, interactions: [] }],
      targetsSend: async (req) => ({ taskId: req.target.id, accepted: true, delivery: req.delivery || 'queue' }),
      tasks: (c) => strictTasks(c, { companionImLanes: false, createPermissionMode: false, messageContext: true, messageRelay: false })
    });
    await waitFor(() => vmh.internals().targetState.tasks_capabilities_ok === true && vmh.internals().companionState().observedAt, 5000, 'cooldown main ready');
    const snap = await worker.rpc('state/snapshot', {});
    const mA = snap.guild.local_companions.find((c) => c.id === 'comp_a').member_id;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_cool_a', guild_id: 'local-guild', type: 'critique.proposal', quest_id: 'q_cool_steer', summary: '首次创建任务', next_member: mA, from_remote: true } });
    await waitFor(() => vmh.calls.tasksCreate.length === 1 && vmh.calls.tasksSend.length === 1, 5000, 'first task created');
    assert.equal(vmh.calls.tasksCreate.length, 1);
    const iso = vmh.internals().wakeState.activeIsolatedTasks.comp_a;
    assert.ok(iso && iso.taskId && iso.questId === 'q_cool_steer');
    // New wake during cooldown is deferred, then on expiry injected into the existing task via delivery:'steer'.
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_cool_b', guild_id: 'local-guild', type: 'critique.proposal', quest_id: 'q_cool_steer', summary: '冷却到期补发', next_member: mA, from_remote: true } });
    await waitFor(() => vmh.calls.targets.some((c) => c.target && c.target.kind === 'task'), 5000, 'cooldown steer to existing task');
    const steer = vmh.calls.targets.find((c) => c.target && c.target.kind === 'task');
    assert.equal(steer.target.id, iso.taskId);
    assert.equal(steer.delivery, 'steer');
    assert.ok(steer.context.includes('冷却到期补发'));
    assert.equal(vmh.calls.tasksCreate.length, 1, 'no second isolated task created for same (companion, quest_id)');
    assert.equal(vmh.calls.targets.some((c) => c.target && c.target.kind === 'bot'), false, 'B2 still holds');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.8.2 P0-2 self-wake filter + control-plane member table dedupe', { timeout: 60000 }, async () => {
  const dir = tmpDir('p282-p02-self-');
  const worker = await setupWorker(dir, { second: true });
  try {
    const vmh = createMainVm(worker, {
      companions: [
        { id: 'comp_a', name: '小栗', description: '玩法', status: 'idle', home: { isSelf: true, online: true }, interactions: [] },
        { id: 'comp_b', name: '小爱', description: '风险', status: 'idle', home: { isSelf: true, online: true }, interactions: [] }
      ],
      targetsSend: async (req) => ({ taskId: 't_self', accepted: true, delivery: 'queue' })
    });
    await waitFor(() => vmh.internals().targetState.targets_send === true && vmh.internals().companionState().observedAt, 5000, 'self main ready');
    const snap = await worker.rpc('state/snapshot', {});
    const lcs = snap.guild.local_companions;
    const mA = lcs.find((c) => c.id === 'comp_a').member_id;
    const mB = lcs.find((c) => c.id === 'comp_b').member_id;
    // quest.created authored by comp_a must not reverse-wake comp_a itself, but still wakes other target(s).
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_self_1', guild_id: 'local-guild', type: 'quest.created', quest_id: null, summary: '我发的议题', actor_member_id: mA, from_remote: false } });
    await waitFor(() => vmh.calls.targets.length >= 1, 5000, 'other companion wake');
    await wait(150);
    assert.equal(vmh.calls.targets.some((c) => c.target && c.target.id === 'comp_a'), false, 'author companion is never self-woken');
    assert.ok(vmh.calls.targets.some((c) => c.target && c.target.id === 'comp_b'), 'other companion still wakes');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Control-plane tool snapshot must not duplicate members under both snapshot.guild.members and snapshot.members.
  const dir2 = tmpDir('p282-members-');
  const core = new WorkerCore({ dataDir: dir2 });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
    await core.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [{ id: 'comp_a', name: '小栗', description: '玩法', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } }] }, {});
    const plan = await core.handle('hosting/plan', { guild_name: '成员去重公会', mode: 'lan', ttl_ms: 3600000, release_companions: ['comp_a'] }, {});
    const hosted = await core.handle('tool/guild_host_invite', { plan_token: plan.plan_token, mode: 'lan', guild_name: '成员去重公会', release_companions: ['comp_a'] }, {});
    assert.equal(hosted.ok, true);
    assert.ok(Array.isArray(hosted.snapshot.members));
    assert.equal(Object.prototype.hasOwnProperty.call(hosted.snapshot.guild, 'members'), false, 'snapshot.guild.members duplicate removed');
    assert.equal(hosted.snapshot.guild.members_count, hosted.snapshot.members.length);
    const compact = core._compactToolSnapshot(await core.handle('state/snapshot', {}, {}));
    assert.ok(compact.members.length >= 1, 'compact control-plane response still has a single member table');
    assert.equal(Object.prototype.hasOwnProperty.call(compact.guild, 'members'), false);
    assert.equal(compact.guild.members_count, compact.members.length);
    assert.equal(compact.members[0].profile, undefined, 'compact snapshot member no longer duplicates nested profile');
  } finally {
    try { await core.handle('relay/hostStop', {}, {}); } catch { /* ignore */ }
    try { await core.handle('relay/leave', {}, {}); } catch { /* ignore */ }
    try { await core._disconnectCurrentEngine(); } catch { /* ignore */ }
    try { await core._stopP2PHost(); } catch { /* ignore */ }
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('v2.8.2 P0-3 p2p-host boot self-heal rebuilds per-guild relay, updates port, and reports offline reason on failure', { timeout: 60000 }, async () => {
  const dir = tmpDir('p282-p03-');
  const tracker = { joined: [] };
  const core = new WorkerCore({ dataDir: dir, createSwarm: fakeSwarmFactory(tracker) });
  let core2 = null;
  let core3 = null;
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    const plan = await core.handle('hosting/plan', { guild_name: 'P2P自愈公会', mode: 'p2p' }, {});
    const hosted = await core.handle('tool/guild_host_invite', { plan_token: plan.plan_token, guild_name: 'P2P自愈公会', mode: 'p2p' }, {});
    assert.equal(hosted.ok, true);
    const guildId = hosted.guild_id;
    const oldOrigin = core.config.relay.origin;
    assert.equal(core.config.relay.mode, 'p2p-host');
    assert.ok(fs.existsSync(path.join(dir, 'p2p-host', guildId, 'relay', 'relay.wal.jsonl')), 'per-guild WAL exists');
    assert.ok(tracker.joined.length >= 1, 'host joined invite topic');
    // Simulate hot reload/restart: in-memory P2P host and engine vanish, persisted config keeps old ws origin.
    await core._disconnectCurrentEngine();
    await core._stopP2PHost();
    core._p2pHostOffline = null;
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(saved.config.relay.origin, oldOrigin);

    core2 = new WorkerCore({ dataDir: dir, createSwarm: fakeSwarmFactory(tracker) });
    const restored = await core2.handle('relay/restore', {}, {});
    assert.equal(restored.restored, true, 'p2p-host restore succeeds without ECONNREFUSED');
    assert.equal(restored.connected, true);
    assert.ok(core2.p2pHost && core2.p2pHost.relay, 'p2p host rebuilt');
    assert.equal(core2.p2pHost.dataDir, path.join(dir, 'p2p-host', guildId), 'uses independent per-guild p2p-host dir');
    assert.notEqual(core2.config.relay.origin, oldOrigin, 'local connection port updated');
    assert.equal(core2.config.relay.origin, core2.p2pHost.wsOrigin);
    assert.equal(core2.p2pHost.state, 'listening');
    const snap = await core2.handle('state/snapshot', {}, {});
    assert.equal(snap.connection.state, 'connected');
    assert.equal(snap.connection.p2p.role, 'host');
    assert.equal(snap.connection.p2p.offline, undefined);
    assert.equal(core2.diagRing.some((r) => r.component === 'relay' && r.event === 'restore_failed' && r.error_code === 'ECONNREFUSED'), false, 'no ECONNREFUSED loop');
    assert.ok(tracker.joined.length > 1, 'invite topic re-announced after rebuild');

    // Failure path: rebuild fails -> clearly report offline state and reason, never connect to stale port.
    const dirFail = tmpDir('p282-p03-fail-');
    try {
      const good = new WorkerCore({ dataDir: dirFail, createSwarm: fakeSwarmFactory({ joined: [] }) });
      await good.handle('identity/bootstrapLocal', {}, {});
      const planF = await good.handle('hosting/plan', { guild_name: 'P2P失败测试', mode: 'p2p' }, {});
      const hostedF = await good.handle('tool/guild_host_invite', { plan_token: planF.plan_token, guild_name: 'P2P失败测试', mode: 'p2p' }, {});
      assert.equal(hostedF.ok, true);
      await good._disconnectCurrentEngine();
      await good._stopP2PHost();
      core3 = new WorkerCore({
        dataDir: dirFail,
        createSwarm: () => { throw Object.assign(new Error('E_P2P_UNAVAILABLE: no dht'), { code: 'E_P2P_UNAVAILABLE' }); }
      });
      const failed = await core3.handle('relay/restore', {}, {});
      assert.equal(failed.restored, false);
      assert.equal(failed.reason, 'E_P2P_UNAVAILABLE');
      assert.equal(failed.offline, true);
      const snapFail = await core3.handle('state/snapshot', {}, {});
      assert.equal(snapFail.connection.p2p.offline, true);
      assert.equal(snapFail.connection.p2p.reason, 'E_P2P_UNAVAILABLE');
      assert.ok(String(snapFail.connection.p2p.message).length > 0);
      assert.equal(core3.diagRing.some((r) => r.component === 'relay' && r.event === 'restore_failed' && r.error_code === 'ECONNREFUSED'), false, 'rebuild failure does not loop on ECONNREFUSED');
      const diag = await core3.handle('diag/export', {}, {});
      assert.equal(diag.diagnostics.connection.p2p.offline, true);
    } finally {
      if (core3) {
        try { await core3._disconnectCurrentEngine(); } catch { /* ignore */ }
        try { await core3._stopP2PHost(); } catch { /* ignore */ }
      }
      fs.rmSync(dirFail, { recursive: true, force: true });
    }
  } finally {
    for (const c of [core, core2, core3]) {
      if (!c) continue;
      try { await c._disconnectCurrentEngine(); } catch { /* ignore */ }
      try { await c._stopP2PHost(); } catch { /* ignore */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
