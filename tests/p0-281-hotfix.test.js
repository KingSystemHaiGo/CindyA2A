'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { tmpDir } = require('./helpers');
const { WorkerCore, writeJsonAtomic } = require('../plugin/node/worker.cjs');
const { createRelay } = require('../plugin/lib/relay-server');

function fakeSwarmFactory() {
  return () => {
    const swarm = new EventEmitter();
    swarm.destroyed = false;
    swarm.join = () => ({
      flushed: async () => {},
      destroy: () => {}
    });
    swarm.leave = () => {};
    swarm.destroy = async () => { swarm.destroyed = true; };
    return swarm;
  };
}

test('hotfix writeJsonAtomic: unique tmp suffix, Windows EPERM/EBUSY retry, cleanup, fallback and no temp leftovers', async () => {
  const dir = tmpDir('p281-atomic-');
  const file = path.join(dir, 'state.json');
  const origRename = fs.renameSync;
  const origWrite = fs.writeFileSync;
  const origDateNow = Date.now;
  try {
    // (a) Same-millisecond writes still use unique tmp suffixes and leave no leftovers.
    const seenTmp = [];
    let fixedNow = 1797619000000;
    Date.now = () => fixedNow;
    fs.renameSync = (src, dst) => { seenTmp.push(src); return origRename(src, dst); };
    writeJsonAtomic(file, { n: 1 });
    writeJsonAtomic(file, { n: 2 });
    assert.equal(seenTmp.length, 2);
    assert.notEqual(seenTmp[0], seenTmp[1], 'tmp name includes random suffix');
    assert.ok(/\.[0-9a-f]{12}\.tmp$/.test(seenTmp[0]), 'tmp has random suffix');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 2);
    assert.deepEqual(fs.readdirSync(dir), ['state.json'], 'no tmp files remain');
    Date.now = origDateNow;

    // (b) EPERM twice then success: retries with backoff and succeeds atomically.
    let renameCalls = 0;
    fs.renameSync = (src, dst) => {
      renameCalls++;
      if (renameCalls <= 2) {
        const e = new Error('EPERM: operation not permitted, rename');
        e.code = 'EPERM';
        throw e;
      }
      return origRename(src, dst);
    };
    const t0 = Date.now();
    const r1 = writeJsonAtomic(file, { n: 3 });
    const elapsed = Date.now() - t0;
    assert.ok(r1.attempts >= 3, 'retry attempts recorded');
    assert.equal(r1.fallback, null);
    assert.ok(elapsed >= 60, 'backoff delay was applied');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 3);
    assert.deepEqual(fs.readdirSync(dir), ['state.json'], 'no tmp after retry success');

    // (c) Persistent rename EPERM falls back to direct target write and cleans tmp.
    fs.renameSync = () => {
      const e = new Error('EBUSY: resource busy or locked, rename');
      e.code = 'EBUSY';
      throw e;
    };
    const r2 = writeJsonAtomic(file, { n: 4 });
    assert.equal(r2.fallback, 'direct');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 4);
    assert.deepEqual(fs.readdirSync(dir), ['state.json'], 'no tmp after fallback');

    // (d) Temp creation failure retries and cleans failed tmp; final throw carries diagnosis.
    let writeCalls = 0;
    fs.renameSync = origRename;
    fs.writeFileSync = (target, data, opts) => {
      if (String(target).endsWith('.tmp')) {
        writeCalls++;
        if (writeCalls === 1) {
          const e = new Error('EPERM: operation not permitted, open tmp');
          e.code = 'EPERM';
          throw e;
        }
      }
      return origWrite(target, data, opts);
    };
    const r3 = writeJsonAtomic(file, { n: 5 });
    assert.equal(r3.fallback, null);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 5);
    assert.deepEqual(fs.readdirSync(dir), ['state.json'], 'failed tmp cleaned before retry');
  } finally {
    fs.renameSync = origRename;
    fs.writeFileSync = origWrite;
    Date.now = origDateNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hotfix relay WAL loader ignores stale-guild events from a reused WAL path', async () => {
  const dir = tmpDir('p281-wal-');
  const wal = path.join(dir, 'relay.wal.jsonl');
  const staleEvent = {
    guild_id: 'g_old', member_id: 'm_old', seq: 1, event_id: 'evt_old', type: 'quest.created', payload: { quest_id: 'q_old' }, ts: 1,
  };
  fs.writeFileSync(wal, JSON.stringify({ t: 'event', event: staleEvent, ts: 1 }) + '\n');
  const relay = createRelay({ guildId: 'g_new', dataDir: dir, host: '127.0.0.1', port: 0 });
  try {
    assert.equal(relay.streamsSnapshot().size, 0, 'old-guild WAL events must not load into new guild relay');
  } finally {
    await relay.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hotfix P2P host invite persists state across repeated P2P guilds without stale-WAL rejection storm', { timeout: 30000 }, async () => {
  const dir = tmpDir('p281-p2p-save-');
  const core = new WorkerCore({ dataDir: dir, createSwarm: fakeSwarmFactory() });
  try {
    await core.handle('identity/bootstrapLocal', {}, {});
    const results = [];
    for (const name of ['p2p落盘一', 'p2p落盘二']) {
      const plan = await core.handle('hosting/plan', { guild_name: name, mode: 'p2p' }, {});
      const hosted = await core.handle('tool/guild_host_invite', { plan_token: plan.plan_token, guild_name: name, mode: 'p2p' }, {});
      assert.equal(hosted.ok, true);
      assert.equal(hosted.p2p, true);
      assert.match(hosted.link, /^cindy-a2a:\/\/p2p\//);
      const gid = hosted.guild_id;
      const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
      assert.equal(state.config.relay.mode, 'p2p-host');
      assert.equal(state.config.guildId, gid);
      assert.equal(state.guilds[gid].name, name);
      // Each guild has its own P2P relay WAL directory (no cross-guild WAL reuse).
      const walPath = path.join(dir, 'p2p-host', gid, 'relay', 'relay.wal.jsonl');
      assert.ok(fs.existsSync(walPath), 'per-guild P2P WAL exists');
      results.push(gid);
      await core.handle('relay/hostStop', {}, {});
    }
    assert.notEqual(results[0], results[1], 'each P2P open creates an isolated guild');
    const rejected = core.diagRing.filter((r) => r.component === 'sync' && r.event === 'event_rejected' && r.error_code === 'E_GUILD_MISMATCH');
    assert.equal(rejected.length, 0, 'no stale-guild rejection storm during P2P host save');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(saved.config.guildId, results[1]);
  } finally {
    try { await core.handle('relay/hostStop', {}, {}); } catch { /* ignore */ }
    try { await core.handle('relay/leave', {}, {}); } catch { /* ignore */ }
    try { await core._disconnectCurrentEngine(); } catch { /* ignore */ }
    try { await core._stopP2PHost(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
