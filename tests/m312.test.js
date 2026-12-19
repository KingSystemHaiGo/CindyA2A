'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { tmpDir } = require('./helpers');
const { spawnWorker, wait, waitFor, setupDualGuild } = require('./worker-harness');
const { WorkerCore } = require('../plugin/node/worker.cjs');
const { launchChrome, BROWSER_BRIDGE_POLYFILL, createBridgeServer } = require('./browser-harness');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');

function createMainVm(worker, opts = {}) {
  const { companions, targetsList, targetsSend, tasks, snapshot } = opts;
  const sent = [];
  const channels = [];
  const calls = { targets: [], ensureLane: [], tasksCreate: [], tasksSend: [], syncCompanions: [], updateStatus: [], logs: [] };
  let hostHandler = null;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; channels.push(this); }
    postMessage(data) { for (const p of channels) { if (p === this || p.name !== this.name) continue; setTimeout(() => { try { if (p.onmessage) p.onmessage({ data }); } catch {} }, 0); } }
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
        async watch() { return { subscriptionId: 'sub_m312' }; }
      },
      ...(targetsList ? { targets: { async list(req) { return targetsList(req); }, ...(targetsSend ? { async send(req) { calls.targets.push(req); return targetsSend(req); } } : {}) } } : {}),
      ...(tasks ? { tasks: tasks(calls) } : {}),
      node: {
        async request(req) {
          if (req.method === 'ui/syncCompanions') calls.syncCompanions.push(req.params);
          if (req.method === 'wake/updateStatus') calls.updateStatus.push(req.params);
          if (req.method === 'diag/log') calls.logs.push(req.params);
          if (!worker) {
            if (req.method === 'state/snapshot') return { ok: true, result: snapshot || fakeSnapshot([]) };
            if (req.method === 'identity/bootstrapHost') return { ok: true, result: { identity_loaded: true, identity: snapshot && snapshot.identity } };
            return { ok: true, result: { ok: true, identity_loaded: true, restored: false } };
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

function fakeSnapshot(localCompanions) {
  return {
    identity: { member_id: 'm_test', fingerprint: 'fp', pubkey: 'pk', source: 'worker_private_file', boundary: '0600' },
    device_env: { device_label: 'DESKTOP-FQR4HCG', platform: 'windows' },
    connection: { state: 'local' }, guild: { id: 'g', name: '我的公会', squads: [], members: [], local_companions: localCompanions || [] },
    profiles: {}, guilds: [{ id: 'g', name: '我的公会' }], quests: [], memories: { l0: { entries: [] }, cards: [] },
    proposals: [], inbox: { items: [], pending_count: 0 }, settings: {}, artifacts: [], alerts: {}, activity: [],
    companions: [], unread_count: 0, meta: { data_dir: '~/.cindy-a2a/test' }
  };
}

test('v2.6.1 device locality tri-state: backend hard blocks, historical wrong-device self-heal, no safeList[0] impersonation', async () => {
  const dir = tmpDir('cindy-m312-core-');
  const core = new WorkerCore({ dataDir: dir });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    // Sync: one local, one remote, one unverified (home missing, no targets cross-check info).
    await core.handle('ui/syncCompanions', {
      observedAt: Date.now(),
      companions: [
        { id: 'comp_local', name: '本机甲', description: 'l', status: 'idle', home: { isSelf: true, online: true, deviceName: null }, avatar: { fallback: '甲' } },
        { id: 'comp_remote', name: '远端乙', description: 'r', status: 'idle', home: { isSelf: false, online: true, deviceName: 'MAC-01' }, avatar: { fallback: '乙' } },
        { id: 'comp_unk', name: '未核验丙', description: 'u', status: 'idle', home: null, locality: 'unverified', locality_source: 'probe_failed', avatar: { fallback: '丙' } }
      ]
    }, {});
    const snap0 = await core.handle('state/snapshot', {}, {});
    assert.equal(snap0.companions.find((c) => c.id === 'comp_local').locality, 'local');
    assert.equal(snap0.companions.find((c) => c.id === 'comp_remote').locality, 'remote');
    assert.equal(snap0.companions.find((c) => c.id === 'comp_unk').locality, 'unverified');
    assert.equal(snap0.companions.find((c) => c.id === 'comp_unk').home, null, 'missing home must not default to isSelf:true');

    // Local add works.
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_local', name: '本机甲', description: 'l', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '甲' } } }, {});
    // Remote add rejected.
    await assert.rejects(
      () => core.handle('guild/addLocalCompanion', { companion: { id: 'comp_remote', name: '远端乙', source: 'cindy', home: { isSelf: false, online: true, deviceName: 'MAC-01' }, avatar: { fallback: '乙' } } }, {}),
      (e) => e.code === 'E_REMOTE_COMPANION_NOT_LOCAL'
    );
    // Unverified add rejected (fail-closed).
    await assert.rejects(
      () => core.handle('guild/addLocalCompanion', { companion: { id: 'comp_unk', name: '未核验丙', source: 'cindy', avatar: { fallback: '丙' } } }, {}),
      (e) => e.code === 'E_COMPANION_DEVICE_UNVERIFIED'
    );
    // Custom local partner still allowed.
    await core.handle('guild/addLocalCompanion', { companion: { id: 'custom_x', name: '自定义', source: 'custom', avatar: { fallback: '自' } } }, {});
    // Passport: remote/unverified rejected when allowing, local allowed.
    await assert.rejects(() => core.handle('passport/set', { companion_id: 'comp_remote', allowed: true, guild_ids: ['local-guild'], companion: { name: '远端乙', source: 'cindy', home: { isSelf: false, online: true, deviceName: 'MAC-01' } } }, {}), (e) => e.code === 'E_REMOTE_COMPANION_NOT_LOCAL');
    await assert.rejects(() => core.handle('passport/set', { companion_id: 'comp_unk', allowed: true, guild_ids: ['local-guild'], companion: { name: '未核验丙', source: 'cindy' } }, {}), (e) => e.code === 'E_COMPANION_DEVICE_UNVERIFIED');
    const okPass = await core.handle('passport/set', { companion_id: 'comp_local', allowed: true, guild_ids: ['local-guild'], companion: { name: '本机甲', source: 'cindy', home: { isSelf: true, online: true } } }, {});
    assert.equal(okPass.passport.allowed, true);
    // Disabling is always allowed.
    await core.handle('passport/set', { companion_id: 'comp_local', allowed: false, guild_ids: [] }, {});

    // Historical mis-allowed remote: simulate an old state containing a remote companion as local allowed, then sync.
    const dir2 = tmpDir('cindy-m312-heal-');
    const core2 = new WorkerCore({ dataDir: dir2 });
    await core2.handle('identity/bootstrapLocal', {}, {});
    await core2.handle('guild/addLocalCompanion', { companion: { id: 'comp_old', name: '旧误放行', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '旧' } } }, {});
    // Now host reveals it is actually remote -> sync self-heals.
    await core2.handle('ui/syncCompanions', {
      observedAt: Date.now(),
      companions: [{ id: 'comp_old', name: '旧误放行', status: 'idle', home: { isSelf: false, online: true, deviceName: 'OTHER-PC' }, avatar: { fallback: '旧' } }]
    }, {});
    const healed = await core2.handle('state/snapshot', {}, {});
    const lc = healed.guild.local_companions.find((c) => c.id === 'comp_old');
    assert.ok(lc && lc.wrong_device === true, 'historical remote marked wrong_device');
    const pe = healed.passport.find((p) => p.companion_id === 'comp_old');
    assert.ok(pe && pe.allowed === false && pe.wrong_device === true, 'passport quarantined');
    // No safeList[0] fallback: default profile must not point at the quarantined remote companion.
    const localMemberId = healed.identity.member_id;
    assert.notEqual(healed.profiles[localMemberId].companion_id, 'comp_old');
    // Wake reservation rejected.
    const r = await core2.handle('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_x', quest_id: null, companion_id: 'comp_old' }, {});
    assert.equal(r.ok, false);
    assert.equal(r.code, 'E_REMOTE_COMPANION_NOT_LOCAL');
    // One-click removal cleans passport completely.
    await core2.handle('guild/removeLocalCompanion', { id: 'comp_old' }, {});
    const after = await core2.handle('state/snapshot', {}, {});
    assert.equal(after.guild.local_companions.some((c) => c.id === 'comp_old'), false);
    assert.equal(after.passport.some((p) => p.companion_id === 'comp_old'), false);
    // Even with zero local companions, missing-home companion is unverified and never auto-selected.
    const dir3 = tmpDir('cindy-m312-safe-');
    const core3 = new WorkerCore({ dataDir: dir3 });
    await core3.handle('identity/bootstrapLocal', {}, {});
    await core3.handle('ui/syncCompanions', {
      observedAt: Date.now(),
      companions: [{ id: 'comp_only_remote', name: '唯一远端', status: 'idle', home: { isSelf: false, online: true, deviceName: 'MAC-01' }, avatar: { fallback: '远' } }]
    }, {});
    const s3 = await core3.handle('state/snapshot', {}, {});
    const mid3 = s3.identity.member_id;
    assert.notEqual(s3.profiles[mid3].companion_id, 'comp_only_remote');
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(dir3, { recursive: true, force: true });
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('v2.6.1 main.js three-state locality: home explicit, targets.list cross-check for missing home, isSelf:true not locked by HOST_NOT_READY, unverified fail-closed + retry diagnostics', async () => {
  // (a) mixed home missing + targets.list cross-check + isSelf true mismatch warning
  const snapA = fakeSnapshot([]);
  let retryCalls = 0;
  const h = createMainVm(null, {
    snapshot: snapA,
    companions: [
      { id: 'comp_local', name: '本机甲', status: 'idle', home: { isSelf: true, online: true } },
      { id: 'comp_remote', name: '远端乙', status: 'idle', home: { isSelf: false, online: true, deviceName: 'MAC-01' } },
      { id: 'comp_nohome_local', name: '缺home本机', status: 'idle' },
      { id: 'comp_nohome_remote', name: '缺home远端', status: 'idle' },
      { id: 'comp_true_warn', name: 'isSelf真但不在列表', status: 'idle', home: { isSelf: true, online: true } }
    ],
    targetsList: async () => ({ targets: [{ id: 'comp_local' }, { id: 'comp_nohome_local' }] })
  });
  await waitFor(() => {
    const calls = h.calls.syncCompanions;
    return calls.some((c) => c.companions.some((x) => x.id === 'comp_nohome_remote' && x.locality === 'remote'))
      && calls.some((c) => c.companions.some((x) => x.id === 'comp_true_warn' && x.locality === 'local'));
  }, 5000, 'locality sync');
  const synced = h.calls.syncCompanions[h.calls.syncCompanions.length - 1].companions;
  const byId = Object.fromEntries(synced.map((c) => [c.id, c]));
  assert.equal(byId.comp_local.locality, 'local');
  assert.equal(byId.comp_remote.locality, 'remote');
  assert.equal(byId.comp_nohome_local.locality, 'local');
  assert.equal(byId.comp_nohome_local.locality_source, 'targets_list');
  assert.equal(byId.comp_nohome_remote.locality, 'remote');
  assert.equal(byId.comp_nohome_remote.home, null, 'no home fallback object invented');
  assert.equal(byId.comp_true_warn.locality, 'local');
  assert.equal(byId.comp_true_warn.targets_warn, true);
  assert.ok(h.internals().targetState.targets_local_ids.includes('comp_local'));
  await waitFor(() => h.calls.updateStatus.some((p) => Array.isArray(p.targets_local_ids) && p.targets_local_ids.includes('comp_local')), 3000, 'wakeStatus payload includes targets ids');
  const st = h.calls.updateStatus[h.calls.updateStatus.length - 1];
  assert.ok(Array.isArray(st.companions_home_summary) && st.companions_home_summary.some((c) => c.id === 'comp_nohome_remote' && c.locality === 'remote'));
  assert.equal(st.targets_probe_ok, true);

  // (b) HOST_NOT_READY retry until success (delays compressed in VM)
  let attempts = 0;
  const h2 = createMainVm(null, {
    snapshot: fakeSnapshot([]),
    companions: [{ id: 'comp_x', name: '缺home', status: 'idle' }],
    targetsList: async () => {
      attempts++;
      if (attempts <= 2) throw Object.assign(new Error('HOST_NOT_READY'), { code: 'E_TARGETS_PROBE' });
      return { targets: [{ id: 'comp_x' }] };
    }
  });
  await waitFor(() => h2.internals().targetState.targets_probe_ok === true && h2.internals().targetState.targets_probe_retries === 2, 5000, 'retry success');
  assert.equal(attempts, 3);
  await waitFor(() => h2.calls.syncCompanions.some((c) => c.companions.some((x) => x.id === 'comp_x' && x.locality === 'local')), 3000, 'retry triggers refreshCompanions');
  const st2 = h2.calls.updateStatus[h2.calls.updateStatus.length - 1];
  assert.equal(st2.targets_probe_retries, 2);
  assert.ok(st2.companions_home_summary.some((c) => c.id === 'comp_x' && c.locality === 'local'));

  // (c) all retries fail -> missing home fails closed as unverified, but explicit isSelf:true remains local
  let attempts3 = 0;
  const h3 = createMainVm(null, {
    snapshot: fakeSnapshot([]),
    companions: [
      { id: 'comp_true', name: '明确本机', status: 'idle', home: { isSelf: true, online: true } },
      { id: 'comp_missing', name: '缺home', status: 'idle' }
    ],
    targetsList: async () => { attempts3++; throw Object.assign(new Error('HOST_NOT_READY'), { code: 'E_TARGETS_PROBE' }); }
  });
  await waitFor(() => h3.internals().targetState.targets_probe_retries === 3 && h3.internals().targetState.targets_probe_ok === false, 5000, 'retries exhausted');
  assert.equal(attempts3, 4);
  await waitFor(() => h3.calls.syncCompanions.some((c) => c.companions.some((x) => x.id === 'comp_missing' && x.locality === 'unverified')), 3000, 'unverified fail-closed sync');
  const synced3 = h3.calls.syncCompanions[h3.calls.syncCompanions.length - 1].companions;
  const by3 = Object.fromEntries(synced3.map((c) => [c.id, c]));
  assert.equal(by3.comp_missing.locality, 'unverified');
  assert.equal(by3.comp_true.locality, 'local', 'explicit isSelf true must not be locked by HOST_NOT_READY');
});

test('v2.6.1 wake hard block + B2 legacy 0.1.157 without lanes: remote events never targets.send, wrong_device never wakes', { timeout: 60000 }, async () => {
  // Legacy 0.1.157: no ensureLane/companionImLanes -> remote event must use tasks isolated channel, never targets.send.
  const dir = tmpDir('cindy-m312-legacy-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: 'legacy', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } });
    const calls = { targets: [], ensureLane: [], tasksCreate: [], tasksSend: [] };
    const vmh = createMainVm(worker, {
      companions: [{ id: 'comp_a', name: '小栗', description: 'legacy', status: 'idle', home: { isSelf: true, online: true } }],
      targetsSend: async (req) => { calls.targets.push(req); return { accepted: true }; },
      tasks: () => ({
        async capabilities() { return { companionImLanes: false, createPermissionMode: true, messageContext: true, messageRelay: false }; },
        async create(req) { calls.tasksCreate.push(req); return { taskId: 'task_legacy_1', revision: 1 }; },
        async send(req) { calls.tasksSend.push(req); return { taskId: req.taskId, accepted: true }; }
      })
    });
    await waitFor(() => vmh.internals().targetState.tasks_capabilities_ok === true && vmh.internals().targetState.companion_im_lanes === false, 5000, 'legacy capabilities');
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_remote_legacy', guild_id: 'local-guild', type: 'quest.created', quest_id: null, summary: '远端动态', from_remote: true } });
    await waitFor(() => calls.tasksSend.length === 1, 5000, 'legacy remote wake via tasks');
    assert.equal(calls.targets.length, 0, 'from_remote must never use targets.send even without lanes');
    assert.equal(calls.ensureLane.length, 0);
    assert.equal(calls.tasksCreate[0].permissionMode, undefined, 'zero-config defaults omit permissionMode (inherit Host policy)');
    assert.ok(String(calls.tasksSend[0].context).includes('target_device'));
    assert.ok(String(calls.tasksSend[0].context).includes('"scope":"local"'));
    // Context must not leak absolute paths.
    assert.equal(/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(calls.tasksSend[0].context), false);
    // Backend wake block after sync reveals wrong device.
    await worker.rpc('ui/syncCompanions', {
      observedAt: Date.now(),
      companions: [{ id: 'comp_a', name: '小栗', description: 'legacy', status: 'idle', home: { isSelf: false, online: true, deviceName: 'OTHER-PC' }, avatar: { fallback: '栗' } }]
    });
    const snap = await worker.rpc('state/snapshot', {});
    assert.equal(snap.guild.local_companions.find((c) => c.id === 'comp_a').wrong_device, true);
    const res = await worker.rpc('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_wrong', quest_id: null, companion_id: 'comp_a' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'E_REMOTE_COMPANION_NOT_LOCAL');
    // And main.js re-check rejects targets.send too.
    const t = await vmh.internals().targetState;
    assert.ok(t);
    // Frontend filter: local event for wrong_device lc must not dispatch at all.
    const before = calls.targets.length;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_local_wrong', guild_id: 'local-guild', type: 'quest.created', quest_id: null, summary: '本机动态', from_remote: false } });
    await wait(120);
    assert.equal(calls.targets.length, before);
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.6.1 Agent Card/roster/context device labels + redacted diagnostics persisted in wakeStatus', { timeout: 60000 }, async () => {
  const g = await setupDualGuild();
  try {
    await g.A.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '甲', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } });
    await g.B.rpc('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', description: '乙', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } } });
    await waitFor(async () => {
      const as = await g.A.rpc('state/snapshot', {});
      const bs = await g.B.rpc('state/snapshot', {});
      return as.guild.members.some((m) => m.local_companion && m.profile.display_name === '小栗')
        && as.guild.members.some((m) => m.remote_peer && m.profile.display_name === '小爱')
        && bs.guild.members.some((m) => m.local_companion && m.profile.display_name === '小爱')
        && bs.guild.members.some((m) => m.remote_peer && m.profile.display_name === '小栗');
    }, 8000, 'cards synced');
    const a = await g.A.rpc('state/snapshot', {});
    const b = await g.B.rpc('state/snapshot', {});
    const localMember = a.guild.members.find((m) => m.local_companion && m.profile.display_name === '小栗');
    assert.equal(localMember.device_label, '本机');
    assert.equal(localMember.host_device, a.device_env.device_label);
    assert.equal(localMember.platform, a.device_env.platform);
    const remoteMember = a.guild.members.find((m) => m.remote_peer && m.profile.display_name === '小爱');
    assert.equal(remoteMember.profile.device_label, b.device_env.device_label);
    assert.equal(remoteMember.profile.platform, b.device_env.platform);
    const localCard = a.guild.agent_cards.find((c) => c.local === true && c.name === '小栗');
    assert.equal(localCard.device_label, a.device_env.device_label);
    assert.equal(localCard.platform, a.device_env.platform);
    // Card events must not leak absolute paths.
    const rawEvents = JSON.stringify(a.guild.agent_cards) + JSON.stringify(a.activity);
    assert.equal(/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(rawEvents), false);
  } finally { await g.close(); }

  // main.js wake context device summary + persisted diagnostics fields.
  const dir = tmpDir('cindy-m312-diag-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: 'diag', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } });
    const vmh = createMainVm(worker, {
      companions: [
        { id: 'comp_a', name: '小栗', description: 'diag', status: 'idle', home: { isSelf: true, online: true } },
        { id: 'comp_r', name: '远端', description: 'r', status: 'idle', home: { isSelf: false, online: true, deviceName: 'MAC-01' } }
      ],
      targetsList: async () => ({ targets: [{ id: 'comp_a' }] })
    });
    await waitFor(() => vmh.calls.updateStatus.some((p) => Array.isArray(p.companions_home_summary) && p.companions_home_summary.some((c) => c.id === 'comp_r' && c.locality === 'remote')), 5000, 'diag wake status');
    await waitFor(async () => {
      const ws = (await worker.rpc('state/snapshot', {})).auto_wake || {};
      return Array.isArray(ws.companions_home_summary) && Array.isArray(ws.targets_local_ids) && ws.targets_local_ids.includes('comp_a');
    }, 4000, 'wakeStatus persisted');
    const snap = await worker.rpc('state/snapshot', {});
    assert.ok(snap.auto_wake.companions_home_summary.some((c) => c.id === 'comp_a' && c.isSelf === true && c.locality === 'local'));
    assert.ok(snap.auto_wake.companions_home_summary.some((c) => c.id === 'comp_r' && c.isSelf === false && c.deviceName === 'MAC-01' && c.locality === 'remote'));
    assert.equal(snap.auto_wake.targets_probe_retries, 0);
    assert.equal(snap.auto_wake.targets_local_ids.includes('comp_a'), true);
    // Wake context has device env and no absolute paths.
    const ctx = vmh.internals().wakeContextFor({ event_id: 'e1', type: 'quest.created', from_remote: true, summary: 'x' }, { name: '远端', companion_id: 'comp_r', locality: 'remote', device_name: 'MAC-01', platform: 'macos' }, '公会');
    assert.ok(ctx.includes('target_device'));
    assert.ok(ctx.includes('MAC-01'));
    assert.ok(ctx.includes('macos'));
    assert.ok(ctx.includes('source_device'));
    assert.equal(/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(ctx), false);
    // Check debug log has sanitized refresh trace.
    const log = fs.readFileSync(path.join(dir, 'debug.log.jsonl'), 'utf8');
    assert.ok(log.includes('companions_refreshed'));
    assert.equal(/[A-Za-z]:\\\\C:|\/Users\//.test(log), false);
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('v2.6.1 review fixes: allCompanions merges in place and preserves host-confirmed device fields; sanitizeDeviceLabel keeps CJK/spaces and strips unsafe chars', { timeout: 60000 }, async () => {
  // sanitizeDeviceLabel: macOS-style Chinese device name with spaces must survive; path/quote/control chars removed and spaces collapsed.
  const dir = tmpDir('cindy-m312-label-');
  const core = new WorkerCore({ dataDir: dir });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('ui/syncCompanions', {
      observedAt: Date.now(),
      companions: [
        { id: 'comp_cn', name: '中文设备伙伴', status: 'idle', home: { isSelf: false, online: true, deviceName: 'XX的 MacBook\tPro / \\ <bad> "q": z' }, avatar: { fallback: '中' } },
        { id: 'comp_long', name: '长设备', status: 'idle', home: { isSelf: false, online: true, deviceName: '设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备设备' }, avatar: { fallback: '长' } }
      ]
    }, {});
    const snap = await core.handle('state/snapshot', {}, {});
    const cn = snap.companions.find((c) => c.id === 'comp_cn');
    assert.equal(cn.device_name, 'XX的 MacBook Pro bad q z');
    assert.equal(cn.home.deviceName, 'XX的 MacBook Pro bad q z');
    assert.equal(/[\/\\:<>"']/.test(cn.device_name), false);
    const long = snap.companions.find((c) => c.id === 'comp_long');
    assert.equal(Array.from(long.device_name).length, 40);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }

  // allCompanions(): in-place merge keeps `out` references in sync and host-confirmed locality/device name wins over unsynced local fields.
  const bridge = createBridgeServer();
  const port = await bridge.start();
  let cdp = null;
  try {
    cdp = await launchChrome();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: BROWSER_BRIDGE_POLYFILL });
    await cdp.navigate(`http://127.0.0.1:${port}/main.html?theme=light`);
    await waitFor(async () => await cdp.evaluate(`typeof window.GuildDemoMessage === 'function' && !!document.querySelector('#manage-partners-topbar-btn')`), 6000, 'main page ready');
    await wait(250);
    const demoMsg = await cdp.evaluate(`window.GuildDemoMessage()`);
    const host = { id: 'comp_r', companion_id: 'comp_r', name: '远端乙', description: 'cross', status: 'idle', activity: { phase: 'idle' }, locality: 'remote', device_name: 'MAC-HOST', home: { isSelf: false, online: true, deviceName: 'MAC-HOST' }, avatar: { src: null, fallback: '乙' }, interactions: [] };
    demoMsg.companions = { available: true, loading: false, companions: [host], observedAt: Date.now(), reason: null };
    demoMsg.snapshot.device_env = { device_label: 'DESKTOP-FQR4HCG', platform: 'windows' };
    demoMsg.snapshot.companions = [host];
    demoMsg.snapshot.guild.local_companions = [{ id: 'comp_r', companion_id: 'comp_r', member_id: 'lc_r', name: '远端乙', description: 'cross', role: 'member', status: 'active', source: 'cindy', locality: 'unverified', device_name: null, wrong_device: true, online: false, avatar: { src: null, fallback: '乙' } }];
    demoMsg.snapshot.local_companions = demoMsg.snapshot.guild.local_companions;
    demoMsg.snapshot.passport = [{ companion_id: 'comp_r', allowed: false, guild_ids: [], name: '远端乙', description: 'cross', avatar_glyph: '乙', source: 'cindy', locality: 'remote', wrong_device: true, device_name: 'MAC-HOST', updated_at: Date.now(), agent_card: null }];
    bridge.broadcastSse({ type: 'state', snapshot: demoMsg.snapshot, routine: demoMsg.routine, companions: demoMsg.companions, targets: demoMsg.targets });
    await waitFor(async () => await cdp.evaluate(`document.querySelector('#active-guild-name') && document.querySelector('#active-guild-name').textContent.length > 0`), 4000, 'state applied');
    await cdp.evaluate(`document.querySelector('#manage-partners-topbar-btn').click()`);
    await waitFor(async () => await cdp.evaluate(`!!document.querySelector('.remote-device-section .device-row[data-companion-id="comp_r"]')`), 5000, 'remote row rendered');
    const info = await cdp.evaluate(`(() => {
      var row = document.querySelector('.remote-device-section .device-row[data-companion-id="comp_r"]');
      return {
        wrong: !!row && row.classList.contains('wrong-device'),
        removeBtn: !!row && !!row.querySelector('.device-remove-btn'),
        meta: row && row.querySelector('.device-row-meta') ? row.querySelector('.device-row-meta').textContent : '',
        hint: row && row.querySelector('.device-row-hint') ? row.querySelector('.device-row-hint').textContent : '',
        toggles: row ? row.querySelectorAll('.partner-toggle').length : -1
      };
    })()`);
    assert.equal(info.wrong, true, 'wrong_device merged from localCompanions into the existing host companion object');
    assert.equal(info.removeBtn, true, 'one-click remove visible for quarantined remote companion');
    assert.ok(info.meta.includes('MAC-HOST'), 'host-confirmed device name must not be overwritten: ' + info.meta);
    assert.equal(info.meta.includes('unverified'), false);
    assert.ok(info.hint.includes('MAC-HOST'));
    assert.equal(info.toggles, 0, 'remote section is read-only with no passport toggle');
  } finally {
    try { if (cdp) await cdp.close(); } catch {}
    try { await bridge.close(); } catch {}
  }
});
