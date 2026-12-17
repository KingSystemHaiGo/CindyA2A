'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  Identity, tmpDir,
} = require('./helpers');
const {
  spawnWorker, gestureFor, wait, waitFor, confirmAnchor, setupDualGuild,
} = require('./worker-harness');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');

function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip EOCD not found');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let i = 0; i < count; i++) {
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    names.push(buf.subarray(off + 46, off + 46 + nameLen).toString('utf8'));
    off += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

test('M3.5 multi-guild: guilds/squads/quest channels, profiles, companion sync, guild isolation and legacy state migration', async () => {
  const dir = tmpDir('cindy-m35-multi-');
  let w = spawnWorker(dir);
  try {
    await w.rpc('identity/bootstrapLocal', {});
    const init = await w.rpc('state/snapshot', {});
    assert.equal(init.guilds.length, 1);
    const initialId = init.active_guild_id;
    assert.equal(init.guild.name, '我的公会');
    assert.ok(Array.isArray(init.guild.squads) && init.guild.squads.length >= 1);
    // Create a new local guild and verify it becomes active while old guild remains.
    const created = await w.rpc('guild/create', { name: '星火游戏工坊' });
    const g1 = created.guild.id;
    assert.equal(created.snapshot.guild.name, '星火游戏工坊');
    assert.equal(created.snapshot.guilds.length, 2);
    assert.equal(created.snapshot.active_guild_id, g1);
    // Create squad & quest channel in that squad.
    const sq = await w.rpc('squad/create', { name: '数值与 QA 组' });
    assert.equal(sq.squads.length, 2);
    const started = await w.rpc('quest/start', { text: '护盾与 Boss 容错攻坚', squad_id: sq.squad.id });
    const questId = started.quest_id;
    assert.equal(questId.length > 0, true);
    assert.equal(started.quest.phase, 'active');
    const snapQ = await w.rpc('state/snapshot', {});
    const q = snapQ.quests.find((x) => x.quest_id === questId);
    assert.equal(q.squad_id, sq.squad.id);
    assert.equal(snapQ.guild.squads.some((x) => x.id === sq.squad.id), true);
    // Persist human-readable member profile.
    const prof = await w.rpc('guild/setProfile', {
      display_name: '阿澈', agent_name: '小栗', companion_id: null,
      avatar: { src: null, fallback: '栗' },
    });
    assert.equal(prof.profile.display_name, '阿澈');
    assert.equal(prof.profile.agent_name, '小栗');
    assert.equal(prof.profile.role, 'founder');
    // Sync real companions from main.js -> fills companion_id/avatar if not chosen.
    const synced = await w.rpc('ui/syncCompanions', {
      observedAt: Date.now(),
      companions: [
        { id: 'comp_1', name: '小栗', description: '玩法策划', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } },
        { id: 'comp_2', name: '小爱', description: '风险审查', status: 'running', activity: { phase: 'running', workingPhase: 'thinking', summary: '检查边界' }, home: { isSelf: true, online: true }, avatar: { src: null, fallback: '爱' } },
      ],
    });
    assert.equal(synced.count, 2);
    const snapProf = await w.rpc('state/snapshot', {});
    const localProfile = snapProf.profiles[snapProf.identity.member_id];
    assert.equal(localProfile.display_name, '阿澈');
    assert.equal(localProfile.agent_name, '小栗');
    assert.equal(localProfile.companion_id, 'comp_1');
    assert.equal(snapProf.companions.length, 2);
    // Per-guild memory isolation & persistence across switch.
    const card = await w.rpc('tool/guild_memory', { op: 'put', subject_key: 'guild1.rule', text: 'guild one rule', applies_when: 'g1', not_for: 'g2' });
    assert.equal(card.card.author_member, snapProf.identity.member_id);
    const switched = await w.rpc('guild/switch', { guild_id: initialId });
    assert.equal(switched.snapshot.guild.id, initialId);
    assert.equal((await w.rpc('tool/guild_memory', { op: 'search', query: 'guild1.rule' })).results.length, 0);
    assert.equal((await w.rpc('state/snapshot', {})).quests.length, 0);
    await w.rpc('guild/switch', { guild_id: g1 });
    assert.equal((await w.rpc('tool/guild_memory', { op: 'search', query: 'guild1.rule' })).results.length, 1);
    const backSnap = await w.rpc('state/snapshot', {});
    assert.equal(backSnap.quests.some((x) => x.quest_id === questId), true);
    assert.equal(backSnap.guilds.length, 2);
    assert.equal(backSnap.guilds.find((g) => g.id === g1).name, '星火游戏工坊');
    assert.equal(backSnap.profiles[backSnap.identity.member_id].agent_name, '小栗');
    await w.close();

    // Reload from disk: guild/profile/memory persist.
    w = spawnWorker(dir);
    const reloaded = await w.rpc('state/snapshot', {});
    assert.equal(reloaded.guild.id, g1);
    assert.equal(reloaded.guilds.length, 2);
    assert.equal(reloaded.profiles[reloaded.identity.member_id].display_name, '阿澈');
    assert.equal((await w.rpc('tool/guild_memory', { op: 'search', query: 'guild1.rule' })).results.length, 1);
    await w.close();
  } finally {
    try { await w.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Legacy single-guild state migration: remove guilds registry; active top-level data must survive.
  const legacyDir = tmpDir('cindy-m35-legacy-');
  let lw = spawnWorker(legacyDir);
  try {
    await lw.rpc('identity/bootstrapLocal', {});
    await lw.rpc('tool/guild_memory', { op: 'put', subject_key: 'legacy.rule', text: 'legacy card survives', applies_when: 'old', not_for: 'new' });
    await lw.close();
    const statePath = path.join(legacyDir, 'state.json');
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    delete st.guilds;
    delete st.activeGuildId;
    st.v = 2;
    fs.writeFileSync(statePath, JSON.stringify(st));
    lw = spawnWorker(legacyDir);
    const migrated = await lw.rpc('state/snapshot', {});
    assert.equal(migrated.guilds.length, 1);
    assert.equal(migrated.guild.id, 'local-guild');
    assert.equal(migrated.guild.name, '我的公会');
    assert.equal(migrated.guild.squads.length >= 1, true);
    assert.equal((await lw.rpc('tool/guild_memory', { op: 'search', query: 'legacy.rule' })).results.length, 1);
    assert.equal(migrated.identity.ready, true);
  } finally {
    try { await lw.close(); } catch { /* ignore */ }
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});

test('M3.5 activity stream v3: ordered structured cards with profiles, conclusion canvas fields, claim levels, need-human, human decisions and artifact preview', async () => {
  const g = await setupDualGuild();
  try {
    const bId = g.bInfo.member_id;
    await g.A.rpc('guild/addLocalCompanion', { companion: { id: 'comp_a', companion_id: 'comp_a', name: '小栗', description: '玩法策划', role: 'member', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } } });
    await g.B.rpc('guild/addLocalCompanion', { companion: { id: 'comp_b', companion_id: 'comp_b', name: '小爱', description: '风险审查', role: 'member', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '爱' } } });
    const questId = 'q_activity';
    await confirmAnchor(g.A, { questId, text: '过载护盾机制攻坚', wallClockMs: 60000 });
    await waitFor(async () => (await g.B.rpc('state/snapshot', {})).quests.some((q) => q.quest_id === questId && q.phase === 'active'), 5000, 'B absorbs start');
    const art = await g.A.rpc('tool/guild_publish_artifact', { quest_id: questId, title: '护盾数值模拟表.csv', kind: 'report', content: 'round,time\n1,38.4', as_companion: 'comp_a' });
    await waitFor(async () => (await g.A.rpc('state/snapshot', {})).artifacts.some((a) => a.artifact_id === art.artifact_id), 5000, 'artifact');
    const claimV = { id: 'cv', text: '吸收上限为 1 次', level: 'VERIFIED', evidence_refs: [{ id: art.artifact_id, digest: art.hash }], derived_from: [] };
    const claimI = { id: 'ci', text: '反伤冷却 1.2 秒足够', level: 'INFERRED', evidence_refs: [{ id: art.artifact_id, digest: art.hash }], derived_from: [] };
    const claimS = { id: 'cs', text: '可能影响 Boss 二阶段', level: 'SPECULATION', evidence_refs: [], derived_from: [] };
    await g.A.rpc('tool/guild_post', { quest_id: questId, kind: 'proposal', text: '护盾与反伤方案', claims: [claimV, claimI, claimS], as_companion: 'comp_a' });
    await g.A.rpc('tool/guild_post', { quest_id: questId, kind: 'synthesis', text: '合并为可逆默认方案', default_assumption: '保留 0.5 秒无敌帧', alternatives: ['移除无敌帧'], as_companion: 'comp_a' });
    await g.B.rpc('tool/guild_post', { quest_id: questId, kind: 'pass', text: '暂无新增信息', as_companion: 'comp_b' });
    const need = await g.A.rpc('tool/guild_post', { quest_id: questId, kind: 'need_human', text: '无敌帧是否保留？', options: ['保留 0.5 秒无敌帧', '移除无敌帧'], as_companion: 'comp_a' });
    const decP = { quest_id: questId, target: need.need_id, resolution: '保留 0.5 秒无敌帧' };
    await g.A.rpc('human/decision', { ...decP, gesture: gestureFor(decP) });
    const conP = { quest_id: questId, constraint: '反伤冷却固定 1.2 秒' };
    await g.A.rpc('human/constraint', { ...conP, gesture: gestureFor(conP) });
    await waitFor(async () => {
      const snap = await g.A.rpc('state/snapshot', {});
      const kinds = new Set(snap.activity.map((x) => x.kind));
      return ['start', 'critique', 'synthesis', 'pass', 'need_human', 'human_decision', 'human_constraint', 'artifact'].every((k) => kinds.has(k));
    }, 8000, 'activity kinds');
    const snapA = await g.A.rpc('state/snapshot', {});
    const acts = snapA.activity;
    for (let i = 1; i < acts.length; i++) assert.ok(acts[i].ts >= acts[i - 1].ts, 'activity must be in time order');
    assert.equal(acts.some((x) => /blind/.test(x.kind)), false, 'activity stream has no blind-review cards');
    const crit = acts.find((x) => x.kind === 'critique' && x.claims && x.claims.length === 3);
    assert.ok(crit);
    assert.deepEqual(crit.claims.map((c) => c.level).sort(), ['INFERRED', 'SPECULATION', 'VERIFIED']);
    assert.equal(crit.member.display_name, '小栗');
    assert.equal(crit.member.description, '玩法策划');
    assert.equal(crit.member.role, 'member');
    assert.equal(crit.member.is_local_companion, true);
    assert.ok(crit.member.avatar && crit.member.avatar.fallback === '栗');
    const syn = acts.find((x) => x.kind === 'synthesis');
    assert.ok(syn && syn.text === '合并为可逆默认方案');
    const artItem = acts.find((x) => x.kind === 'artifact');
    assert.ok(artItem && artItem.content_preview.includes('round') && artItem.title === '护盾数值模拟表.csv');
    const needItem = acts.find((x) => x.kind === 'need_human');
    assert.ok(needItem && needItem.question === '无敌帧是否保留？');
    const decItem = acts.find((x) => x.kind === 'human_decision');
    assert.equal(decItem.resolution, '保留 0.5 秒无敌帧');
    const conItem = acts.find((x) => x.kind === 'human_constraint');
    assert.equal(conItem.constraint, '反伤冷却固定 1.2 秒');
    const passItem = acts.find((x) => x.kind === 'pass');
    assert.ok(passItem && passItem.note);
    const qA = snapA.quests.find((x) => x.quest_id === questId);
    assert.equal(qA.conclusion.default_assumption, '保留 0.5 秒无敌帧');
    assert.deepEqual(qA.conclusion.alternatives, ['移除无敌帧']);
    assert.equal(qA.conclusion.artifact.artifact_id, art.artifact_id);
    // B's local activity uses B's own outbound peer profile (no human founder slot).
    await waitFor(async () => (await g.B.rpc('state/snapshot', {})).activity.some((x) => x.kind === 'human_decision'), 5000, 'B human_decision activity');
    const snapB = await g.B.rpc('state/snapshot', {});
    const bPass = snapB.activity.find((x) => x.kind === 'pass' && x.member && x.member.display_name === '小爱');
    assert.equal(bPass.member.display_name, '小爱');
    assert.equal(bPass.member.description, '风险审查');
    assert.equal(bPass.member.role, 'member');
    assert.equal(snapA.guild.members.some((m) => m.member_id === snapA.identity.member_id), false, 'no fixed human founder slot in member list');
  } finally { await g.close(); }
});

function createMainVm({ companionsApi, snapshot }) {
  const sent = [];
  let hostHandler = null;
  const nodeCalls = [];
  const bus = new Map();
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; if (!bus.has(name)) bus.set(name, []); bus.get(name).push(this); }
    postMessage(data) { for (const peer of bus.get(this.name) || []) { if (peer === this) continue; setTimeout(() => { try { if (peer.onmessage) peer.onmessage({ data }); } catch { /* ignore */ } }, 0); } }
  }
  const sandbox = {
    console, setTimeout, clearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer,
    BroadcastChannel: MockBC,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    crypto: { getRandomValues: (a) => require('node:crypto').randomFillSync(a) },
    cindy: {
      onHostMessage(fn) { hostHandler = fn; },
      async send(msg) { sent.push(msg); return { ok: true, accepted: 1, duplicate: false }; },
      ...(companionsApi ? { companions: companionsApi } : {}),
      node: {
        async request(req) {
          nodeCalls.push({ method: req.method, params: req.params });
          if (req.method === 'identity/bootstrapHost') return { ok: true, result: { identity_loaded: false } };
          if (req.method === 'identity/bootstrapLocal') return { ok: true, result: { identity_loaded: true, identity: snapshot.identity } };
          if (req.method === 'relay/restore') return { ok: true, result: { restored: false } };
          if (req.method === 'routine/setStatus') return { ok: true, result: { ok: true } };
          if (req.method === 'state/snapshot') return { ok: true, result: snapshot };
          if (req.method === 'ui/syncCompanions') return { ok: true, result: { ok: true, count: (req.params.companions || []).length } };
          if (req.method === 'ui/markRead') return { ok: true, result: { ok: true } };
          return { ok: true, result: { ok: true } };
        },
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
  const page = new MockBC('cindy-a2a-ui');
  const messages = [];
  page.onmessage = (ev) => { if (ev && ev.data) messages.push(ev.data); };
  return { sandbox, sent, nodeCalls, page, messages, getHostHandler: () => hostHandler };
}

test('M3.5 companions integration in main.js: real list/avatar/watch sync to UI/worker; graceful fallback on unsupported or denied', async () => {
  const baseSnapshot = {
    identity: { member_id: 'm_test', fingerprint: 'fp', pubkey: 'pk', source: 'worker_private_file', boundary: '0600' },
    connection: { state: 'local' }, guild: { id: 'g', name: '我的公会', squads: [], members: [] },
    profiles: {}, guilds: [], quests: [], memories: { l0: { entries: [] }, cards: [] },
    proposals: [], inbox: { items: [], pending_count: 0 }, settings: {}, artifacts: [], alerts: {}, activity: [],
    companions: [], unread_count: 0, meta: { data_dir: '~/.cindy-a2a/test' },
  };
  let listCalls = 0;
  let avatarCalls = 0;
  let watchCalls = 0;
  const comps = [
    { id: 'comp_1', name: '小栗', description: '玩法策划', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [], unread: false },
    { id: 'comp_2', name: '小爱', description: '风险审查', status: 'running', activity: { phase: 'running', workingPhase: 'thinking', summary: '检查边界' }, home: { isSelf: true, online: true }, interactions: [], unread: true },
  ];
  const h = createMainVm({
    snapshot: baseSnapshot,
    companionsApi: {
      async list() { listCalls++; return { companions: comps, observedAt: Date.now() }; },
      async avatar({ companionId }) { avatarCalls++; return { src: null, fallback: companionId === 'comp_1' ? '栗' : '爱' }; },
      async watch() { watchCalls++; return { subscriptionId: 'sub_1' }; },
    },
  });
  const stateMsg = await waitFor(() => h.messages.find((m) => m.type === 'state' && m.companions && m.companions.available === true && m.companions.companions.length === 2), 5000, 'companions broadcast');
  assert.equal(listCalls, 1);
  assert.equal(avatarCalls, 2);
  assert.equal(watchCalls, 1);
  assert.equal(stateMsg.companions.companions[0].name, '小栗');
  assert.equal(stateMsg.companions.companions[0].avatar.fallback, '栗');
  const syncCall = h.nodeCalls.find((c) => c.method === 'ui/syncCompanions');
  assert.ok(syncCall && syncCall.params.companions.length === 2);
  // companions-changed triggers debounced re-list.
  h.getHostHandler()({ type: 'companions-changed', subscriptionId: 'sub_1', seq: 2 });
  await waitFor(() => listCalls >= 2, 3000, 'companions-changed re-list');
  // Old host: no companions entry -> no crash, degraded state broadcast, routine status still sent.
  const hOld = createMainVm({ snapshot: baseSnapshot, companionsApi: undefined });
  const oldState = await waitFor(() => hOld.messages.find((m) => m.type === 'state' && m.companions && m.companions.available === false), 5000, 'unsupported companions state');
  assert.equal(oldState.companions.reason, 'unsupported');
  assert.ok(hOld.sent.some((m) => m.type === 'routine-request' && m.action === 'status' && m.status === 'listening'));
  // Permission error: degraded with reason, no white screen/error crash.
  const hDenied = createMainVm({
    snapshot: baseSnapshot,
    companionsApi: {
      async list() { const e = new Error('PERMISSION_DENIED'); e.code = 'PERMISSION_DENIED'; throw e; },
      async avatar() { return { src: null, fallback: '伙' }; },
      async watch() { throw new Error('PERMISSION_DENIED'); },
    },
  });
  const deniedState = await waitFor(() => hDenied.messages.find((m) => m.type === 'state' && m.companions && m.companions.available === false), 5000, 'denied companions state');
  assert.equal(deniedState.companions.reason, 'PERMISSION_DENIED');
});

test('M3.8 UI/i18n/static quality: wallpaper-transparent shell, decentralized peers, passport/relay UI, panel spectator, no jargon/blind/ms residue, bilingual keys, 4 screenshots and clean package', () => {
  const mainHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'main.html'), 'utf8');
  for (const id of ['guild-app', 'guild-rail-list', 'channel-sidebar', 'main-stage', 'member-sidebar',
    'active-guild-name', 'squad-list', 'open-quest-btn', 'tab-memory', 'tab-gate',
    'members-toggle', 'members-avatar-cluster', 'welcome-empty', 'empty-quest', 'quest-workspace',
    'conclusion-canvas', 'conclusion-summary', 'conclusion-status', 'conclusion-artifact',
    'conclusion-default-row', 'conclusion-alternatives-row', 'decision-bar', 'decision-question', 'decision-options',
    'btn-accept-local', 'btn-save-experience', 'activity-feed', 'btn-constraint-modal', 'btn-abort-modal',
    'modal-quest', 'modal-guild', 'modal-squad', 'modal-settings', 'modal-constraint',
    'modal-partners', 'partners-tab-companions', 'partners-tab-invite', 'partners-companion-grid',
    'partners-custom-toggle', 'custom-partner-name', 'custom-partner-add-btn', 'partners-retry-btn',
    'add-partners-btn', 'manage-partners-topbar-btn', 'open-partners-btn',
    'quest-start-input', 'quest-start-btn', 'new-guild-name-input', 'create-local-guild-btn',
    'settings-display-name', 'settings-companion-picker', 'settings-tech-details', 'settings-toast',
    'members-online', 'members-thinking', 'members-away', 'companions-notice',
    'topbar-connection', 'topbar-connection-label', 'open-passport-btn', 'open-passport-topbar-btn',
    'modal-passport', 'passport-list', 'passport-summary', 'relay-origin-input', 'relay-admin-input',
    'relay-spki-input', 'relay-host-btn', 'relay-mint-invite-btn', 'relay-result', 'relay-warning',
    'relay-copy-btn', 'relay-copy-text-btn', 'passport-invite-link', 'passport-invite-parse-btn',
    'passport-invite-confirm', 'passport-invite-join-btn',
    'empty-outbound', 'outbound-quick-list', 'topic-grid', 'topic-game', 'topic-bug', 'topic-memory']) {
    assert.ok(mainHtml.includes(`id="${id}"`), `main.html missing #${id}`);
  }
  assert.equal(/id="profile-avatar"|id="profile-display-name"|id="presence-toggle"|我·发起人/.test(mainHtml), false, 'no fixed human founder slot in main view');
  assert.equal(/主名片|选择出战伙伴|settingsChoosePartner/.test(mainHtml + fs.readFileSync(path.join(PLUGIN_DIR, 'settings.html'), 'utf8') + fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'settings-view.js'), 'utf8')), false, 'single primary partner card concept fully removed');
  assert.ok(mainHtml.includes('class="spectator-bar"'), 'spectator bar must exist');
  assert.equal(/<textarea|contenteditable|<input/i.test(mainHtml.slice(mainHtml.indexOf('class="spectator-bar"'), mainHtml.indexOf('id="view-memory"'))), false, 'spectator bar has no chat input');
  assert.equal(/毫秒|\b(20000|1800000)\b/.test(mainHtml), false, 'visible UI must not expose raw millisecond values');
  const visibleMain = mainHtml.replace(/<[^>]*>/g, ' ');
  assert.equal(/member_id|pubkey|SPKI|actionable inbox|round_budget|\bVERIFIED\b|\bINFERRED\b|\bSPECULATION\b|\bL0\b|\bL1\b|\bL2\b/.test(visibleMain), false, 'raw technical identifiers must stay out of main screen copy');
  assert.equal(/发起人|我·发起人/.test(visibleMain), false, 'no visible founder or human slot label in main view copy');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(mainHtml), false);
  assert.equal(/<textarea/i.test(mainHtml.slice(mainHtml.indexOf('id="main-stage"'), mainHtml.indexOf('id="modal-quest"'))), false, 'main stage has no form box');
  assert.equal(/<details|<summary/i.test(mainHtml), false, 'no native details/summary triangles');
  assert.equal(/[⚙✕×▸▶◇◈↗＋]/.test(mainHtml), false, 'main.html must not use Unicode symbol icons');
  assert.ok(mainHtml.includes('viewBox="0 0 24 24"') && mainHtml.includes('stroke-width="1.75"') && mainHtml.includes('stroke="currentColor"'));
  const css = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'main.css'), 'utf8');
  assert.ok(css.includes('grid-template-columns: 52px 216px minmax(0, 1fr)'), 'left rail 52 + sidebar 216 + fluid stage');
  assert.ok(css.includes('.members-open') && css.includes('220px'), 'right partner drawer default collapsed');
  for (const token of ['--cg-surface: var(--surface', '--cg-border-default: var(--border-default', '--cg-surface-elevated: var(--surface-elevated', '--cg-accent-cta-bg: var(--accent-cta-bg', 'tabular-nums']) {
    assert.ok(css.includes(token), `main.css missing own-prefix host token ${token}`);
  }
  assert.equal(/^\s*--(surface|border-default|text-primary|accent-cta-bg)\s*:/m.test(css), false, 'must never override host tokens at :root');
  assert.equal(/^\s*color-scheme\s*:/m.test(css), false, 'must not hard override host color-scheme');
  assert.ok(css.includes('display: inline-flex') && css.includes('align-items: center') && css.includes('justify-content: center') && css.includes('line-height: 1'));
  assert.ok(css.includes('.icon {') && css.includes('width: 16px') && css.includes('display: block'));
  assert.ok(css.includes('[data-theme="dark"]') && css.includes('prefers-color-scheme: dark') && css.includes('var(--'));
  assert.ok(css.includes('max-width: 720px') && css.includes('grid-template-columns: minmax(0, 1fr) 280px'), 'settings 720px centered with fixed control column');
  for (const sel of ['.app-shell {', '.guild-rail {', '.channel-sidebar {', '.main-stage {']) {
    const idx = css.indexOf(sel);
    assert.ok(idx >= 0, `missing ${sel}`);
    const block = css.slice(idx, css.indexOf('}', idx));
    assert.ok(/background:\s*transparent/.test(block), `${sel} must stay transparent for host wallpaper`);
  }
  assert.ok(css.includes('scrollbar-width: none') && css.includes('.guild-rail-list::-webkit-scrollbar'), 'left rail hides scrollbar arrows');
  assert.ok(css.includes('.passport-layout') && css.includes('.relay-warning') && css.includes('--cg-status-danger'), 'passport/relay styles present');
  assert.equal(/content:\s*["']▸["']|content:\s*["']▾["']/.test(css), false, 'no pseudo-element triangle arrows');
  const mainUi = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'main-ui.js'), 'utf8');
  assert.ok(mainUi.includes("params.get('demo') === '1'") && mainUi.includes("params.get('theme')") && mainUi.includes("params.get('partners')"));
  assert.ok(mainUi.includes("quest/start") && mainUi.includes('acceptConclusion') && mainUi.includes('rememberConclusion'));
  assert.ok(mainUi.includes('partners/addLocal') && mainUi.includes('partners/removeLocal') && mainUi.includes('partners/setLocalStatus'));
  assert.ok(mainUi.includes('passport/set') && mainUi.includes('relayHostManaged') && mainUi.includes('relay/mintInvite'));
  assert.ok(mainUi.includes('startQuickTopic') && mainUi.includes('demo-wallpaper') && mainUi.includes('renderOutboundQuick'));
  assert.equal(/我·发起人|profile-avatar|presence-toggle/.test(mainUi), false, 'no human founder slot bindings');
  assert.equal(/[⚙✕×▸▶◇◈↗＋]|<details|<summary/.test(mainUi), false, 'main-ui must not use Unicode symbol icons or native details');
  assert.equal(/blind_commit|blind_reveal|blind\.unlocked|confirmAnchor|questDraft/.test(mainUi), false, 'no legacy blind/anchor UI flow');
  const settingsViewJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'settings-view.js'), 'utf8');
  assert.ok(settingsViewJs.includes('autoSaveSettings') && settingsViewJs.includes("'settings/save'") && settingsViewJs.includes("'blur'") && settingsViewJs.includes("'change'"));
  assert.equal(/settings-agent-name|settings-save-profile|settings-save'/.test(settingsViewJs), false, 'no save buttons or bare partner name input in settings');
  assert.equal(/[⚙✕×▸▶◇◈↗＋]|<details|<summary/.test(settingsViewJs), false);
  // All plugin runtime source must be free of blind-review flow residue.
  const runtimeSourceFiles = [];
  const walkPlugin = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walkPlugin(p);
      else if (!/\.cindy$/.test(e.name)) runtimeSourceFiles.push(p);
    }
  };
  walkPlugin(PLUGIN_DIR);
  for (const f of runtimeSourceFiles) {
    const content = fs.readFileSync(f, 'utf8');
    assert.equal(/blind_commit|blind_reveal|blind\.unlocked|confirmAnchor|ui\/questDraft|human\/confirmAnchor/.test(content), false, `${path.relative(ROOT, f)} still contains legacy blind-review flow`);
    if (/\.(html|js|css)$/.test(f)) {
      assert.equal(/<details|<summary/i.test(content), false, `${path.relative(ROOT, f)} still uses native details/summary`);
      assert.equal(/[⚙✕×▸▶◇◈↗＋]/.test(content), false, `${path.relative(ROOT, f)} contains Unicode symbol icons`);
    }
  }
  // Demo data: multi-guild, squads, conclusion canvas, activity stream.
  const demoCtx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'demo-data.js'), 'utf8'), demoCtx);
  const demo = demoCtx.window.GuildDemoMessage();
  assert.ok(demo && demo.snapshot);
  assert.ok(demo.snapshot.guilds.length >= 3, 'demo has multiple guilds');
  assert.ok(demo.snapshot.guild.squads.length >= 2, 'demo has squads');
  assert.ok(demo.snapshot.quests.length >= 2 && demo.snapshot.quests.some((q) => q.phase === 'awaiting_human' && q.needs_human.length));
  const demoKinds = new Set(demo.snapshot.activity.map((x) => x.kind));
  for (const k of ['start', 'critique', 'synthesis', 'artifact', 'pass', 'need_human', 'human_decision', 'human_constraint']) {
    assert.ok(demoKinds.has(k), `demo activity missing ${k}`);
  }
  assert.equal(demo.snapshot.activity.some((x) => /blind/.test(x.kind)), false);
  const demoRaw = JSON.stringify(demo);
  assert.ok(demoRaw.includes('星火游戏工坊') && demoRaw.includes('小栗') && demoRaw.includes('阿澈'));
  assert.ok(demo.snapshot.guild.local_companions.length >= 2, 'demo guild has multiple local companions');
  assert.ok(demo.snapshot.guild.local_companions.every((c) => c.id && c.avatar && c.role && c.status));
  assert.equal(demo.companions.companions.length >= 4, true, 'demo host companions available for picker');
  assert.ok(demo.snapshot.guild.members.every((m) => m.role !== 'founder' && m.profile.display_name !== '我'), 'demo members are decentralized peers only');
  const demoNames = demo.snapshot.guild.members.map((m) => m.profile.display_name);
  assert.equal(new Set(demoNames).size, demoNames.length, 'no duplicate partner names in demo members');
  assert.equal(demo.snapshot.guild.members.some((m) => m.profile.display_name === '阿澈'), false, 'no human founder slot in demo member list');
  assert.ok(Array.isArray(demo.snapshot.passport) && demo.snapshot.passport.length >= 4);
  assert.ok(demo.snapshot.passport.filter((p) => p.allowed).length >= 2);
  assert.ok(demo.snapshot.passport.some((p) => p.agent_card && p.agent_card.avatar_glyph));
  assert.ok(demo.snapshot.demo_relay_invite && demo.snapshot.demo_relay_invite.link.includes('/j/'));
  assert.ok(JSON.stringify(demo.snapshot.guild.agent_cards).includes('小栗') && !JSON.stringify(demo.snapshot.guild.agent_cards).includes('data:image'));
  const qAwait = demo.snapshot.quests.find((q) => q.phase === 'awaiting_human');
  assert.ok(qAwait.conclusion && qAwait.conclusion.default_assumption && qAwait.conclusion.alternatives.length);
  // Bilingual dictionary key parity and non-empty strings, no jargon/master-servant terms.
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'i18n.js'), 'utf8'), ctx);
  const text = ctx.window.GuildText;
  assert.ok(text && text.zh && text.en);
  const zk = Object.keys(text.zh).sort();
  const ek = Object.keys(text.en).sort();
  assert.deepEqual(zk, ek);
  assert.ok(zk.length >= 260, `expected rich v3.8 copy keys, got ${zk.length}`);
  const forbiddenCopy = /blind|commit|reveal|VERIFIED|INFERRED|SPECULATION|SPKI|actionable inbox|round_budget|毫秒|m_[a-z0-9]{4,}|\u4e3b\u4eba|\u4e3b\u4ec6/;
  for (const k of zk) {
    assert.equal(typeof text.zh[k], 'string'); assert.ok(text.zh[k].length > 0);
    assert.equal(typeof text.en[k], 'string'); assert.ok(text.en[k].length > 0);
    assert.equal(forbiddenCopy.test(text.zh[k]), false, `zh key ${k} has jargon: ${text.zh[k]}`);
    assert.equal(forbiddenCopy.test(text.en[k]), false, `en key ${k} has jargon: ${text.en[k]}`);
  }
  assert.equal(/\bPlease\b/.test(JSON.stringify(text.en)), false, 'English copy avoids Please per design rules');
  // Panel spectator view & settings native layout.
  const panelHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'panel.html'), 'utf8');
  for (const id of ['panel-guild-select', 'panel-open-main', 'panel-conn-dot', 'panel-connection', 'panel-who-list',
    'panel-conclusion', 'panel-conclusion-summary', 'panel-conclusion-status', 'panel-decision', 'panel-decision-question',
    'panel-decision-options', 'panel-actions', 'panel-accept-local', 'panel-save-experience', 'panel-proposal',
    'panel-proposal-check', 'panel-proposal-confirm', 'panel-feed']) {
    assert.ok(panelHtml.includes(`id="${id}"`), `panel missing #${id}`);
  }
  assert.ok(panelHtml.includes('/ui/demo-data.js') && panelHtml.includes('/ui/panel-ui.js'));
  assert.equal(/毫秒|\b(20000|1800000)\b/.test(panelHtml), false);
  assert.equal(/<details|<summary/i.test(panelHtml), false, 'panel no native details/summary');
  assert.equal(/[⚙✕×▸▶◇◈↗＋]/.test(panelHtml), false, 'panel no Unicode symbol icons');
  const panelUi = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel-ui.js'), 'utf8');
  assert.ok(panelUi.includes("U.onState") && panelUi.includes("panel-proposal-confirm") && panelUi.includes("quest/decision") && panelUi.includes("panel-feed-evidence"));
  assert.equal(/location\.reload|刷新|手动刷新/.test(panelUi), false, 'panel has no manual refresh');
  assert.ok(fs.existsSync(path.join(ROOT, 'docs', 'multi-peer-guide.md')), 'multi-peer guide exists');
  const guide = fs.readFileSync(path.join(ROOT, 'docs', 'multi-peer-guide.md'), 'utf8');
  assert.ok(guide.includes('relay/relay.js') && guide.includes('admin_token') && guide.includes('粘贴邀请链接'));
  const settingsHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'settings.html'), 'utf8');
  assert.equal(/毫秒|\b(20000|1800000)\b/.test(settingsHtml), false);
  assert.ok(settingsHtml.includes('settings-tech-details'));
  assert.ok(settingsHtml.indexOf('id="settings-identity"') > settingsHtml.indexOf('id="settings-tech-details"'));
  for (const id of ['group-profile-title', 'group-privacy-title', 'group-connection-title', 'settings-display-name', 'settings-companion-picker', 'settings-hourly', 'settings-banned', 'settings-invite-link', 'settings-tech-summary-label', 'settings-toast']) {
    assert.ok(settingsHtml.includes(`id="${id}"`), `settings missing #${id}`);
  }
  assert.equal(/settings-save|settings-agent-name|保存名片|保存设置/.test(settingsHtml), false, 'settings auto-save removes save buttons and bare input');
  assert.equal(/<details|<summary/i.test(settingsHtml), false, 'settings has no native details/summary');
  assert.equal(/[⚙✕×▸▶◇◈↗＋]/.test(settingsHtml), false, 'settings has no Unicode symbol icons');
  assert.equal(settingsHtml.includes('settings-page-sub') && (settingsHtml.match(/管理身份、协作边界与连接。/g) || []).length, 1, 'no duplicated subtitle');
  assert.equal((settingsHtml.match(/粘贴邀请链接即可识别并加入公会；自动响应状态一目了然。/g) || []).length, 1, 'no duplicated connection subtitle');
  // 4 real PNG screenshots exist, differ, and stay outside plugin/.
  const shotsDir = path.join(ROOT, 'docs', 'screenshots');
  for (const name of ['main-wallpaper-dark.png', 'main-light.png', 'panel-sidebar-dark.png', 'passport-and-relay.png',
    'v5-empty-wallpaper-dark.png', 'v5-working-light.png', 'v5-counterexample-dark.png', 'v5-artifact-markdown-light.png',
    'v5-panel-360-dark.png', 'v5-memory-governance-light.png', 'v5-settings-dark.png']) {
    const p = path.join(shotsDir, name);
    assert.ok(fs.existsSync(p), `missing screenshot ${name}`);
    const buf = fs.readFileSync(p);
    assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    if (name === 'panel-sidebar-dark.png' || name === 'v5-panel-360-dark.png') {
      assert.equal(buf.readUInt32BE(16), 360);
      assert.equal(buf.readUInt32BE(20), 900);
    } else if (name === 'v5-artifact-markdown-light.png') {
      assert.equal(buf.readUInt32BE(16), 1440);
      assert.equal(buf.readUInt32BE(20), 1120);
    } else if (name === 'v5-memory-governance-light.png') {
      assert.equal(buf.readUInt32BE(16), 1440);
      assert.equal(buf.readUInt32BE(20), 1080);
    } else {
      assert.equal(buf.readUInt32BE(16), 1440);
      assert.equal(buf.readUInt32BE(20), 900);
    }
    assert.ok(buf.length > 30000, `${name} looks suspiciously small/blank`);
  }
  assert.notDeepEqual(
    fs.readFileSync(path.join(shotsDir, 'main-wallpaper-dark.png')),
    fs.readFileSync(path.join(shotsDir, 'main-light.png')),
  );
  assert.notDeepEqual(
    fs.readFileSync(path.join(shotsDir, 'main-light.png')),
    fs.readFileSync(path.join(shotsDir, 'passport-and-relay.png')),
  );
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, 'screenshots')), false);
  // Clean package audit when artifact exists: no tests/fixtures/screenshots/pem/png.
  for (const f of fs.readdirSync(PLUGIN_DIR)) {
    if (!/^cindy-a2a-.*\.cindy$/.test(f)) continue;
    const names = zipEntries(fs.readFileSync(path.join(PLUGIN_DIR, f)));
    assert.equal(names.some((n) => /(^|\/)(tests?|fixtures|screenshots)(\/|$)/.test(n)), false, `${f} contains non-runtime test assets`);
    assert.equal(names.some((n) => /\.(pem|png)$/.test(n)), false, `${f} contains fixture/image`);
    assert.ok(names.includes('ghost.json') && names.includes('ui/i18n.js') && names.includes('main.html') && names.includes('ui/demo-data.js') && names.includes('ui/settings-view.js'));
    if (f === 'cindy-a2a-2.6.0.cindy') assert.ok(names.includes('ui/markdown.js'), 'v5 package must include shared markdown engine');
  }
});
