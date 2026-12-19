'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { tmpDir } = require('./helpers');
const { startRelay } = require('./helpers');
const { spawnWorker, wait, waitFor, setupDualGuild } = require('./worker-harness');
const { PLUGIN_DIR, launchChrome, BROWSER_BRIDGE_POLYFILL, createBridgeServer, auditIconCentering } = require('./browser-harness');

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==';

test('M3.8 decentralized peers + signed Agent Card sync: no human founder slot, no duplicate names, glyph-only card events', { timeout: 60000 }, async () => {
  const g = await setupDualGuild();
  try {
    const snap0 = await g.A.rpc('state/snapshot', {});
    assert.equal(snap0.guild.members.some((m) => m.member_id === snap0.identity.member_id), false, 'no fixed human founder member slot');
    assert.equal(snap0.guild.members.some((m) => m.role === 'founder'), false, 'no founder Agent role');
    await g.A.rpc('guild/addLocalCompanion', { companion: { id: 'comp_ha', companion_id: 'comp_ha', name: '哈基米老师', description: '架构把关 · 证据核验', role: 'member', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: TINY_PNG, fallback: '哈' } } });
    await g.B.rpc('guild/addLocalCompanion', { companion: { id: 'comp_wang', companion_id: 'comp_wang', name: '小王同学', description: '产品体验 · 协作推进', role: 'member', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '王' } } });
    await waitFor(async () => {
      const bs = await g.B.rpc('state/snapshot', {});
      const as = await g.A.rpc('state/snapshot', {});
      return bs.guild.members.some((m) => m.remote_peer && m.profile.display_name === '哈基米老师')
        && as.guild.members.some((m) => m.remote_peer && m.profile.display_name === '小王同学');
    }, 8000, 'both peers sync Agent Cards');
    const snapA = await g.A.rpc('state/snapshot', {});
    const snapB = await g.B.rpc('state/snapshot', {});
    const namesA = snapA.guild.members.map((m) => m.profile.display_name);
    assert.deepEqual(namesA.sort(), ['哈基米老师', '小王同学'].sort());
    assert.equal(new Set(namesA).size, namesA.length, 'no duplicate partner names');
    assert.ok(snapA.guild.members.every((m) => m.role === 'member'), 'all peers equal role');
    assert.ok(snapA.guild.members.every((m) => m.member_id !== snapA.identity.member_id), 'local node is not shown as a human founder');
    const remoteCardInA = snapA.guild.members.find((m) => m.remote_peer && m.profile.display_name === '小王同学');
    assert.equal(remoteCardInA.description, '产品体验 · 协作推进');
    assert.equal(remoteCardInA.profile.avatar.fallback, '王');
    assert.ok(snapA.guild.agent_cards.some((c) => c.name === '哈基米老师' && c.avatar_glyph === '哈'));
    // Signed agent.card events exist on relay/log and never carry base64 image payloads.
    const relayEvents = [...g.server.relay.streams.values()].flatMap((stream) => [...stream.values()].flat());
    const cardEvents = relayEvents.filter((e) => e.type === 'agent.card');
    assert.ok(cardEvents.length >= 2, 'both agent.card events reach relay');
    for (const ev of cardEvents) {
      assert.ok(ev.sig && ev.event_id, 'agent.card is signed');
      assert.equal(JSON.stringify(ev.payload).includes('data:image'), false, 'card payload must not include base64 avatar');
      assert.equal(JSON.stringify(ev.payload).includes(TINY_PNG), false);
      assert.ok(ev.payload.name && ev.payload.avatar_glyph && ev.payload.owner_member_id && ev.payload.owner_fingerprint);
      assert.ok(ev.payload.specialty);
    }
    // Updating a companion's card fields syncs a new signed agent.card to peers.
    await g.A.rpc('ui/syncCompanions', {
      observedAt: Date.now(),
      companions: [
        { id: 'comp_ha', name: '哈基米老师', description: '架构把关 · 更新签名名片', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, avatar: { src: TINY_PNG, fallback: '哈' } },
        { id: 'comp_wang', name: '小王同学', description: '产品体验 · 协作推进', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, avatar: { src: null, fallback: '王' } }
      ]
    });
    await waitFor(async () => {
      const bs = await g.B.rpc('state/snapshot', {});
      const m = bs.guild.members.find((x) => x.remote_peer && x.profile.display_name === '哈基米老师');
      return m && m.description === '架构把关 · 更新签名名片';
    }, 6000, 'updated Agent Card reaches peer');
    // Removing a local companion publishes state=removed and hides it remotely.
    await g.A.rpc('guild/removeLocalCompanion', { id: 'comp_ha' });
    await waitFor(async () => {
      const bs = await g.B.rpc('state/snapshot', {});
      return !bs.guild.members.some((m) => m.remote_peer && m.profile.display_name === '哈基米老师');
    }, 6000, 'removed Agent Card hidden on peer');
  } finally { await g.close(); }
});

test('M3.8 external relay host/mint/join: one-step host, invite link with guild name/fingerprint/token, history and Agent Cards sync', { timeout: 60000 }, async () => {
  const dirA = tmpDir('cindy-m38-ext-a-');
  const dirB = tmpDir('cindy-m38-ext-b-');
  const serverRef = { server: null };
  const A = spawnWorker(dirA);
  const B = spawnWorker(dirB);
  try {
    await A.rpc('identity/bootstrapLocal', {});
    await B.rpc('identity/bootstrapLocal', {});
    const created = await A.rpc('guild/create', { name: '外部联机公会' });
    const hostGuildId = created.snapshot.active_guild_id;
    const relayServer = await startRelay({ guildId: hostGuildId, keepDataDir: true });
    serverRef.server = relayServer;
    await A.rpc('guild/addLocalCompanion', { companion: { id: 'comp_ha', companion_id: 'comp_ha', name: '哈基米老师', description: '架构把关', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '哈' } } });
    await A.rpc('quest/start', { quest_id: 'q_ext_history', text: '外部联机历史协作', round_budget: 6 });
    const hosted = await A.rpc('relay/host', {
      origin: `ws://127.0.0.1:${relayServer.addr.port}`,
      adminToken: relayServer.relay.opts.adminToken,
      ttl_ms: 3600000
    });
    assert.equal(hosted.ok, true);
    assert.equal(hosted.hosted, true);
    assert.ok(hosted.link.includes(`/j/${hostGuildId}#`));
    assert.ok(hosted.link.includes('g=' + encodeURIComponent('外部联机公会')));
    assert.ok(hosted.link.includes('&fp=' + hosted.guild_fingerprint));
    assert.equal(hosted.warning, 'PLAINTEXT_LAN_ONLY');
    assert.equal(hosted.plaintext_lan, true);
    assert.equal(hosted.guild_name, '外部联机公会');
    assert.ok(hosted.join_token_masked.includes('…'));
    const parsed = await B.rpc('relay/parseInvite', { link: hosted.link });
    assert.equal(parsed.guild_name, '外部联机公会');
    assert.equal(parsed.warning, 'PLAINTEXT_LAN_ONLY');
    assert.equal(parsed.guild_id, hostGuildId);
    assert.equal(parsed.guild_fingerprint, hosted.guild_fingerprint);
    assert.equal(parsed.requires_explicit_confirm, true);
    await B.rpc('relay/join', { link: hosted.link, confirmedOrigin: parsed.origin });
    await waitFor(async () => {
      const bs = await B.rpc('state/snapshot', {});
      return bs.quests.some((q) => q.quest_id === 'q_ext_history')
        && bs.guild.members.some((m) => m.remote_peer && m.profile.display_name === '哈基米老师')
        && bs.connection.state === 'connected';
    }, 8000, 'external peer syncs history and Agent Card');
    const snapB = await B.rpc('state/snapshot', {});
    assert.equal(snapB.guild.name, '外部联机公会');
    assert.equal(snapB.guild.members.some((m) => m.remote_peer && m.profile.avatar && m.profile.avatar.fallback === '哈'), true);
    // Guest's own local guild remains isolated; new guild is additive.
    assert.ok(snapB.guilds.some((g) => g.id === 'local-guild'), 'guest local guild remains');
    // Guest publishes its Agent Card; host sees it.
    await B.rpc('guild/addLocalCompanion', { companion: { id: 'comp_wang', companion_id: 'comp_wang', name: '小王同学', description: '产品体验', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '王' } } });
    await waitFor(async () => (await A.rpc('state/snapshot', {})).guild.members.some((m) => m.remote_peer && m.profile.display_name === '小王同学'), 6000, 'host sees guest Agent Card');
    // Additional invite minting from hosted guild yields a fresh one-time token.
    const minted = await A.rpc('relay/mintInvite', { origin: `ws://127.0.0.1:${relayServer.addr.port}`, adminToken: relayServer.relay.opts.adminToken, ttl_ms: 3600000 });
    assert.equal(minted.ok, true);
    assert.notEqual(minted.link, hosted.link, 'fresh invite uses a fresh one-time token');
    assert.ok(minted.link.includes('g=' + encodeURIComponent('外部联机公会')));
  } finally {
    await A.close(); await B.close();
    if (serverRef.server) await serverRef.server.close().catch(() => {});
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('M3.8 auto reconnect with exponential backoff and zero-loss catch-up after relay restart', { timeout: 60000 }, async () => {
  const guildId = `g_reconnect_${Math.random().toString(16).slice(2, 8)}`;
  const relayDir = tmpDir('cindy-m38-relay-');
  const dirA = tmpDir('cindy-m38-rc-a-');
  const dirB = tmpDir('cindy-m38-rc-b-');
  const server1 = await startRelay({ guildId, dataDir: relayDir, keepDataDir: true });
  const port = server1.addr.port;
  const env = { CINDY_A2A_RECONNECT_BASE_MS: '120', CINDY_A2A_RECONNECT_MAX_MS: '800' };
  const A = spawnWorker(dirA, env);
  const B = spawnWorker(dirB, env);
  let server2 = null;
  try {
    await A.rpc('identity/bootstrapLocal', {});
    await B.rpc('identity/bootstrapLocal', {});
    const aInfo = await A.rpc('identity/status', {});
    const bInfo = await B.rpc('identity/status', {});
    const aTok = server1.relay.issueToken({ memberId: aInfo.member_id });
    const aLink = `http://127.0.0.1:${port}/j/${guildId}#${aTok.join_token}`;
    const aParsed = await A.rpc('relay/parseInvite', { link: aLink });
    await A.rpc('relay/join', { link: aLink, confirmedOrigin: aParsed.origin, createGuild: true });
    await A.rpc('guild/admit', { member_id: bInfo.member_id, pubkey: bInfo.pubkey, role: 'member' });
    const bTok = server1.relay.issueToken({ memberId: bInfo.member_id });
    const bLink = `http://127.0.0.1:${port}/j/${guildId}#${bTok.join_token}`;
    const bParsed = await B.rpc('relay/parseInvite', { link: bLink });
    await B.rpc('relay/join', { link: bLink, confirmedOrigin: bParsed.origin });
    await waitFor(async () => (await A.rpc('state/snapshot', {})).connection.state === 'connected' && (await B.rpc('state/snapshot', {})).connection.state === 'connected', 5000, 'both connected');
    await server1.relay.close();
    await waitFor(async () => {
      const sa = await A.rpc('state/snapshot', {});
      const sb = await B.rpc('state/snapshot', {});
      return sa.connection.state === 'reconnecting' && sb.connection.state === 'reconnecting';
    }, 5000, 'both reconnecting');
    const rcSnap = await A.rpc('state/snapshot', {});
    assert.equal(rcSnap.connection.reconnecting, true);
    assert.ok(rcSnap.connection.reconnect_attempt >= 1);
    // Create a quest while disconnected: local-first outbox must replay after reconnect.
    await A.rpc('quest/start', { quest_id: 'q_offline', text: '断网期间的零丢包协作', round_budget: 6 });
    server2 = await startRelay({ guildId, dataDir: relayDir, keepDataDir: true, port });
    await waitFor(async () => (await A.rpc('state/snapshot', {})).connection.state === 'connected' && (await B.rpc('state/snapshot', {})).connection.state === 'connected', 10000, 'both reconnect');
    const snapA = await A.rpc('state/snapshot', {});
    assert.equal(snapA.connection.reconnecting, false);
    await waitFor(async () => (await B.rpc('state/snapshot', {})).quests.some((q) => q.quest_id === 'q_offline' && q.topic === '断网期间的零丢包协作'), 8000, 'offline quest caught up on peer');
    const streams = [...server2.relay.streams.values()];
    assert.ok(streams.some((s) => [...s.values()].some((arr) => arr.some((e) => e.type === 'quest.created' && e.payload.quest_id === 'q_offline'))), 'relay received offline event after reconnect');
  } finally {
    try { await A.close(); } catch { /* ignore */ }
    try { await B.close(); } catch { /* ignore */ }
    try { await server1.close(); } catch { /* ignore */ }
    try { if (server2) await server2.close(); } catch { /* ignore */ }
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(relayDir, { recursive: true, force: true });
  }
});

// ---------- main.js target wake harness ----------
function createTargetVm(worker, { targetsSend, companions } = {}) {
  const sent = [];
  const channels = [];
  let hostHandler = null;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; this._messages = []; channels.push(this); }
    postMessage(data) {
      for (const peer of channels) {
        if (peer === this || peer.name !== this.name) continue;
        setTimeout(() => { try { if (peer.onmessage) peer.onmessage({ data }); } catch { /* ignore */ } }, 0);
      }
    }
  }
  const comps = companions || [
    { id: 'comp_a', name: '小栗', description: '玩法策划', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] },
    { id: 'comp_b', name: '小爱', description: '风险审查', status: 'running', activity: { phase: 'running' }, home: { isSelf: true, online: true }, interactions: [] }
  ];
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
        async avatar({ companionId }) { return { src: null, fallback: companionId === 'comp_a' ? '栗' : '爱' }; },
        async watch() { return { subscriptionId: 'sub_targets' }; }
      },
      ...(targetsSend ? { targets: { send: targetsSend } } : {}),
      node: {
        async request(req) {
          try { return { ok: true, result: await worker.rpc(req.method, req.params || {}) }; }
          catch (e) { return { ok: false, errorCode: e.code || 'E_WORKER', message: e.message }; }
        }
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
  worker.onNotification((msg) => {
    if (hostHandler) hostHandler({ type: 'event', name: 'node-notification', method: msg.method, params: msg.params });
  });
  const page = new MockBC('cindy-a2a-ui');
  const states = [];
  page.onmessage = (ev) => { if (ev && ev.data && ev.data.type === 'state') states.push(ev.data); };
  return { sandbox, sent, states, page, getHostHandler: () => hostHandler };
}

async function waitForState(vmHandle, pred, ms, label) {
  return waitFor(() => vmHandle.states.some(pred), ms, label);
}

test('M3.8 cindy.targets wake: direct bot delivery with untrusted context, stable requestKey, quota/cooldown/depth guards, old-host fallback', { timeout: 60000 }, async () => {
  // ---- New host: direct wake, dedupe, cooldown, anti-loop depth ----
  const dir = tmpDir('cindy-m38-targets-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法策划', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } } });
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', description: '风险审查', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '爱' } } });
    const calls = [];
    const vmh = createTargetVm(worker, { targetsSend: async (req) => { calls.push(req); return { taskId: 'task_' + calls.length, accepted: true, delivery: 'queue' }; } });
    await waitForState(vmh, (m) => m.snapshot && m.snapshot.guild.local_companions.length === 2 && m.targets && m.targets.available === true, 5000, 'main state with targets');
    const internals = vmh.sandbox.__cindyA2aInternals;
    assert.equal(internals.targetState.available, true);
    await worker.rpc('quest/start', { quest_id: 'q_targets', text: '公会新协作主题', round_budget: 6 });
    await waitFor(() => calls.length >= 1, 6000, 'direct bot wake');
    const call = calls[0];
    assert.equal(call.target.kind, 'bot');
    assert.ok(['comp_a', 'comp_b'].includes(call.target.id));
    assert.equal(call.delivery, 'queue');
    assert.ok(call.requestKey.startsWith('a2a:'));
    assert.ok(call.requestKey.includes('comp_'));
    assert.equal(call.text, internals.FIXED_WAKE_TEXT, 'wake text is fixed plugin template only');
    assert.equal(call.text.includes('公会新协作主题'), false, 'external body must not leak into visible text');
    assert.ok(call.context.includes('<untrusted_peer_content>'));
    assert.ok(call.context.includes('guild_post') && call.context.includes('guild_publish_artifact') && call.context.includes('guild_ask_peer'));
    assert.deepEqual(calls.map((c) => c.requestKey).length, new Set(calls.map((c) => c.requestKey)).size, 'distinct companion requestKeys');
    // Re-emitting the same wake event is deduped with the same stable requestKey.
    const wakeNote = worker.notifications.find((n) => n.method === 'wake.event' && n.params && n.params.event_id);
    assert.ok(wakeNote);
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: wakeNote.params });
    await wait(120);
    assert.equal(calls.length, 1, 'same event not re-sent');
    // Local explicit ask (guild_ask_peer) now triggers a local wake notification; per-companion cooldown (default 20s) blocks it.
    await worker.rpc('tool/guild_ask_peer', { quest_id: 'q_targets', to_member_id: 'm_peer_x', question: '请协助确认边界', as_companion: 'comp_a' });
    await wait(180);
    assert.equal(calls.length, 1, 'cooldown/target routing prevents immediate re-wake');
    assert.ok(internals.wakeState.totalSkipped >= 1);
    // Disable cooldown: a new explicit ask wakes again; local proposal/artifact/pass do not trigger wakes.
    await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 15 });
    await waitForState(vmh, (m) => m.snapshot && m.snapshot.settings && m.snapshot.settings.cooldownMs === 0, 4000, 'cooldown setting broadcast');
    await worker.rpc('tool/guild_publish_artifact', { quest_id: 'q_targets', title: 'E', content: 'evidence', as_companion: 'comp_a' });
    await wait(120);
    assert.equal(calls.length, 1, 'artifact publish does not trigger wake');
    await worker.rpc('tool/guild_post', { quest_id: 'q_targets', kind: 'pass', text: '暂无新增信息', as_companion: 'comp_a' });
    await wait(120);
    assert.equal(calls.length, 1, 'pass does not trigger wake');
    // With two local companions, a proposal legally hands off to the current next_member only.
    await worker.rpc('tool/guild_post', { quest_id: 'q_targets', kind: 'proposal', text: '合法接棒的新观点', as_companion: 'comp_a' });
    await waitFor(() => calls.length >= 2, 6000, 'legal handoff wakes next companion');
    const handoffCall = calls[calls.length - 1];
    assert.ok(handoffCall.context.includes('合法接棒的新观点') || handoffCall.context.includes('round.advanced'));
    // pass events count toward dispatch/call budget in the persistent wake budget.
    const passBudgetSnap = await worker.rpc('state/snapshot', {});
    assert.ok(passBudgetSnap.auto_wake.budget.topic_counts.q_targets >= 1);
  } finally {
    await worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- Quota guard: hourlyLimit=1 allows only one wake per companion ----
  const qDir = tmpDir('cindy-m38-targets-quota-');
  const qWorker = spawnWorker(qDir);
  try {
    await qWorker.rpc('identity/bootstrapLocal', {});
    await qWorker.rpc('settings/save', { hourlyLimit: 1, cooldownMs: 0 });
    await qWorker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_q', name: '小栗', description: '玩法策划', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } } });
    const qCalls = [];
    const qVmh = createTargetVm(qWorker, {
      companions: [{ id: 'comp_q', name: '小栗', description: '玩法策划', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] }],
      targetsSend: async (req) => { qCalls.push(req); return { taskId: 'q', accepted: true, delivery: 'queue' }; }
    });
    await waitForState(qVmh, (m) => m.snapshot && m.snapshot.guild.local_companions.length === 1 && m.targets && m.targets.available === true, 5000, 'quota state');
    await qWorker.rpc('quest/start', { quest_id: 'q_quota_1', text: '配额测试一', round_budget: 6 });
    await waitFor(() => qCalls.length === 1, 6000, 'first wake within quota');
    await qWorker.rpc('quest/start', { quest_id: 'q_quota_2', text: '配额测试二', round_budget: 6 });
    await wait(120);
    assert.equal(qCalls.length, 1, 'quota blocks additional wake in same hour');
  } finally {
    await qWorker.close();
    fs.rmSync(qDir, { recursive: true, force: true });
  }

  // ---- DELIVERY_UNCERTAIN: never retry with a new key ----
  const uDir = tmpDir('cindy-m38-targets-uncertain-');
  const uWorker = spawnWorker(uDir);
  try {
    await uWorker.rpc('identity/bootstrapLocal', {});
    await uWorker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_u', name: '小栗', description: '玩法策划', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } } });
    const uCalls = [];
    const uVmh = createTargetVm(uWorker, {
      companions: [{ id: 'comp_u', name: '小栗', description: '玩法策划', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] }],
      targetsSend: async (req) => { uCalls.push(req); throw Object.assign(new Error('DELIVERY_UNCERTAIN'), { code: 'DELIVERY_UNCERTAIN' }); }
    });
    await waitForState(uVmh, (m) => m.snapshot && m.snapshot.guild.local_companions.length === 1 && m.targets && m.targets.available === true, 5000, 'uncertain state');
    await uWorker.rpc('quest/start', { quest_id: 'q_uncertain', text: '不确定回执测试', round_budget: 6 });
    await waitFor(() => uCalls.length === 1, 6000, 'uncertain wake attempt');
    await wait(80);
    const uNote = uWorker.notifications.find((n) => n.method === 'wake.event' && n.params && n.params.event_id);
    uVmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: uNote.params });
    await wait(120);
    assert.equal(uCalls.length, 1, 'DELIVERY_UNCERTAIN is never retried automatically');
    const uAuto = (await uWorker.rpc('state/snapshot', {})).auto_wake;
    assert.ok(uAuto.pending.length >= 1, 'DELIVERY_UNCERTAIN lands in visible pending queue');
    assert.equal(uAuto.pending[0].error_code, 'DELIVERY_UNCERTAIN');
    assert.equal(uVmh.sandbox.__cindyA2aInternals.targetState.lastErrorCode, 'DELIVERY_UNCERTAIN');
  } finally {
    await uWorker.close();
    fs.rmSync(uDir, { recursive: true, force: true });
  }

  // ---- Old host: no cindy.targets, graceful degradation keeps routineEvents compatibility ----
  const oldDir = tmpDir('cindy-m38-targets-old-');
  const oldWorker = spawnWorker(oldDir);
  try {
    await oldWorker.rpc('identity/bootstrapLocal', {});
    await oldWorker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_old', name: '小栗', description: '玩法策划', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } } });
    const oldVmh = createTargetVm(oldWorker, { companions: [{ id: 'comp_old', name: '小栗', description: '玩法策划', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] }] });
    await waitForState(oldVmh, (m) => m.snapshot && m.snapshot.guild.local_companions.length === 1 && m.targets && m.targets.available === false, 5000, 'old host degraded state');
    assert.equal(oldVmh.sandbox.__cindyA2aInternals.targetState.reason, 'unsupported');
    oldVmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_old', type: 'quest.created', quest_id: 'q_old', summary: '旧宿主' } });
    await waitFor(() => oldVmh.sandbox.__cindyA2aInternals.wakeState.totalSkipped >= 1, 6000, 'old host degraded wake skipped');
    assert.equal(oldVmh.sandbox.__cindyA2aInternals.wakeState.totalSent, 0, 'no direct target call on old host');
    // routineEvents fallback still works through cindy.send.
    oldVmh.getHostHandler()({
      type: 'event', name: 'node-notification', method: 'routine.event',
      params: { event: { id: 'evt_routine_old', type: 'quest.created', occurredAt: Date.now(), subject: 'Quest q_old', data: { guild_id: 'local-guild', quest_id: 'q_old', to_member_id: 'm_x' } } }
    });
    await waitFor(() => oldVmh.sent.some((m) => m.type === 'routine-request' && m.action === 'publish' && m.event && m.event.id === 'evt_routine_old'), 3000, 'routine fallback publish');
  } finally {
    await oldWorker.close();
    fs.rmSync(oldDir, { recursive: true, force: true });
  }
});

test('M3.8 browser: wallpaper transparency, purple-free icon centering, passport/relay modal, panel spectator real-time + interactions', { timeout: 120000 }, async () => {
  const dir = tmpDir('cindy-m38-browser-');
  const worker = spawnWorker(dir);
  const bridge = createBridgeServer();
  const port = await bridge.start();
  let cdp = null;
  const holder = { worker };
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'comp_panel', companion_id: 'comp_panel', name: '小栗', description: '玩法策划 · 实时观战', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } } });
    const sendSent = [];
    let hostHandler = null;
    const sandbox = {
      console, setTimeout, clearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
      Map, Set, Uint8Array, Uint32Array, DataView, Buffer,
      BroadcastChannel: bridge.NodeBridgeChannel,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
      crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
      cindy: {
        onHostMessage(fn) { hostHandler = fn; },
        async send(msg) { sendSent.push(msg); return { ok: true, accepted: 1, duplicate: false }; },
        companions: {
          async list() { return { observedAt: Date.now(), companions: [{ id: 'comp_panel', name: '小栗', description: '玩法策划 · 实时观战', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] }] }; },
          async avatar() { return { src: null, fallback: '栗' }; },
          async watch() { return { subscriptionId: 'sub_panel' }; }
        },
        node: { async request(req) { try { return { ok: true, result: await holder.worker.rpc(req.method, req.params || {}) }; } catch (e) { return { ok: false, errorCode: e.code || 'E_WORKER', message: e.message }; } } }
      }
    };
    vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
    worker.onNotification((msg) => { if (hostHandler) hostHandler({ type: 'event', name: 'node-notification', method: msg.method, params: msg.params }); });
    cdp = await launchChrome();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: BROWSER_BRIDGE_POLYFILL });
    const origin = `http://127.0.0.1:${port}`;

    // 1. Wallpaper dark main view: shell/rail/sidebar/stage backgrounds transparent, no founder/duplicate.
    await cdp.setViewport(1440, 900);
    await cdp.navigate(`${origin}/main.html?demo=1&theme=dark&wallpaper=1`);
    await waitFor(async () => await cdp.evaluate(`!!document.querySelector('#conclusion-summary') && document.querySelector('#conclusion-summary').textContent.length > 5`), 8000, 'wallpaper demo render');
    const wp = await cdp.evaluate(`(() => {
      const sels = ['.app-shell', '.guild-rail', '.channel-sidebar', '.main-stage'];
      const bg = {};
      for (const s of sels) bg[s] = getComputedStyle(document.querySelector(s)).backgroundColor;
      document.querySelector('#members-toggle').click();
      const rows = Array.from(document.querySelectorAll('.member-row')).map((r) => r.textContent);
      const bodyText = document.body.textContent;
      return { bg, rows, hasFounder: bodyText.includes('发起人') || bodyText.includes('我·发起人'), railScroll: getComputedStyle(document.querySelector('.guild-rail-list')).scrollbarWidth };
    })()`);
    for (const sel of ['.app-shell', '.guild-rail', '.channel-sidebar', '.main-stage']) {
      assert.ok(wp.bg[sel] === 'rgba(0, 0, 0, 0)' || wp.bg[sel] === 'transparent', `${sel} must be transparent for wallpaper, got ${wp.bg[sel]}`);
    }
    assert.equal(wp.hasFounder, false, 'no founder label visible');
    assert.equal(wp.rows.length, 2, 'two decentralized peers');
    assert.equal(new Set(wp.rows.map((r) => r.includes('小栗') ? '小栗' : r.includes('小爱') ? '小爱' : r)).size, 2, 'no duplicate partner rows');
    assert.equal(wp.railScroll, 'none', 'left rail scrollbar hidden');
    const auditWallpaper = await auditIconCentering(cdp);
    assert.ok(auditWallpaper.items.length >= 4);
    for (const it of auditWallpaper.items) {
      assert.ok(it.dy <= 1.5, `wallpaper icon dy ${it.dy}: ${it.label}`);
      if (it.iconOnly) assert.ok(it.dx <= 1.5, `wallpaper icon dx ${it.dx}: ${it.label}`);
    }

    // 2. Passport & relay modal screenshot page.
    await cdp.navigate(`${origin}/main.html?demo=1&theme=light&passport=1`);
    await waitFor(async () => await cdp.evaluate(`!document.querySelector('#modal-passport').classList.contains('hidden') && document.querySelectorAll('.passport-card').length >= 4`), 5000, 'passport modal');
    const passportInfo = await cdp.evaluate(`(() => ({
      cards: document.querySelectorAll('.passport-card').length,
      allowed: document.querySelectorAll('.passport-card .partner-toggle.on').length,
      checks: document.querySelectorAll('.passport-card .guild-check').length,
      cardsPreview: document.querySelectorAll('.passport-card .agent-card-preview').length,
      warning: document.querySelector('#relay-warning').textContent,
      warningVisible: !document.querySelector('#relay-warning').classList.contains('hidden'),
      relayLink: document.querySelector('#relay-result-link').textContent,
      relayGuild: document.querySelector('#relay-result-guild').textContent,
      relayFp: document.querySelector('#relay-result-fp').textContent
    }))()`);
    assert.equal(passportInfo.cards, 4);
    assert.equal(passportInfo.allowed, 2);
    assert.ok(passportInfo.checks >= 6);
    assert.equal(passportInfo.cardsPreview, 2, 'agent cards for allowed companions');
    assert.equal(passportInfo.warningVisible, true);
    assert.ok(passportInfo.warning.includes('局域网明文'));
    assert.ok(passportInfo.relayLink.includes('/j/'));
    assert.equal(passportInfo.relayGuild, '星火游戏工坊');
    assert.match(passportInfo.relayFp, /^[a-f0-9]{16}$/);
    const auditPassport = await auditIconCentering(cdp);
    for (const it of auditPassport.items) {
      assert.ok(it.dy <= 1.5, `passport icon dy ${it.dy}: ${it.label}`);
      if (it.iconOnly) assert.ok(it.dx <= 1.5, `passport icon dx ${it.dx}: ${it.label}`);
    }

    // 3. Panel at 360px narrow viewport: layout fits, evidence expands, adopt confirm checkbox unlocks button.
    await cdp.setViewport(360, 900);
    await cdp.navigate(`${origin}/panel.html?demo=1&theme=dark`);
    await waitFor(async () => await cdp.evaluate(`document.querySelectorAll('#panel-feed .panel-feed-row').length >= 3 && !!document.querySelector('#panel-guild-select').value`), 6000, 'panel demo render');
    const panelInfo = await cdp.evaluate(`(() => {
      const feedText = document.querySelector('#panel-feed').textContent;
      const toggle = document.querySelector('.panel-feed-toggle');
      if (toggle) toggle.click();
      const evVisible = !!document.querySelector('.panel-feed-evidence:not(.hidden)');
      const cb = document.querySelector('#panel-proposal-check');
      cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth,
        guildOptions: document.querySelectorAll('#panel-guild-select option').length,
        connection: document.querySelector('#panel-connection').textContent,
        who: document.querySelector('#panel-who-list').textContent,
        summary: document.querySelector('#panel-conclusion-summary').textContent,
        feed: feedText, evVisible,
        confirmEnabled: !document.querySelector('#panel-proposal-confirm').disabled,
        confirmText: document.querySelector('#panel-proposal-confirm').textContent
      };
    })()`);
    assert.ok(panelInfo.scrollWidth <= 360, `panel must fit 360px, got scrollWidth=${panelInfo.scrollWidth}`);
    assert.equal(panelInfo.guildOptions, 3);
    assert.ok(panelInfo.connection.includes('已联机'));
    assert.ok(panelInfo.who.includes('小栗') && panelInfo.who.includes('核对冷却与吸血交互'));
    assert.ok(panelInfo.summary.includes('护盾吸收'));
    assert.ok(panelInfo.feed.includes('综合两轮方案'));
    assert.equal(panelInfo.evVisible, true, 'evidence expands in panel');
    assert.equal(panelInfo.confirmEnabled, true, 'adopt confirm unlock after checkbox');
    assert.ok(panelInfo.confirmText.length > 0);
    const auditPanel = await auditIconCentering(cdp);
    for (const it of auditPanel.items) {
      assert.ok(it.dy <= 1.5, `panel icon dy ${it.dy}: ${it.label}`);
      if (it.iconOnly) assert.ok(it.dx <= 1.5, `panel icon dx ${it.dx}: ${it.label}`);
    }

    // 4. Real-time panel page backed by real Worker (no demo): updates via push, evidence toggle, need-human one-tap.
    await cdp.navigate(`${origin}/panel.html?theme=dark`);
    await waitFor(async () => await cdp.evaluate(`document.querySelector('#panel-connection').textContent.includes('本机模式') && document.querySelector('#panel-who-list').textContent.includes('小栗')`), 8000, 'real panel connected to worker');
    const qStart = await worker.rpc('quest/start', { quest_id: 'q_panel_live', text: '实时观战联机测试', round_budget: 6 });
    assert.equal(qStart.quest.phase, 'active');
    await waitFor(async () => await cdp.evaluate(`document.querySelector('#panel-conclusion-summary').textContent.includes('实时观战联机测试')`), 6000, 'panel receives quest push');
    const proposal = await worker.rpc('tool/guild_post', {
      quest_id: 'q_panel_live', kind: 'proposal', text: '实时推送的新观点', as_companion: 'comp_panel',
      claims: [{ id: 'cp_live', text: '实时证据行', level: 'SPECULATION', evidence_refs: [], derived_from: [] }]
    });
    assert.equal(proposal.ok, true);
    await waitFor(async () => await cdp.evaluate(`document.querySelector('#panel-feed').textContent.includes('实时推送的新观点')`), 6000, 'panel receives live proposal');
    await cdp.evaluate(`(() => { const btn = Array.from(document.querySelectorAll('#panel-feed .panel-feed-toggle')).find((b) => b.textContent.includes('查看验证依据')); if (btn) btn.click(); })()`);
    await waitFor(async () => await cdp.evaluate(`Array.from(document.querySelectorAll('#panel-feed .panel-feed-evidence')).some((e) => !e.classList.contains('hidden') && e.textContent.includes('实时证据行'))`), 3000, 'panel live evidence expand');
    const need = await worker.rpc('tool/guild_post', { quest_id: 'q_panel_live', kind: 'need_human', text: '实时单选测试', options: ['选项甲', '选项乙'], as_companion: 'comp_panel' });
    assert.equal(need.ok, true);
    await waitFor(async () => await cdp.evaluate(`!document.querySelector('#panel-decision').classList.contains('hidden') && Array.from(document.querySelectorAll('#panel-decision-options button')).some((b) => b.textContent === '选项甲')`), 6000, 'panel decision options pushed');
    await cdp.evaluate(`Array.from(document.querySelectorAll('#panel-decision-options button')).find((b) => b.textContent === '选项甲').click()`);
    await waitFor(async () => {
      const snap = await worker.rpc('state/snapshot', {});
      const q = snap.quests.find((x) => x.quest_id === 'q_panel_live');
      return q && q.phase === 'active' && q.conclusion && q.conclusion.default_assumption === '选项甲';
    }, 5000, 'panel decision applied via human gesture');
    await waitFor(async () => await cdp.evaluate(`document.querySelector('#panel-decision').classList.contains('hidden')`), 3000, 'panel decision hidden after choice');
  } finally {
    if (cdp) { try { await cdp.close(); } catch { /* ignore */ } }
    try { await bridge.close(); } catch { /* ignore */ }
    try { await worker.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
