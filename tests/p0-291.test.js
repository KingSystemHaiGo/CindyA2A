'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { tmpDir, startRelay } = require('./helpers');
const { WorkerCore } = require('../plugin/node/worker.cjs');
const { wait, waitFor, setupDualGuild } = require('./worker-harness');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');

async function bootCore(prefix) {
  const dir = tmpDir(prefix);
  const core = new WorkerCore({ dataDir: dir });
  await core.handle('identity/bootstrapLocal', {}, {});
  return { core, dir };
}

function createMiniMain(confirmImpl) {
  let hostHandler = null;
  let pending = new Set();
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; }
    postMessage(data) {
      const t = setTimeout(() => { try { if (this.onmessage) this.onmessage({ data }); } catch { /* ignore */ } }, 0);
      if (t.unref) t.unref();
      pending.add(t);
    }
  }
  const rpcResults = {
    'hosting/plan': { ok: true, plan_token: 'hp_test', guild_name: '测试公会', mode: 'tunnel', ttl_ms: 3600000, max_uses: 2, plaintext_lan: false, companions: [{ id: 'comp_a', name: '小栗' }] },
    'join/plan': { ok: true, plan_token: 'jp_test', guild_id: 'g_join', guild_name: '联调公会', host_fingerprint: 'e8981036abcdef12', host_fingerprint_short: 'e8981036', relay_origin: 'wss://relay.example.com:443', relay_host: 'relay.example.com:443', encrypted: true, plaintext_lan: false, spki_fingerprint: null, companion: null, requires_companion_release: false },
    'tool/guild_host_invite': { ok: true, hosted: true }
  };
  const sandbox = {
    console, setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(Number(ms) || 0, 10)); if (t.unref) t.unref(); pending.add(t); return t; },
    clearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer,
    BroadcastChannel: MockBC,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    cindy: {
      onHostMessage(fn) { hostHandler = fn; },
      async confirm(body) {
        if (typeof confirmImpl === 'function') return confirmImpl(body);
        return { ok: true, confirmed: true };
      },
      async send() { return { ok: true, accepted: 1 }; },
      node: { async request(req) { return { ok: true, result: rpcResults[req.method] }; } }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
  return { sandbox, internals: () => sandbox.__cindyA2aInternals, cleanup() { for (const t of pending) clearTimeout(t); pending.clear(); } };
}

test('v2.9.1 M2 guild lifecycle: rename/archive/delete with local-guild protection and cleanup', { timeout: 30000 }, async () => {
  const { core, dir } = await bootCore('p291-guild-');
  try {
    await core.handle('guild/addLocalCompanion', { companion: { id: 'comp_a', name: '小栗', description: '玩法', source: 'cindy', home: { isSelf: true, online: true }, avatar: { fallback: '栗' } } }, {});
    const created = await core.handle('guild/create', { name: '旧名字' }, {});
    const gid = created.guild.id;
    assert.ok(gid && gid !== 'local-guild');
    const renamed = await core.handle('guild/rename', { guild_id: gid, name: '新名字' }, {});
    assert.equal(renamed.guild.name, '新名字');
    assert.equal(renamed.snapshot.guild.name, '新名字');
    const archived = await core.handle('guild/archive', { guild_id: gid, archived: true }, {});
    assert.equal(archived.guild.archived, true);
    assert.equal(archived.guild.readonly, undefined); // summary has readonly on guilds list
    assert.ok(archived.guilds.find((g) => g.id === gid).archived);
    assert.equal(archived.guilds.find((g) => g.id === gid).readonly, true);
    await assert.rejects(() => core.handle('quest/start', { text: '归档不应写入' }, {}), (e) => e.code === 'E_GUILD_ARCHIVED');
    const restored = await core.handle('guild/archive', { guild_id: gid, archived: false }, {});
    assert.equal(restored.guild.archived, false);
    await assert.rejects(() => core.handle('guild/delete', { guild_id: 'local-guild', confirmed: true }, {}), (e) => e.code === 'E_GUILD_PROTECTED');
    await assert.rejects(() => core.handle('guild/delete', { guild_id: gid, confirmed: false }, {}), (e) => e.code === 'E_CONFIRM_REQUIRED');
    // Seed a stale invite/pending wake for the guild and ensure delete cleans them and falls back to local-guild.
    core.invites.inv_stale = { id: 'inv_stale', guild_id: gid, expires_at: Date.now() + 60000 };
    core.pendingWakes[`${gid}:evt:comp_a`] = { id: `${gid}:evt:comp_a`, guild_id: gid, status: 'pending' };
    const del = await core.handle('guild/delete', { guild_id: gid, confirmed: true }, {});
    assert.equal(del.ok, true);
    assert.equal(del.deleted, gid);
    assert.equal(del.active_guild_id, 'local-guild');
    assert.equal(del.guilds.some((g) => g.id === gid), false);
    assert.equal(core.invites.inv_stale, undefined);
    assert.equal(core.pendingWakes[`${gid}:evt:comp_a`], undefined);
    const roster = await core.handle('tool/guild_roster', {}, {});
    assert.equal(JSON.stringify(roster).includes(gid), false, 'deleted guild id must not linger in roster/onboarding');
  } finally {
    core.stopBackgroundTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.9.1 M2 invite max_uses (1..5), relay quota enforcement and host delete broadcast stops guest reconnect', { timeout: 60000 }, async () => {
  const dual = await setupDualGuild();
  const extras = [];
  try {
    const { server, A, B, guildId } = dual;
    // max_uses=2 on the relay token: two fresh joiners accepted, third rejected as used.
    const tok = server.relay.issueToken({ maxUses: 2 });
    assert.equal(tok.max_uses, 2);
    const link = `http://127.0.0.1:${server.addr.port}/j/${guildId}#${tok.join_token}&g=${encodeURIComponent('配额测试')}&fp=${guildId}&mu=2`;
    const joined = [];
    for (let i = 0; i < 2; i++) {
      const c = await bootCore(`p291-quota-${i}-`);
      extras.push(c);
      const parsed = await c.core.handle('relay/parseInvite', { link }, {});
      assert.equal(parsed.max_uses, 2);
      await c.core.handle('relay/join', { link, confirmedOrigin: parsed.origin, createGuild: i === 0 }, {});
      joined.push(c);
    }
    const third = await bootCore('p291-quota-2-');
    extras.push(third);
    await assert.rejects(() => third.core.handle('relay/join', { link, confirmedOrigin: server.origin }, {}), (e) => /E_TOKEN_USED|E_RELAY|E_JOIN/.test(String(e.code || e.message || '')));
    // Worker mintInvite propagates max_uses into link & result and rejects out-of-range quota.
    const minted = await A.rpc('relay/mintInvite', { origin: server.origin, adminToken: server.relay.opts.adminToken, ttl_ms: 60000, guild_id: guildId, guild_name: '配额邀请', max_uses: 2 });
    assert.equal(minted.max_uses, 2);
    assert.equal(minted.remaining_uses, 2);
    assert.equal(/[#&]mu=2(&|$)/.test(minted.link), true);
    assert.equal((await A.rpc('relay/parseInvite', { link: minted.link })).max_uses, 2);
    await assert.rejects(() => A.rpc('relay/mintInvite', { origin: server.origin, adminToken: server.relay.opts.adminToken, ttl_ms: 60000, guild_id: guildId, guild_name: '配额邀请', max_uses: 6 }), (e) => e.code === 'E_INVALID_ARGS');
    // Delete on host broadcasts guild.deleted; guest archives/read-only and clears relay reconnect config.
    const del = await A.rpc('guild/delete', { guild_id: guildId, confirmed: true });
    assert.equal(del.ok, true);
    await waitFor(async () => {
      const snapB = await B.rpc('state/snapshot', {});
      const metaB = (snapB.guilds || []).find((g) => g.id === guildId);
      return !!(snapB.guild && snapB.guild.archived) || !!(metaB && metaB.archived);
    }, 8000, 'guest receives guild.deleted and marks guild archived');
    const snapB = await B.rpc('state/snapshot', {});
    assert.equal(snapB.guild.archived, true);
    const diagB = await B.rpc('diag/export', {});
    assert.equal(diagB.diagnostics.connection.relay_origin || null, null, 'guest stops reconnecting after host delete');
  } finally {
    for (const e of extras) {
      try { await e.core.handle('relay/leave', {}, {}); } catch { /* ignore */ }
      try { e.core.stopBackgroundTimers(); } catch { /* ignore */ }
      try { fs.rmSync(e.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    await dual.close();
  }
});

test('v2.9.1 M2 confirm failures distinguish timeout/no-response from declined', { timeout: 30000 }, async () => {
  const timeout = createMiniMain(async () => ({ ok: false, errorCode: 'TIMEOUT' }));
  try {
    const r = await timeout.internals().runManagedHost({ guild_name: '测试公会', mode: 'auto' });
    assert.equal(r.ok, false);
    assert.equal(r.errorCode, 'E_CONFIRM_TIMEOUT');
    assert.equal(r.timed_out, true);
    assert.equal(/超时|无响应/.test(r.message), true);
    assert.equal(timeout.internals().confirmFailureCode('ETIMEDOUT'), 'E_CONFIRM_TIMEOUT');
  } finally { timeout.cleanup(); }
  const abort = createMiniMain(async () => { const e = new Error('timed out'); e.name = 'AbortError'; throw e; });
  try {
    const r = await abort.internals().runManagedJoin({ link: 'https://relay.example.com/j/g#tok' });
    assert.equal(r.errorCode, 'E_CONFIRM_TIMEOUT');
  } finally { abort.cleanup(); }
  const declined = createMiniMain(async () => ({ ok: true, confirmed: false }));
  try {
    const r = await declined.internals().runManagedHost({ guild_name: '测试公会', mode: 'auto' });
    assert.equal(r.errorCode, 'E_CONFIRM_DECLINED');
    assert.equal(r.declined, true);
    const del = await declined.internals().runManagedGuildDelete({ guild_id: 'local-guild' }).catch((e) => e);
    assert.equal(del.code, 'E_GUILD_PROTECTED');
  } finally { declined.cleanup(); }
});

test('v2.9.1 M2 static UI slimming + human-first view + invite quota + retry wiring', () => {
  const mainHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'main.html'), 'utf8');
  const mainUi = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'main-ui.js'), 'utf8');
  const panelUi = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel-ui.js'), 'utf8');
  const settingsView = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'settings-view.js'), 'utf8');
  const settingsUi = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'settings-ui.js'), 'utf8');
  const mainJs = fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8');
  // Dead/duplicate entries removed.
  for (const dead of [
    'open-passport-topbar-btn', 'welcome-create-btn', 'welcome-join-btn', 'empty-start-btn',
    'add-partners-btn', 'open-partners-btn', 'guild-go-join-btn', 'partner-relay-leave-btn',
    'settings-relay-leave-btn', 'passport-relay-leave-btn', 'gate-wake-probe-btn',
    'connection-detail-probe', 'partner-invite-link', 'settings-invite-link'
  ]) assert.equal(mainHtml.includes(`id="${dead}"`), false, `dead/duplicate entry still present: ${dead}`);
  assert.ok(mainHtml.includes('id="wake-probe-btn"') && mainHtml.includes('id="relay-leave-btn"'));
  assert.ok(mainHtml.includes('id="guild-rename-btn"') && mainHtml.includes('id="guild-archive-btn"') && mainHtml.includes('id="guild-delete-btn"'));
  assert.equal((mainHtml.match(/id="passport-invite-parse-btn"/g) || []).length, 1, 'single invite flow');
  assert.equal((mainHtml.match(/id="host-max-uses"/g) || []).length, 1, 'invite quota selector present');
  assert.ok(settingsUi.includes("addEventListener('guild-open-passport'"));
  assert.ok(settingsView.includes("data-invite-bound"), 'bindInvite re-entry guard');
  assert.equal((mainUi.match(/GuildSettingsView\.bindInvite\(/g) || []).length, 1, 'bindInvite only bound once');
  // Human-first deliverable canvas & protocol noise folding.
  assert.ok(mainHtml.includes('id="human-outcome-summary"'));
  assert.ok(mainUi.includes('humanStageLabel') && mainUi.includes('反例检验') && mainUi.includes('待你拍板') && mainUi.includes('已收敛'));
  assert.ok(mainUi.includes('artifact-code') && mainUi.includes('diff-add') && mainUi.includes('diff-del'));
  assert.ok(mainUi.includes('iframe') && mainUi.includes("'sandbox'") || mainUi.includes('sandbox'));
  assert.ok(mainUi.includes('artifact-package-meta') && mainUi.includes('artifact-copy-checksum-btn'));
  assert.ok(mainUi.includes('decision-option-card'));
  assert.ok(mainUi.includes('appendActivityTech') && mainUi.includes('技术详情'));
  assert.ok(panelUi.includes('panel-outcome-summary') && panelUi.includes('humanStage'));
  // Pending wake retry/ignore wired to M1 RPC and dispatch.
  assert.ok(mainUi.includes("'wake/retryPending'") && mainUi.includes("'wake/dismissPending'"));
  assert.ok(mainUi.includes('重试') && mainUi.includes('忽略'));
  assert.ok(mainJs.includes('rpRes.dispatched'));
  // Guild lifecycle UI actions.
  assert.ok(mainJs.includes("case 'guild/rename'") && mainJs.includes("case 'guild/archive'") && mainJs.includes("case 'guild/delete'"));
  assert.ok(mainJs.includes('runManagedGuildDelete') && mainJs.includes('E_CONFIRM_TIMEOUT'));
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
  assert.equal(manifest.version, '2.9.1');
});
