'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { tmpDir } = require('./helpers');
const { WorkerCore } = require('../plugin/node/worker.cjs');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');
function bytes(v) { return Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8'); }
function hasFalsySkeleton(obj) {
  if (obj === null || obj === undefined || obj === false) return true;
  if (Array.isArray(obj)) return obj.some(hasFalsySkeleton);
  if (typeof obj === 'object') return Object.values(obj).some(hasFalsySkeleton);
  return false;
}
function loadMainInternals() {
  class MockBC { constructor(n) { this.name = n; this.onmessage = null; } postMessage() {} }
  const timers = new Set();
  const sandbox = {
    console, setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(Number(ms) || 0, 5)); if (t.unref) t.unref(); timers.add(t); return t; },
    clearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer, BroadcastChannel: MockBC,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    cindy: { onHostMessage() {}, async send() { return { ok: true }; }, node: { async request() { return { ok: true, result: {} }; } } }
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
  return { internals: sandbox.__cindyA2aInternals, cleanup() { for (const t of timers) clearTimeout(t); } };
}
async function boot(prefix) {
  const dir = tmpDir(prefix);
  const core = new WorkerCore({ dataDir: dir });
  await core.handle('identity/bootstrapLocal', {}, {});
  await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法策划', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
  await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', description: '风险审查', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } } }, {});
  return { core, dir };
}

test('v2.9.2 M3-1 wake/merged context: static prefix first, stable meta, volatile tail, <=60% bytes, KV prefix stable', () => {
  const vmh = loadMainInternals();
  const I = vmh.internals;
  try {
    const companion = { id: 'comp_a', companion_id: 'comp_a', member_id: 'lc_abc', name: '小栗', locality: 'local' };
    const baseEv = {
      guild_id: 'local-guild', event_id: 'evt_0123456789abcdef', type: 'critique.proposal',
      quest_id: 'q_bench', topic: '为肉鸽卡牌加入过载护盾机制并修正贪刀惩罚', summary: '建议反伤不吃暴击，冷却固定 1.2 秒。',
      from_remote: false, quest_head_seq: 4, expected_round: 2, round: 2, ts: 1700000000000
    };
    const ctx1 = I.wakeContextFor(baseEv, companion, '伙伴公会联机测试');
    const ctx2 = I.wakeContextFor({ ...baseEv, event_id: 'evt_fedcba9876543210', summary: '第二条不同的进展', quest_head_seq: 5 }, companion, '伙伴公会联机测试');
    assert.equal(ctx1.startsWith('伙伴公会'), true, 'fixed rules & tool instructions must be at the very top');
    assert.ok(ctx1.includes('guild_post') && ctx1.includes('guild_publish_artifact') && ctx1.includes('guild_ask_peer'));
    assert.ok(ctx1.indexOf('guild_id') > ctx1.indexOf('伙伴公会'));
    assert.ok(ctx1.indexOf('guild_name') > ctx1.indexOf('guild_id'));
    assert.ok(ctx1.indexOf('quest_id') > ctx1.indexOf('guild_name'));
    assert.ok(ctx1.indexOf('topic') > ctx1.indexOf('quest_id'));
    assert.ok(ctx1.indexOf('expected_round') > ctx1.indexOf('target_device'));
    assert.ok(ctx1.indexOf('quest_head_seq') > ctx1.indexOf('expected_round'));
    assert.ok(ctx1.indexOf('event_id') > ctx1.indexOf('quest_head_seq'));
    assert.ok(ctx1.indexOf('ts') > ctx1.indexOf('event_id'));
    assert.equal(/"source_device"/.test(ctx1), false, 'local wake omits duplicate source_device == target_device');
    assert.equal(/"round":/.test(ctx1), false, 'duplicate round key removed');
    assert.ok(ctx1.includes('"from_remote":false'));
    assert.ok(bytes(ctx1) <= 780, `single wake context should shrink >=40% (was 1243B), got ${bytes(ctx1)}`);
    assert.ok(bytes(ctx1) <= Math.floor(1243 * 0.6), `target 40%+ compression, got ${bytes(ctx1)}`);
    // KV cache: same session stable prefix identical before volatile event fields.
    let common = 0;
    while (common < ctx1.length && common < ctx2.length && ctx1[common] === ctx2[common]) common++;
    assert.ok(common >= 380, `stable KV prefix too short: ${common}`);
    // Remote context keeps source_device + target device details.
    const remoteCompanion = { id: 'comp_r', companion_id: 'comp_r', member_id: 'lc_remote', name: '远端', locality: 'remote', device_name: 'MAC-01', platform: 'macos' };
    const rctx = I.wakeContextFor({ ...baseEv, event_id: 'evt_remote', from_remote: true }, remoteCompanion, '伙伴公会');
    assert.ok(rctx.includes('target_device') && rctx.includes('source_device') && rctx.includes('MAC-01') && rctx.includes('macos'));

    const events = [baseEv, { ...baseEv, event_id: 'evt_2', type: 'synthesis', summary: '第二条进展', quest_head_seq: 5, counterexample: '反例命中' }];
    const mctx = I.mergedContextFor(events, companion, '伙伴公会联机测试');
    assert.equal(mctx.startsWith('伙伴公会'), true);
    assert.ok(bytes(mctx) <= Math.floor(1650 * 0.62), `merged context compression, got ${bytes(mctx)}`);
    const evPart = mctx.slice(mctx.indexOf('"merged_events"'));
    assert.equal(evPart.includes('"quest_id"'), false, 'merged events fold duplicate quest_id');
    assert.equal(evPart.includes('"topic"'), false, 'merged events fold duplicate topic');
    assert.equal(evPart.includes('"guild_name"'), false, 'merged events fold duplicate guild_name');
    assert.equal(evPart.includes('"counterexample":null'), false);
    assert.equal(evPart.includes('"priority":"normal"'), false);
    assert.ok(evPart.includes('"counterexample":"反例命中"'));
  } finally { vmh.cleanup(); }
});

test('v2.9.2 M3-1 _notifyWakeEvent stable field order, no text/summary duplicate, no null/false skeleton', async () => {
  const { core, dir } = await boot('p292-notify-');
  const notes = [];
  core.emitNotification = (method, params) => { notes.push({ method, params }); };
  try {
    await core.handle('tool/guild_post', { kind: 'start', quest_id: 'q_notify', text: '通知字段测试', as_companion: 'comp_a' }, {});
    notes.length = 0;
    await core.handle('tool/guild_post', { quest_id: 'q_notify', kind: 'proposal', text: '新建议', as_companion: 'comp_b' }, {});
    const note = notes.find((n) => n.method === 'wake.event');
    assert.ok(note && note.params);
    const p = note.params;
    assert.equal(Object.prototype.hasOwnProperty.call(p, 'text'), false, 'text removed; summary is the single body field');
    assert.ok(typeof p.summary === 'string' && p.summary.length > 0);
    assert.equal(Object.values(p).some((v) => v === null || v === undefined || v === false), false, 'no null/false skeleton values');
    const keys = Object.keys(p);
    const order = ['type', 'guild_id', 'guild_name', 'quest_id', 'summary', 'quest_head_seq', 'expected_round', 'event_id', 'ts'];
    const positions = order.map((k) => keys.indexOf(k));
    for (let i = 0; i < positions.length; i++) assert.ok(positions[i] >= 0, `missing key ${order[i]}`);
    for (let i = 1; i < positions.length; i++) assert.ok(positions[i] > positions[i - 1], `field order broken at ${order[i]}: ${keys.join(',')}`);
    assert.equal(typeof p.quest_head_seq, 'number');
    assert.equal(typeof p.expected_round, 'number');
    assert.equal(p.from_remote, undefined);
  } finally {
    core.stopBackgroundTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.9.2 M3-2 guild_roster slimming + compact onboarding_hint + diagnostics trace_limit/aggregation', async () => {
  const { core, dir } = await boot('p292-roster-');
  try {
    await core.handle('tool/guild_post', { kind: 'start', quest_id: 'q_roster', text: '名册瘦身测试', round_budget: 6, as_companion: 'comp_a' }, {});
    const roster = await core.handle('tool/guild_roster', {}, {});
    assert.equal(roster.members.length, 2);
    for (const m of roster.members) {
      assert.equal(Object.prototype.hasOwnProperty.call(m, 'profile'), false, 'nested duplicate profile removed from guild_roster');
      assert.equal(m.avatar && Object.prototype.hasOwnProperty.call(m.avatar, 'avatar_glyph'), false, 'duplicate avatar.avatar_glyph removed');
      assert.ok(m.avatar && m.avatar.fallback);
      assert.ok(m.avatar_glyph);
      assert.equal(Object.values(m).some((v) => v === null || v === false), false, 'member null/false skeleton filtered');
    }
    assert.ok(bytes(roster) <= 1900, `roster should shrink >=28% (was 2661B), got ${bytes(roster)}`);
    assert.equal(roster.onboarding_hint, undefined, 'no onboarding hint when all local companions are released');
    // Pending hint is compact and only appears when there are unreleased local companions.
    const dir2 = tmpDir('p292-hint-');
    const core2 = new WorkerCore({ dataDir: dir2 });
    try {
      await core2.handle('identity/bootstrapLocal', {}, {});
      await core2.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [{ id: 'comp_p', name: '待放行伙伴', status: 'idle', home: { isSelf: true, online: true }, avatar: { fallback: '待' } }] }, {});
      const r2 = await core2.handle('tool/guild_roster', {}, {});
      assert.ok(r2.onboarding_hint);
      assert.equal(r2.onboarding_hint.pending_count, 1);
      assert.equal(r2.onboarding_hint.discovered_local_companions[0].name, '待放行伙伴');
      assert.ok(bytes(r2.onboarding_hint) <= 540, `onboarding hint should be compact, got ${bytes(r2.onboarding_hint)}`);
      assert.ok(r2.members_note.length <= 60);
    } finally { core2.stopBackgroundTimers(); fs.rmSync(dir2, { recursive: true, force: true }); }
    // Diagnostics: optional trace_limit default compact (10), max 50; spammy traces aggregated with count.
    for (let i = 0; i < 4; i++) await core.handle('diag/log', { component: 'ui', event: 'companions_synced', fields: { total: i } }, {});
    for (let i = 0; i < 3; i++) await core.handle('diag/log', { component: 'relay', event: 'reconnect_attempt', fields: { attempt: i } }, {});
    const d0 = await core.handle('tool/guild_roster', { include_diagnostics: true }, {});
    assert.ok(d0.diagnostics.recent_traces.length <= 10, 'diagnostics default trace tail is compact');
    const d5 = await core.handle('tool/guild_roster', { include_diagnostics: true, trace_limit: 5 }, {});
    assert.ok(d5.diagnostics.recent_traces.length <= 5);
    const aggSynced = d0.diagnostics.recent_traces.find((t) => t.component === 'ui' && t.event === 'companions_synced');
    assert.ok(aggSynced && aggSynced.count >= 4, 'companions_synced aggregated');
    assert.ok(d0.diagnostics.trace_aggregates && d0.diagnostics.trace_aggregates.companions_synced >= 4);
    const aggReconnect = d0.diagnostics.recent_traces.find((t) => t.component === 'relay' && t.event === 'reconnect_attempt');
    assert.ok(aggReconnect && aggReconnect.count >= 3, 'reconnect_attempt aggregated');
    await assert.rejects(() => core.handle('tool/guild_roster', { include_diagnostics: true, trace_limit: 0 }, {}), (e) => e.code === 'E_INVALID_ARGS');
  } finally {
    core.stopBackgroundTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.9.2 M3-2 guild_post compact receipt/include_quest, ask wake slim, routine quest_state compact, head_seq aligned', async () => {
  const { core, dir } = await boot('p292-post-');
  try {
    const start = await core.handle('tool/guild_post', { kind: 'start', quest_id: 'q_compact', text: '紧凑回执测试', default_assumption: '默认假设', alternatives: ['备选一'], as_companion: 'comp_a' }, {});
    assert.equal(start.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(start, 'conclusion'), false, 'top-level duplicate conclusion removed');
    assert.equal(Object.prototype.hasOwnProperty.call(start.quest, 'draft'), false, 'duplicate draft removed');
    assert.equal(Object.prototype.hasOwnProperty.call(start.quest, 'anchor'), false, 'duplicate anchor removed');
    assert.equal(hasFalsySkeleton(start), false, 'no null/false skeleton in guild_post receipt');
    const prop = await core.handle('tool/guild_post', { quest_id: 'q_compact', kind: 'proposal', text: '建议内容', as_companion: 'comp_a' }, {});
    assert.equal(Object.prototype.hasOwnProperty.call(prop, 'conclusion'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(prop.quest, 'claims'), false, 'default compact quest omits full claims');
    assert.ok(bytes(prop) <= 1250, `guild_post proposal should shrink >=45% (was 2475B), got ${bytes(prop)}`);
    const syn = await core.handle('tool/guild_post', { quest_id: 'q_compact', kind: 'synthesis', text: '收敛方案', as_companion: 'comp_a' }, {});
    assert.ok(bytes(syn) <= 1350, `guild_post synthesis should shrink >=45% (was 2574B), got ${bytes(syn)}`);
    const full = await core.handle('tool/guild_post', { quest_id: 'q_compact', kind: 'pass', text: '无新增', as_companion: 'comp_b', include_quest: true }, {});
    assert.ok(full.quest && Array.isArray(full.quest.claims), 'include_quest:true returns full quest');
    assert.ok(bytes(full) > bytes(prop), 'full quest is larger than compact receipt');
    // Ask peer slim wake: no synonym keys, no false delivered claims.
    const lcs = (await core.handle('state/snapshot', {}, {})).guild.local_companions;
    const askRemote = await core.handle('tool/guild_ask_peer', { quest_id: 'q_compact', to_member_id: 'm_remote_xyz', question: '请确认边界', as_companion: 'comp_a' }, {});
    assert.deepEqual(Object.keys(askRemote.wake).sort(), ['delivered', 'mode', 'note', 'skipped_reason', 'target_locality', 'target_member_id']);
    assert.equal(askRemote.wake.mode, 'remote_pending');
    assert.equal(askRemote.wake.delivered, false);
    assert.equal(askRemote.wake.skipped_reason, null);
    const askLocal = await core.handle('tool/guild_ask_peer', { quest_id: 'q_compact', to_member_id: lcs.find((c) => c.id === 'comp_b').member_id, question: '本机问题', as_companion: 'comp_a' }, {});
    assert.equal(askLocal.wake.mode, 'local_dispatch');
    assert.equal(askLocal.wake.delivered, false, 'sender dispatch is never reported delivered:true');
    assert.ok(bytes(askRemote) <= 520, `ask_peer response should shrink (was 700B), got ${bytes(askRemote)}`);
    // Routine remote attrs.quest_state compact summary.
    const q = core.quests.get('q_compact');
    const compactState = core._compactQuestStateForRoutine('q_compact', q);
    assert.equal(compactState.phase, q.state.phase);
    assert.equal(compactState.head_seq, q.state.head_seq);
    assert.equal(Object.prototype.hasOwnProperty.call(compactState, 'conclusion'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(compactState, 'claims'), false);
    assert.ok(bytes(compactState) <= 220);
  } finally {
    core.stopBackgroundTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Single-stream head_seq must match the actual synthesis event seq (was head_seq:4 vs synthesis seq:5).
  const d2 = tmpDir('p292-seq-');
  const c2 = new WorkerCore({ dataDir: d2 });
  try {
    await c2.handle('identity/bootstrapLocal', {}, {});
    await c2.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
    const st = await c2.handle('tool/guild_post', { kind: 'start', quest_id: 'q_seq', text: '口径对齐', as_companion: 'comp_a' }, {});
    await c2.handle('tool/guild_post', { quest_id: 'q_seq', kind: 'proposal', text: 'p1', as_companion: 'comp_a' }, {});
    await c2.handle('tool/guild_post', { quest_id: 'q_seq', kind: 'proposal', text: 'p2', as_companion: 'comp_a' }, {});
    const sy = await c2.handle('tool/guild_post', { quest_id: 'q_seq', kind: 'synthesis', text: 's1', as_companion: 'comp_a' }, {});
    const syEv = c2.log.allEvents().find((e) => e.event_id === sy.event_id);
    assert.equal(syEv.seq, 5);
    assert.equal(sy.quest.head_seq, 5, 'quest.head_seq aligned to synthesis event seq');
    assert.equal(sy.state.head_seq, 5);
    assert.equal(sy.head_seq, 5);
    const roster = await c2.handle('tool/guild_roster', {}, {});
    assert.equal(roster.quests.find((x) => x.quest_id === 'q_seq').head_seq, 5);
    assert.ok(st.quest.head_seq >= 1);
  } finally {
    c2.stopBackgroundTimers();
    fs.rmSync(d2, { recursive: true, force: true });
  }
});

test('v2.9.2 M3-3 ghost.json schema slimming + static contract', () => {
  const raw = fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'));
  const manifest = JSON.parse(raw.toString('utf8'));
  assert.equal(manifest.version, '2.9.2');
  assert.ok(raw.length <= 14000, `ghost.json must shrink >=45% (was 25720B), got ${raw.length}`);
  assert.equal(manifest.agent.companions, true);
  assert.equal(manifest.confirm, true);
  const names = manifest.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['guild_ask_peer', 'guild_host_invite', 'guild_join_invite', 'guild_memory', 'guild_post', 'guild_propose_adopt', 'guild_publish_artifact', 'guild_read_artifact', 'guild_roster']);
  const roster = manifest.tools.find((t) => t.name === 'guild_roster');
  assert.ok(roster.parameters.properties.include_diagnostics && roster.parameters.properties.trace_limit);
  const post = manifest.tools.find((t) => t.name === 'guild_post');
  assert.ok(post.parameters.properties.include_quest);
  for (const t of manifest.tools) {
    assert.ok(t.description.length > 10);
    assert.ok(bytes(t.parameters) <= 16384);
    assert.equal(/"gesture"|"nonce"|"payload_hash"/.test(JSON.stringify(t.parameters)), false);
  }
});
