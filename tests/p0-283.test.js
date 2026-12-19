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

function createMainVm(worker, opts = {}) {
  const { targetsList, targetsSend, tasks, companions } = opts;
  const calls = { targets: [], tasksCreate: [], tasksSend: [], ensureLane: [], projects: [] };
  const pendingTimers = new Set();
  let hostHandler = null;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; }
    postMessage(data) { setTimeout(() => { try { if (this.onmessage) this.onmessage({ data }); } catch { /* ignore */ } }, 0).unref(); }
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
        async watch() { return { subscriptionId: 'sub_p283' }; }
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

async function setupWorker(dir) {
  const worker = spawnWorker(dir);
  await worker.rpc('identity/bootstrapLocal', {});
  await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 30, wakeDebounceMs: 15, wakeDebounceMaxMs: 60 });
  await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } });
  return worker;
}

test('v2.8.3 zero-config permission: default omits permissionMode for targets.send(project) and tasks.create', { timeout: 60000 }, async () => {
  const dir = tmpDir('p283-perm-');
  const worker = await setupWorker(dir);
  try {
    const snap0 = await worker.rpc('state/snapshot', {});
    assert.equal(snap0.settings.wakePermissionMode, null, 'zero-config default is unset');
    const vmh = createMainVm(worker, {
      companions: [{ id: 'comp_a', name: '小栗', description: '玩法', status: 'idle', home: { isSelf: true, online: true }, interactions: [] }],
      targetsList: async (req) => req && req.targetKind === 'project'
        ? { targets: [{ kind: 'project', id: '/repo/AlphaRepo', label: 'AlphaRepo' }] }
        : { targets: [{ kind: 'bot', id: 'comp_a' }] },
      targetsSend: async (req) => ({ taskId: 'task_proj_zero', accepted: true, delivery: 'queue' }),
      tasks: (c) => strictTasks(c, { companionImLanes: false, createPermissionMode: true, messageContext: true, messageRelay: false })
    });
    await waitFor(() => vmh.internals().targetState.tasks_capabilities_ok === true && vmh.internals().companionState().observedAt, 5000, 'main ready');
    const snap = await worker.rpc('state/snapshot', {});
    const mA = snap.guild.local_companions.find((c) => c.id === 'comp_a').member_id;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_zero_proj', guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: '优化 alpharepo 性能', next_member: mA, from_remote: true } });
    await waitFor(() => vmh.calls.targets.length === 1, 5000, 'project wake');
    const projReq = vmh.calls.targets[0];
    assert.equal(projReq.target.kind, 'project');
    assert.equal(projReq.target.id, '/repo/AlphaRepo');
    assert.equal(Object.prototype.hasOwnProperty.call(projReq, 'permissionMode'), false, 'default project wake omits permissionMode');
    assert.equal(vmh.calls.tasksCreate.length, 0);

    // Unmatched topic falls back to isolated tasks channel, also with permissionMode omitted by default.
    await waitFor(() => !vmh.internals().wakeState.inFlight.comp_a && !vmh.internals().wakeState.debounce.comp_a, 3000, 'project wake settled');
    await wait(50);
    delete vmh.internals().wakeState.activeIsolatedTasks.comp_a;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_zero_tasks', guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: '完全没有项目名的讨论', next_member: mA, from_remote: true } });
    await waitFor(() => vmh.calls.tasksCreate.length === 1 && vmh.calls.tasksSend.length === 1, 5000, 'tasks fallback wake');
    assert.equal(Object.prototype.hasOwnProperty.call(vmh.calls.tasksCreate[0], 'permissionMode'), false, 'default tasks fallback omits permissionMode');
    assert.equal(vmh.calls.targets.some((c) => c.target && c.target.kind === 'bot'), false, 'B2 remote never falls back to bot main chat');

    // Explicit user configuration (RPC-level, no UI) is still forwarded.
    await worker.rpc('settings/save', { wakePermissionMode: 'auto' });
    await waitFor(async () => (await worker.rpc('state/snapshot', {})).settings.wakePermissionMode === 'auto', 3000, 'explicit setting saved');
    await waitFor(() => !vmh.internals().wakeState.inFlight.comp_a && !vmh.internals().wakeState.debounce.comp_a, 3000, 'tasks fallback settled');
    await wait(50);
    delete vmh.internals().wakeState.activeIsolatedTasks.comp_a;
    vmh.internals().wakeState.eventsSeen = {};
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_explicit_mode', guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary: 'AlphaRepo 显式权限测试', next_member: mA, from_remote: true } });
    await waitFor(() => vmh.calls.targets.length === 2, 5000, 'explicit project wake');
    assert.equal(vmh.calls.targets[1].permissionMode, 'auto', 'explicit config forwarded');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.8.3 project workspace auto-match: label/alias/path basename case-insensitive single hit only, safe fallback otherwise', { timeout: 60000 }, async () => {
  const dir = tmpDir('p283-auto-project-');
  const worker = await setupWorker(dir);
  try {
    const vmh = createMainVm(worker, {
      companions: [{ id: 'comp_a', name: '小栗', description: '玩法', status: 'idle', home: { isSelf: true, online: true }, interactions: [] }],
      targetsList: async (req) => req && req.targetKind === 'project'
        ? { targets: [
          { kind: 'project', id: '/work/GameCore', label: '游戏核心' },
          { kind: 'project', id: '/work/WebPortal', label: '官网门户', alias: '门户站' },
          { kind: 'project', id: '/work/AlphaRepo', label: 'Alpha 仓库' }
        ] }
        : { targets: [{ kind: 'bot', id: 'comp_a' }] },
      targetsSend: async (req) => ({ taskId: 'task_' + req.target.id, accepted: true, delivery: 'queue' }),
      tasks: (c) => strictTasks(c, { companionImLanes: false, createPermissionMode: true, messageContext: true, messageRelay: false })
    });
    await waitFor(() => vmh.internals().targetState.tasks_capabilities_ok === true && vmh.internals().companionState().observedAt, 5000, 'main ready');
    const snap = await worker.rpc('state/snapshot', {});
    const mA = snap.guild.local_companions.find((c) => c.id === 'comp_a').member_id;
    const emit = (id, summary) => vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: id, guild_id: 'local-guild', type: 'critique.proposal', quest_id: null, summary, next_member: mA, from_remote: true } });
    const settleAndClear = async () => {
      await waitFor(() => !vmh.internals().wakeState.inFlight.comp_a && !vmh.internals().wakeState.debounce.comp_a, 3000, 'wake settled');
      await wait(60);
      delete vmh.internals().wakeState.activeIsolatedTasks.comp_a;
      vmh.internals().wakeState.eventsSeen = {};
    };

    // label match (case-insensitive via path basename GameCore / label 游戏核心)
    emit('evt_auto_1', '请检查 gamecore 的构建流程');
    await waitFor(() => vmh.calls.targets.length === 1, 5000, 'path basename match');
    assert.equal(vmh.calls.targets[0].target.kind, 'project');
    assert.equal(vmh.calls.targets[0].target.id, '/work/GameCore');
    assert.equal(Object.prototype.hasOwnProperty.call(vmh.calls.targets[0], 'permissionMode'), false);
    assert.ok(vmh.calls.projects.some((r) => r && r.targetKind === 'project'), 'dispatch auto-probes project targets');
    assert.equal(vmh.calls.tasksCreate.length, 0);

    // alias match (门户站)
    await settleAndClear();
    emit('evt_auto_2', '门户站首页改版评审');
    await waitFor(() => vmh.calls.targets.length === 2, 5000, 'alias match');
    assert.equal(vmh.calls.targets[1].target.id, '/work/WebPortal');

    // label match mixed case (alpha 仓库)
    await settleAndClear();
    emit('evt_auto_3', 'ALPHA 仓库 的回归测试');
    await waitFor(() => vmh.calls.targets.length === 3, 5000, 'label match');
    assert.equal(vmh.calls.targets[2].target.id, '/work/AlphaRepo');

    // Ambiguous two-project match: must not guess; falls back to isolated task channel safely.
    await settleAndClear();
    emit('evt_auto_ambig', '同时涉及 GameCore 和 WebPortal');
    await waitFor(() => vmh.calls.tasksCreate.length === 1, 5000, 'ambiguous fallback to task');
    assert.equal(vmh.calls.targets.length, 3, 'ambiguous match not dispatched to a project');
    assert.equal(vmh.calls.targets.some((c) => c.target && c.target.kind === 'bot'), false, 'B2 safe fallback never bot main chat');

    // No match: also safe fallback to isolated task without error/pending.
    await settleAndClear();
    emit('evt_auto_none', '完全无关的议题');
    await waitFor(() => vmh.calls.tasksCreate.length === 2, 5000, 'no-match fallback to task');
    assert.equal(vmh.calls.targets.length, 3);
    const snapEnd = await worker.rpc('state/snapshot', {});
    assert.equal(snapEnd.auto_wake.pending_count || 0, 0, 'fallback completes without pending error');
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.8.3 verified local companion auto-admits into active guild on tool use; remote/unverified/paused still rejected', { timeout: 30000 }, async () => {
  const dir = tmpDir('p283-auto-admit-');
  const core = new WorkerCore({ dataDir: dir });
  const synced = [
    { id: 'comp_auto', name: '自动小栗', description: '玩法', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } },
    { id: 'comp_auto2', name: '自动小爱', description: '风险', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } },
    { id: 'comp_remote', name: '远端乙', description: '远端', status: 'idle', home: { isSelf: false, online: true, deviceName: 'MAC-OTHER' }, avatar: { fallback: '乙' } },
    { id: 'comp_unverified', name: '未核验丙', description: '未核验', status: 'idle', avatar: { fallback: '丙' } },
    { id: 'comp_paused', name: '暂停丁', description: '暂停', status: 'paused', home: { isSelf: true, online: true }, avatar: { fallback: '丁' } }
  ];
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('ui/syncCompanions', { observedAt: Date.now(), companions: synced }, {});
    assert.equal(core._activeGuildMeta().local_companions.length, 0, 'no companion manually added to guild yet');
    await core.handle('quest/start', { quest_id: 'q_auto_admit', text: '自动补签入网测试', round_budget: 6 }, {});
    const post = await core.handle('tool/guild_post', { quest_id: 'q_auto_admit', kind: 'proposal', text: '自动补签后的提案', as_companion: 'comp_auto' }, {});
    assert.equal(post.ok, true);
    assert.equal(post.attribution_basis, 'explicit_as_companion');
    const snap = await core.handle('state/snapshot', {}, {});
    const lcs = snap.guild.local_companions;
    assert.ok(lcs.some((c) => c.id === 'comp_auto' && c.status === 'active'), 'verified local companion auto-admitted into current guild');
    const memberId = lcs.find((c) => c.id === 'comp_auto').member_id;
    assert.equal(post.author_member, memberId);
    const events = core.log.allEvents();
    assert.ok(events.some((e) => e.type === 'member.admitted' && e.payload && e.payload.member_id === memberId && e.payload.via === 'local_companion'), 'local child identity admitted');
    assert.ok(events.some((e) => e.type === 'agent.card' && e.member_id === memberId), 'agent card signed/published');

    // guild_publish_artifact also auto-admits another verified local companion.
    const art = await core.handle('tool/guild_publish_artifact', { quest_id: 'q_auto_admit', title: '自动证据', content: 'evidence', as_companion: 'comp_auto2' }, {});
    assert.ok(art.artifact_id);
    const snap2 = await core.handle('state/snapshot', {}, {});
    assert.ok(snap2.guild.local_companions.some((c) => c.id === 'comp_auto2'));

    // Remote / unverified / paused companions are still hard-rejected and never added.
    await assert.rejects(
      () => core.handle('tool/guild_post', { quest_id: 'q_auto_admit', kind: 'proposal', text: '远端冒签', as_companion: 'comp_remote' }, {}),
      (e) => e.code === 'E_REMOTE_COMPANION_NOT_LOCAL'
    );
    await assert.rejects(
      () => core.handle('tool/guild_ask_peer', { quest_id: 'q_auto_admit', to_member_id: memberId, question: '未核验问', as_companion: 'comp_unverified' }, {}),
      (e) => e.code === 'E_COMPANION_DEVICE_UNVERIFIED'
    );
    await assert.rejects(
      () => core.handle('tool/guild_post', { quest_id: 'q_auto_admit', kind: 'proposal', text: '暂停冒签', as_companion: 'comp_paused' }, {}),
      (e) => e.code === 'E_COMPANION_PAUSED'
    );
    await assert.rejects(
      () => core.handle('tool/guild_post', { quest_id: 'q_auto_admit', kind: 'proposal', text: '未知冒签', as_companion: 'comp_unknown' }, {}),
      (e) => e.code === 'E_COMPANION_NOT_FOUND'
    );
    const snap3 = await core.handle('state/snapshot', {}, {});
    assert.equal(snap3.guild.local_companions.some((c) => ['comp_remote', 'comp_unverified', 'comp_paused', 'comp_unknown'].includes(c.id)), false, 'no forbidden companion auto-admitted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
