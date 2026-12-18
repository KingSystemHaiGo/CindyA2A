'use strict';
// v2.8 shard B (host UX + compatibility): P0 host contract alignment and P1 experience upgrades.
// Verifies everything degrades gracefully on Cindy 0.1.189 (the macOS stable baseline).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');
const MAIN_PATH = path.join(PLUGIN_DIR, 'main.js');

async function waitFor(fn, timeoutMs = 2000, label = 'condition') {
  const started = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - started > timeoutMs) throw new Error('timeout waiting for ' + label);
    await new Promise((r) => setImmediate(r));
  }
}

// Deterministic timer scheduler: Heartbeat coalescing is verified without waiting 30s.
function createMainHarness(opts = {}) {
  const calls = {
    rpc: [], confirm: [], toolResults: [], cards: [], acks: [], uiResponses: [],
    hostCalls: [], companion: [], sent: [], request: []
  };
  let hostHandler = null;
  const channels = [];
  const uiPending = new Map();
  let uiSeq = 0;
  const timers = new Map();
  let timerSeq = 0;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; channels.push(this); }
    postMessage(data) {
      calls.uiResponses.push(data);
      if (data && data.type === 'ui/response' && data.reqId && uiPending.has(data.reqId)) {
        const p = uiPending.get(data.reqId);
        uiPending.delete(data.reqId);
        if (data.ok) p.resolve(data.result);
        else { const e = new Error(data.error || 'UI action failed'); e.code = data.code; p.reject(e); }
      }
    }
  }
  const confirmImpl = opts.confirm;
  const companionsMock = opts.companions === null ? undefined : {
    async list() { return opts.companionsList ? opts.companionsList() : { observedAt: Date.now(), companions: [] }; },
    async avatar() { return { src: null, fallback: '伴' }; },
    async watch() { return { subscriptionId: 'sub_m28' }; },
    ...(opts.companionApi || {})
  };
  const sandbox = {
    console,
    setTimeout: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms: Number(ms) || 0 }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer,
    BroadcastChannel: MockBC,
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    cindy: {
      onHostMessage(fn) { hostHandler = fn; },
      async send(msg) {
        calls.sent.push(msg);
        if (msg && msg.type === 'tool-result') calls.toolResults.push(msg);
        if (msg && msg.type === 'card-update') calls.cards.push(msg);
        if (msg && msg.type === 'card-action-ack') calls.acks.push(msg);
        return { ok: true, accepted: 1 };
      },
      ...(opts.request ? { request: async (payload) => { calls.request.push(payload); return opts.request(payload); } } : {}),
      companions: companionsMock,
      ...(opts.host ? { host: opts.host } : {}),
      ...(opts.companions === null ? { companions: undefined } : {}),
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
          if (req.method === 'ui/syncCompanions') return { ok: true, result: { ok: true } };
          if (req.method === 'routine/setStatus') return { ok: true, result: { ok: true } };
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
  if (typeof confirmImpl === 'function') {
    sandbox.cindy.confirm = async (payload) => { calls.confirm.push(payload); return confirmImpl(payload); };
  }
  vm.runInNewContext(fs.readFileSync(MAIN_PATH, 'utf8'), sandbox, { filename: 'main.js' });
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
  function flushTimers(predicate) {
    const fired = [];
    for (const [id, rec] of Array.from(timers.entries())) {
      if (predicate && !predicate(rec)) continue;
      timers.delete(id);
      fired.push(rec);
      try { rec.fn(); } catch (e) { /* ignore */ }
    }
    return fired;
  }
  return {
    sandbox, calls, internals: () => sandbox.__cindyA2aInternals,
    getHostHandler: () => hostHandler, sendUi, timers, flushTimers
  };
}

async function toolCall(harness, tool, args, extra) {
  const before = harness.calls.toolResults.length;
  harness.getHostHandler()({ type: 'tool-call', callId: (extra && extra.callId) || ('call_' + tool + '_' + before), tool, args, ...(extra || {}) });
  await waitFor(() => harness.calls.toolResults.length > before, 2000, 'tool result for ' + tool);
  return harness.calls.toolResults[harness.calls.toolResults.length - 1];
}

test('v2.8 manifest + nav icon + locale/UI static contract (0.1.189 compatible baseline)', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
  // Compatibility red line: never raise the floor above the macOS stable host 0.1.189.
  assert.match(manifest.minCindyVersion, /^0\.1\.\d+$/);
  const [maj, min, pat] = manifest.minCindyVersion.split('.').map(Number);
  const floor = [maj, min, pat];
  assert.ok(floor[0] < 0 || (floor[0] === 0 && (floor[1] < 1 || (floor[1] === 1 && floor[2] <= 189))), 'minCindyVersion must stay <= 0.1.189 for v2.8');
  assert.deepEqual(manifest.agent.hostTools, ['discovery'], 'P0-1 host_devices needs discovery host tool declaration');
  assert.equal(manifest.agent.companions, true);
  assert.deepEqual(manifest.card, { externalLinks: true }, 'P1-1 chat cards with cindy:// session links');
  assert.equal(manifest.mainView.icon, 'globe', 'keep system fallback icon for old hosts');
  assert.equal(manifest.mainView.navIcon, 'assets/nav.svg');
  const svg = fs.readFileSync(path.join(PLUGIN_DIR, manifest.mainView.navIcon), 'utf8');
  assert.ok(Buffer.byteLength(svg, 'utf8') <= 6144, 'nav icon sanitized size limit');
  assert.ok(/viewBox="0 0 24 24"/.test(svg) && /prefers-color-scheme:\s*dark/.test(svg), 'nav icon must adapt to light/dark');
  assert.equal(/currentColor/.test(svg), false, 'nav icon is rendered as an image; currentColor does not follow host theme');
  assert.equal(/<script|<image|foreignObject|xlink:href/i.test(svg), false, 'nav icon must stay scriptless/vector only');
  assert.ok(/fill="none"/.test(svg), 'stroke icons need explicit fill="none"');

  // P0-4: page locale comes from uiLocale ?? locale only, never navigator.language.
  const commonJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'common.js'), 'utf8');
  assert.equal(/navigator\.language/.test(commonJs), false, 'navigator.language fallback must be removed');
  assert.ok(commonJs.includes("xhr.open('GET', '/app-context', false)") && commonJs.includes('uiLocale || ctx.locale'));
  const mainJs = fs.readFileSync(MAIN_PATH, 'utf8');
  assert.ok(mainJs.includes("cindy.request({ kind: 'app-context' })") && mainJs.includes("msg.name === 'host-context-changed'"));
  // P1-2: UI wires interaction/answer/open with allowHere gate and no hand-rolled allow dialog.
  const mainUi = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'main-ui.js'), 'utf8');
  assert.ok(mainUi.includes("'companions/interaction'") && mainUi.includes("'companions/answer'") && mainUi.includes("'companions/open'"));
  assert.ok(mainUi.includes('allowHere !== true') && mainUi.includes('去 Cindy'), 'allowHere:false must route to open, not a plugin-drawn allow dialog');
  assert.equal(/data-ghost-action|createElement\(['"]dialog/.test(mainUi), false, 'plugin UI must not draw its own confirmation dialog');
});

test('v2.8 P0-1 host_devices discovery: parses contract, refines remote online state, degrades on old host', async () => {
  // 1) Old host: no cindy.host → unsupported, zero throws, companions still work.
  const old = createMainHarness({ companionsList: () => ({ observedAt: Date.now(), companions: [
    { id: 'c_mac', name: 'mac同学', home: { isSelf: true, online: true } },
    { id: 'c_win', name: '小王同学', home: { isSelf: false, online: true, deviceName: 'DESKTOP-FQR4HCG' } }
  ] }) });
  await waitFor(() => old.internals().companionState().observedAt, 2000, 'old host companions');
  const oldHd = await old.internals().probeHostDevices();
  assert.equal(oldHd.available, false);
  assert.equal(oldHd.reason, 'unsupported');
  assert.equal(old.internals().companionState().available, true, 'companions keep working without discovery');

  // 2) New host: cindy_helper host_devices content envelope; remote device offline flips companion online flag only.
  const hostCalls = [];
  const fresh = createMainHarness({
    host: { async call(server, tool, args) {
      hostCalls.push({ server, tool, args });
      return { content: [{ type: 'text', text: JSON.stringify({
        devices: [
          { deviceId: 'local', deviceName: 'mac-mini', local: true, online: true, available: true },
          { deviceId: 'dev-win', deviceName: 'DESKTOP-FQR4HCG', online: false, available: false, unavailableReason: 'REMOTE_DEVICE_OFFLINE' }
        ],
        crossDeviceAvailable: true, stale: false, partial: false
      }) }] };
    } },
    companionsList: () => ({ observedAt: Date.now(), companions: [
      { id: 'c_win', name: '小王同学', home: { isSelf: false, online: true, deviceName: 'DESKTOP-FQR4HCG' } }
    ] })
  });
  await waitFor(() => fresh.internals().companionState().observedAt, 2000, 'new host companions');
  assert.ok(hostCalls.some((c) => c.server === 'cindy_helper' && c.tool === 'host_devices'), 'must call documented host_devices contract');
  const hd = fresh.internals().hostDevicesState();
  assert.equal(hd.available, true);
  assert.equal(hd.crossDeviceAvailable, true);
  assert.equal(hd.devices.length, 2);
  const comp = fresh.internals().companionState().companions[0];
  assert.equal(comp.locality, 'remote', 'discovery must never change locality/trust');
  assert.equal(comp.home.online, false, 'device online state refines companion presence display');
  assert.equal(comp.home.unavailableReason, 'REMOTE_DEVICE_OFFLINE');

  // 3) Host rejected discovery (old host / revoked approval): degrade as unavailable, no crash.
  const denied = createMainHarness({ host: { async call() { const e = new Error('permission denied'); e.code = 'PERMISSION_DENIED'; throw e; } } });
  const deniedState = await denied.internals().probeHostDevices();
  assert.equal(deniedState.available, false);
  assert.equal(deniedState.reason, 'PERMISSION_DENIED');
  assert.equal(deniedState.devices.length, 0);

  // 4) Malformed payload degrades too.
  const malformed = createMainHarness({ host: { async call() { return { content: [{ type: 'text', text: 'not json' }] }; } } });
  const badState = await malformed.internals().probeHostDevices();
  assert.equal(badState.available, false);
});

test('v2.8 P0-2 companions heartbeat filtering: pure heartbeat coalesced, real change refreshes immediately', async () => {
  let listCalls = 0;
  const h = createMainHarness({ companionsList: () => { listCalls++; return { observedAt: Date.now(), companions: [] }; } });
  await waitFor(() => h.internals().companionState().observedAt && h.internals().companionState().subscriptionId === 'sub_m28', 2000, 'watch ready');
  const baseline = listCalls;
  h.flushTimers();

  // Pure heartbeat: no immediate refresh; a 30s reconcile timer is scheduled instead.
  h.getHostHandler()({ type: 'companions-changed', subscriptionId: 'sub_m28', seq: 1, reason: 'heartbeat' });
  // The heartbeat schedule lives in the fake timer queue with the documented 30s delay.
  const pending = Array.from(h.timers.values()).filter((t) => t.ms === h.internals().HEARTBEAT_RECONCILE_MS);
  assert.equal(pending.length, 1, 'one coalesced heartbeat reconcile scheduled');
  assert.ok(h.internals().HEARTBEAT_RECONCILE_MS >= 30000, 'heartbeat reconcile must be delayed >= 30s');
  assert.equal(listCalls, baseline, 'heartbeat must not trigger immediate companions.list');

  // Many heartbeats in the window collapse into the same single timer.
  h.getHostHandler()({ type: 'companions-changed', subscriptionId: 'sub_m28', seq: 2, reason: 'heartbeat' });
  h.getHostHandler()({ type: 'companions-changed', subscriptionId: 'sub_m28', seq: 3, reason: 'heartbeat' });
  assert.equal(Array.from(h.timers.values()).filter((t) => t.ms === 30000).length, 1, 'heartbeats coalesce');

  // Real change: cancels the delayed reconcile and schedules the immediate 250ms refresh.
  h.getHostHandler()({ type: 'companions-changed', subscriptionId: 'sub_m28', seq: 4 });
  assert.equal(Array.from(h.timers.values()).filter((t) => t.ms === 30000).length, 0, 'heartbeat timer cancelled by real change');
  const immediate = h.flushTimers((t) => t.ms === 250);
  assert.equal(immediate.length, 1);
  await waitFor(() => listCalls > baseline, 1000, 'immediate companions refresh');
  assert.equal(listCalls, baseline + 1, 'real change refreshes exactly once');

  // Old host without reason field behaves like a real change (backward compatible).
  h.flushTimers();
  const beforeOld = listCalls;
  h.getHostHandler()({ type: 'companions-changed', subscriptionId: 'sub_m28', seq: 5 });
  h.flushTimers((t) => t.ms === 250);
  await waitFor(() => listCalls > beforeOld, 1000, 'old-host change refresh');

  // Once the delayed heartbeat reconcile fires it does reconcile (missed-notification safety net).
  const beforeReconcile = listCalls;
  h.flushTimers();
  h.getHostHandler()({ type: 'companions-changed', subscriptionId: 'sub_m28', seq: 6, reason: 'heartbeat' });
  h.flushTimers((t) => t.ms === 30000);
  await waitFor(() => listCalls > beforeReconcile, 1000, 'heartbeat reconcile fired');
});

test('v2.8 P0-3 LIFECYCLE_INVALIDATED: quiet abort, no pending-approval queue entry, no retry', async () => {
  const hostPlan = { ok: true, plan_token: 'hp_m28', guild_name: '联调公会', mode: 'tunnel', ttl_ms: 86400000, plaintext_lan: false, companions: [{ id: 'c1', name: '小王同学' }] };
  let hostApplied = 0;
  const h = createMainHarness({
    confirm: async () => ({ ok: false, confirmed: false, errorCode: 'LIFECYCLE_INVALIDATED' }),
    rpc: {
      'hosting/plan': async () => hostPlan,
      'tool/guild_host_invite': async () => { hostApplied++; return { ok: true }; },
      'join/plan': async () => ({ ok: true, plan_token: 'jp_m28', guild_name: '联调公会', relay_host: 'x.trycloudflare.com', host_fingerprint: 'abc1234567890def', host_fingerprint_short: 'abc12345', encrypted: true, companion: { id: 'c2', name: 'mac同学' }, requires_companion_release: true }),
      'tool/guild_join_invite': async () => { hostApplied++; return { ok: true }; }
    }
  });

  const hostRes = await h.internals().runManagedHost({ guild_name: '联调公会', mode: 'auto' });
  assert.equal(hostRes.ok, false);
  assert.equal(hostRes.lifecycle_invalidated, true);
  assert.equal(hostRes.errorCode, 'E_LIFECYCLE_INVALIDATED');
  assert.match(hostRes.message, /作废/);
  assert.equal(hostApplied, 0, 'nothing may be applied after lifecycle invalidation');
  assert.equal(h.internals().publicPendingApprovals().length, 0, 'must NOT fall into the pending approval queue');
  assert.equal(h.internals().pendingApprovals().length, 0, 'not recorded at all (never counted as a refusal)');

  const joinRes = await h.internals().runManagedJoin({ link: 'https://x/j/g#t=abc' }, null);
  assert.equal(joinRes.lifecycle_invalidated, true);
  assert.equal(joinRes.errorCode, 'E_LIFECYCLE_INVALIDATED');
  assert.equal(h.internals().pendingApprovals().length, 0);
  assert.equal(hostApplied, 0);
  // Native confirm was attempted at most once per action (no automatic re-prompt / retry loop).
  assert.equal(h.calls.confirm.length, 2);

  const mintRes = await h.internals().runConfirmedMintInvite({ origin: 'wss://relay.example', adminToken: 'tok' });
  assert.equal(mintRes.lifecycle_invalidated, true);
  assert.equal(h.internals().pendingApprovals().length, 0);

  // Tool-call path surfaces the distinct code without queueing.
  const toolRes = await toolCall(h, 'guild_host_invite', { guild_name: '联调公会', mode: 'auto' });
  assert.equal(toolRes.ok, false);
  assert.equal(toolRes.errorCode, 'E_LIFECYCLE_INVALIDATED');
  assert.equal(h.internals().pendingApprovals().length, 0);

  // Queued approval that hits lifecycle invalidation while applying is dropped as invalidated, not left pending.
  const h2 = createMainHarness({
    confirm: async () => ({ ok: false, confirmed: false, errorCode: 'BUSY' }),
    rpc: {
      'hosting/plan': async () => hostPlan,
      'tool/guild_host_invite': async () => { const e = new Error('LIFECYCLE_INVALIDATED: instance retired'); e.code = 'E_LIFECYCLE_INVALIDATED'; throw e; }
    }
  });
  const blocked = await h2.internals().runManagedHost({ guild_name: '联调公会', mode: 'auto' });
  assert.equal(blocked.ok, false);
  const pending = h2.internals().publicPendingApprovals();
  assert.equal(pending.length, 1, 'BUSY (a real unavailable confirm) still queues as before');
  const approveRes = await h2.internals().approvePendingApproval(pending[0].id);
  assert.equal(approveRes.lifecycle_invalidated, true);
  assert.equal(h2.internals().publicPendingApprovals().length, 0, 'invalidated approval is cleared quietly');
  assert.equal(h2.internals().pendingApprovals()[0].status, 'invalidated');
});

test('v2.8 P0-4 app-context locale: uiLocale ?? locale, unsupported falls back to English, host-context-changed broadcast', async () => {
  const h = createMainHarness({ request: async () => ({ ok: true, context: { region: 'cn', locale: 'zh-CN', uiLocale: 'zh-TW' } }) });
  await waitFor(() => h.calls.request.length > 0, 1000, 'app-context request');
  assert.deepEqual({ ...h.calls.request[0] }, { kind: 'app-context' });
  await waitFor(() => h.internals().localeState().raw === 'zh-TW', 1000, 'locale applied');
  assert.equal(h.internals().localeState().lang, 'zh-CN', 'zh variants map to bundled zh-CN');
  const full = await h.sendUi('state/full', {});
  assert.equal(full.ui_locale, 'zh-CN');

  // New host 10-language locale falls back to en (only zh-CN/en resources are bundled).
  for (const raw of ['ja', 'ko', 'fr', 'de', 'es', 'pt-BR', 'zh-Hant']) {
    const host = createMainHarness({ request: async () => ({ ok: true, context: { region: 'global', locale: 'en', uiLocale: raw } }) });
    await waitFor(() => host.internals().localeState().raw === raw, 1000, 'locale ' + raw);
    assert.equal(host.internals().localeState().lang, raw === 'zh-Hant' ? 'zh-CN' : 'en', raw);
  }
  // Old host returns only locale (no uiLocale).
  const legacy = createMainHarness({ request: async () => ({ ok: true, context: { region: 'cn', locale: 'en' } }) });
  await waitFor(() => legacy.internals().localeState().raw === 'en', 1000, 'legacy locale');
  assert.equal(legacy.internals().localeState().lang, 'en');
  // No cindy.request at all: never crashes, safe English fallback.
  const bare = createMainHarness();
  assert.equal(bare.internals().localeState().lang, 'en');

  // host-context-changed broadcast updates mainView/panel language source live.
  const before = h.calls.uiResponses.filter((m) => m && m.type === 'locale').length;
  h.getHostHandler()({ type: 'host-context-changed', ok: true, context: { region: 'cn', locale: 'zh-CN', uiLocale: 'en' } });
  assert.equal(h.internals().localeState().lang, 'en');
  const localeMsgs = h.calls.uiResponses.filter((m) => m && m.type === 'locale');
  assert.ok(localeMsgs.length > before, 'locale change broadcast to pages');
  assert.equal(localeMsgs[localeMsgs.length - 1].lang, 'en');
});

test('v2.8 P1-1 chat cards: escaped HTML, need_human one-tap with clickId ack, host invite never leaks token', async () => {
  let decisionCalls = [];
  const h = createMainHarness({
    confirm: async () => ({ ok: true, confirmed: true }),
    rpc: {
      'hosting/plan': async (p) => ({ ok: true, plan_token: 'hp_card', guild_name: (p && p.guild_name) || '联调公会', mode: 'lan', ttl_ms: 3600000, plaintext_lan: true, companions: [] }),
      'tool/guild_post': async (p) => ({
        ok: true, kind: 'need_human', event_id: 'evt_1', need_id: 'need_42', options: ['按默认假设继续', '改成保守方案'],
        quest: { quest_id: 'q_demo" onclick="x', need_id: 'need_42' }
      }),
      'human/decision': async (p) => { decisionCalls.push(p); return { ok: true, event_id: 'evt_2' }; },
      'tool/guild_propose_adopt': async () => ({ ok: true, proposal_id: 'prop_1', title: '采纳改动' }),
      'tool/guild_host_invite': async () => ({
        ok: true, guild_id: 'g_relay', guild_name: '联调公会', host_fingerprint: 'abc1234567890def',
        link: 'https://x.trycloudflare.com/j/g#t=SUPERSECRETTOKEN&hf=abc1234567890def', adminToken: 'ADMIN_SECRET_TOKEN',
        plaintext_lan: true, expires_at: Date.now() + 3600000
      })
    }
  });

  // need_human card: escaped untrusted text, whitelisted buttons with pending label, card sent BEFORE tool-result.
  const hostile = '请拍板 <script>alert(1)</script> <img src=x onerror=alert(2)> "quoted"';
  const res = await toolCall(h, 'guild_post', { kind: 'need_human', quest_id: 'q_1', text: hostile, options: ['按默认假设继续', '改成保守方案'] }, { callId: 'call_card_1', sessionId: 'sess_ABC-123' });
  assert.equal(res.ok, true);
  assert.equal(h.calls.cards.length, 1);
  const card = h.calls.cards[0];
  assert.equal(card.callId, 'call_card_1');
  assert.equal(card.v, 2);
  assert.equal(card.state, 'done');
  assert.ok(card.height >= 1 && card.height <= 900);
  assert.equal(/<script>/i.test(card.html), false, 'untrusted partner text must be escaped');
  assert.equal(/<[a-z][^>]*\son\w+\s*=/i.test(card.html), false, 'no event attributes may survive');
  assert.ok(card.html.includes('&lt;script&gt;'));
  assert.ok(card.html.includes('data-ghost-action="ca:') && card.html.includes('data-ghost-pending-label="正在提交…"'));
  assert.ok(card.html.includes('cindy://session/sess_ABC-123'), 'trusted session ID renders native task link');
  const cardIdx = h.calls.sent.findIndex((m) => m.type === 'card-update');
  const resultIdx = h.calls.sent.findIndex((m) => m.type === 'tool-result');
  assert.ok(cardIdx >= 0 && cardIdx < resultIdx, 'card-update must be sent before tool-result');

  // Extract the issued action id and simulate a real host click with clickId.
  const actionId = /data-ghost-action="(ca:[^"]+)"/.exec(card.html)[1];
  h.getHostHandler()({ type: 'event', name: 'card-action', callId: 'call_card_1', actionId, clickId: 'click_ABC12345', sessionId: 'sess_ABC-123' });
  await waitFor(() => h.calls.acks.some((a) => a.status === 'done'), 2000, 'card action done ack');
  assert.equal(h.calls.acks[0].clickId, 'click_ABC12345');
  assert.equal(h.calls.acks[0].status, 'accepted', 'first ack must be accepted');
  assert.equal(decisionCalls.length, 1);
  assert.equal(decisionCalls[0].quest_id, 'q_demo" onclick="x');
  assert.equal(decisionCalls[0].target, 'need_42');
  assert.equal(decisionCalls[0].resolution, '按默认假设继续');
  assert.ok(decisionCalls[0].gesture && decisionCalls[0].gesture.nonce, 'card click still issues a main.js human gesture');
  assert.ok(h.calls.cards.some((c) => c.callId === 'call_card_1' && /已提交你的选择/.test(c.html)));

  // Replay of the same action id is rejected (single-use), and unknown ids fail closed with rejected ack.
  const ackBefore = h.calls.acks.length;
  h.getHostHandler()({ type: 'event', name: 'card-action', callId: 'call_card_1', actionId, clickId: 'click_REPLAY99' });
  await waitFor(() => h.calls.acks.length >= ackBefore + 2, 1000, 'replay ack');
  assert.equal(h.calls.acks[h.calls.acks.length - 1].status, 'rejected');
  assert.equal(decisionCalls.length, 1, 'replayed click must not execute twice');

  // Host invite card: no link, no token, no admin secret anywhere in history HTML.
  const inv = await toolCall(h, 'guild_host_invite', { guild_name: '联调公会', mode: 'tunnel', as_companion: 'mac同学' }, { callId: 'call_card_2' });
  assert.equal(inv.ok, true);
  const inviteCard = h.calls.cards.find((c) => c.callId === 'call_card_2');
  assert.ok(inviteCard, 'host invite renders a card');
  assert.ok(inviteCard.html.includes('联调公会') && inviteCard.html.includes('abc1234567890def') && inviteCard.html.includes('ws:// 局域网明文'));
  assert.equal(inviteCard.html.includes('SUPERSECRETTOKEN'), false, 'one-time invite token must never enter chat history HTML');
  assert.equal(inviteCard.html.includes('ADMIN_SECRET_TOKEN'), false);
  assert.equal(inviteCard.html.includes('trycloudflare.com'), false, 'no invite link in card history');
  assert.match(inviteCard.html, /只在本次工具结果/);

  // propose_adopt card: diff escaped; other tools produce no card.
  await toolCall(h, 'guild_propose_adopt', { quest_id: 'q_1', title: '改 <b>配置</b>', diff: '+ a\n+ <img src=x onerror=alert(1)>' }, { callId: 'call_card_3' });
  const proposalCard = h.calls.cards.find((c) => c.callId === 'call_card_3');
  assert.ok(proposalCard && proposalCard.html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.equal(/<[a-z][^>]*\son\w+\s*=/i.test(proposalCard.html), false);
  const cardCount = h.calls.cards.length;
  await toolCall(h, 'guild_roster', {});
  assert.equal(h.calls.cards.length, cardCount, 'guild_roster does not render a chat card');
});

test('v2.8 P1-2 companions interaction/answer/open: capability-gated, sanitized, native allow only', async () => {
  // Old host: companions lacks interaction/answer/open → explicit unavailable errors, never crash.
  const old = createMainHarness();
  await waitFor(() => old.internals().companionState().observedAt, 1000, 'old ready');
  await assert.rejects(() => old.sendUi('companions/interaction', { companionId: 'c1', interactionRef: 'r1' }), (e) => e.code === 'E_COMPANIONS_INTERACTION_UNAVAILABLE');
  await assert.rejects(() => old.sendUi('companions/answer', { companionId: 'c1', interactionRef: 'r1', answer: { kind: 'question', answers: [{ choices: ['A'] }] } }), (e) => e.code === 'E_COMPANIONS_ANSWER_UNAVAILABLE');
  await assert.rejects(() => old.sendUi('companions/open', { companionId: 'c1' }), (e) => e.code === 'E_COMPANIONS_OPEN_UNAVAILABLE');

  // New host: interactions sync into companionState (list) and UI actions forward strictly validated shapes.
  const forwarded = [];
  const newHost = createMainHarness({
    companionsList: () => ({ observedAt: Date.now(), companions: [{
      id: 'c_bg', name: '哈基米老师', status: 'running', activity: { phase: 'needs-interaction', summary: '等待确认' },
      interactions: [{ ref: 'iref_1', kind: 'question', title: null }, { ref: 'iref_2', kind: 'other', title: '安装插件确认' }],
      home: { isSelf: true, online: true }
    }] }),
    companionApi: {
      async interaction(args) {
        forwarded.push(['interaction', args]);
        return { interaction: { kind: 'permission', action: 'command', tool: 'Bash', subject: 'npm test', preview: 'npm test --filter x', allowHere: true, secretField: 'should-not-leak' } };
      },
      async answer(args) { forwarded.push(['answer', args]); return { answered: true }; },
      async open(args) { forwarded.push(['open', args]); return { opened: true }; }
    }
  });
  await waitFor(() => newHost.internals().companionState().observedAt, 1000, 'new host companions');
  const comp = newHost.internals().companionState().companions[0];
  assert.equal(comp.interactions.length, 2, 'interactions reach the UI layer');

  const it = await newHost.sendUi('companions/interaction', { companionId: 'c_bg', interactionRef: 'iref_1' });
  assert.equal(it.interaction.kind, 'permission');
  assert.equal(it.interaction.allowHere, true);
  assert.equal('secretField' in it.interaction, false, 'only whitelisted fields pass to UI');
  assert.ok(it.interaction.preview.length <= 1200);

  const ans = await newHost.sendUi('companions/answer', { companionId: 'c_bg', interactionRef: 'iref_1', answer: { kind: 'permission', decision: 'allow', extraInjection: 1 } });
  assert.equal(ans.answered, true);
  assert.deepEqual(JSON.parse(JSON.stringify(forwarded[forwarded.length - 1][1].answer)), { kind: 'permission', decision: 'allow' }, 'only kind/decision forwarded; allow is handled by host native confirm');
  await assert.rejects(() => newHost.sendUi('companions/answer', { companionId: 'c_bg', interactionRef: 'iref_1', answer: { kind: 'permission', decision: 'maybe' } }), (e) => e.code === 'E_INVALID_ARGS');

  const q = await newHost.sendUi('companions/answer', { companionId: 'c_bg', interactionRef: 'iref_q', answer: { kind: 'question', answers: [{ choices: ['A'], text: '补充' }, { text: '仅文字' }] } });
  assert.equal(q.answered, true);
  assert.deepEqual(JSON.parse(JSON.stringify(forwarded[forwarded.length - 1][1].answer)), { kind: 'question', answers: [{ choices: ['A'], text: '补充' }, { choices: [], text: '仅文字' }] });

  const opened = await newHost.sendUi('companions/open', { companionId: 'c_bg', interactionRef: 'iref_2' });
  assert.equal(opened.opened, true);
  assert.deepEqual(JSON.parse(JSON.stringify(forwarded[forwarded.length - 1][1])), { companionId: 'c_bg', interactionRef: 'iref_2' });

  // ALLOW_IN_CINDY from host is surfaced to the UI as an error so the page can route to open.
  const denyHost = createMainHarness({
    companionsList: () => ({ observedAt: Date.now(), companions: [] }),
    companionApi: { async answer() { const e = new Error('ALLOW_IN_CINDY: allow in Cindy'); e.code = 'ALLOW_IN_CINDY'; throw e; } }
  });
  await waitFor(() => denyHost.internals().companionState().observedAt, 1000, 'deny host ready');
  await assert.rejects(() => denyHost.sendUi('companions/answer', { companionId: 'c_bg', interactionRef: 'r', answer: { kind: 'plan', decision: 'allow' } }), (e) => /ALLOW_IN_CINDY/.test(e.message));
});

test('v2.8 merge glue: P2P mode labels in confirm/card, plan lock includes p2p, UI exposes P2P host entry', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
  const hostTool = manifest.tools.find((t) => t.name === 'guild_host_invite');
  assert.ok(hostTool.parameters.properties.mode.enum.includes('p2p'), 'guild_host_invite mode enum exposes p2p');

  const p2pPlanFor = (token) => ({
    ok: true, plan_token: token, guild_name: 'P2P联调', mode: 'p2p', p2p: true, ttl_ms: 3600000,
    plaintext_lan: false, encrypted: true, companions: [{ id: 'c1', name: 'mac同学' }], guidance: 'Hyperswarm'
  });
  const joinPlanFor = (token) => ({
    ok: true, plan_token: token, guild_name: 'P2P联调', relay_origin: 'p2p://g_1', relay_host: 'P2P 直连（Hyperswarm）',
    encrypted: true, p2p: true, plaintext_lan: false, host_fingerprint: 'a1b2c3d4e5f60718', host_fingerprint_short: 'a1b2c3d4',
    companion: { id: 'c2', name: 'mac同学' }, requires_companion_release: true
  });

  let appliedHostMode = null;
  const h = createMainHarness({
    confirm: async () => ({ ok: true, confirmed: true }),
    rpc: {
      'hosting/plan': async (p) => ({ ...p2pPlanFor('hp_p2p_live'), mode: p.mode === 'p2p' ? 'p2p' : 'lan', p2p: p.mode === 'p2p' }),
      'join/plan': async () => joinPlanFor('jp_p2p_live'),
      'tool/guild_host_invite': async (p) => {
        appliedHostMode = p.mode;
        return { ok: true, guild_name: 'P2P联调', mode: 'p2p', p2p: true, link: 'cindy-a2a://p2p/g#t=SECRET&pt=topic', host_fingerprint: 'a1b2c3d4e5f60718', plaintext_lan: false };
      },
      'tool/guild_join_invite': async () => ({ ok: true }),
    }
  });
  const res = await h.internals().runManagedHost({ guild_name: 'P2P联调', mode: 'p2p' });
  assert.equal(res.ok, true);
  assert.equal(appliedHostMode, 'p2p');
  assert.match(h.calls.confirm[0].body, /跨公网 P2P 加密直连（Hyperswarm/);
  assert.equal(/局域网明文|ws:\/\//.test(h.calls.confirm[0].body), false, 'p2p host confirm must never be labelled plaintext LAN');

  const joinRes = await h.internals().runManagedJoin({ link: 'cindy-a2a://p2p/g_1#t=SECRET&hf=a1b2c3d4e5f60718&hk=AAAA' }, null);
  assert.equal(joinRes.ok, true);
  assert.match(h.calls.confirm[1].body, /跨公网 P2P 加密直连（Hyperswarm）/);
  assert.equal(/wss 加密|局域网/.test(h.calls.confirm[1].body), false, 'p2p join confirm must not claim cloudflared wss / plaintext LAN');

  // Plan drift detection: p2p flag participates in the host/join plan fingerprint lock.
  const fpP2P = h.internals().planFingerprint('host', p2pPlanFor('x'));
  const fpLan = h.internals().planFingerprint('host', { ...p2pPlanFor('x'), mode: 'lan', p2p: false, plaintext_lan: true });
  assert.notEqual(fpP2P, fpLan, 'plan fingerprint must change when p2p flips to lan');
  const joinP2P = h.internals().planFingerprint('join', joinPlanFor('x'));
  const joinRelay = h.internals().planFingerprint('join', { ...joinPlanFor('x'), p2p: false, relay_origin: 'wss://x.trycloudflare.com' });
  assert.notEqual(joinP2P, joinRelay);

  // Chat card for a P2P host invite: P2P label, still no token/link/topic in history HTML.
  h.calls.cards.length = 0;
  const inv = await toolCall(h, 'guild_host_invite', { guild_name: 'P2P联调', mode: 'p2p' }, { callId: 'call_p2p_card' });
  assert.equal(inv.ok, true);
  const card = h.calls.cards.find((c) => c.callId === 'call_p2p_card');
  assert.ok(card && card.html.includes('P2P 跨公网加密直连（Hyperswarm）'));
  assert.equal(card.html.includes('SECRET') || card.html.includes('pt=topic'), false, 'p2p topic/token must not enter card history');

  // UI entry: P2P host button wired to relayHostManaged mode p2p.
  const mainHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'main.html'), 'utf8');
  assert.ok(mainHtml.includes('id="relay-p2p-host-btn"'));
  const mainUi = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'main-ui.js'), 'utf8');
  assert.ok(mainUi.includes("requestManagedHost('p2p')") && mainUi.includes("requestManagedHost('auto')"));
});
