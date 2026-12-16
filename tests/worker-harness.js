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
  child.stdin.on('error', () => { /* worker may be closing; RPC rejects via timeout/close */ });
  let closed = false;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', () => {
      closed = true;
      for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(Object.assign(new Error('worker exited'), { code: 'E_WORKER_EXIT' })); }
      pending.clear();
      resolve();
    });
  });
  function rpc(method, params = {}, extra = {}) {
    return new Promise((resolve, reject) => {
      if (closed) { reject(Object.assign(new Error('worker is closed'), { code: 'E_WORKER_CLOSED' })); return; }
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`worker rpc timeout: ${method}; stderr=${stderr.slice(0, 500)}`));
      }, 6000);
      pending.set(id, { resolve, reject, timer });
      const req = { jsonrpc: '2.0', id, method, params, ...extra };
      try { child.stdin.write(JSON.stringify(req) + '\n'); } catch (e) { pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  return {
    child, rpc, notifications, dataDir,
    get stderr() { return stderr; },
    onNotification(fn) { listeners.push(fn); },
    routineEvents() { return notifications.filter((n) => n.method === 'routine.event').map((n) => n.params.event); },
    routineNotes() { return notifications.filter((n) => n.method === 'routine.event').map((n) => n.params); },
    async close() {
      closed = true;
      for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(Object.assign(new Error('worker closed'), { code: 'E_WORKER_CLOSED' })); }
      pending.clear();
      listeners.length = 0;
      try { child.stdin.destroy(); } catch { /* ignore */ }
      try { child.stdout.destroy(); } catch { /* ignore */ }
      try { child.stderr.destroy(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      await Promise.race([exitPromise, wait(1200)]);
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await Promise.race([exitPromise, wait(400)]);
      try { child.unref(); } catch { /* ignore */ }
    },
  };
}

async function confirmAnchor(worker, opts = {}) {
  const questId = opts.questId || `q_${Math.random().toString(16).slice(2, 10)}`;
  const text = opts.text || 'test quest';
  const payload = { quest_id: questId, text, round_budget: opts.roundBudget || 6 };
  if (opts.wallClockMs !== undefined) payload.wall_clock_ms = opts.wallClockMs;
  if (opts.squadId !== undefined) payload.squad_id = opts.squadId;
  if (opts.defaultAssumption !== undefined) payload.default_assumption = opts.defaultAssumption;
  if (opts.alternatives !== undefined) payload.alternatives = opts.alternatives;
  const conf = await worker.rpc('quest/start', payload);
  return { questId, anchor: { goal: text }, conf, payload };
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
    return Object.keys(snapA.profiles).length >= 2 && Object.keys(snapB.profiles).length >= 2;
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

module.exports = { spawnWorker, gestureFor, waitFor, wait, confirmAnchor, setupDualGuild, WORKER_PATH };
