'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { jcsHash, tmpDir, startRelay } = require('./helpers');

const WORKER_PATH = path.resolve(__dirname, '..', 'plugin', 'node', 'worker.cjs');

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitFor(fn, timeoutMs = 5000, label = 'condition') {
  const started = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await wait(15);
  }
}

function gestureFor(payload, nonce = null) {
  return {
    nonce: nonce || (Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2)),
    payload_hash: jcsHash(payload),
    expires_at: Date.now() + 30000,
  };
}

function spawnWorker(dataDir, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  if (dataDir) env.CINDY_A2A_DATA_DIR = dataDir;
  else delete env.CINDY_A2A_DATA_DIR;
  const child = spawn(process.execPath, [WORKER_PATH], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let seq = 0;
  let stderr = '';
  const pending = new Map();
  const notifications = [];
  const listeners = [];
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined) {
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          const err = new Error(msg.error.message);
          err.code = msg.error.data && msg.error.data.code;
          err.data = msg.error.data;
          p.reject(err);
        } else p.resolve(msg.result);
      } else {
        notifications.push(msg);
        listeners.forEach((fn) => { try { fn(msg); } catch { /* ignore */ } });
      }
    }
  });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  function rpc(method, params = {}, extra = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`worker rpc timeout: ${method}; stderr=${stderr.slice(0, 500)}`));
      }, 6000);
      pending.set(id, { resolve, reject, timer });
      const req = { jsonrpc: '2.0', id, method, params, ...extra };
      child.stdin.write(JSON.stringify(req) + '\n');
    });
  }
  return {
    child, rpc, notifications, dataDir,
    get stderr() { return stderr; },
    onNotification(fn) { listeners.push(fn); },
    routineEvents() { return notifications.filter((n) => n.method === 'routine.event').map((n) => n.params.event); },
    routineNotes() { return notifications.filter((n) => n.method === 'routine.event').map((n) => n.params); },
    async close() {
      try { child.kill(); } catch { /* ignore */ }
      await wait(30);
    },
  };
}

async function confirmAnchor(worker, opts = {}) {
  const questId = opts.questId || `q_${Math.random().toString(16).slice(2, 10)}`;
  const anchor = opts.anchor || {
    goal: opts.text || 'test quest', in_scope: opts.text || 'test quest',
    out_of_scope: '与目标无关的改动', done_criteria: '给出可复现的验证结果与证据',
  };
  const payload = { quest_id: questId, anchor, round_budget: opts.roundBudget || 6 };
  if (opts.wallClockMs !== undefined) payload.wall_clock_ms = opts.wallClockMs;
  if (opts.blindTimeoutMs !== undefined) payload.blind_timeout_ms = opts.blindTimeoutMs;
  const conf = await worker.rpc('human/confirmAnchor', { ...payload, gesture: gestureFor(payload) });
  return { questId, anchor, conf, payload };
}

async function blindFlow(workerA, memberA, workerB = null, memberB = null, questId) {
  // Both members commit then reveal. workerA is the quest issuer.
  await workerA.rpc('tool/guild_post', { quest_id: questId, kind: 'blind_commit', text: 'A private review' });
  if (workerB) await workerB.rpc('tool/guild_post', { quest_id: questId, kind: 'blind_commit', text: 'B private review' });
  await workerA.rpc('tool/guild_post', { quest_id: questId, kind: 'blind_reveal' });
  if (workerB) await workerB.rpc('tool/guild_post', { quest_id: questId, kind: 'blind_reveal' });
  await waitFor(async () => (await workerA.rpc('state/snapshot', {})).quests.find((q) => q.quest_id === questId)?.phase === 'critique', 5000, 'A critique');
  if (workerB) await waitFor(async () => (await workerB.rpc('state/snapshot', {})).quests.find((q) => q.quest_id === questId)?.phase === 'critique', 5000, 'B critique');
}

async function setupDualGuild(relayOpts = {}) {
  const guildId = `guild_m3_${Math.random().toString(16).slice(2, 8)}`;
  const server = await startRelay({ guildId, ...relayOpts });
  const dirA = tmpDir('cindy-m3-a-');
  const dirB = tmpDir('cindy-m3-b-');
  const A = spawnWorker(dirA);
  const B = spawnWorker(dirB);
  await A.rpc('identity/bootstrapLocal', {});
  await B.rpc('identity/bootstrapLocal', {});
  const aInfo = await A.rpc('identity/status', {});
  const bInfo = await B.rpc('identity/status', {});
  const aTok = server.relay.issueToken({ memberId: aInfo.member_id });
  const aLink = `http://127.0.0.1:${server.addr.port}/j/${guildId}#${aTok.join_token}`;
  const aParsed = await A.rpc('relay/parseInvite', { link: aLink });
  await A.rpc('relay/join', { link: aLink, confirmedOrigin: aParsed.origin, createGuild: true });
  await A.rpc('guild/admit', { member_id: bInfo.member_id, pubkey: bInfo.pubkey, role: 'member' });
  const bTok = server.relay.issueToken({ memberId: bInfo.member_id });
  const bLink = `http://127.0.0.1:${server.addr.port}/j/${guildId}#${bTok.join_token}`;
  const bParsed = await B.rpc('relay/parseInvite', { link: bLink });
  await B.rpc('relay/join', { link: bLink, confirmedOrigin: bParsed.origin });
  await waitFor(async () => {
    const snapA = await A.rpc('state/snapshot', {});
    const snapB = await B.rpc('state/snapshot', {});
    return snapA.guild.members.length >= 2 && snapB.guild.members.length >= 2;
  }, 5000, 'both workers sync membership');
  return {
    server, A, B, aInfo, bInfo, guildId, dirA, dirB,
    async close() {
      try { await A.close(); } catch { /* ignore */ }
      try { await B.close(); } catch { /* ignore */ }
      try { await server.close(); } catch { /* ignore */ }
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    },
  };
}

module.exports = { spawnWorker, gestureFor, waitFor, wait, confirmAnchor, blindFlow, setupDualGuild, WORKER_PATH };
