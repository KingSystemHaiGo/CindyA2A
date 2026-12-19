'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { tmpDir, createRelay } = require('./helpers');
const { wait, waitFor, spawnWorker } = require('./worker-harness');
const { WorkerCore } = require('../plugin/node/worker.cjs');
const { HostedRelayManager, findCloudflared, detectLanAddress } = require('../plugin/lib/hosted-relay');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');

function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = 424242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = function (sig) { child.killed = true; child.killedWith = sig || 'SIGTERM'; try { child.emit('exit', 0); } catch { /* ignore */ } return true; };
  return child;
}

function memoryFs(existing) {
  const set = new Set(existing);
  return {
    constants: { X_OK: 1 },
    statSync(p) { if (set.has(p)) return { isFile: () => true }; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    accessSync(p) { if (!set.has(p)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
  };
}

function createMainHarness(opts = {}) {
  const calls = { rpc: [], confirm: [], toolResults: [], uiResponses: [] };
  let hostHandler = null;
  const channels = [];
  const uiPending = new Map();
  let uiSeq = 0;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; channels.push(this); }
    postMessage(data) {
      calls.uiResponses.push(data);
      if (data && data.type === 'ui/response' && data.reqId && uiPending.has(data.reqId)) {
        const p = uiPending.get(data.reqId);
        uiPending.delete(data.reqId);
        clearTimeout(p.timer);
        if (data.ok) p.resolve(data.result);
        else { const e = new Error(data.error || 'UI action failed'); e.code = data.code; p.reject(e); }
      }
    }
  }
  const confirmImpl = opts.confirm;
  const sandbox = {
    console,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 10)),
    clearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer,
    BroadcastChannel: MockBC,
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    cindy: {
      onHostMessage(fn) { hostHandler = fn; },
      async send(msg) { if (msg.type === 'tool-result') calls.toolResults.push(msg); return { ok: true, accepted: 1 }; },
      companions: { async list() { return { observedAt: Date.now(), companions: [] }; }, async watch() { return { subscriptionId: 's' }; } },
      ...(opts.targets ? { targets: opts.targets } : {}),
      ...(opts.tasks ? { tasks: typeof opts.tasks === 'function' ? opts.tasks() : opts.tasks } : {}),
      node: {
        async request(req) {
          calls.rpc.push(req);
          const handler = opts.rpc && opts.rpc[req.method];
          if (handler) {
            try { return { ok: true, result: await handler(req.params || {}) }; }
            catch (e) { return { ok: false, errorCode: e.code || 'E_TEST', message: e.message }; }
          }
          if (req.method === 'identity/bootstrapHost') return { ok: true, result: { identity_loaded: true } };
          if (req.method === 'relay/restore') return { ok: true, result: { restored: false } };
          if (req.method === 'diag/log') return { ok: true, result: { ok: true } };
          if (req.method === 'wake/updateStatus') return { ok: true, result: { ok: true } };
          if (req.method === 'state/snapshot') {
            return { ok: true, result: {
              identity: { member_id: 'm_t', fingerprint: 'fp' }, connection: { state: 'local' },
              guild: { id: 'g', name: '我的公会', members: [], local_companions: [] },
              profiles: {}, guilds: [], quests: [], memories: { l0: { entries: [] }, cards: [] },
              proposals: [], inbox: { items: [], pending_count: 0 }, settings: {}, artifacts: [], alerts: {}, activity: [], companions: [], unread_count: 0,
            } };
          }
          return { ok: true, result: { ok: true } };
        }
      }
    }
  };
  if (confirmImpl !== undefined) {
    sandbox.cindy.confirm = async (payload) => { calls.confirm.push(payload); return confirmImpl(payload); };
  }
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
  function sendUi(action, payload, timeoutMs = 2500) {
    const ch = channels.find((c) => c.name === 'cindy-a2a-ui') || channels[0];
    if (!ch) return Promise.reject(new Error('UI BroadcastChannel unavailable'));
    const reqId = 'ui_t_' + (++uiSeq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { uiPending.delete(reqId); reject(new Error('UI action timeout: ' + action)); }, timeoutMs);
      uiPending.set(reqId, { resolve, reject, timer });
      ch.onmessage({ data: { type: 'ui/request', reqId, action, payload: payload || {} } });
    });
  }
  return { sandbox, calls, internals: () => sandbox.__cindyA2aInternals, getHostHandler: () => hostHandler, sendUi };
}

async function toolCall(harness, tool, args) {
  const before = harness.calls.toolResults.length;
  harness.getHostHandler()({ type: 'tool-call', callId: 'call_' + tool + '_' + before, tool, args });
  await waitFor(() => harness.calls.toolResults.length > before, 2000, 'tool result for ' + tool);
  return harness.calls.toolResults[harness.calls.toolResults.length - 1];
}

test('v2.7 hosted relay manager: cloudflared detection, LAN fallback, tunnel spawn/cleanup and explicit-missing guidance', { timeout: 30000 }, async () => {
  // Cloudflared detection: PATH and common install paths per platform.
  const fsWin = memoryFs(['C:\\Tools\\cloudflared.exe', 'C:\\Program Files\\cloudflared\\cloudflared.exe']);
  assert.equal(findCloudflared({ platform: 'win32', env: { PATH: 'C:\\Windows;C:\\Tools' }, fsImpl: fsWin }), 'C:\\Tools\\cloudflared.exe');
  assert.equal(findCloudflared({ platform: 'win32', env: { PATH: 'C:\\Windows' }, fsImpl: fsWin }), 'C:\\Program Files\\cloudflared\\cloudflared.exe');
  const fsMac = memoryFs(['/opt/homebrew/bin/cloudflared']);
  assert.equal(findCloudflared({ platform: 'darwin', env: { PATH: '' }, fsImpl: fsMac }), '/opt/homebrew/bin/cloudflared');
  assert.equal(findCloudflared({ platform: 'darwin', env: { PATH: '/usr/local/bin' }, fsImpl: memoryFs([]) }), null);
  assert.equal(detectLanAddress({ a: [{ family: 'IPv4', address: '198.18.0.1', internal: false }, { family: 'IPv4', address: '192.168.3.7', internal: false }] }), '192.168.3.7');
  assert.equal(detectLanAddress({ a: [{ family: 'IPv4', address: '169.254.1.2', internal: false }, { family: 'IPv4', address: '10.0.0.9', internal: false }] }), '10.0.0.9');

  // LAN mode: real in-process relay, reachable /healthz, closed after stop.
  const dir = tmpDir('m27-hosted-');
  const lanMgr = new HostedRelayManager({ dataDir: dir, findCloudflared: () => null, lanAddress: '127.0.0.1' });
  try {
    const started = await lanMgr.start({ guildId: 'g_lan', mode: 'auto' });
    assert.equal(started.mode, 'lan');
    assert.equal(started.warning, 'PLAINTEXT_LAN_ONLY');
    assert.match(started.guidance, /cloudflared/);
    const port = new URL(started.local_origin).port;
    const h = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json());
    assert.equal(h.ok, true);
    assert.equal(h.guild_id, 'g_lan');
    assert.equal(Object.prototype.hasOwnProperty.call(h, 'streams'), false, 'public /healthz must not expose streams count');
    assert.equal(Object.prototype.hasOwnProperty.call(h, 'clients'), false, 'public /healthz must not expose clients count');
    const wrongAdmin = await fetch(`http://127.0.0.1:${port}/admin/token`, { method: 'POST', headers: { 'x-admin-token': 'wrong-token' }, body: '{}' });
    assert.equal(wrongAdmin.status, 403);
    await lanMgr.stop();
    await assert.rejects(() => fetch(`http://127.0.0.1:${port}/healthz`), /fetch failed|ECONNREFUSED/i);
  } finally { await lanMgr.stop().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); }

  // Explicit tunnel without cloudflared: clear error + guidance, never silently stuck.
  const missMgr = new HostedRelayManager({ dataDir: dir, findCloudflared: () => null });
  await assert.rejects(() => missMgr.start({ guildId: 'g_miss', mode: 'tunnel' }), (e) => e.code === 'E_CLOUDFLARED_MISSING' && String(e.data && e.data.guidance).includes('cloudflared'));

  // Auto with fake cloudflared: parses trycloudflare URL, pins wss public origin, kills child on stop.
  const fakeChild = makeFakeChild();
  const tunnelDir = tmpDir('m27-tunnel-');
  const tunnelMgr = new HostedRelayManager({
    dataDir: tunnelDir, findCloudflared: () => '/fake/cloudflared',
    spawn: () => { setTimeout(() => fakeChild.stderr.emit('data', 'INF |  https://demo-test-123.trycloudflare.com  |'), 10); return fakeChild; },
    tunnelTimeoutMs: 1000,
  });
  try {
    const st = await tunnelMgr.start({ guildId: 'g_tun', mode: 'auto' });
    assert.equal(st.mode, 'tunnel');
    assert.equal(st.public_origin, 'wss://demo-test-123.trycloudflare.com');
    assert.equal(st.plaintext_lan, false);
    assert.equal(st.tunnel_pid, 424242);
    await tunnelMgr.stop();
    assert.equal(fakeChild.killed, true, 'tunnel child must be killed on stop');
    assert.equal(tunnelMgr.snapshot().running, false);
    assert.equal(tunnelMgr.snapshot().tunnel_pid, null);
  } finally { await tunnelMgr.stop().catch(() => {}); fs.rmSync(tunnelDir, { recursive: true, force: true }); }

  // Default data dir must be plugin/Worker private state, never shared os.tmpdir().
  const defMgr = new HostedRelayManager({ findCloudflared: () => null, lanAddress: '127.0.0.1' });
  assert.equal(defMgr.baseDataDir.startsWith(os.tmpdir() + path.sep), false, 'hosted relay must not default to shared tmpdir');
  assert.match(defMgr.baseDataDir, /hosted-relay$/);

  // Auto tunnel failure must NOT silently downgrade to plaintext LAN; it must fail with explicit mode:"lan" guidance.
  const failingChild = makeFakeChild();
  const fbDir = tmpDir('m27-no-fallback-');
  const fbMgr = new HostedRelayManager({
    dataDir: fbDir, findCloudflared: () => '/fake/cloudflared', lanAddress: '127.0.0.1',
    spawn: () => { setTimeout(() => failingChild.emit('exit', 1), 5); return failingChild; },
    tunnelTimeoutMs: 1000,
  });
  try {
    await assert.rejects(() => fbMgr.start({ guildId: 'g_fb', mode: 'auto' }), (e) => {
      assert.match(String(e.code || ''), /^E_TUNNEL_/);
      assert.match(String(e.data && e.data.guidance), /mode: "lan"/);
      return true;
    });
    assert.equal(fbMgr.snapshot().running, false, 'no relay may be left running after denied downgrade');
    assert.notEqual(fbMgr.snapshot().mode, 'lan');
  } finally { await fbMgr.stop().catch(() => {}); fs.rmSync(fbDir, { recursive: true, force: true }); }
});

test('v2.7 WorkerCore hosted host/join closure: plan excludes remote, onboarding hint, hf fingerprint pin, companion release, relay cleanup', { timeout: 60000 }, async () => {
  const d1 = tmpDir('m27-core-host-');
  const d2 = tmpDir('m27-core-guest-');
  const host = new WorkerCore({ dataDir: d1 });
  const guest = new WorkerCore({ dataDir: d2 });
  try {
    await host.handle('identity/bootstrapLocal', {}, {});
    await host.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_host', name: '小王同学', description: 'host', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '王' } },
      { id: 'comp_host2', name: '小助手', description: 'host2', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '助' } },
      { id: 'comp_remote', name: '远端伙伴', description: 'r', status: 'idle', home: { isSelf: false, online: true, deviceName: 'MAC-01' }, avatar: { fallback: '远' } },
    ] }, {});
    // Onboarding hint: discovered local companions pending release vs current guild members.
    const roster0 = await host.handle('tool/guild_roster', {}, {});
    assert.equal(roster0.members.length, 0);
    assert.ok(roster0.onboarding_hint);
    assert.equal(roster0.onboarding_hint.pending_count, 2);
    assert.equal(roster0.onboarding_hint.discovered_local_companions[0].name, '小王同学');
    assert.match(roster0.members_note, /members/);
    assert.ok(!JSON.stringify(roster0.onboarding_hint).includes('远端伙伴'));
    host.hostedRelay = new HostedRelayManager({ dataDir: path.join(d1, 'hosted-relay'), findCloudflared: () => null, lanAddress: '127.0.0.1' });
    assert.equal(host.hostedRelay.baseDataDir, path.join(d1, 'hosted-relay'), 'worker hosted relay data dir must be inside Worker private data dir');
    // Direct host apply without plan token is rejected before any mutation.
    await assert.rejects(() => host.handle('tool/guild_host_invite', { mode: 'lan' }, {}), (e) => e.code === 'E_HOST_PLAN_REQUIRED');
    // Scoped release list: only the approved companion is shown and released.
    const plan = await host.handle('hosting/plan', { guild_name: '联调公会', mode: 'auto', release_companions: ['小王同学'] }, {});
    assert.equal(plan.mode, 'lan');
    assert.equal(plan.plaintext_lan, true);
    assert.deepEqual(plan.companions.map((c) => c.id), ['comp_host']);
    assert.ok(plan.plan_token && plan.plan_expires_at > Date.now());
    assert.match(plan.guidance, /cloudflared/);
    // Plan/apply mismatch is rejected and token is consumed.
    await assert.rejects(() => host.handle('tool/guild_host_invite', { plan_token: plan.plan_token, guild_name: '别的公会' }, {}), (e) => e.code === 'E_PLAN_MISMATCH');
    const plan2 = await host.handle('hosting/plan', { guild_name: '联调公会', mode: 'auto', release_companions: ['小王同学'] }, {});
    const hosted = await host.handle('tool/guild_host_invite', { plan_token: plan2.plan_token, guild_name: '联调公会', mode: 'auto', release_companions: ['小王同学'] }, {});
    assert.equal(hosted.ok, true);
    assert.notEqual(hosted.guild_id, 'local-guild', 'host creates a dedicated guild, not overwriting local-guild');
    assert.match(hosted.link, /#.*&hf=[a-f0-9]{16}/);
    assert.equal(hosted.host_fingerprint.length, 16);
    assert.equal(hosted.plaintext_lan, true);
    assert.deepEqual(hosted.released_companions.map((c) => c.id), ['comp_host']);
    assert.equal(hosted.hosted_relay.running, true);
    const rosterHost = await host.handle('tool/guild_roster', {}, {});
    assert.equal(rosterHost.members.length, 1);
    assert.ok(rosterHost.onboarding_hint, 'unreleased local companion still shows pending hint');
    assert.deepEqual(rosterHost.onboarding_hint.discovered_local_companions.map((c) => c.companion_id), ['comp_host2']);
    assert.equal(rosterHost.hosted_relay.running, true);

    // Guest: remote companion is blocked from release/plan, no join.
    await guest.handle('identity/bootstrapLocal', {}, {});
    await guest.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_mac', name: 'mac同学', description: 'm', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: 'm' } },
      { id: 'comp_far', name: '远端丙', description: 'f', status: 'idle', home: { isSelf: false, online: true, deviceName: 'OTHER' }, avatar: { fallback: 'f' } },
    ] }, {});
    await assert.rejects(() => guest.handle('join/plan', { link: hosted.link, as_companion: '远端丙' }, {}), (e) => e.code === 'E_REMOTE_COMPANION_NOT_LOCAL');
    // Managed join requires plan_token from join/plan; direct apply is rejected.
    await assert.rejects(() => guest.handle('tool/guild_join_invite', { link: hosted.link, as_companion: 'mac同学' }, {}), (e) => e.code === 'E_JOIN_PLAN_REQUIRED');
    // Tampered host fingerprint: join plan must fail closed and not connect.
    const tampered = hosted.link.replace(/&hf=[a-f0-9]+/, '&hf=' + '0'.repeat(16));
    await assert.rejects(() => guest.handle('join/plan', { link: tampered, as_companion: 'mac同学' }, {}), (e) => e.code === 'E_HOST_FINGERPRINT_MISMATCH');
    // P2-2: invites without hf/hk are rejected for managed join.
    const noFpLink = hosted.link.replace(/&hf=[^&]+/, '').replace(/&hk=[^&]+/, '');
    await assert.rejects(() => guest.handle('join/plan', { link: noFpLink, as_companion: 'mac同学' }, {}), (e) => e.code === 'E_HOST_FINGERPRINT_MISSING');
    // Real invite: plan shows companion + host fp + plaintext state + one-time plan_token.
    const jp = await guest.handle('join/plan', { link: hosted.link, as_companion: 'mac同学' }, {});
    assert.equal(jp.guild_name, '联调公会');
    assert.equal(jp.companion.name, 'mac同学');
    assert.equal(jp.host_fingerprint_short, hosted.host_fingerprint.slice(0, 8));
    assert.equal(jp.plaintext_lan, true);
    assert.equal(jp.requires_companion_release, true);
    assert.ok(jp.plan_token && jp.plan_expires_at > Date.now());
    const joined = await guest.handle('tool/guild_join_invite', { plan_token: jp.plan_token, link: hosted.link, as_companion: 'mac同学' }, {});
    assert.equal(joined.ok, true);
    assert.equal(joined.guild_id, hosted.guild_id);
    assert.equal(joined.companion_released.name, 'mac同学');
    // Plan token is single-use.
    await assert.rejects(() => guest.handle('tool/guild_join_invite', { plan_token: jp.plan_token, link: hosted.link, as_companion: 'mac同学' }, {}), (e) => e.code === 'E_JOIN_PLAN_REQUIRED');
    const guestRoster = await guest.handle('tool/guild_roster', {}, {});
    assert.equal(guestRoster.connection.state, 'connected');
    assert.ok(guestRoster.members.some((m) => (m.profile.display_name || '').includes('mac同学')));
    await waitFor(async () => {
      const hr = await host.handle('tool/guild_roster', {}, {});
      return hr.members.some((m) => (m.profile.display_name || '').includes('mac同学'));
    }, 5000, 'host receives guest companion');
    // Stopping hosted relay closes listening port and is idempotent.
    const localOrigin = hosted.hosted_relay.local_origin;
    await host.handle('relay/hostStop', {}, {});
    assert.equal(host.hostedRelay.snapshot().running, false);
    await assert.rejects(() => fetch(localOrigin.replace(/^ws/, 'http') + '/healthz'), /fetch failed|ECONNREFUSED/i);
    await host.hostedRelay.stop();
  } finally {
    await guest.handle('relay/leave', {}, {}).catch(() => {});
    await host.handle('relay/leave', {}, {}).catch(() => {});
    if (host.hostedRelay) await host.hostedRelay.stop().catch(() => {});
    fs.rmSync(d1, { recursive: true, force: true }); fs.rmSync(d2, { recursive: true, force: true });
  }
});

test('v2.7 worker process cleanup: closing stdin stops hosted relay and tunnel-less server', { timeout: 30000 }, async () => {
  const dir = tmpDir('m27-proc-');
  const w = spawnWorker(dir);
  try {
    await w.rpc('identity/bootstrapLocal', {});
    const procPlan = await w.rpc('hosting/plan', { mode: 'lan', guild_name: '进程清理测试' });
    assert.equal(procPlan.mode, 'lan');
    const hosted = await w.rpc('tool/guild_host_invite', { plan_token: procPlan.plan_token, mode: 'lan', guild_name: '进程清理测试' });
    assert.equal(hosted.ok, true);
    const localOrigin = hosted.hosted_relay.local_origin;
    const port = new URL(localOrigin).port;
    const h = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json());
    assert.equal(h.ok, true);
    await w.close();
    await waitFor(async () => {
      try { await fetch(`http://127.0.0.1:${port}/healthz`); return false; } catch { return true; }
    }, 4000, 'hosted relay port closed after worker exit');
  } finally {
    await w.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.7 main.js native confirm: fail-closed branches, one-click approval payload, remote never confirms, sanitization', { timeout: 30000 }, async () => {
  // 1) Host approval success + exact popup payload.
  const hostPlan = { ok: true, plan_token: 'hp_mock_1', guild_name: '联调公会', mode: 'tunnel', ttl_ms: 86400000, plaintext_lan: false, companions: [{ id: 'c1', name: '小王同学' }] };
  let hostApplyCount = 0;
  const h1 = createMainHarness({
    confirm: async () => ({ ok: true, confirmed: true }),
    rpc: {
      'hosting/plan': async () => hostPlan,
      'tool/guild_host_invite': async () => { hostApplyCount++; return { ok: true, hosted: true, link: 'http://x/j/g#t' }; },
    },
  });
  const res1 = await h1.internals().runManagedHost({ guild_name: '联调公会', mode: 'auto' });
  assert.equal(res1.ok, true);
  assert.equal(hostApplyCount, 1);
  assert.equal(h1.calls.confirm.length, 1);
  const cbody = h1.calls.confirm[0];
  assert.match(cbody.body, /联调公会/);
  assert.match(cbody.body, /wss:\/\/ 公网隧道/);
  assert.match(cbody.body, /小王同学/);
  assert.equal(cbody.confirmText, '开启联机');
  assert.equal(cbody.cancelText, '暂不');
  assert.ok(cbody.body.length <= 300 && cbody.confirmText.length <= 12);

  // 2) Tool-call surface success path.
  const hTool = createMainHarness({
    confirm: async () => ({ ok: true, confirmed: true }),
    rpc: {
      'hosting/plan': async () => hostPlan,
      'tool/guild_host_invite': async () => ({ ok: true, hosted: true }),
    },
  });
  const toolOk = await toolCall(hTool, 'guild_host_invite', { guild_name: '联调公会' });
  assert.equal(toolOk.ok, true);
  assert.equal(hTool.calls.confirm.length, 1);

  // 3) Confirmed:false / missing confirmed / ok:false codes / throw / unavailable → no apply, no re-popup.
  const branches = [
    ['declined', async () => ({ ok: true, confirmed: false }), 'E_CONFIRM_DECLINED'],
    ['missing-confirmed', async () => ({ ok: true }), 'E_CONFIRM_UNAVAILABLE'],
    ['busy', async () => ({ ok: false, errorCode: 'BUSY' }), 'E_CONFIRM_BUSY'],
    ['timeout-unavailable', async () => ({ ok: false, errorCode: 'UNAVAILABLE' }), 'E_CONFIRM_UNAVAILABLE'],
    ['lifecycle', async () => ({ ok: false, errorCode: 'LIFECYCLE_INVALIDATED' }), 'E_LIFECYCLE_INVALIDATED'],
    ['rate', async () => ({ ok: false, errorCode: 'RATE_LIMITED' }), 'E_CONFIRM_RATE_LIMITED'],
    ['throw', async () => { const e = new Error('boom'); e.code = 'INTERNAL'; throw e; }, 'E_CONFIRM_INTERNAL'],
  ];
  for (const [name, confirmImpl, expectCode] of branches) {
    let applied = 0;
    const h = createMainHarness({
      confirm: confirmImpl,
      rpc: {
        'hosting/plan': async () => hostPlan,
        'tool/guild_host_invite': async () => { applied++; return { ok: true }; },
      },
    });
    const r = await h.internals().runManagedHost({ guild_name: '联调公会' });
    assert.equal(r.ok, false, name);
    assert.equal(r.errorCode, expectCode, name);
    assert.equal(applied, 0, `${name}: apply must not run`);
    assert.equal(h.calls.confirm.length, 1, `${name}: no retry/popup loop`);
    if (name === 'lifecycle') assert.equal(r.lifecycle_invalidated, true, `${name}: v2.8 marks lifecycle invalidation explicitly`);
    if (name === 'declined' || name === 'lifecycle') assert.equal(h.internals().pendingApprovals().length, 0, `${name}: cancel / lifecycle invalidation is never queued`);
    else assert.equal(h.internals().pendingApprovals().length, 1, `${name}: unavailable confirmation goes to pending light queue`);
  }

  // 4) cindy.confirm unavailable (old host / no API) → fail closed.
  let applied4 = 0;
  const h4 = createMainHarness({
    rpc: {
      'hosting/plan': async () => hostPlan,
      'tool/guild_host_invite': async () => { applied4++; return { ok: true }; },
    },
  });
  const r4 = await h4.internals().runManagedHost({ guild_name: '联调公会' });
  assert.equal(r4.ok, false);
  assert.equal(r4.errorCode, 'E_CONFIRM_UNAVAILABLE');
  assert.equal(applied4, 0);
  assert.equal(h4.internals().pendingApprovals().length, 1);

  // 5) Join flow: combined confirmation text includes partner/guild/host fingerprint/relay/encryption.
  const joinPlan = {
    ok: true, plan_token: 'jp_mock_1', guild_id: 'g_join', guild_name: '联调公会', host_fingerprint: 'e8981036abcdef12', host_fingerprint_short: 'e8981036',
    relay_origin: 'wss://relay.example.com:443', relay_host: 'relay.example.com:443',
    encrypted: true, plaintext_lan: false, spki_fingerprint: null, companion: { id: 'c_mac', name: 'mac同学', locality: 'local' },
    requires_companion_release: true,
  };
  let joinApplied = 0;
  let joinArgs = null;
  const h5 = createMainHarness({
    confirm: async () => ({ ok: true, confirmed: true }),
    rpc: {
      'join/plan': async () => joinPlan,
      'tool/guild_join_invite': async (args) => { joinApplied++; joinArgs = args; return { ok: true, joined: true }; },
    },
  });
  const r5 = await h5.internals().runManagedJoin({ link: 'https://relay.example.com/j/g#tok', as_companion: 'mac同学' });
  assert.equal(r5.ok, true);
  assert.equal(joinApplied, 1);
  assert.equal(joinArgs.as_companion, 'mac同学');
  const jbody = h5.calls.confirm[0];
  assert.match(jbody.body, /允许本机伙伴「mac同学」外出/);
  assert.match(jbody.body, /联调公会/);
  assert.match(jbody.body, /e8981036/);
  assert.match(jbody.body, /relay\.example\.com:443/);
  assert.match(jbody.body, /wss 加密/);
  assert.equal(jbody.confirmText, '允许并加入');
  assert.equal(jbody.cancelText, '暂不');
  // Join cancel → no apply.
  let joinApplied2 = 0;
  const h6 = createMainHarness({
    confirm: async () => ({ ok: true, confirmed: false }),
    rpc: { 'join/plan': async () => joinPlan, 'tool/guild_join_invite': async () => { joinApplied2++; return { ok: true }; } },
  });
  const r6 = await h6.internals().runManagedJoin({ link: 'https://relay.example.com/j/g#tok', as_companion: 'mac同学' });
  assert.equal(r6.ok, false);
  assert.equal(r6.errorCode, 'E_CONFIRM_DECLINED');
  assert.equal(joinApplied2, 0);

  // 6) Remote companion blocked at plan → confirm is NEVER called, apply never runs.
  let remoteConfirm = 0;
  let remoteApplied = 0;
  const h7 = createMainHarness({
    confirm: async () => { remoteConfirm++; return { ok: true, confirmed: true }; },
    rpc: {
      'join/plan': async () => { const e = new Error('E_REMOTE_COMPANION_NOT_LOCAL: remote'); e.code = 'E_REMOTE_COMPANION_NOT_LOCAL'; throw e; },
      'tool/guild_join_invite': async () => { remoteApplied++; return { ok: true }; },
    },
  });
  await assert.rejects(() => h7.internals().runManagedJoin({ link: 'https://relay.example.com/j/g#tok', as_companion: '远端丙' }), (e) => e.code === 'E_REMOTE_COMPANION_NOT_LOCAL');
  assert.equal(remoteConfirm, 0, 'remote sync / remote companion must never trigger a popup');
  assert.equal(remoteApplied, 0);
  // Tool-call surface returns fail-closed errorCode.
  const remoteTool = await toolCall(h7, 'guild_join_invite', { link: 'https://relay.example.com/j/g#tok', as_companion: '远端丙' });
  assert.equal(remoteTool.ok, false);
  assert.equal(remoteTool.errorCode, 'E_REMOTE_COMPANION_NOT_LOCAL');
  assert.equal(remoteConfirm, 0);

  // 7) Sanitization strips control chars/newlines and clamps lengths.
  const h8 = createMainHarness({});
  const san = h8.internals().sanitizeConfirmLabel('  坏\n人\r\t名\u0000' + 'x'.repeat(500), 12);
  assert.equal(san.includes('\n'), false);
  assert.equal(san.includes('\u0000'), false);
  assert.ok(san.length <= 12);
});

test('v2.7 P0 plan lock: approved effective_mode cannot be silently downgraded to plaintext; tunnel failures fail closed with explicit lan guidance', { timeout: 45000 }, async () => {
  const d = tmpDir('m27-planlock-');
  const core = new WorkerCore({ dataDir: d });
  let hasCf = true;
  const failing = () => { const c = makeFakeChild(); setTimeout(() => c.emit('exit', 1), 5); return c; };
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_a', name: '甲伙伴', description: '', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '甲' } },
      { id: 'comp_b', name: '乙伙伴', description: '', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '乙' } },
    ] }, {});
    core.hostedRelay = new HostedRelayManager({
      dataDir: path.join(d, 'hosted-relay'), lanAddress: '127.0.0.1', tunnelTimeoutMs: 500,
      findCloudflared: () => (hasCf ? '/fake/cloudflared' : null),
      spawn: failing,
    });
    core.hostedRelay.findCloudflared = () => (hasCf ? '/fake/cloudflared' : null),
    core.hostedRelay.spawnImpl = failing;

    // Plan locks tunnel; if cloudflared disappears before apply, fail closed — never fallback to LAN.
    const planT = await core.handle('hosting/plan', { guild_name: '隧道公会', mode: 'auto', as_companion: '甲伙伴' }, {});
    assert.equal(planT.mode, 'tunnel');
    assert.equal(planT.plaintext_lan, false);
    assert.deepEqual(planT.companions.map((c) => c.name), ['甲伙伴']);
    hasCf = false;
    await assert.rejects(() => core.handle('tool/guild_host_invite', { plan_token: planT.plan_token, guild_name: '隧道公会', mode: 'auto', as_companion: '甲伙伴' }, {}), (e) => {
      assert.ok(['E_CLOUDFLARED_MISSING', 'E_HOSTED_RELAY'].includes(e.code), e.code);
      assert.match(String((e.data && e.data.guidance) || ''), /mode: "lan"|明文/);
      return true;
    });
    assert.equal(core.hostedRelay.snapshot().running, false);
    assert.equal(core.config.relay, null, 'no plaintext connection after denied downgrade');

    // Plan locks tunnel; cloudflared spawn fails => explicit failure with guidance, no LAN fallback, full rollback.
    hasCf = true;
    const beforeFailSnap = await core.handle('state/snapshot', {}, {});
    const beforeFailPassport = JSON.parse(JSON.stringify(beforeFailSnap.passport));
    const beforeFailRoster = await core.handle('tool/guild_roster', {}, {});
    const planT2 = await core.handle('hosting/plan', { guild_name: '隧道公会', mode: 'auto', as_companion: '甲伙伴' }, {});
    assert.equal(planT2.mode, 'tunnel');
    await assert.rejects(() => core.handle('tool/guild_host_invite', { plan_token: planT2.plan_token, guild_name: '隧道公会', mode: 'auto', as_companion: '甲伙伴' }, {}), (e) => {
      assert.match(String(e.code || ''), /^E_TUNNEL_/);
      assert.match(String((e.data && e.data.guidance) || ''), /mode: "lan"/);
      return true;
    });
    assert.equal(core.hostedRelay.snapshot().running, false);
    assert.equal(core.config.relay, null);
    const afterFailSnap = await core.handle('state/snapshot', {}, {});
    assert.equal(afterFailSnap.guild.id, 'local-guild', 'host tunnel failure must roll back active guild');
    assert.deepEqual(JSON.parse(JSON.stringify(afterFailSnap.passport)), beforeFailPassport, 'host tunnel failure must roll back passport');
    const afterFailRoster = await core.handle('tool/guild_roster', {}, {});
    assert.deepEqual(afterFailRoster.onboarding_hint, beforeFailRoster.onboarding_hint, 'onboarding_hint unchanged after failure');
    const gl = await core.handle('guild/list', {}, {});
    assert.equal(gl.guilds.some((g) => g.id !== 'local-guild'), false, 'failed host guild must not remain');

    // Explicit re-authorization with mode:"lan" produces a plaintext-approved plan and succeeds, releasing only selected partner.
    const planL = await core.handle('hosting/plan', { guild_name: '明文公会', mode: 'lan', as_companion: '乙伙伴' }, {});
    assert.equal(planL.mode, 'lan');
    assert.equal(planL.plaintext_lan, true);
    assert.deepEqual(planL.companions.map((c) => c.name), ['乙伙伴']);
    const lan = await core.handle('tool/guild_host_invite', { plan_token: planL.plan_token, guild_name: '明文公会', mode: 'lan', as_companion: '乙伙伴' }, {});
    assert.equal(lan.ok, true);
    assert.equal(lan.plaintext_lan, true);
    assert.deepEqual(lan.released_companions.map((c) => c.name), ['乙伙伴']);
    assert.equal(core.hostedRelay.snapshot().running, true);
    await core.handle('relay/leave', {}, {});
    assert.equal(core.hostedRelay.snapshot().running, false);
  } finally {
    await core.handle('relay/leave', {}, {}).catch(() => {});
    if (core.hostedRelay) await core.hostedRelay.stop().catch(() => {});
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('v2.7 pending approval queue closed loop: approve/reject actions, plan change recheck, host + join one-click, UI entry present', { timeout: 30000 }, async () => {
  // Host pending -> approve executes with fresh plan_token; pending list clears.
  let hostApplyArgs = null;
  let planCalls = 0;
  const h = createMainHarness({
    confirm: async () => ({ ok: false, errorCode: 'UNAVAILABLE' }),
    rpc: {
      'hosting/plan': async () => { planCalls++; return { ok: true, plan_token: 'hp_fresh_' + planCalls, guild_name: '联调公会', mode: 'tunnel', ttl_ms: 86400000, plaintext_lan: false, companions: [{ id: 'c1', name: '小王同学' }] }; },
      'tool/guild_host_invite': async (args) => { hostApplyArgs = args; return { ok: true, hosted: true, link: 'http://x/j/g#t' }; },
    },
  });
  const blocked = await h.internals().runManagedHost({ guild_name: '联调公会', mode: 'auto', as_companion: '小王同学' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, 'E_CONFIRM_UNAVAILABLE');
  let pending = h.internals().publicPendingApprovals();
  assert.equal(pending.length, 1);
  assert.match(pending[0].summary, /联调公会/);
  assert.equal(hostApplyArgs, null);
  const approved = await h.internals().approvePendingApproval(pending[0].id);
  assert.equal(approved.ok, true);
  assert.equal(approved.approved, true);
  assert.equal(hostApplyArgs.plan_token, 'hp_fresh_2', 'approval must use a fresh locked plan token');
  assert.equal(hostApplyArgs.as_companion, '小王同学');
  assert.equal(h.internals().publicPendingApprovals().length, 0);

  // Reject closes pending item without executing.
  let rejectedApply = 0;
  const h2 = createMainHarness({
    confirm: async () => ({ ok: false, errorCode: 'BUSY' }),
    rpc: {
      'hosting/plan': async () => ({ ok: true, plan_token: 'hp_r', guild_name: '联调公会', mode: 'lan', ttl_ms: 86400000, plaintext_lan: true, companions: [] }),
      'tool/guild_host_invite': async () => { rejectedApply++; return { ok: true }; },
    },
  });
  await h2.internals().runManagedHost({ guild_name: '联调公会', mode: 'lan' });
  const p2 = h2.internals().publicPendingApprovals()[0];
  const rej = await h2.internals().rejectPendingApproval(p2.id);
  assert.equal(rej.ok, true);
  assert.equal(rej.rejected, true);
  assert.equal(h2.internals().publicPendingApprovals().length, 0);
  assert.equal(rejectedApply, 0);
  assert.equal((await h2.internals().rejectPendingApproval(p2.id)).ok, false, 'reject is single-use');

  // Plan changed between pending and approve => E_PLAN_CHANGED, no apply, pending item updated and kept.
  let changedMode = 'lan';
  let changedApply = 0;
  let changedPlanCalls = 0;
  const h3 = createMainHarness({
    confirm: async () => ({ ok: false, errorCode: 'UNAVAILABLE' }),
    rpc: {
      'hosting/plan': async () => {
        changedPlanCalls++;
        return { ok: true, plan_token: 'hp_chg_' + changedPlanCalls, guild_name: '联调公会', mode: changedPlanCalls === 1 ? changedMode : 'tunnel', ttl_ms: 86400000, plaintext_lan: changedPlanCalls === 1, companions: [] };
      },
      'tool/guild_host_invite': async () => { changedApply++; return { ok: true }; },
    },
  });
  await h3.internals().runManagedHost({ guild_name: '联调公会', mode: 'auto' });
  const p3 = h3.internals().publicPendingApprovals()[0];
  assert.match(p3.summary, /明文|lan|ws/i);
  const changed = await h3.internals().approvePendingApproval(p3.id);
  assert.equal(changed.ok, false);
  assert.equal(changed.errorCode, 'E_PLAN_CHANGED');
  assert.equal(changedApply, 0);
  const pendingAfter = h3.internals().publicPendingApprovals();
  assert.equal(pendingAfter.length, 1);
  assert.match(pendingAfter[0].summary, /隧道|wss/i);

  // Join pending -> approve runs fresh plan + join apply; reject path closes without apply.
  let joinApply = 0;
  const joinPlanObj = { ok: true, plan_token: 'jp_mock_2', guild_id: 'g_j', guild_name: '联调公会', host_fingerprint: '12345678abcdef00', host_fingerprint_short: '12345678', relay_origin: 'wss://relay.example.com:443', relay_host: 'relay.example.com:443', encrypted: true, plaintext_lan: false, spki_fingerprint: null, companion: { id: 'c_mac', name: 'mac同学', locality: 'local' }, requires_companion_release: true };
  const h4 = createMainHarness({
    confirm: async () => ({ ok: false, errorCode: 'UNAVAILABLE' }),
    rpc: {
      'join/plan': async () => joinPlanObj,
      'tool/guild_join_invite': async () => { joinApply++; return { ok: true, joined: true }; },
    },
  });
  await h4.internals().runManagedJoin({ link: 'https://relay.example.com/j/g#tok', as_companion: 'mac同学' });
  const p4 = h4.internals().publicPendingApprovals()[0];
  assert.match(p4.summary, /mac同学/);
  const joined = await h4.internals().approvePendingApproval(p4.id);
  assert.equal(joined.ok, true);
  assert.equal(joinApply, 1);
  assert.equal(h4.internals().publicPendingApprovals().length, 0);

  // Static UI: visible pending-approvals bar + approve/reject actions wired in main UI.
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'main.html'), 'utf8');
  assert.ok(html.includes('id="pending-approvals-bar"'));
  const ui = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'main-ui.js'), 'utf8');
  assert.ok(ui.includes("'confirmApprovals/approve'") && ui.includes("'confirmApprovals/reject'") && ui.includes('renderPendingApprovals'));
});

test('v2.7 P1-1 join plan lock: swapping local companion list before confirm triggers E_PLAN_MISMATCH and never releases another partner', { timeout: 45000 }, async () => {
  const dh = tmpDir('m27-join-drift-h-');
  const dg = tmpDir('m27-join-drift-g-');
  const host = new WorkerCore({ dataDir: dh });
  const guest = new WorkerCore({ dataDir: dg });
  try {
    await host.handle('identity/bootstrapLocal', {}, {});
    await host.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'h1', name: '房主伙伴', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '房' } },
    ] }, {});
    host.hostedRelay = new HostedRelayManager({ dataDir: path.join(dh, 'hosted-relay'), findCloudflared: () => null, lanAddress: '127.0.0.1' });
    const hp = await host.handle('hosting/plan', { guild_name: '漂移测试公会', mode: 'lan', as_companion: '房主伙伴' }, {});
    const hosted = await host.handle('tool/guild_host_invite', { plan_token: hp.plan_token, guild_name: '漂移测试公会', mode: 'lan', as_companion: '房主伙伴' }, {});
    assert.equal(hosted.ok, true);

    await guest.handle('identity/bootstrapLocal', {}, {});
    await guest.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_mac', name: 'mac同学', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: 'm' } },
    ] }, {});
    const gplan = await guest.handle('join/plan', { link: hosted.link }, {});
    assert.equal(gplan.companion.id, 'comp_mac');
    assert.ok(gplan.plan_token);
    // Red-team repro: before confirm, mac becomes remote and a different local partner appears.
    await guest.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_mac', name: 'mac同学', status: 'idle', home: { isSelf: false, online: true, deviceName: 'OTHER' }, avatar: { fallback: 'm' } },
      { id: 'comp_other', name: '别的伙伴', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '别' } },
    ] }, {});
    await assert.rejects(() => guest.handle('tool/guild_join_invite', { plan_token: gplan.plan_token, link: hosted.link }, {}), (e) => e.code === 'E_PLAN_MISMATCH');
    const snap = await guest.handle('state/snapshot', {}, {});
    assert.equal(snap.guild.id, 'local-guild');
    assert.equal(guest.passport['comp_other'], undefined, 'new local partner must never be silently released');
    assert.equal(guest.passport['comp_mac'], undefined, 'old displayed partner must not be released either');
    assert.equal(guest.guilds[hosted.guild_id], undefined, 'target guild must not be created on plan mismatch');
    // Token is consumed after first mismatch; later attempts need a fresh plan/confirm.
    await assert.rejects(() => guest.handle('tool/guild_join_invite', { plan_token: gplan.plan_token, link: hosted.link, as_companion: '别的伙伴' }, {}), (e) => e.code === 'E_JOIN_PLAN_REQUIRED');
  } finally {
    await guest.handle('relay/leave', {}, {}).catch(() => {});
    await host.handle('relay/leave', {}, {}).catch(() => {});
    if (host.hostedRelay) await host.hostedRelay.stop().catch(() => {});
    fs.rmSync(dh, { recursive: true, force: true }); fs.rmSync(dg, { recursive: true, force: true });
  }
});

test('v2.7 P1-2 rollback: host tunnel failure, join E_TOKEN_USED and host fingerprint failure leave active guild/passport/onboarding_hint untouched', { timeout: 60000 }, async () => {
  // --- Join E_TOKEN_USED rollback ---
  const dh = tmpDir('m27-rb-h-');
  const da = tmpDir('m27-rb-a-');
  const db = tmpDir('m27-rb-b-');
  const host = new WorkerCore({ dataDir: dh });
  const guestA = new WorkerCore({ dataDir: da });
  const guestB = new WorkerCore({ dataDir: db });
  try {
    await host.handle('identity/bootstrapLocal', {}, {});
    await host.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'h1', name: '房主', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '房' } },
    ] }, {});
    host.hostedRelay = new HostedRelayManager({ dataDir: path.join(dh, 'hosted-relay'), findCloudflared: () => null, lanAddress: '127.0.0.1' });
    const hp = await host.handle('hosting/plan', { guild_name: '回滚测试公会', mode: 'lan' }, {});
    const hosted = await host.handle('tool/guild_host_invite', { plan_token: hp.plan_token, guild_name: '回滚测试公会', mode: 'lan' }, {});
    assert.equal(hosted.ok, true);

    await guestB.handle('identity/bootstrapLocal', {}, {});
    await guestB.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_b', name: '乙伙伴', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '乙' } },
    ] }, {});
    const snapB0 = await guestB.handle('state/snapshot', {}, {});
    const rosterB0 = await guestB.handle('tool/guild_roster', {}, {});
    const passportB0 = JSON.parse(JSON.stringify(snapB0.passport));
    const guildsB0 = await guestB.handle('guild/list', {}, {});
    const planB = await guestB.handle('join/plan', { link: hosted.link, as_companion: '乙伙伴' }, {});

    // guestA consumes the one-time invite token first.
    await guestA.handle('identity/bootstrapLocal', {}, {});
    await guestA.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_a', name: '甲伙伴', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '甲' } },
    ] }, {});
    const planA = await guestA.handle('join/plan', { link: hosted.link, as_companion: '甲伙伴' }, {});
    const joinA = await guestA.handle('tool/guild_join_invite', { plan_token: planA.plan_token, link: hosted.link, as_companion: '甲伙伴' }, {});
    assert.equal(joinA.ok, true);

    await assert.rejects(() => guestB.handle('tool/guild_join_invite', { plan_token: planB.plan_token, link: hosted.link, as_companion: '乙伙伴' }, {}), (e) => e.code === 'E_TOKEN_USED');
    const snapB1 = await guestB.handle('state/snapshot', {}, {});
    const rosterB1 = await guestB.handle('tool/guild_roster', {}, {});
    const guildsB1 = await guestB.handle('guild/list', {}, {});
    assert.equal(snapB1.guild.id, 'local-guild', 'join failure must restore original active guild');
    assert.deepEqual(JSON.parse(JSON.stringify(snapB1.passport)), passportB0, 'join failure must restore passport exactly');
    assert.deepEqual(rosterB1.onboarding_hint, rosterB0.onboarding_hint, 'onboarding_hint must be unchanged after failed join');
    assert.deepEqual(guildsB1.guilds.map((g) => g.id), guildsB0.guilds.map((g) => g.id), 'failed target guild must not remain');
    assert.equal(guestB.passport['comp_b'], undefined, 'failed join must not leave released passport entry');

    // --- Join host fingerprint failure rollback (late failure after connect/admission, before release) ---
    const host2 = new WorkerCore({ dataDir: tmpDir('m27-rb-h2-') });
    const dg2 = tmpDir('m27-rb-g2-');
    const guestC = new WorkerCore({ dataDir: dg2 });
    try {
      await host2.handle('identity/bootstrapLocal', {}, {});
      await host2.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
        { id: 'h2', name: '房主二', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '二' } },
      ] }, {});
      host2.hostedRelay = new HostedRelayManager({ dataDir: path.join(host2.dataDir, 'hosted-relay'), findCloudflared: () => null, lanAddress: '127.0.0.1' });
      const hp2 = await host2.handle('hosting/plan', { guild_name: '指纹失败公会', mode: 'lan' }, {});
      const hosted2 = await host2.handle('tool/guild_host_invite', { plan_token: hp2.plan_token, guild_name: '指纹失败公会', mode: 'lan' }, {});
      assert.equal(hosted2.ok, true);
      await guestC.handle('identity/bootstrapLocal', {}, {});
      await guestC.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
        { id: 'comp_c', name: '丙伙伴', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '丙' } },
      ] }, {});
      const snapC0 = await guestC.handle('state/snapshot', {}, {});
      const rosterC0 = await guestC.handle('tool/guild_roster', {}, {});
      const passportC0 = JSON.parse(JSON.stringify(snapC0.passport));
      const guildsC0 = await guestC.handle('guild/list', {}, {});
      // Build a self-consistent fake host fingerprint/pubkey pair in the invite; real host pubkey differs.
      const kp = crypto.generateKeyPairSync('ed25519');
      const fakePubB64 = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
      const fakeHf = crypto.createHash('sha256').update(Buffer.from(fakePubB64, 'base64')).digest('hex').slice(0, 16);
      const fakeHk = Buffer.from(fakePubB64, 'utf8').toString('base64url');
      const fakeLink = hosted2.link.replace(/&hf=[^&]+/, '&hf=' + fakeHf).replace(/&hk=[^&]+/, '&hk=' + fakeHk);
      const planC = await guestC.handle('join/plan', { link: fakeLink, as_companion: '丙伙伴' }, {});
      assert.equal(planC.host_fingerprint_short, fakeHf.slice(0, 8));
      await assert.rejects(() => guestC.handle('tool/guild_join_invite', { plan_token: planC.plan_token, link: fakeLink, as_companion: '丙伙伴' }, {}), (e) => e.code === 'E_HOST_FINGERPRINT_MISMATCH');
      const snapC1 = await guestC.handle('state/snapshot', {}, {});
      const rosterC1 = await guestC.handle('tool/guild_roster', {}, {});
      const guildsC1 = await guestC.handle('guild/list', {}, {});
      assert.equal(snapC1.guild.id, 'local-guild', 'fingerprint failure must restore original active guild');
      assert.deepEqual(JSON.parse(JSON.stringify(snapC1.passport)), passportC0, 'fingerprint failure must restore passport before release');
      assert.deepEqual(rosterC1.onboarding_hint, rosterC0.onboarding_hint, 'onboarding_hint unchanged after fingerprint failure');
      assert.deepEqual(guildsC1.guilds.map((g) => g.id), guildsC0.guilds.map((g) => g.id));
      assert.equal(guestC.passport['comp_c'], undefined);
    } finally {
      await guestC.handle('relay/leave', {}, {}).catch(() => {});
      await host2.handle('relay/leave', {}, {}).catch(() => {});
      if (host2.hostedRelay) await host2.hostedRelay.stop().catch(() => {});
      fs.rmSync(host2.dataDir, { recursive: true, force: true }); fs.rmSync(dg2, { recursive: true, force: true });
    }
  } finally {
    await guestA.handle('relay/leave', {}, {}).catch(() => {});
    await guestB.handle('relay/leave', {}, {}).catch(() => {});
    await host.handle('relay/leave', {}, {}).catch(() => {});
    if (host.hostedRelay) await host.hostedRelay.stop().catch(() => {});
    for (const d of [dh, da, db]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('v2.7 P1-3 cloudflared lifecycle: SIGTERM-ignoring child gets SIGKILL; mid-run tunnel exit marks error/stopped with warning', { timeout: 30000 }, async () => {
  // SIGTERM ignored -> must escalate to SIGKILL after grace timeout.
  const signals = [];
  const stubborn = new EventEmitter();
  stubborn.pid = 777001;
  stubborn.stdout = new EventEmitter();
  stubborn.stderr = new EventEmitter();
  stubborn.exitCode = null;
  stubborn.signalCode = null;
  stubborn.kill = (sig) => {
    signals.push(sig);
    if (sig === 'SIGKILL') setTimeout(() => stubborn.emit('exit', null, 'SIGKILL'), 5);
    return true;
  };
  const d1 = tmpDir('m27-p1-3-a-');
  const mgr1 = new HostedRelayManager({
    dataDir: d1, findCloudflared: () => '/fake/cloudflared', tunnelTimeoutMs: 500, stopGraceMs: 60,
    spawn: () => { setTimeout(() => stubborn.stderr.emit('data', 'INF | https://stubborn-test.trycloudflare.com |'), 5); return stubborn; },
  });
  try {
    const st = await mgr1.start({ guildId: 'g_sig', mode: 'tunnel' });
    assert.equal(st.public_origin, 'wss://stubborn-test.trycloudflare.com');
    await mgr1.stop();
    assert.ok(signals.includes('SIGTERM'), 'stop should first try SIGTERM');
    assert.ok(signals.includes('SIGKILL'), 'SIGTERM-ignoring child must be escalated to SIGKILL');
    assert.ok(signals.indexOf('SIGKILL') > signals.indexOf('SIGTERM'));
    assert.equal(mgr1.snapshot().running, false);
    assert.equal(mgr1.snapshot().tunnel_pid, null);
  } finally { await mgr1.stop().catch(() => {}); fs.rmSync(d1, { recursive: true, force: true }); }

  // Tunnel exits after ready -> state must no longer pretend running; warning/guidance recorded.
  const runtimeChild = new EventEmitter();
  runtimeChild.pid = 777002;
  runtimeChild.stdout = new EventEmitter();
  runtimeChild.stderr = new EventEmitter();
  runtimeChild.exitCode = null;
  runtimeChild.signalCode = null;
  runtimeChild.kill = (sig) => { try { runtimeChild.emit('exit', 0, sig); } catch { /* ignore */ } return true; };
  const changes = [];
  const d2 = tmpDir('m27-p1-3-b-');
  const mgr2 = new HostedRelayManager({
    dataDir: d2, findCloudflared: () => '/fake/cloudflared', tunnelTimeoutMs: 500, stopGraceMs: 60,
    onStateChange: (snap) => changes.push(snap),
    spawn: () => { setTimeout(() => runtimeChild.stderr.emit('data', 'INF | https://runtime-exit-test.trycloudflare.com |'), 5); return runtimeChild; },
  });
  try {
    const st = await mgr2.start({ guildId: 'g_rt', mode: 'tunnel' });
    assert.equal(st.running, true);
    assert.equal(st.public_origin, 'wss://runtime-exit-test.trycloudflare.com');
    runtimeChild.emit('exit', 7, null);
    await waitFor(() => mgr2.snapshot().running === false, 1000, 'tunnel runtime exit state update');
    const snap = mgr2.snapshot();
    assert.equal(snap.state, 'error');
    assert.equal(snap.running, false);
    assert.equal(snap.public_origin, null);
    assert.equal(snap.warning, 'TUNNEL_EXITED');
    assert.match(snap.guidance, /中途退出/);
    assert.ok(changes.some((x) => x && x.warning === 'TUNNEL_EXITED'), 'onStateChange must be notified with warning');
  } finally { await mgr2.stop().catch(() => {}); fs.rmSync(d2, { recursive: true, force: true }); }
});

test('v2.7 P2-6 onboarding_hint excludes paused partners and clearly separates passport release from new cross-machine guild', async () => {
  const d = tmpDir('m27-p2-6-');
  const core = new WorkerCore({ dataDir: d });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_pending', name: '待放行甲', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '甲' } },
      { id: 'comp_paused', name: '已暂停乙', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '乙' } },
    ] }, {});
    // Add paused companion to the current guild then pause it (passport guild membership removed by design).
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_paused', name: '已暂停乙', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '乙' } } }, {});
    await core.handle('guild/setLocalCompanionStatus', { id: 'comp_paused', status: 'paused' }, {});
    const roster = await core.handle('tool/guild_roster', {}, {});
    assert.ok(roster.onboarding_hint);
    assert.deepEqual(roster.onboarding_hint.discovered_local_companions.map((c) => c.companion_id), ['comp_pending']);
    assert.equal(JSON.stringify(roster.onboarding_hint).includes('已暂停乙'), false, 'paused partner must be excluded from onboarding_hint');
    assert.match(roster.onboarding_hint.message, /不需要开启中继/);
    assert.match(roster.onboarding_hint.message, /新建跨机联机公会/);
    assert.ok(roster.onboarding_hint.next_actions.some((a) => /外出伙伴护照/.test(a)));
    assert.ok(roster.onboarding_hint.next_actions.some((a) => /guild_host_invite/.test(a)));
    // Host plan default release also skips paused partner; explicit selection is rejected.
    core.hostedRelay = new HostedRelayManager({ dataDir: path.join(d, 'hosted-relay'), findCloudflared: () => null, lanAddress: '127.0.0.1' });
    const plan = await core.handle('hosting/plan', { guild_name: '暂停过滤', mode: 'lan' }, {});
    assert.deepEqual(plan.companions.map((c) => c.id), ['comp_pending']);
    await assert.rejects(() => core.handle('hosting/plan', { guild_name: '暂停过滤', mode: 'lan', as_companion: '已暂停乙' }, {}), (e) => e.code === 'E_COMPANION_PAUSED');
  } finally {
    await core.handle('relay/leave', {}, {}).catch(() => {});
    if (core.hostedRelay) await core.hostedRelay.stop().catch(() => {});
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('v2.7 P1-A legacy UI actions relay/join, relay/host and relay/mintInvite cannot bypass native confirmation', { timeout: 30000 }, async () => {
  const joinPlan = {
    ok: true, plan_token: 'jp_ui_1', guild_id: 'g_ui', guild_name: '联调公会', host_fingerprint: 'aabbccdd11223344', host_fingerprint_short: 'aabbccdd',
    relay_origin: 'wss://relay.example.com:443', relay_host: 'relay.example.com:443', encrypted: true, plaintext_lan: false, spki_fingerprint: null,
    companion: { id: 'c_mac', name: 'mac同学', locality: 'local' }, requires_companion_release: true,
  };
  const hostPlan = {
    ok: true, plan_token: 'hp_ui_1', guild_name: '手动联机公会', mode: 'custom', ttl_ms: 86400000, plaintext_lan: false,
    relay_origin: 'wss://relay.example.com:443', spki_fingerprint: null, transport: '自定义中继 wss:// 加密',
    companions: [{ id: 'c_local', name: '本机伙伴' }], companion_count: 1,
  };
  // Declined confirmation -> zero worker apply calls for all legacy UI action names.
  const counters = { joinApply: 0, hostApply: 0, mintApply: 0, legacyJoin: 0, legacyHost: 0 };
  const h = createMainHarness({
    confirm: async () => ({ ok: true, confirmed: false }),
    rpc: {
      'join/plan': async () => joinPlan,
      'hosting/plan': async () => hostPlan,
      'tool/guild_join_invite': async () => { counters.joinApply++; return { ok: true }; },
      'tool/guild_host_invite': async () => { counters.hostApply++; return { ok: true }; },
      'relay/mintInvite': async () => { counters.mintApply++; return { ok: true }; },
      'relay/join': async () => { counters.legacyJoin++; return { ok: true }; },
      'relay/host': async () => { counters.legacyHost++; return { ok: true }; },
    },
  });
  const rJoin = await h.sendUi('relay/join', { link: 'https://relay.example.com/j/g#tok', confirmedOrigin: 'wss://relay.example.com' });
  assert.equal(rJoin.ok, false);
  assert.equal(rJoin.errorCode, 'E_CONFIRM_DECLINED');
  assert.equal(counters.joinApply, 0);
  assert.equal(counters.legacyJoin, 0, 'legacy relay/join must not call worker directly');
  assert.equal(h.calls.confirm.length, 1);

  const rHost = await h.sendUi('relay/host', { origin: 'wss://relay.example.com', adminToken: 'admin-secret-token', spkiFingerprint: '' });
  assert.equal(rHost.ok, false);
  assert.equal(rHost.errorCode, 'E_CONFIRM_DECLINED');
  assert.equal(counters.hostApply, 0);
  assert.equal(counters.legacyHost, 0, 'legacy relay/host must not call worker directly');
  assert.equal(h.calls.confirm.length, 2);
  assert.equal(h.calls.confirm[1].body.includes('admin-secret-token'), false, 'admin token must never appear in popup');
  assert.match(h.calls.confirm[1].body, /自定义中继/);

  const rMint = await h.sendUi('relay/mintInvite', { origin: 'wss://relay.example.com', adminToken: 'admin-secret-token' });
  assert.equal(rMint.ok, false);
  assert.equal(rMint.errorCode, 'E_CONFIRM_DECLINED');
  assert.equal(counters.mintApply, 0);
  assert.equal(h.calls.confirm.length, 3);

  // Approved confirmation -> managed apply runs once, still never direct legacy worker actions.
  const h2 = createMainHarness({
    confirm: async () => ({ ok: true, confirmed: true }),
    rpc: {
      'join/plan': async () => joinPlan,
      'hosting/plan': async (params) => { h2.planParams = params; return hostPlan; },
      'tool/guild_join_invite': async (params) => { h2.joinArgs = params; return { ok: true, joined: true }; },
      'tool/guild_host_invite': async (params) => { h2.hostArgs = params; return { ok: true, hosted: true, link: 'http://x/j/g#t' }; },
      'relay/join': async () => { counters.legacyJoin++; return { ok: true }; },
      'relay/host': async () => { counters.legacyHost++; return { ok: true }; },
    },
  });
  const rJoin2 = await h2.sendUi('relay/join', { link: 'https://relay.example.com/j/g#tok', confirmedOrigin: 'wss://relay.example.com' });
  assert.equal(rJoin2.ok, true);
  assert.equal(h2.joinArgs.plan_token, 'jp_ui_1');
  assert.equal(counters.legacyJoin, 0);
  assert.equal((await h2.sendUi('relay/host', { origin: 'wss://relay.example.com', adminToken: 'admin-secret-token' })).ok, true);
  assert.equal(h2.planParams.mode, 'custom');
  assert.equal(h2.planParams.origin, 'wss://relay.example.com');
  assert.equal(h2.planParams.adminToken, 'admin-secret-token');
  assert.equal(h2.hostArgs.plan_token, 'hp_ui_1');
  assert.equal(counters.legacyHost, 0);
});

test('v2.7 P1-B companion ownership guard: forged source custom cannot whitelist remote/unverified IDs or override host-discovered locality', async () => {
  const d = tmpDir('m27-p1b-');
  const core = new WorkerCore({ dataDir: d });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_remote', name: '远端乙', status: 'idle', home: { isSelf: false, online: true, deviceName: 'MAC-01' }, avatar: { fallback: '远' } },
      { id: 'comp_unk', name: '未核验丙', status: 'idle', home: null, locality: 'unverified', locality_source: 'probe_failed', avatar: { fallback: '丙' } },
      { id: 'comp_local', name: '本机甲', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '甲' } },
    ] }, {});
    // Forged passport/set with source custom on known remote/unverified IDs must be rejected.
    await assert.rejects(() => core.handle('passport/set', { companion_id: 'comp_remote', allowed: true, guild_ids: ['local-guild'], companion: { name: '远端乙', source: 'custom', locality: 'local', home: { isSelf: true, online: true } } }, {}), (e) => e.code === 'E_REMOTE_COMPANION_NOT_LOCAL');
    await assert.rejects(() => core.handle('passport/set', { companion_id: 'comp_unk', allowed: true, guild_ids: ['local-guild'], companion: { name: '未核验丙', source: 'custom', locality: 'local' } }, {}), (e) => e.code === 'E_COMPANION_DEVICE_UNVERIFIED');
    // addLocalCompanion forged custom source also honors registry first.
    await assert.rejects(() => core.handle('guild/addLocalCompanion', { companion: { id: 'comp_remote', name: '远端乙', source: 'custom', home: { isSelf: false, online: true, deviceName: 'MAC-01' } } }, {}), (e) => e.code === 'E_REMOTE_COMPANION_NOT_LOCAL');
    // _relayJoin release_companions must ignore caller-supplied source custom and reject known remote before connecting.
    await assert.rejects(() => core.handle('relay/join', { link: 'http://127.0.0.1:1/j/g#tok', confirmedOrigin: 'ws://127.0.0.1:1', release_companions: [{ id: 'comp_remote', name: '远端乙', source: 'custom', home: { isSelf: true, online: true } }] }, {}), (e) => e.code === 'E_REMOTE_COMPANION_NOT_LOCAL');
    // Unknown unregistered custom id in passport/set is rejected (custom whitelist must be internally registered).
    await assert.rejects(() => core.handle('passport/set', { companion_id: 'unknown_remote_id', allowed: true, guild_ids: ['local-guild'], companion: { name: '幽灵', source: 'custom', locality: 'local' } }, {}), (e) => e.code === 'E_COMPANION_DEVICE_UNVERIFIED');
    // Legitimate internal custom companion registration still works and can be allowed.
    const addCustom = await core.handle('guild/addLocalCompanion', { companion: { id: 'custom_ok', name: '自定义伙伴', source: 'custom', avatar: { fallback: '自' } } }, {});
    assert.equal(addCustom.ok, true);
    const passCustom = await core.handle('passport/set', { companion_id: 'custom_ok', allowed: true, guild_ids: ['local-guild'], companion: { name: '自定义伙伴', source: 'cindy' } }, {});
    assert.equal(passCustom.ok, true);
    // Stale passport locality 'local' must not override latest host discovery 'remote'.
    core.passport['comp_remote'] = { companion_id: 'comp_remote', allowed: true, guild_ids: ['local-guild'], name: '远端乙', source: 'cindy', locality: 'local', wrong_device: false, device_unverified: false, updated_at: Date.now() };
    core.passport['comp_unk'] = { companion_id: 'comp_unk', allowed: true, guild_ids: ['local-guild'], name: '未核验丙', source: 'custom', locality: 'local', wrong_device: false, device_unverified: false, updated_at: Date.now() };
    core.hostedRelay = new HostedRelayManager({ dataDir: path.join(d, 'hosted-relay'), findCloudflared: () => null, lanAddress: '127.0.0.1' });
    const plan = await core.handle('hosting/plan', { guild_name: '归属校验', mode: 'lan' }, {});
    assert.deepEqual(plan.companions.map((c) => c.id).sort(), ['comp_local', 'custom_ok']);
    assert.equal(plan.companions.some((c) => c.id === 'comp_remote' || c.id === 'comp_unk'), false);
    await assert.rejects(() => core.handle('hosting/plan', { guild_name: '归属校验', mode: 'lan', as_companion: 'comp_remote' }, {}), (e) => e.code === 'E_REMOTE_COMPANION_NOT_LOCAL');
    await assert.rejects(() => core.handle('hosting/plan', { guild_name: '归属校验', mode: 'lan', as_companion: 'comp_unk' }, {}), (e) => e.code === 'E_COMPANION_DEVICE_UNVERIFIED');
  } finally {
    await core.handle('relay/leave', {}, {}).catch(() => {});
    if (core.hostedRelay) await core.hostedRelay.stop().catch(() => {});
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('v2.7 P2 hard cases: requires_companion_release drift blocks, Bidi/zero-width stripped, LAN non-loopback /admin/* returns 403', { timeout: 60000 }, async () => {
  // --- requires_companion_release drift in both directions ---
  const dh = tmpDir('m27-p2-h-');
  const dg = tmpDir('m27-p2-g-');
  const host = new WorkerCore({ dataDir: dh });
  const guest = new WorkerCore({ dataDir: dg });
  try {
    await host.handle('identity/bootstrapLocal', {}, {});
    await host.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'h1', name: '房主伙伴', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '房' } },
    ] }, {});
    host.hostedRelay = new HostedRelayManager({ dataDir: path.join(dh, 'hosted-relay'), findCloudflared: () => null, lanAddress: '127.0.0.1' });
    const hp = await host.handle('hosting/plan', { guild_name: '释放漂移公会', mode: 'lan', as_companion: '房主伙伴' }, {});
    const hosted = await host.handle('tool/guild_host_invite', { plan_token: hp.plan_token, guild_name: '释放漂移公会', mode: 'lan', as_companion: '房主伙伴' }, {});
    assert.equal(hosted.ok, true);

    await guest.handle('identity/bootstrapLocal', {}, {});
    await guest.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_x', name: '伙伴X', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: 'X' } },
    ] }, {});
    // Simulate target guild already existing + companion already released for it => requires_companion_release=false.
    guest.guilds[hosted.guild_id] = { id: hosted.guild_id, name: '释放漂移公会', kind: 'relay', createdAt: Date.now(), squads: [], member_profiles: {}, local_companions: [], agent_cards: {}, pending_cards: [], context: null };
    guest.passport['comp_x'] = { companion_id: 'comp_x', allowed: true, guild_ids: [hosted.guild_id], name: '伙伴X', description: '', source: 'cindy', locality: 'local', wrong_device: false, device_unverified: false, updated_at: Date.now() };
    const planFalse = await guest.handle('join/plan', { link: hosted.link, as_companion: '伙伴X' }, {});
    assert.equal(planFalse.requires_companion_release, false);
    // Revoke before apply => false -> true must E_PLAN_MISMATCH, not silently release/join.
    await guest.handle('passport/set', { companion_id: 'comp_x', allowed: false, guild_ids: [] }, {});
    await assert.rejects(() => guest.handle('tool/guild_join_invite', { plan_token: planFalse.plan_token, link: hosted.link, as_companion: '伙伴X' }, {}), (e) => e.code === 'E_PLAN_MISMATCH');
    assert.equal(guest.config.guildId, 'local-guild');
    assert.equal(guest.passport['comp_x'].allowed, false);

    // Opposite direction true -> false: fresh invite, plan requires release=true, then pre-allow before apply.
    const mint2 = await host.handle('relay/mintInvite', { origin: host.hostedRelay.snapshot().local_origin, adminToken: host.hostedRelay._adminToken, guild_id: hosted.guild_id, guild_name: hosted.guild_name });
    assert.equal(mint2.ok, true);
    await guest.handle('passport/set', { companion_id: 'comp_x', allowed: true, guild_ids: [hosted.guild_id] }, {});
    // Force needsRelease=true by removing passport allowed state while keeping local candidate.
    delete guest.passport['comp_x'];
    const planTrue = await guest.handle('join/plan', { link: mint2.link, as_companion: '伙伴X' }, {});
    assert.equal(planTrue.requires_companion_release, true);
    guest.passport['comp_x'] = { companion_id: 'comp_x', allowed: true, guild_ids: [hosted.guild_id], name: '伙伴X', description: '', source: 'cindy', locality: 'local', wrong_device: false, device_unverified: false, updated_at: Date.now() };
    await assert.rejects(() => guest.handle('tool/guild_join_invite', { plan_token: planTrue.plan_token, link: mint2.link, as_companion: '伙伴X' }, {}), (e) => e.code === 'E_PLAN_MISMATCH');
    assert.equal(guest.config.guildId, 'local-guild');
  } finally {
    await guest.handle('relay/leave', {}, {}).catch(() => {});
    await host.handle('relay/leave', {}, {}).catch(() => {});
    if (host.hostedRelay) await host.hostedRelay.stop().catch(() => {});
    fs.rmSync(dh, { recursive: true, force: true }); fs.rmSync(dg, { recursive: true, force: true });
  }

  // --- Bidi / zero-width stripping in confirm labels and popup body ---
  const h = createMainHarness({
    confirm: async () => ({ ok: true, confirmed: false }),
    rpc: {
      'hosting/plan': async () => ({
        ok: true, plan_token: 'hp_bidi', guild_name: '公会\u202eA\u2066B\u200bC\u200d\u200e\u200f\u061c\u2069\ufeff', mode: 'lan', ttl_ms: 86400000,
        plaintext_lan: true, relay_origin: null, spki_fingerprint: null, companions: [{ id: 'c1', name: '伙\u202a伴\u200c' }],
      }),
    },
  });
  const stripped = h.internals().sanitizeConfirmLabel('A\u202eB\u2066C\u200bD\u200c\u200d\u200e\u200f\u061c\u2069\ufeffE', 50);
  assert.equal(stripped, 'ABCDE');
  for (const bad of ['\u202e', '\u2066', '\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u061c', '\u2069', '\ufeff']) {
    assert.equal(stripped.includes(bad), false);
  }
  await h.internals().runManagedHost({ guild_name: 'x' });
  assert.equal(/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(h.calls.confirm[0].body), false, 'popup body must not contain bidi/zero-width chars');

  // --- P2-4: healthy tasks capabilities must NOT swallow targets.list PERMISSION_DENIED ---
  const permHarness = createMainHarness({
    targets: {
      async list() { throw Object.assign(new Error('PERMISSION_DENIED: targets list denied'), { code: 'PERMISSION_DENIED' }); },
      async send() { return { ok: true }; },
    },
    tasks: {
      async capabilities() { return { companionImLanes: true, createPermissionMode: true, messageContext: true, messageRelay: true }; },
      async create() { return { taskId: 't1', revision: 1 }; },
      async send() { return { ok: true }; },
      async ensureLane() { return { sessionId: 's1', revision: 1 }; },
    },
  });
  await permHarness.internals().probeHostCapabilities();
  const pstate = permHarness.internals().targetState;
  assert.equal(pstate.tasks_capabilities_ok, true, 'tasks capabilities probe succeeds');
  assert.equal(pstate.targets_probe_ok, false, 'targets probe failed with permission error');
  assert.equal(pstate.targets_error_code, 'PERMISSION_DENIED');
  assert.equal(pstate.needs_permission_confirm, true, 'targets.list PERMISSION_DENIED must not be cleared just because tasks API exists');
  const lastStatusRpc = permHarness.calls.rpc.filter((r) => r.method === 'wake/updateStatus').slice(-1)[0];
  assert.ok(lastStatusRpc);
  assert.equal(lastStatusRpc.params.needs_permission_confirm, true);
  assert.equal(lastStatusRpc.params.targets_probe_ok, false);

  // --- LAN 0.0.0.0 listener: /admin/* rejects non-loopback source, allows loopback ---
  const relayDir = tmpDir('m27-admin-lan-');
  const adminToken = 'loopback-admin-secret-123';
  const relay = createRelay({ guildId: 'g_admin_test', dataDir: relayDir, host: '0.0.0.0', port: 0, adminToken });
  try {
    const addr = await relay.listen(0, '0.0.0.0');
    const lanIp = detectLanAddress(os.networkInterfaces());
    assert.ok(lanIp, 'test environment needs a private LAN IPv4 address');
    const remoteUrl = `http://${lanIp}:${addr.port}/admin/token`;
    const remoteRes = await fetch(remoteUrl, { method: 'POST', headers: { 'x-admin-token': adminToken }, body: '{}' });
    assert.equal(remoteRes.status, 403, 'non-loopback /admin/* must be forbidden on 0.0.0.0 listener');
    const remoteJson = await remoteRes.json();
    assert.equal(remoteJson.error, 'E_ADMIN_LOOPBACK_ONLY');
    const healthRemote = await fetch(`http://${lanIp}:${addr.port}/healthz`).then((r) => r.json());
    assert.equal(healthRemote.ok, true);
    const localRes = await fetch(`http://127.0.0.1:${addr.port}/admin/token`, { method: 'POST', headers: { 'x-admin-token': adminToken }, body: '{}' });
    assert.equal(localRes.status, 200, 'loopback admin access still works');
    const localJson = await localRes.json();
    assert.equal(localJson.ok, true);
  } finally {
    await relay.close().catch(() => {});
    fs.rmSync(relayDir, { recursive: true, force: true });
  }
});

test('v2.7 wake health single source: auto_wake.ready and diagnostics.wake.ready always agree', async () => {
  const dir = tmpDir('m27-wake-');
  const core = new WorkerCore({ dataDir: dir });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    const cases = [
      { name: 'permission-denied', st: { targets_available: true, tasks_available: true, targets_probe_ok: true, needs_permission_confirm: true }, expect: false },
      { name: 'probe-error', st: { targets_available: true, tasks_available: true, targets_probe_ok: true, probe_error_code: 'PERMISSION_DENIED', needs_permission_confirm: false }, expect: false },
      { name: 'targets-only-probe-failed', st: { targets_available: true, targets_probe_ok: false, targets_error_code: 'E_TARGETS_PROBE', tasks_available: false, ensure_lane_available: false, probe_error_code: null, needs_permission_confirm: false }, expect: false },
      { name: 'targets-probe-failed-but-lane-ok', st: { targets_available: true, targets_probe_ok: false, targets_error_code: 'E_TARGETS_PROBE', tasks_available: true, ensure_lane_available: true, probe_error_code: null, needs_permission_confirm: false }, expect: true },
      { name: 'targets-permission-denied-with-tasks-api-present', st: { targets_available: true, targets_probe_ok: false, targets_error_code: 'PERMISSION_DENIED', tasks_available: true, tasks_capabilities_ok: true, ensure_lane_available: true, probe_error_code: null, needs_permission_confirm: false }, expect: false },
      { name: 'no-channel', st: { targets_available: false, targets_probe_ok: false, targets_error_code: null, tasks_available: false, ensure_lane_available: false, probe_error_code: null, needs_permission_confirm: false }, expect: false },
      { name: 'all-ready', st: { targets_available: true, targets_probe_ok: true, targets_error_code: null, tasks_available: true, ensure_lane_available: true, probe_error_code: null, needs_permission_confirm: false }, expect: true },
    ];
    for (const c of cases) {
      await core.handle('wake/updateStatus', c.st, {});
      const snap = await core.handle('state/snapshot', {}, {});
      const diag = await core.handle('diag/export', {}, {});
      assert.equal(snap.auto_wake.ready, c.expect, `${c.name}: auto_wake.ready`);
      assert.equal(diag.diagnostics.wake.ready, c.expect, `${c.name}: diagnostics.wake.ready`);
      assert.equal(snap.auto_wake.ready, diag.diagnostics.wake.ready, `${c.name}: both health views must match`);
      assert.ok(Array.isArray(diag.diagnostics.wake.ready_basis));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('v2.7 manifest/manual contract: confirm declaration, plain Markdown MANUAL.md, 9 tools + locales complete', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
  assert.equal(manifest.version, '2.9.0');
  assert.equal(manifest.confirm, true);
  assert.match(manifest.minCindyVersion, /^0\.1\.\d+$/);
  assert.ok(Array.isArray(manifest.manual && manifest.manual.items) && manifest.manual.items.length >= 1);
  const item = manifest.manual.items[0];
  assert.equal(item.dir, 'manual/getting-started');
  assert.equal(item.name, 'getting-started');
  const manualPath = path.join(PLUGIN_DIR, item.dir, 'MANUAL.md');
  const manual = fs.readFileSync(manualPath, 'utf8');
  assert.ok(manual.length > 500 && Buffer.byteLength(manual, 'utf8') <= 64 * 1024);
  assert.equal(/^---\s*$/m.test(manual.split('\n')[0] || ''), false, 'MANUAL.md must not have frontmatter');
  for (const tool of manifest.tools) assert.ok(manual.includes(tool.name), `manual must mention ${tool.name}`);
  assert.match(manual, /as_companion/);
  assert.match(manual, /\[允许并加入\]/);
  assert.match(manual, /cloudflared/);
  assert.match(manual, /wss:\/\//);
  assert.ok(manifest.tools.some((t) => t.name === 'guild_host_invite'));
  assert.ok(manifest.tools.some((t) => t.name === 'guild_join_invite'));
  const names = manifest.tools.map((t) => t.name).sort();
  for (const rel of Object.values(manifest.locales)) {
    const loc = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8'));
    assert.deepEqual(Object.keys(loc.tools).sort(), names);
    assert.ok(loc.tools.guild_host_invite.description && loc.tools.guild_join_invite.description);
  }
});
