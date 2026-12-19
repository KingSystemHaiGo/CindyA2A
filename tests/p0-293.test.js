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
const { wait, waitFor } = require('./worker-harness');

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

function createMainH(opts = {}) {
  const calls = { confirm: [], rpc: [], toolResults: [], posted: [] };
  const channels = [];
  const timers = new Set();
  let hostHandler = null;
  let fakeNow = 1000000;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; channels.push(this); }
    postMessage(data) {
      calls.posted.push(data);
      if (this._onResponse && data && data.type === 'ui/response') this._onResponse(data);
    }
  }
  const settingsState = Object.assign({
    linkTrustMode: 'confirm_each', trustedHostFingerprints: [],
    hourlyLimit: 15, cooldownMs: 20000, wallClockMs: 1800000, readOnlyWhitelist: [], bannedWords: [],
    wakePermissionMode: null, memoryConfirm: { enabled: false, guilds: [], sources: [] }
  }, opts.settings || {});
  let currentHost = opts.currentHost || null;
  let hostPlan = opts.hostPlan || null;
  let joinPlan = opts.joinPlan || null;
  function baseSnapshot() {
    return {
      identity: { member_id: 'm_test', fingerprint: 'fp_test', source: 'test' },
      connection: { state: 'local', relay_origin: null }, guild: { id: 'local-guild', name: '我的公会', members: [], local_companions: [], squads: [] },
      guilds: [{ id: 'local-guild', name: '我的公会', kind: 'local', archived: false }], profiles: {}, quests: [], memories: { l0: { entries: [] }, cards: [] },
      proposals: [], inbox: { items: [], pending_count: 0 }, artifacts: [], alerts: {}, activity: [], companions: [], unread_count: 0,
      settings: Object.assign({}, settingsState),
      link_trust: { mode: settingsState.linkTrustMode, trusted_host_fingerprints: settingsState.trustedHostFingerprints.slice(), current_host: currentHost, recent_audit: [], audit_count: 0 },
      meta: { data_dir: '/tmp/test' }
    };
  }
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { if (args.length) super(...args); else super(fakeNow); }
    static now() { return fakeNow; }
  }
  const sandbox = {
    console,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(Number(ms) || 0, 5)); if (t.unref) t.unref(); timers.add(t); return t; },
    clearTimeout, TextEncoder, Buffer, Uint8Array, Uint32Array, DataView, Map, Set, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Date: opts.fakeDate ? FakeDate : Date,
    BroadcastChannel: MockBC,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    cindy: {
      onHostMessage(fn) { hostHandler = fn; },
      async send(msg) { if (msg && msg.type === 'tool-result') calls.toolResults.push(msg); return { ok: true, accepted: 1 }; },
      companions: { async list() { return { observedAt: Date.now(), companions: [] }; }, async avatar() { return { src: null, fallback: '伴' }; }, async watch() { return { subscriptionId: 'sub_test' }; } },
      confirm: async (payload) => {
        calls.confirm.push(payload);
        if (opts.onConfirm) return opts.onConfirm(payload, calls.confirm.length, () => fakeNow);
        if (opts.confirm) return opts.confirm(payload, calls.confirm.length);
        return { ok: true, confirmed: true };
      },
      node: {
        async request(req) {
          calls.rpc.push(req);
          const method = req.method;
          if (method === 'identity/bootstrapHost') return { ok: true, result: { identity_loaded: true } };
          if (method === 'relay/restore') return { ok: true, result: { restored: false } };
          if (method === 'diag/log') return { ok: true, result: { ok: true } };
          if (method === 'wake/updateStatus') return { ok: true, result: { ok: true } };
          if (method === 'state/snapshot') { return { ok: true, result: baseSnapshot() }; }
          if (method === 'hosting/plan') { const p = typeof hostPlan === 'function' ? hostPlan(req.params || {}) : hostPlan; return { ok: true, result: p }; }
          if (method === 'join/plan') { const p = typeof joinPlan === 'function' ? joinPlan(req.params || {}) : joinPlan; return { ok: true, result: p }; }
          if (method === 'tool/guild_host_invite') { const r = opts.hostApply ? await opts.hostApply(req.params || {}) : { ok: true, hosted: true, guild_id: 'g_host', guild_name: '联机公会' }; return { ok: true, result: r }; }
          if (method === 'tool/guild_join_invite') { const r = opts.joinApply ? await opts.joinApply(req.params || {}) : { ok: true, joined: true, guild_id: 'g_join', guild_name: '目标公会' }; return { ok: true, result: r }; }
          if (method === 'settings/save') {
            const p = req.params || {};
            if (p.linkTrustMode !== undefined) settingsState.linkTrustMode = p.linkTrustMode;
            if (Array.isArray(p.trustedHostFingerprints)) settingsState.trustedHostFingerprints = p.trustedHostFingerprints.slice();
            const lt = { mode: settingsState.linkTrustMode, trusted_host_fingerprints: settingsState.trustedHostFingerprints.slice(), current_host: currentHost, recent_audit: [], audit_count: 0 };
            return { ok: true, result: { ok: true, settings: Object.assign({}, settingsState, { trustedHostFingerprints: settingsState.trustedHostFingerprints.slice() }), link_trust: lt } };
          }
          if (method === 'linkTrust/state') {
            return { ok: true, result: { ok: true, mode: settingsState.linkTrustMode, trusted_host_fingerprints: settingsState.trustedHostFingerprints.slice(), current_host: currentHost, recent_audit: [], audit_count: 0 } };
          }
          if (method === 'guild/delete') return { ok: true, result: { ok: true, deleted: (req.params || {}).guild_id } };
          return { ok: true, result: { ok: true } };
        }
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
  async function sendUi(action, payload) {
    await waitFor(() => channels.length > 0, 1000, 'ui channel');
    const ch = channels[0];
    const reqId = 'ui_test_' + Math.random().toString(16).slice(2);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('UI timeout ' + action)), 3000);
      if (timer.unref) timer.unref();
      ch._onResponse = (msg) => {
        if (!msg || msg.reqId !== reqId) return;
        clearTimeout(timer);
        if (msg.ok) resolve(msg.result);
        else { const e = new Error(msg.error || 'ui failed'); e.code = msg.code; reject(e); }
      };
      ch.onmessage({ data: { type: 'ui/request', reqId, action, payload: payload || {} } });
    });
  }
  async function toolCall(tool, args, extra) {
    const before = calls.toolResults.length;
    hostHandler({ type: 'tool-call', callId: 'c_' + tool + '_' + before, tool, args: args || {}, ...(extra || {}) });
    await waitFor(() => calls.toolResults.length > before, 2000, 'tool result ' + tool);
    return calls.toolResults[calls.toolResults.length - 1];
  }
  return {
    sandbox, calls, internals: () => sandbox.__cindyA2aInternals, sendUi, toolCall,
    setHostPlan: (p) => { hostPlan = p; }, setJoinPlan: (p) => { joinPlan = p; }, setCurrentHost: (h) => { currentHost = h; },
    getSettings: () => settingsState,
    cleanup() { for (const t of timers) clearTimeout(t); timers.clear(); }
  };
}

async function bootTrustCore(prefix, options = {}) {
  const dir = tmpDir(prefix);
  const core = new WorkerCore({ dataDir: dir, createSwarm: fakeSwarmFactory(), ...options });
  await core.handle('identity/bootstrapLocal', {}, {});
  const comp = { id: 'comp_a', name: '小栗', description: '玩法策划', status: 'idle', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } };
  await core.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [comp] }, {});
  await core.handle('guild/addLocalCompanion', { companion: comp }, {});
  return { core, dir, comp };
}

test('v2.9.3 link trust config defaults/normalization + worker plans/audit/portable receipt + tails (max_uses/snapshot/roster dedupe)', { timeout: 45000 }, async () => {
  const { core, dir } = await bootTrustCore('p293-core-');
  try {
    const snap0 = await core.handle('state/snapshot', {}, {});
    assert.equal(snap0.settings.linkTrustMode, 'confirm_each');
    assert.deepEqual(snap0.settings.trustedHostFingerprints, []);
    assert.equal(snap0.link_trust.mode, 'confirm_each');
    assert.equal(snap0.link_trust.current_host, null);
    assert.equal(snap0.link_trust.audit_count, 0);
    // settings validation and normalization
    const saved = await core.handle('settings/save', { linkTrustMode: 'trusted_hosts', trustedHostFingerprints: ['E8981036ABCDEF12', 'e8981036abcdef12', 'aa11'] }, {});
    assert.equal(saved.settings.linkTrustMode, 'trusted_hosts');
    assert.deepEqual(saved.settings.trustedHostFingerprints, ['e8981036abcdef12', 'aa11']);
    await assert.rejects(() => core.handle('settings/save', { linkTrustMode: 'godmode' }, {}), (e) => e.code === 'E_INVALID_ARGS');
    await assert.rejects(() => core.handle('settings/save', { trustedHostFingerprints: new Array(51).fill('x').map((x, i) => 'fp' + i) }, {}), (e) => e.code === 'E_INVALID_ARGS');
    // plans expose encrypted + trust eligibility; plaintext is never eligible
    const p2pPlan = await core.handle('hosting/plan', { mode: 'p2p', guild_name: '信任联调', as_companion: 'comp_a', max_uses: 2 }, {});
    assert.equal(p2pPlan.mode, 'p2p');
    assert.equal(p2pPlan.encrypted, true);
    assert.equal(p2pPlan.trust_eligible, true);
    assert.equal(p2pPlan.max_uses, 2);
    assert.equal(p2pPlan.trust.mode, 'trusted_hosts');
    const lanPlan = await core.handle('hosting/plan', { mode: 'lan', guild_name: '明文联调', as_companion: 'comp_a' }, {});
    assert.equal(lanPlan.plaintext_lan, true);
    assert.equal(lanPlan.encrypted, false);
    assert.equal(lanPlan.trust_eligible, false);
    assert.equal(lanPlan.trust_reason, 'plaintext_requires_confirm');
    // worker refuses autonomous approval on plaintext defense in depth
    core._approvalContext = 'autonomous';
    await assert.rejects(async () => core._finalizeLinkApproval({ ok: true, plaintext_lan: true }, 'host', {}), (e) => e.code === 'E_CONFIRM_REQUIRED');
    core._approvalContext = null;
    // settings max_uses: applied + receipt + audit + trace
    await core.handle('settings/save', { linkTrustMode: 'autonomous', trustedHostFingerprints: ['e8981036abcdef12'] }, {});
    const hosted = await core.handle('tool/guild_host_invite', {
      plan_token: p2pPlan.plan_token, guild_name: '信任联调', mode: 'p2p', max_uses: 2, as_companion: 'comp_a', __approval: 'autonomous'
    }, {});
    assert.equal(hosted.ok, true);
    assert.equal(hosted.max_uses, 2, 'guild_host_invite exposes max_uses');
    assert.equal(hosted.approval, 'autonomous');
    assert.ok(hosted.receipt && hosted.receipt.approval === 'autonomous' && hosted.receipt.action === 'host' && hosted.receipt.popup_skipped === true);
    assert.ok(Array.isArray(hosted.snapshot.members) && hosted.snapshot.members.length >= 1);
    assert.equal(Object.prototype.hasOwnProperty.call(hosted.snapshot.members[0], 'profile'), false, 'guild_host_invite snapshot.members no longer duplicates profile');
    const snap1 = await core.handle('state/snapshot', {}, {});
    assert.equal(snap1.link_trust.mode, 'autonomous');
    assert.equal(snap1.link_trust.recent_audit.length, 1);
    assert.equal(snap1.link_trust.recent_audit[0].approval, 'autonomous');
    assert.equal(snap1.link_trust.recent_audit[0].action, 'host');
    assert.equal(snap1.link_trust.recent_audit[0].guild_name, '信任联调');
    const diag = await core.handle('diag/export', {}, {});
    const trace = diag.diagnostics.recent_traces.find((t) => t.component === 'link' && t.event === 'autonomous_host');
    assert.ok(trace && trace.approval === 'autonomous' && trace.action === 'host' && trace.receipt_id === hosted.receipt.id, 'audit trace + receipt approval recorded');
    assert.equal(diag.diagnostics.link_trust.recent_audit.length, 1);
    // trusted_hosts join audit receipt via direct finalize (join path shares helper)
    core._approvalContext = 'trusted_hosts';
    const joinRec = core._finalizeLinkApproval({ ok: true, encrypted: true, guild_id: 'g_join', guild_name: '目标公会', host_fingerprint: 'e8981036abcdef12' }, 'join', {
      mode: 'relay', guild_id: 'g_join', guild_name: '目标公会', host_fingerprint: 'e8981036abcdef12', companion_ids: ['comp_a'], companion_names: ['小栗']
    });
    core._approvalContext = null;
    assert.equal(joinRec.approval, 'trusted_hosts');
    assert.equal(joinRec.receipt.approval, 'trusted_hosts');
    assert.equal(joinRec.receipt.action, 'join');
    const diag2 = await core.handle('diag/export', {}, {});
    assert.ok(diag2.diagnostics.recent_traces.some((t) => t.component === 'link' && t.event === 'autonomous_join' && t.approval === 'trusted_hosts'));
    // roster top-level boot_recovery only; diagnostics duplicate removed; link_trust audit exposed
    const roster = await core.handle('tool/guild_roster', { include_diagnostics: true }, {});
    assert.ok(roster.boot_recovery && roster.boot_recovery.version === '2.9.3');
    assert.equal(Object.prototype.hasOwnProperty.call(roster.diagnostics, 'boot_recovery'), false, 'duplicate diagnostics.boot_recovery removed in guild_roster');
    assert.ok(roster.diagnostics.link_trust && roster.diagnostics.link_trust.recent_audit.length >= 2);
    // max_uses schema validation in tool apply
    const p1 = await core.handle('hosting/plan', { mode: 'p2p', guild_name: 'M2', as_companion: 'comp_a', max_uses: 1 }, {});
    await assert.rejects(() => core.handle('tool/guild_host_invite', { plan_token: p1.plan_token, guild_name: 'M2', mode: 'p2p', max_uses: 5, as_companion: 'comp_a' }, {}), (e) => e.code === 'E_PLAN_MISMATCH');
    // persisted config after restart
    core.stopBackgroundTimers();
    if (core.p2pHost) await core.p2pHost.stop().catch(() => {});
    const core2 = new WorkerCore({ dataDir: dir });
    try {
      const snap2 = await core2.handle('state/snapshot', {}, {});
      assert.equal(snap2.settings.linkTrustMode, 'autonomous');
      assert.deepEqual(snap2.settings.trustedHostFingerprints, ['e8981036abcdef12']);
      assert.equal(snap2.link_trust.recent_audit.length >= 2, true, 'audit persisted across restart');
    } finally { core2.stopBackgroundTimers(); }
  } finally {
    core.stopBackgroundTimers();
    if (core.p2pHost) await core.p2pHost.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.9.3 red line 1: no agent self-escalation; UI trust escalation requires one cindy.confirm; downgrade/removal no popup', { timeout: 30000 }, async () => {
  const h = createMainH({
    hostPlan: { ok: true, plan_token: 'hp_t', guild_name: 'G', mode: 'p2p', p2p: true, encrypted: true, plaintext_lan: false, trust_eligible: true, companions: [{ id: 'comp_a', name: '小栗', locality: 'local', allowed: true }] }
  });
  try {
    // Agent tool surface cannot touch trust settings at all.
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
    const toolNames = manifest.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ['guild_ask_peer', 'guild_host_invite', 'guild_join_invite', 'guild_memory', 'guild_post', 'guild_propose_adopt', 'guild_publish_artifact', 'guild_read_artifact', 'guild_roster']);
    const schemaText = JSON.stringify(manifest.tools.map((t) => t.parameters));
    assert.equal(/linkTrustMode|trustedHostFingerprints|link_trust/.test(schemaText), false, 'no MCP tool parameter can modify link trust settings');
    const badTool = await h.toolCall('settings/save', { linkTrustMode: 'autonomous' });
    assert.equal(badTool.ok, false);
    assert.equal(badTool.errorCode, 'E_UNKNOWN_TOOL');
    const badTrust = await h.toolCall('linkTrust/update', { linkTrustMode: 'autonomous' });
    assert.equal(badTrust.ok, false);
    const injected = await h.toolCall('guild_host_invite', { guild_name: 'G', mode: 'p2p', as_companion: 'comp_a', linkTrustMode: 'autonomous', trustedHostFingerprints: ['x'], __approval: 'autonomous' });
    assert.ok(h.calls.confirm.length >= 1, 'agent cannot inject trust mode/approval; default confirm_each still asks');
    assert.equal(h.internals().linkTrustState().mode, 'confirm_each');
    const planReq = h.calls.rpc.find((r) => r.method === 'hosting/plan');
    assert.ok(planReq && planReq.params.linkTrustMode === undefined && planReq.params.trustedHostFingerprints === undefined && planReq.params.__approval === undefined);
    assert.equal(injected.ok, true);
    // Escalation to trusted_hosts via settings/save requires exactly one confirm.
    const c0 = h.calls.confirm.length;
    const up1 = await h.sendUi('settings/save', { linkTrustMode: 'trusted_hosts' });
    assert.equal(up1.ok, true);
    assert.equal(h.calls.confirm.length, c0 + 1, 'mode escalation requires exactly one master confirm');
    assert.equal(h.internals().linkTrustState().mode, 'trusted_hosts');
    // Adding whitelist fingerprint also requires one confirm.
    const up2 = await h.sendUi('linkTrust/update', { trustedHostFingerprints: ['E8981036ABCDEF12'] });
    assert.equal(up2.ok, true);
    assert.equal(h.calls.confirm.length, c0 + 2, 'adding trusted host requires one confirm');
    assert.deepEqual(Array.from(h.internals().linkTrustState().trusted), ['e8981036abcdef12']);
    // Combined mode + whitelist escalation is one total confirm.
    const h2 = createMainH();
    try {
      const cA = h2.calls.confirm.length;
      const comb = await h2.sendUi('linkTrust/update', { linkTrustMode: 'autonomous', trustedHostFingerprints: ['aa11'] });
      assert.equal(comb.ok, true);
      assert.equal(h2.calls.confirm.length, cA + 1, 'combined escalation uses a single total confirm');
      assert.equal(h2.internals().linkTrustState().mode, 'autonomous');
      // Downgrade to confirm_each and removing whitelist are immediate with zero popup.
      const cB = h2.calls.confirm.length;
      const down = await h2.sendUi('settings/save', { linkTrustMode: 'confirm_each' });
      assert.equal(down.ok, true);
      assert.equal(h2.calls.confirm.length, cB, 'downgrade must not popup');
      assert.equal(h2.internals().linkTrustState().mode, 'confirm_each');
      const rm = await h2.sendUi('linkTrust/removeTrustedHost', { host_fingerprint: 'aa11' });
      assert.equal(rm.ok, true);
      assert.equal(h2.calls.confirm.length, cB, 'removing whitelist must not popup');
      assert.deepEqual(Array.from(h2.internals().linkTrustState().trusted), []);
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});

test('v2.9.3 red lines 2-3: encrypted bypass modes work; plaintext/remote/delete still confirm', { timeout: 30000 }, async () => {
  const plans = {
    p2p: { ok: true, plan_token: 'hp_p2p', guild_name: '加密房', mode: 'p2p', p2p: true, encrypted: true, plaintext_lan: false, trust_eligible: true, companions: [{ id: 'comp_a', name: '小栗', locality: 'local', allowed: true }] },
    lan: { ok: true, plan_token: 'hp_lan', guild_name: '明文房', mode: 'lan', p2p: false, encrypted: false, plaintext_lan: true, trust_eligible: false, companions: [{ id: 'comp_a', name: '小栗', locality: 'local', allowed: true }] },
    remote: { ok: true, plan_token: 'hp_remote', guild_name: '远端房', mode: 'p2p', p2p: true, encrypted: true, plaintext_lan: false, trust_eligible: false, companions: [{ id: 'comp_r', name: '远端', locality: 'remote', allowed: false }] },
    joinTrusted: { ok: true, plan_token: 'jp_1', guild_id: 'g_j', guild_name: '目标公会', host_fingerprint: 'e8981036abcdef12', host_fingerprint_short: 'e8981036', encrypted: true, plaintext_lan: false, p2p: false, relay_origin: 'wss://relay.example.com', relay_host: 'relay.example.com', companion: { id: 'comp_a', name: '小栗', locality: 'local', allowed: true }, requires_companion_release: true },
    joinPlain: { ok: true, plan_token: 'jp_2', guild_id: 'g_j2', guild_name: '明文目标', host_fingerprint: 'e8981036abcdef12', host_fingerprint_short: 'e8981036', encrypted: false, plaintext_lan: true, p2p: false, relay_origin: 'ws://192.168.1.5:8787', relay_host: '192.168.1.5:8787', companion: { id: 'comp_a', name: '小栗', locality: 'local', allowed: true }, requires_companion_release: true }
  };
  const h = createMainH();
  try {
    let allowConfirm = true;
    // override confirm to allow setup then decline for negative checks
    const originalConfirm = h.sandbox.cindy.confirm;
    h.sandbox.cindy.confirm = async (payload) => {
      h.calls.confirm.push(payload);
      return allowConfirm ? { ok: true, confirmed: true } : { ok: true, confirmed: false };
    };
    // escalate to autonomous via UI
    await h.sendUi('linkTrust/update', { linkTrustMode: 'autonomous', trustedHostFingerprints: ['e8981036abcdef12'] });
    const baseConfirms = h.calls.confirm.length;
    // encrypted host bypass in autonomous
    h.setHostPlan(plans.p2p);
    const hostRes = await h.internals().runManagedHost({ guild_name: '加密房', mode: 'p2p', as_companion: 'comp_a' });
    assert.equal(hostRes.ok, true);
    assert.equal(hostRes.approval, 'autonomous');
    assert.ok(hostRes.receipt && hostRes.receipt.approval === 'autonomous');
    assert.equal(h.calls.confirm.length, baseConfirms, 'autonomous encrypted host skips popup');
    const applyHost = h.calls.rpc.filter((r) => r.method === 'tool/guild_host_invite').pop();
    assert.equal(applyHost.params.__approval, 'autonomous');
    // encrypted join bypass in autonomous
    h.setJoinPlan(plans.joinTrusted);
    const joinRes = await h.internals().runManagedJoin({ link: 'https://relay.example.com/j/g#tok', as_companion: 'comp_a' });
    assert.equal(joinRes.ok, true);
    assert.equal(joinRes.approval, 'autonomous');
    assert.equal(h.calls.confirm.length, baseConfirms, 'autonomous encrypted join skips popup');
    // trusted_hosts: host encrypted bypass; whitelisted encrypted join bypass; non-whitelisted join asks
    await h.sendUi('settings/save', { linkTrustMode: 'trusted_hosts' });
    const baseTrusted = h.calls.confirm.length;
    h.setHostPlan(plans.p2p);
    const hostT = await h.internals().runManagedHost({ guild_name: '加密房', mode: 'p2p', as_companion: 'comp_a' });
    assert.equal(hostT.approval, 'trusted_hosts');
    assert.equal(h.calls.confirm.length, baseTrusted);
    h.setJoinPlan(plans.joinTrusted);
    const joinT = await h.internals().runManagedJoin({ link: 'https://relay.example.com/j/g#tok', as_companion: 'comp_a' });
    assert.equal(joinT.approval, 'trusted_hosts');
    assert.equal(h.calls.confirm.length, baseTrusted);
    // non-whitelisted host fingerprint asks (decline)
    h.setJoinPlan({ ...plans.joinTrusted, host_fingerprint: 'ffff0000aaaa1111', host_fingerprint_short: 'ffff0000' });
    allowConfirm = false;
    const nonTrust = await h.internals().runManagedJoin({ link: 'https://relay.example.com/j/g#tok', as_companion: 'comp_a' });
    assert.equal(nonTrust.ok, false);
    assert.equal(nonTrust.errorCode, 'E_CONFIRM_DECLINED');
    assert.equal(h.calls.confirm.length, baseTrusted + 1);
    // plaintext always asks in every mode (even autonomous)
    allowConfirm = true; h.setHostPlan(plans.lan);
    const lanRes = await h.internals().runManagedHost({ guild_name: '明文房', mode: 'lan', as_companion: 'comp_a' });
    assert.equal(lanRes.ok, true);
    assert.equal(h.calls.confirm.length, baseTrusted + 2, 'plaintext lan host still requires confirm');
    assert.equal(h.calls.confirm[h.calls.confirm.length - 1].body.includes('明文'), true);
    h.setJoinPlan(plans.joinPlain);
    await h.internals().runManagedJoin({ link: 'http://192.168.1.5:8787/j/g#tok', as_companion: 'comp_a' });
    assert.equal(h.calls.confirm.length, baseTrusted + 3, 'plaintext ws join still requires confirm even with trusted fingerprint/autonomous');
    h.setHostPlan(plans.remote);
    await h.internals().runManagedHost({ guild_name: '远端房', mode: 'p2p', as_companion: 'comp_r' });
    assert.equal(h.calls.confirm.length, baseTrusted + 4, 'remote/unverified companion plan never bypasses confirm');
    // delete guild always requires human confirm even autonomous
    allowConfirm = false;
    const beforeDelete = h.calls.rpc.filter((r) => r.method === 'guild/delete').length;
    const del = await h.sendUi('guild/delete', { guild_id: 'g_del' });
    assert.equal(del.ok, false);
    assert.equal(del.errorCode, 'E_CONFIRM_DECLINED');
    assert.equal(h.calls.rpc.filter((r) => r.method === 'guild/delete').length, beforeDelete, 'declined delete never reaches worker');
    assert.equal(h.calls.confirm.length, baseTrusted + 5, 'guild delete still requires confirm in autonomous mode');
    // worker itself also enforces confirmed true + local-guild protection
  } finally { h.cleanup(); }
  // worker guild/delete protection in autonomous config
  const { core, dir } = await bootTrustCore('p293-del-');
  try {
    await core.handle('settings/save', { linkTrustMode: 'autonomous', trustedHostFingerprints: [] }, {});
    await assert.rejects(() => core.handle('guild/delete', { guild_id: 'local-guild', confirmed: true }, {}), (e) => e.code === 'E_GUILD_PROTECTED');
    await assert.rejects(() => core.handle('guild/delete', { guild_id: 'g_other', confirmed: false }, {}), (e) => e.code === 'E_CONFIRM_REQUIRED');
  } finally { core.stopBackgroundTimers(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('v2.9.3 tail 1+2+3: 90s confirm timeout attribution, max_uses schema, settings UI wiring + no dead audit duplication', { timeout: 30000 }, async () => {
  const h = createMainH({
    fakeDate: true,
    onConfirm: (payload, idx, now) => {
      now.last = 0;
      // increment fake clock only inside returned result: handled below via wrapper clock not accessible; use custom confirm below
      return { ok: true, confirmed: false };
    },
    hostPlan: { ok: true, plan_token: 'hp_timeout', guild_name: '超时公会', mode: 'tunnel', encrypted: true, plaintext_lan: false, trust_eligible: true, companions: [{ id: 'comp_a', name: '小栗' }] }
  });
  try {
    // replace cindy.confirm with slow fake clock: simulate 85s elapsed then {ok:true,confirmed:false} with no explicit errorCode
    h.sandbox.cindy.confirm = async (payload) => {
      h.calls.confirm.push(payload);
      // advance FakeDate.now by 85000 through a helper on the VM's Date? sandbox.Date is FakeDate class with closure fakeNow inaccessible;
      // instead test the classification via elapsed_ms using Date patch trick: see next harness.
      return { ok: true, confirmed: false };
    };
    // separate real slow-clock harness
  } finally { h.cleanup(); }
  // Build harness where FakeDate.now advances inside confirm using a mutation hook on FakeDate? easiest patch Date.now in sandbox via custom class in createMainH cannot mutate
  // Use direct nativeConfirm classification with a confirm that resolves after mutating sandbox Date by overriding Date.now on Date object inside VM:
  const h2 = createMainH({ fakeDate: true, hostPlan: { ok: true, plan_token: 'hp_t', guild_name: 'G', mode: 'tunnel', encrypted: true, plaintext_lan: false, trust_eligible: true, companions: [{ id: 'comp_a', name: '小栗' }] } });
  try {
    const vmDate = h2.sandbox.Date;
    const realNow = vmDate.now;
    let slow = true;
    h2.sandbox.Date.now = function () { return slow ? realNow() + 85000 : realNow(); };
    h2.sandbox.cindy.confirm = async (payload) => {
      h2.calls.confirm.push(payload);
      const start = realNow();
      // First call elapsed measured as >80s by patching Date.now to jump after confirm; emulate via slow flag already returns +85000 on every now call; capture timing:
      return { ok: true, confirmed: false };
    };
    // With Date.now offset +85000 throughout, elapsed = 0! Need increment during await; override confirm to bump baseNow:
    let baseNow = realNow();
    h2.sandbox.Date.now = function () { return baseNow; };
    h2.sandbox.cindy.confirm = async (payload) => {
      h2.calls.confirm.push(payload);
      baseNow += 85000;
      return { ok: true, confirmed: false };
    };
    const slowRes = await h2.internals().runManagedHost({ guild_name: 'G', mode: 'tunnel', as_companion: 'comp_a' });
    assert.equal(slowRes.ok, false);
    assert.equal(slowRes.errorCode, 'E_CONFIRM_TIMEOUT');
    assert.equal(slowRes.timed_out, true);
    assert.match(slowRes.message, /疑似弹窗超时未操作/);
    // Quick decline (no elapsed >=80s) remains declined
    h2.sandbox.cindy.confirm = async (payload) => { h2.calls.confirm.push(payload); baseNow += 200; return { ok: true, confirmed: false }; };
    const quick = await h2.internals().runManagedHost({ guild_name: 'G', mode: 'tunnel', as_companion: 'comp_a' });
    assert.equal(quick.errorCode, 'E_CONFIRM_DECLINED');
    assert.equal(quick.declined, true);
  } finally { h2.cleanup(); }
  // Schema + UI wiring static checks
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
  assert.equal(manifest.version, '2.9.3');
  const hostTool = manifest.tools.find((t) => t.name === 'guild_host_invite');
  assert.equal(hostTool.parameters.properties.max_uses.type, 'integer');
  assert.equal(hostTool.parameters.properties.max_uses.minimum, 1);
  assert.equal(hostTool.parameters.properties.max_uses.maximum, 5);
  const mainHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'main.html'), 'utf8');
  const settingsHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'settings.html'), 'utf8');
  for (const [name, html] of [['main.html', mainHtml], ['settings.html', settingsHtml]]) {
    for (const id of ['settings-link-trust-mode', 'settings-trusted-host-input', 'settings-trusted-host-add-btn', 'settings-trust-current-host-btn', 'settings-trusted-hosts-list', 'settings-link-trust-audit']) {
      assert.ok(html.includes(`id="${id}"`), `${name} missing #${id}`);
    }
    assert.ok(html.includes('每次确认（默认）') && html.includes('受信任房主免确认') && html.includes('无人值守全权托管'));
    assert.ok(html.includes('信任此房主'));
    assert.equal(/<details|<summary/i.test(html), false);
  }
  const settingsView = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'settings-view.js'), 'utf8');
  assert.ok(settingsView.includes("linkTrust/update") && settingsView.includes("linkTrust/trustCurrentHost"));
  assert.ok(settingsView.includes('linkTrustMode') && settingsView.includes('trustedHostFingerprints') && settingsView.includes('recent_audit'));
  const mainUi = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'main-ui.js'), 'utf8');
  assert.ok(mainUi.includes('link_trust') && mainUi.includes('recent_audit') && mainUi.includes('linkTrustMode'));
  const mainJs = fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8');
  assert.ok(mainJs.includes('CONFIRM_TIMEOUT_FALLBACK_MS') && mainJs.includes('80000') && mainJs.includes('疑似弹窗超时未操作'));
  assert.ok(mainJs.includes('applyLinkTrustUpdate') && mainJs.includes('trustedHostFingerprints'));
});
