'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { tmpDir, Identity, SignedLog, SyncEngine, GENESIS_HASH, parseInvite, parseP2PInvite } = require('./helpers');
const { WorkerCore } = require('../plugin/node/worker.cjs');
const { spawnWorker, wait, waitFor } = require('./worker-harness');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');

function createMainVm(worker, opts = {}) {
  const { targetsList, targetsSend, companions, tasks } = opts;
  const targets = [];
  const calls = { targets, tasksCreate: [], tasksSend: [] };
  const pendingTimers = new Set();
  let hostHandler = null;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; }
    postMessage(data) { const t = setTimeout(() => { try { if (this.onmessage) this.onmessage({ data }); } catch { /* ignore */ } }, 0); if (t.unref) t.unref(); }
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
        async watch() { return { subscriptionId: 'sub_p284' }; }
      },
      ...(targetsList || targetsSend ? {
        targets: {
          ...(targetsList ? { async list(req) { return targetsList(req); } } : {}),
          ...(targetsSend ? { async send(req) { targets.push(req); return targetsSend(req); } } : {})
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
  return { sandbox, targets, calls, getHostHandler: () => hostHandler, internals: () => sandbox.__cindyA2aInternals };
}

test('v2.8.4 #4 withhold_suspect: transient seen_heads gap auto-resolves once missing stream seq arrives (log + sync catchUp)', async () => {
  const guildId = 'g_withhold_fix';
  const idA = Identity.generate();
  const idB = Identity.generate();
  const aid = 'm_' + idA.fingerprint;
  const bid = 'lc_' + idB.fingerprint;
  const log = new SignedLog({ guildId, identity: idA });
  log.bootstrapFounder(); // A seq1
  log.appendLocal('member.admitted', { member_id: bid, pubkey: idB.publicKeyBase64, admitted_by: aid, role: 'member' }, { identity: idA, memberId: aid });
  let resolvedCb = 0;
  log.onWithholdResolved = () => { resolvedCb++; };
  // A's next event claims B head=1 before local has B seq1 (initial-sync out-of-order).
  log.appendLocal('guild.post', { text: 'claim before catchup' }, { identity: idA, memberId: aid, seenHeads: { [bid]: 1 } });
  assert.equal(log.withholdSuspects.length, 1, 'transient withhold suspect recorded when claim outruns local head');
  assert.equal(log.withholdSuspects[0].stream_member, bid);
  assert.equal(log.withholdSuspects[0].claimed_seq, 1);
  assert.equal(log.withholdSuspects[0].local_head, 0);
  // Missing B seq1 arrives during catch-up -> suspect is auto-resolved (not permanent).
  const bEv = log.appendLocal('agent.card', { agent_id: bid, version: 1, name: '小王同学' }, { identity: idB, memberId: bid });
  assert.equal(log.withholdSuspects.length, 0, 'active withhold suspect auto-resolved when maxSeq reaches claimed_seq');
  assert.equal(log.maxSeq(bid), 1);
  assert.equal(resolvedCb, 1, 'resolved callback fired');
  assert.ok(log.withholdResolved.length >= 1 && typeof log.withholdResolved[0].resolved_at === 'number');

  // SyncEngine.catchUp also reconciles suspected gap after pulling stream events.
  const log2 = new SignedLog({ guildId: 'g_withhold_sync', identity: idA });
  log2.bootstrapFounder();
  log2.appendLocal('member.admitted', { member_id: bid, pubkey: idB.publicKeyBase64, admitted_by: aid, role: 'member' }, { identity: idA, memberId: aid });
  log2.appendLocal('guild.post', { text: 'claim2' }, { identity: idA, memberId: aid, seenHeads: { [bid]: 1 } });
  assert.equal(log2.withholdSuspects.length, 1);
  const bEv2 = log2.identity === null ? null : (() => {
    const tmp = new SignedLog({ guildId: 'g_withhold_sync', identity: idB });
    tmp.setMemberId(bid);
    const ev = idB.signEvent('agent.card', { agent_id: bid, version: 1, name: '小王同学' }, {
      guildId: 'g_withhold_sync', memberId: bid, seq: 1, prevHash: GENESIS_HASH, seenHeads: {}, ts: Date.now(),
    });
    return ev;
  })();
  const events = [];
  const transport = {
    cursorHeads: { [bid]: 1 },
    async pull(member, from, limit) {
      if (member === bid && from <= 1) return [bEv2];
      return [];
    },
    async publish() { return { status: 'accepted' }; },
    async ack() {},
    subscribe() {},
    async close() {},
  };
  const changes = [];
  const engine = new SyncEngine({ log: log2, transport, onChange: (kind, ev) => changes.push({ kind, ev }) });
  engine.connected = true;
  await engine.catchUp();
  assert.equal(log2.withholdSuspects.length, 0, 'catchUp completion reconciles withhold suspects');
  assert.equal(engine.stats.withholdSuspects, 0);
  assert.equal(log2.maxSeq(bid), 1);
  assert.ok(changes.some((c) => c.kind === 'withhold_resolved'), 'withhold_resolved callback notified');
});

test('v2.8.4 #0 invite fragment tolerates HTML-entity escaped ampersands (&amp; / &amp;amp;)', () => {
  const token = 'tok_once_123';
  const base = `http://127.0.0.1:8787/j/g_entity_test#${token}`;
  const suffix = '&g=测试公会&fp=fp_hex_123&iv=inv_1&in=nonce_1&hf=0123456789abcdef&hk=' + Buffer.from('MCowBQYDK2VwAyEAtestkeybase64value=').toString('base64url') + '&ex=1999999999999';
  for (const escaped of [suffix.replace(/&/g, '&amp;'), suffix.replace(/&/g, '&amp;amp;')]) {
    const parsed = parseInvite(base + escaped);
    assert.equal(parsed.joinToken, token);
    assert.equal(parsed.guildName, '测试公会');
    assert.equal(parsed.guildFingerprint, 'fp_hex_123');
    assert.equal(parsed.inviteId, 'inv_1');
    assert.equal(parsed.inviteNonce, 'nonce_1');
    assert.equal(parsed.hostFingerprint, '0123456789abcdef');
    assert.equal(parsed.expiresAt, 1999999999999);
  }
  // P2P links pass through the same parseFragment normalization.
  const topic = Buffer.alloc(32, 7).toString('base64url');
  const p2pSuffix = `&hf=0123456789abcdef&hk=${Buffer.from('MCowBQYDK2VwAyEAtestkeybase64value=').toString('base64url')}&pt=${topic}`.replace(/&/g, '&amp;amp;');
  const p2p = parseP2PInvite(`cindy-a2a://p2p/g_p2p_entity#${token}${p2pSuffix}`);
  assert.equal(p2p.joinToken, token);
  assert.equal(p2p.topic, topic);
  assert.equal(p2p.hostFingerprint, '0123456789abcdef');
});

test('v2.8.4 #1 mid-join proposal appends participant for next_member rotation (remote + local)', async () => {
  const dir = tmpDir('p284-midjoin-');
  const core = new WorkerCore({ dataDir: dir });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } } }, {});
    const started = await core.handle('quest/start', { quest_id: 'q_mid_join', text: '中途参与轮转测试', round_budget: 8 }, {});
    assert.ok(!started.quest.participants.includes('lc_mid_joiner_x'));
    // Remote mid-join member admitted after quest creation, then submits a proposal.
    const idC = Identity.generate();
    const midId = 'lc_mid_join_member';
    await core.handle('signEvent', { type: 'member.admitted', payload: { member_id: midId, pubkey: idC.publicKeyBase64, admitted_by: core.log.memberId, role: 'member' } }, {});
    const propEv = core.log.appendLocal('critique.proposal', { quest_id: 'q_mid_join', text: '中途加入者的提案', next_member: midId }, { identity: idC, memberId: midId });
    await core._absorbRemoteEvent(propEv);
    let snap = await core.handle('state/snapshot', {}, {});
    let q = snap.quests.find((x) => x.quest_id === 'q_mid_join');
    assert.ok(q.participants.includes(midId), 'mid-join remote proposal author appended to quest.participants');
    // Rotation includes the mid-join member eventually (not permanently bypassed).
    const seen = new Set();
    let cur = q.participants[0];
    for (let i = 0; i < q.participants.length; i++) {
      cur = core._nextSpeaker('q_mid_join', cur);
      seen.add(cur);
    }
    assert.ok(seen.has(midId), 'next_member rotation reaches mid-join participant');
    // Local mid-join companion (auto-admitted after quest creation) also appends on proposal.
    await core.handle('ui/syncCompanions', { observedAt: Date.now(), companions: [
      { id: 'comp_a', name: '小栗', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } },
      { id: 'comp_b', name: '小爱', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } },
      { id: 'comp_late', name: '后加入', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '后' } }
    ] }, {});
    const lateRes = await core.handle('tool/guild_post', { quest_id: 'q_mid_join', kind: 'proposal', text: '本地后加入伙伴的提案', as_companion: 'comp_late' }, {});
    assert.equal(lateRes.ok, true);
    snap = await core.handle('state/snapshot', {}, {});
    q = snap.quests.find((x) => x.quest_id === 'q_mid_join');
    const lateLc = snap.guild.local_companions.find((c) => c.id === 'comp_late');
    assert.ok(lateLc && q.participants.includes(lateLc.member_id), 'local late-join proposal author appended to participants');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.8.4 #2 proposal body never overwrites conclusion.summary/artifact', async () => {
  const dir = tmpDir('p284-conclusion-');
  const core = new WorkerCore({ dataDir: dir });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
    await core.handle('quest/start', { quest_id: 'q_conclusion', text: '原始结论主题', round_budget: 8 }, {});
    const art = await core.handle('tool/guild_publish_artifact', { quest_id: 'q_conclusion', title: '证据', content: 'artifact body', as_companion: 'comp_a' }, {});
    assert.ok(art.artifact_id);
    await core.handle('tool/guild_post', { quest_id: 'q_conclusion', kind: 'proposal', text: '这是一段很长的提案正文，不应覆盖结论 summary', as_companion: 'comp_a' }, {});
    let snap = await core.handle('state/snapshot', {}, {});
    let q = snap.quests.find((x) => x.quest_id === 'q_conclusion');
    assert.equal(q.conclusion.summary, '原始结论主题', 'proposal body does not overwrite conclusion.summary');
    assert.equal(q.conclusion.artifact && q.conclusion.artifact.artifact_id, art.artifact_id, 'artifact reference preserved');
    // Synthesis still legitimately updates conclusion.summary.
    await core.handle('tool/guild_post', { quest_id: 'q_conclusion', kind: 'synthesis', text: '最终收敛结论', as_companion: 'comp_a' }, {});
    snap = await core.handle('state/snapshot', {}, {});
    q = snap.quests.find((x) => x.quest_id === 'q_conclusion');
    assert.equal(q.conclusion.summary, '最终收敛结论');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.8.4 #5 guild_ask_peer wake summary distinguishes remote pending vs local dispatch and skipped reasons', async () => {
  const dir = tmpDir('p284-askwake-');
  const core = new WorkerCore({ dataDir: dir });
  const notifications = [];
  core.emitNotification = (method, params) => { notifications.push({ method, params }); };
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_b', name: '小爱', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '爱' } } }, {});
    await core.handle('quest/start', { quest_id: 'q_ask_wake', text: 'ask wake observability', round_budget: 8 }, {});
    const snap = await core.handle('state/snapshot', {}, {});
    const lca = snap.guild.local_companions.find((c) => c.id === 'comp_a');
    const lcb = snap.guild.local_companions.find((c) => c.id === 'comp_b');

    const remoteRes = await core.handle('tool/guild_ask_peer', { quest_id: 'q_ask_wake', to_member_id: 'm_remote_peer_xyz', question: '远端问题', as_companion: 'comp_a' }, {});
    assert.equal(remoteRes.wake.mode, 'remote_pending');
    assert.equal(remoteRes.wake.label, '远端成员：已发出待对端派发');
    assert.equal(remoteRes.wake.target_locality, 'remote');
    assert.equal(remoteRes.wake.dispatched, false);
    assert.equal(remoteRes.wake.delivered, false);
    assert.equal(remoteRes.wake.remote_pending_dispatch, true);
    assert.equal(remoteRes.wake.skipped_reason, null);

    const localRes = await core.handle('tool/guild_ask_peer', { quest_id: 'q_ask_wake', to_member_id: lcb.member_id, question: '本机问题', as_companion: 'comp_a' }, {});
    assert.equal(localRes.wake.mode, 'local_dispatch');
    assert.equal(localRes.wake.label, '本机派发');
    assert.equal(localRes.wake.target_locality, 'local');
    assert.equal(localRes.wake.target_member_id, lcb.member_id);
    assert.equal(localRes.wake.dispatched, true);
    assert.equal(localRes.wake.delivered, false, 'sender local dispatch must not be reported as delivered true');
    assert.equal(localRes.wake.acknowledged, false);
    assert.equal(localRes.wake.skipped_reason, null);

    const selfRes = await core.handle('tool/guild_ask_peer', { quest_id: 'q_ask_wake', to_member_id: lca.member_id, question: '问自己', as_companion: 'comp_a' }, {});
    assert.equal(selfRes.wake.mode, 'skipped');
    assert.equal(selfRes.wake.skipped_reason, 'self_wake_filtered');
    assert.equal(selfRes.wake.dispatched, false);
    assert.equal(selfRes.wake.delivered, false);

    await core.handle('guild/setLocalCompanionStatus', { id: 'comp_b', status: 'paused' }, {});
    const pausedRes = await core.handle('tool/guild_ask_peer', { quest_id: 'q_ask_wake', to_member_id: lcb.member_id, question: '问暂停伙伴', as_companion: 'comp_a' }, {});
    assert.equal(pausedRes.wake.mode, 'skipped');
    assert.equal(pausedRes.wake.skipped_reason, 'target_paused');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.8.4 #6 sender trace + receiver precise to_member_id filtering, self-wake filter, from_remote distinction', { timeout: 60000 }, async () => {
  // Sender trace: ask.peer notification carries target to_member_id, actor sender, and from_remote:false.
  const sdir = tmpDir('p284-sender-');
  const sender = new WorkerCore({ dataDir: sdir });
  const notifications = [];
  sender.emitNotification = (method, params) => { notifications.push({ method, params }); };
  try {
    await sender.handle('identity/bootstrapLocal', {}, {});
    await sender.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
    await sender.handle('quest/start', { quest_id: 'q_trace', text: 'sender trace', round_budget: 8 }, {});
    const ssnap = await sender.handle('state/snapshot', {}, {});
    const scomp = ssnap.guild.local_companions.find((c) => c.id === 'comp_a');
    await sender.handle('tool/guild_ask_peer', { quest_id: 'q_trace', to_member_id: 'm_remote_target', question: '定向问题', as_companion: 'comp_a' }, {});
    const askNote = notifications.find((n) => n.method === 'wake.event' && n.params && n.params.type === 'ask.peer');
    assert.ok(askNote, 'sender emitted wake.event for ask.peer');
    assert.equal(askNote.params.to_member_id, 'm_remote_target');
    assert.equal(askNote.params.actor_member_id, scomp.member_id);
    assert.equal(askNote.params.from_remote, false, 'local authored ask carries from_remote:false');
  } finally {
    fs.rmSync(sdir, { recursive: true, force: true });
  }

  // Receiver side: only the exact to_member_id target companion wakes; sender & other companions do not; remote flag preserved.
  const rdir = tmpDir('p284-receiver-');
  const worker = spawnWorker(rdir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('settings/save', { cooldownMs: 0, hourlyLimit: 30, wakeDebounceMs: 15, wakeDebounceMaxMs: 60 });
    for (const [id, name] of [['comp_a', '小栗'], ['comp_b', '小爱'], ['comp_c', '小网']]) {
      await worker.rpc('guild/addLocalCompanion', { companion: { id, name, source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: name[0] } } });
    }
    await worker.rpc('quest/start', { quest_id: 'q_trace', text: 'receiver target filter', round_budget: 8 });
    const vmh = createMainVm(worker, {
      companions: [
        { id: 'comp_a', name: '小栗', status: 'idle', home: { isSelf: true, online: true }, interactions: [] },
        { id: 'comp_b', name: '小爱', status: 'idle', home: { isSelf: true, online: true }, interactions: [] },
        { id: 'comp_c', name: '小网', status: 'idle', home: { isSelf: true, online: true }, interactions: [] }
      ],
      targetsList: async (req) => req && req.targetKind === 'project' ? { targets: [] } : { targets: [{ kind: 'bot', id: 'comp_a' }, { kind: 'bot', id: 'comp_b' }, { kind: 'bot', id: 'comp_c' }] },
      targetsSend: async (req) => ({ taskId: 't_' + (req.target && req.target.id), accepted: true, delivery: req.delivery || 'queue' }),
      tasks: (c) => ({
        async capabilities() { return { companionImLanes: false, createPermissionMode: true, messageContext: true, messageRelay: false }; },
        async create(req) { c.tasksCreate.push(req); return { taskId: 'task_recv_1', revision: 1 }; },
        async send(req) { c.tasksSend.push(req); return { taskId: req.taskId, accepted: true, delivery: 'queue' }; },
        async cancel() { return { ok: true }; }
      })
    });
    await waitFor(() => vmh.internals().targetState.tasks_capabilities_ok === true && vmh.internals().companionState().observedAt, 5000, 'receiver main ready');
    const rsnap = await worker.rpc('state/snapshot', {});
    const lcs = rsnap.guild.local_companions;
    const mA = lcs.find((c) => c.id === 'comp_a').member_id;
    const mB = lcs.find((c) => c.id === 'comp_b').member_id;
    const mC = lcs.find((c) => c.id === 'comp_c').member_id;
    // Remote ask.peer wakes only target B via isolated task channel (B2: never bot main chat).
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_ask_receiver', guild_id: 'local-guild', type: 'ask.peer', quest_id: 'q_trace', summary: '远端定向唤醒', to_member_id: mB, actor_member_id: mA, from_remote: true } });
    await waitFor(() => vmh.calls.tasksSend.length === 1, 5000, 'only target B isolated wake');
    await wait(120);
    assert.equal(vmh.calls.tasksCreate.length, 1, 'ask.peer did not broadcast isolated tasks to all companions');
    assert.equal(vmh.calls.tasksCreate[0].title, '伙伴公会协作进展');
    assert.ok(vmh.calls.tasksSend[0].context.includes('"companion_id":"comp_b"'));
    assert.ok(vmh.calls.tasksSend[0].context.includes('"from_remote":true'), 'receiver preserves from_remote:true');
    assert.equal(vmh.targets.length, 0, 'remote event never falls back to bot main chat');
    // Local ask.peer from A to C wakes only C via local targets channel; sender A and B untouched.
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_ask_local_c', guild_id: 'local-guild', type: 'ask.peer', quest_id: 'q_trace', summary: '本机定向唤醒', to_member_id: mC, actor_member_id: mA, from_remote: false } });
    await waitFor(() => vmh.targets.length === 1, 5000, 'only target C local wake');
    await wait(120);
    assert.equal(vmh.targets.length, 1, 'ask.peer broadcast did not wake all local companions');
    assert.equal(vmh.targets[0].target.id, 'comp_c');
    assert.equal(vmh.targets.some((c) => c.target && c.target.id === 'comp_a'), false, 'sender not self-woken');
    assert.equal(vmh.targets.some((c) => c.target && c.target.id === 'comp_b'), false, 'non-target companion not woken');
    assert.ok(vmh.targets[0].context.includes('"from_remote":false'), 'receiver preserves from_remote:false');
    assert.ok(vmh.targets[0].context.includes('"companion_id":"comp_c"'));
    // Self-target event (actor == to_member_id) is filtered out completely.
    const beforeSelf = vmh.targets.length;
    const beforeSelfTasks = vmh.calls.tasksSend.length;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_self_target', guild_id: 'local-guild', type: 'ask.peer', quest_id: 'q_trace', summary: '问自己', to_member_id: mB, actor_member_id: mB, from_remote: false } });
    await wait(200);
    assert.equal(vmh.targets.length, beforeSelf, 'self-target wake filtered out');
    assert.equal(vmh.calls.tasksSend.length, beforeSelfTasks);
    // Non-ask event with explicit to_member_id also targets only that member.
    delete vmh.internals().wakeState.activeIsolatedTasks.comp_b;
    vmh.getHostHandler()({ type: 'event', name: 'node-notification', method: 'wake.event', params: { event_id: 'evt_human_to_member', guild_id: 'local-guild', type: 'human.decision', quest_id: 'q_trace', summary: '人类拍板', to_member_id: mB, actor_member_id: mA, from_remote: false } });
    await waitFor(() => vmh.targets.length === beforeSelf + 1, 5000, 'to_member_id targeted wake');
    assert.equal(vmh.targets[vmh.targets.length - 1].target.id, 'comp_b');
    assert.equal(vmh.targets.slice(beforeSelf).some((c) => c.target && c.target.id !== 'comp_b'), false);
  } finally {
    await worker.close().catch(() => {});
    fs.rmSync(rdir, { recursive: true, force: true });
  }
});
