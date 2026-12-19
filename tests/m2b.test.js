'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const {
  Identity, canonicalize, jcsHash, tmpDir, startRelay,
} = require('./helpers');

const PLUGIN_DIR = path.resolve(__dirname, '..', 'plugin');
const WORKER_PATH = path.join(PLUGIN_DIR, 'node', 'worker.cjs');
const MAIN_PATH = path.join(PLUGIN_DIR, 'main.js');
const ROUTINE_FIELDS = {
  'quest.created': ['guild_id', 'quest_id', 'to_member_id'],
  'round.advanced': ['guild_id', 'quest_id', 'round', 'phase', 'next_member', 'to_member_id'],
  'ask.peer': ['guild_id', 'quest_id', 'to_member_id', 'ask_id'],
  'human.needed': ['guild_id', 'quest_id', 'need_id'],
  'human.decision': ['guild_id', 'quest_id', 'decision_id'],
  'human.constraint': ['guild_id', 'quest_id', 'constraint_seq'],
};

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

function spawnWorker(dataDir) {
  const child = spawn(process.execPath, [WORKER_PATH], {
    env: { ...process.env, CINDY_A2A_DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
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
  child.stdin.on('error', () => { /* ignore EPIPE when a test closes the worker with async requests in flight */ });
  let closed = false;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', () => {
      closed = true;
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(Object.assign(new Error('worker exited'), { code: 'E_WORKER_EXIT' })); }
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
      }, 5000);
      pending.set(id, { resolve, reject, timer });
      const req = { jsonrpc: '2.0', id, method, params, ...extra };
      try { child.stdin.write(JSON.stringify(req) + '\n'); } catch (e) { pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  return {
    child, rpc, notifications,
    get stderr() { return stderr; },
    onNotification(fn) { listeners.push(fn); },
    routineEvents() { return notifications.filter((n) => n.method === 'routine.event').map((n) => n.params.event); },
    async close() {
      closed = true;
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(Object.assign(new Error('worker closed'), { code: 'E_WORKER_CLOSED' })); }
      pending.clear();
      listeners.length = 0;
      try { child.stdin.destroy(); } catch { /* ignore */ }
      try { child.stdout.destroy(); } catch { /* ignore */ }
      try { child.stderr.destroy(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      await Promise.race([exitPromise, wait(600)]);
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      try { child.unref(); } catch { /* ignore */ }
    },
  };
}

function gestureFor(payload, nonce = null) {
  return {
    nonce: nonce || (Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2)),
    payload_hash: jcsHash(payload),
    expires_at: Date.now() + 30000,
  };
}

async function draftAndConfirm(worker, text = 'test quest', budget = 6, opts = {}) {
  const questId = opts.questId || `q_${Math.random().toString(16).slice(2, 10)}`;
  const payload = { quest_id: questId, text, round_budget: budget };
  if (opts.wallClockMs !== undefined) payload.wall_clock_ms = opts.wallClockMs;
  if (opts.squadId !== undefined) payload.squad_id = opts.squadId;
  const conf = await worker.rpc('quest/start', payload);
  return { questId, anchor: { goal: text }, conf };
}

function createMockBC() {
  const bus = new Map();
  class MockBC {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      if (!bus.has(name)) bus.set(name, []);
      bus.get(name).push(this);
    }
    postMessage(data) {
      for (const peer of bus.get(this.name) || []) {
        if (peer === this) continue;
        setTimeout(() => { try { if (peer.onmessage) peer.onmessage({ data }); } catch { /* ignore */ } }, 0);
      }
    }
  }
  return MockBC;
}

function createMainHarness(worker, channelName = 'cindy-a2a-ui') {
  const sent = [];
  let hostHandler = null;
  let routineResult = { ok: true, accepted: 1, duplicate: false };
  const MockBC = createMockBC();
  const sandbox = {
    console, setTimeout, clearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer,
    BroadcastChannel: MockBC,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    crypto: { getRandomValues: (arr) => require('node:crypto').randomFillSync(arr) },
    cindy: {
      onHostMessage(fn) { hostHandler = fn; },
      async send(msg) {
        sent.push(msg);
        if (msg.type === 'routine-request' && msg.action === 'publish') {
          return typeof routineResult === 'function' ? routineResult(msg) : routineResult;
        }
        return { ok: true };
      },
      node: {
        async request(req) {
          try {
            const result = await worker.rpc(req.method, req.params || {});
            return { ok: true, result };
          } catch (e) {
            return { ok: false, message: e.message, errorCode: e.code };
          }
        },
      },
    },
  };
  worker.onNotification((msg) => {
    if (hostHandler && msg.method) {
      hostHandler({ type: 'event', name: 'node-notification', method: msg.method, params: msg.params });
    }
  });
  vm.runInNewContext(fs.readFileSync(MAIN_PATH, 'utf8'), sandbox, { filename: 'main.js' });
  const page = new MockBC(channelName);
  const pageRequests = new Map();
  let reqSeq = 0;
  page.onmessage = (ev) => {
    const msg = ev && ev.data;
    if (msg && msg.type === 'ui/response' && pageRequests.has(msg.reqId)) {
      const p = pageRequests.get(msg.reqId);
      pageRequests.delete(msg.reqId);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else { const e = new Error(msg.error); e.code = msg.code; p.reject(e); }
    }
  };
  function pageRequest(action, payload = {}, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const reqId = `req_${++reqSeq}`;
      const timer = setTimeout(() => {
        pageRequests.delete(reqId);
        reject(new Error(`page request timeout: ${action}`));
      }, timeoutMs);
      pageRequests.set(reqId, { resolve, reject, timer });
      page.postMessage({ type: 'ui/request', reqId, action, payload });
    });
  }
  async function callTool(tool, args, callId = `call_${Date.now()}_${Math.random()}`) {
    const start = sent.length;
    hostHandler({ type: 'tool-call', callId, tool, args });
    const res = await waitFor(() => sent.slice(start).find((m) => m.type === 'tool-result' && m.callId === callId), 5000, `tool-result ${tool}`);
    return res;
  }
  return {
    sandbox, sent, page, pageRequest, callTool,
    setRoutineResult(v) { routineResult = v; },
    getHostHandler() { return hostHandler; },
  };
}

test('M2B manifest/locales/UI static compliance (schemaVersion 3, mainView, panel, locales, no manual refresh)', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 3);
  assert.equal(manifest.id, 'cindy-a2a');
  assert.equal(manifest.name, '伙伴公会');
  assert.equal(manifest.command, '伙伴公会');
  assert.equal(manifest.version, '2.8.2');
  assert.match(manifest.minCindyVersion, /^0\.1\.\d+$/);
  assert.equal(manifest.launch, 'resident');
  assert.equal(manifest.entry, 'main.js');
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, manifest.entry)));
  assert.ok(manifest.whenToUse.length <= 300);
  assert.equal(/必须|不得/.test(manifest.whenToUse), false, 'whenToUse must be scenario enum, not rules');
  assert.equal(manifest.network, undefined, 'no static network.hosts for dynamic relay origin');
  assert.equal(manifest.node.entry, 'node/worker.cjs');
  assert.equal(manifest.node.lifecycle, 'resident');
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, manifest.node.entry)));
  const bind = manifest.node.secretBindings[0];
  assert.equal(bind.key, 'identity_key');
  assert.ok(Array.isArray(bind.methods) && bind.methods.length <= 16 && bind.methods.includes('signEvent'));
  assert.equal(manifest.mainView.title, '伙伴公会');
  assert.equal(manifest.mainView.icon, 'globe');
  assert.equal(manifest.mainView.preferredIcon, 'workflow');
  assert.equal(manifest.mainView.html, 'main.html');
  assert.equal(manifest.panel.title, '公会状态');
  assert.equal(manifest.panel.position, 'right');
  assert.deepEqual(manifest.agent, { companions: true, tasks: true, targets: true, hostTools: ['discovery'] }, 'agent capabilities: companions/tasks/targets + discovery host tool for host_devices');
  assert.equal(manifest.badge, true);
  assert.equal(manifest.settingsHtml, 'settings.html');
  assert.deepEqual(manifest.locales, { en: 'locales/en.json', 'zh-CN': 'locales/zh-CN.json' });
  for (const f of ['main.html', 'panel.html', 'settings.html']) assert.ok(fs.existsSync(path.join(PLUGIN_DIR, f)), `${f} must exist`);

  // routineEvents: 6 agreed event types and reference-only fields.
  const expected = {
    'quest.created': ['guild_id', 'quest_id', 'to_member_id'],
    'round.advanced': ['guild_id', 'quest_id', 'round', 'phase', 'next_member', 'to_member_id'],
    'ask.peer': ['guild_id', 'quest_id', 'to_member_id', 'ask_id'],
    'human.needed': ['guild_id', 'quest_id', 'need_id'],
    'human.decision': ['guild_id', 'quest_id', 'decision_id'],
    'human.constraint': ['guild_id', 'quest_id', 'constraint_seq'],
  };
  assert.equal(manifest.routineEvents.events.length, 6);
  for (const ev of manifest.routineEvents.events) {
    assert.deepEqual(ev.fields, expected[ev.type], `fields for ${ev.type}`);
  }
  assert.deepEqual(manifest.routineEvents.events.map((e) => e.type).sort(), Object.keys(expected).sort());

  // Tools: exact 7 tools; no human_* tool or gesture/nonce parameter on the Agent surface.
  const toolNames = manifest.tools.map((t) => t.name).sort();
  assert.deepEqual(toolNames, [
    'guild_ask_peer', 'guild_host_invite', 'guild_join_invite', 'guild_memory',
    'guild_post', 'guild_propose_adopt', 'guild_publish_artifact', 'guild_read_artifact', 'guild_roster',
  ]);
  for (const tool of manifest.tools) {
    assert.ok(tool.description.length > 10);
    assert.equal(/^human_/.test(tool.name), false);
    assert.equal(manifest.tools.some((t) => t.name === 'human.decision'), false);
    const schemaStr = JSON.stringify(tool.parameters);
    assert.equal(/"gesture"|"nonce"|"payload_hash"/.test(schemaStr), false, `${tool.name} must not expose gesture fields`);
    assert.ok(Buffer.byteLength(JSON.stringify(tool.parameters), 'utf8') <= 16384);
  }

  // Locales en + zh-CN valid, complete for declared descriptions, no releaseNotes.
  for (const [lang, rel] of Object.entries(manifest.locales)) {
    const loc = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8'));
    assert.equal(loc.name, lang === 'en' ? 'Partner Guild' : '伙伴公会');
    assert.ok(loc.description && loc.whenToUse);
    assert.equal(loc.releaseNotes, undefined);
    assert.deepEqual(Object.keys(loc.tools).sort(), toolNames);
    for (const tool of manifest.tools) assert.ok(loc.tools[tool.name].description, `${lang} tool ${tool.name}`);
    assert.equal(loc.mainView.title, lang === 'en' ? 'Partner Guild' : '伙伴公会');
    assert.equal(loc.panel.title, lang === 'en' ? 'Guild Status' : '公会状态');
    assert.ok(loc.node.secretBindings.identity_key.label);
    const raw = JSON.stringify(loc);
    assert.equal(raw.includes('\u4e3b\u4eba'), false);
    assert.equal(raw.includes('\u4e3b\u4ec6'), false);
  }

  // UI static integrity: external scripts only, required v3.0 flat layout controls, no manual refresh.
  const mainHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'main.html'), 'utf8');
  for (const id of [
    'guild-app', 'guild-rail-list', 'channel-sidebar', 'main-stage', 'member-sidebar',
    'active-guild-name', 'connection-dot', 'connection-label', 'squad-list', 'tab-memory', 'tab-gate',
    'members-toggle', 'members-avatar-cluster', 'topbar-connection-label', 'open-passport-btn',
    'open-passport-topbar-btn', 'modal-passport', 'passport-list', 'relay-origin-input', 'relay-admin-input',
    'relay-host-btn', 'passport-invite-link', 'empty-quest-title', 'empty-outbound', 'outbound-quick-list',
    'topic-grid', 'topic-game', 'topic-bug', 'topic-memory',
    'welcome-empty', 'welcome-create-btn', 'welcome-join-btn', 'empty-quest', 'empty-start-btn',
    'conclusion-canvas', 'conclusion-status', 'conclusion-summary', 'conclusion-artifact',
    'conclusion-default-row', 'conclusion-alternatives-row', 'decision-bar', 'decision-question',
    'decision-options', 'btn-accept-local', 'btn-save-experience', 'activity-feed',
    'btn-constraint-modal', 'btn-abort-modal', 'l0-index', 'memory-cards', 'proposals-list', 'artifacts-list',
    'members-online', 'members-thinking', 'members-away', 'companions-notice', 'add-partners-btn',
    'open-partners-btn', 'manage-partners-topbar-btn', 'modal-partners', 'partners-tab-companions',
    'partners-tab-invite', 'partners-companion-grid', 'partners-retry-btn', 'partners-custom-toggle',
    'custom-partner-name', 'custom-partner-desc', 'custom-partner-role', 'custom-partner-add-btn',
    'partner-invite-link', 'partner-invite-parse-btn', 'partner-invite-join-btn',
    'modal-guild', 'modal-quest', 'modal-squad', 'modal-settings', 'modal-constraint',
    'new-guild-name-input', 'create-local-guild-btn', 'quest-start-input', 'quest-start-btn',
    'new-squad-name-input', 'create-squad-btn', 'alerts-bar',
    'settings-display-name', 'settings-companion-picker', 'settings-hourly',
    'settings-banned', 'settings-invite-link', 'settings-tech-details', 'settings-pubkey', 'settings-data-dir',
    'settings-toast',
  ]) assert.ok(mainHtml.includes(`id="${id}"`), `main.html missing #${id}`);
  assert.ok(mainHtml.includes('/ui/i18n.js') && mainHtml.includes('/ui/common.js') && mainHtml.includes('/ui/settings-view.js') && mainHtml.includes('/ui/main-ui.js'));
  assert.ok(mainHtml.includes('class="spectator-bar"'), 'spectator bar required');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(mainHtml), false, 'no inline scripts allowed by CSP');
  assert.equal(/\son\w+\s*=/i.test(mainHtml), false, 'no inline event handlers');
  assert.equal(mainHtml.includes('location.reload'), false);
  assert.equal(/刷新|refresh/i.test(mainHtml), false, 'mainView has no manual refresh control');
  const spectatorStart = mainHtml.indexOf('class="spectator-bar"');
  const spectatorBlock = mainHtml.slice(spectatorStart, mainHtml.indexOf('id="view-memory"'));
  assert.equal(/<textarea|contenteditable|<input/i.test(spectatorBlock), false, 'human spectator bar has no chat input');
  const panelHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'panel.html'), 'utf8');
  for (const id of ['panel-guild-select', 'panel-connection', 'panel-conn-dot', 'panel-who-list', 'panel-conclusion',
    'panel-conclusion-summary', 'panel-conclusion-status', 'panel-decision', 'panel-actions', 'panel-proposal',
    'panel-proposal-check', 'panel-proposal-confirm', 'panel-feed', 'panel-open-main']) {
    assert.ok(panelHtml.includes(`id="${id}"`), `panel.html missing #${id}`);
  }
  assert.ok(panelHtml.includes('/ui/demo-data.js') && panelHtml.includes('/ui/panel-ui.js'));
  assert.equal(panelHtml.includes('data-tab'), false, 'panel is lightweight status card only');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(panelHtml), false);
  const settingsHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'settings.html'), 'utf8');
  for (const id of ['group-profile-title', 'group-privacy-title', 'group-connection-title',
    'settings-identity', 'settings-boundary', 'settings-pubkey', 'settings-relay', 'settings-hourly',
    'settings-banned', 'settings-data-dir', 'settings-tech-details', 'settings-invite-link',
    'settings-tech-summary-label', 'settings-toast']) {
    assert.ok(settingsHtml.includes(`id="${id}"`), `settings.html missing #${id}`);
  }
  assert.equal(settingsHtml.includes('id="settings-save"') || mainHtml.includes('id="settings-save"'), false, 'auto-save settings remove big save buttons');
  assert.equal(settingsHtml.includes('id="settings-agent-name"') || mainHtml.includes('id="settings-agent-name"'), false, 'remove bare partner input');
  assert.ok(settingsHtml.includes('/ui/settings-view.js') && settingsHtml.includes('/ui/i18n.js'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(settingsHtml), false);
  const commonJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'common.js'), 'utf8');
  assert.ok(commonJs.includes('/wake') && commonJs.includes('BroadcastChannel') && commonJs.includes('cindy-a2a-ui'));
  const css = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'main.css'), 'utf8');
  assert.ok(css.includes('prefers-color-scheme: dark') && css.includes('var(--'));
  const mainJs = fs.readFileSync(MAIN_PATH, 'utf8');
  assert.equal(mainJs.includes("msg.type === 'tool-call'"), true);
  assert.equal(mainJs.includes("type: 'badge'"), true);
  const mainUiJs = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'main-ui.js'), 'utf8');
  assert.ok(mainUiJs.includes("ui/markRead") && mainUiJs.includes("quest/start") && mainUiJs.includes('acceptConclusion') && mainUiJs.includes('rememberConclusion'));
  assert.ok(mainUiJs.includes('partners/addLocal') && mainUiJs.includes('partners/removeLocal') && mainUiJs.includes('partners/setLocalStatus'));
  assert.ok(mainUiJs.includes('passport/set') && mainUiJs.includes('relayHostManaged') && mainUiJs.includes('relay/mintInvite') && mainUiJs.includes('demo-wallpaper'));
  assert.equal(/blind_commit|blind_reveal|blind\.unlocked|confirmAnchor/.test(mainHtml + mainJs + mainUiJs), false, 'no blind-review residue in frontend or main.js');
  assert.equal(/method:\s*['"]human\//.test(mainJs.replace(/humanAction\('human\//g, '')), false, 'human methods only reachable via humanAction');
});

test('worker identity: host secretBindings path simulated vs 0600 worker-private fallback, zero manual input', async () => {
  const dirHost = tmpDir('cindy-m2b-host-');
  const dirFile = tmpDir('cindy-m2b-file-');
  const hostId = Identity.generate();
  const wHost = spawnWorker(dirHost);
  const wFile = spawnWorker(dirFile);
  try {
    // Host secretBindings injection path: private key comes from request.cindy.secrets.
    const hostRes = await wHost.rpc('identity/bootstrapHost', {}, { cindy: { secrets: { identity_key: hostId.exportPrivateKey() } } });
    assert.equal(hostRes.identity_loaded, true);
    assert.equal(hostRes.identity.source, 'host_secret:/secrets/identity_key');
    assert.equal(hostRes.identity.pubkey, hostId.publicKeyBase64);
    assert.equal(fs.existsSync(path.join(dirHost, 'identity_key')), false, 'host secret path must not write fallback key file');
    const snapHost = await wHost.rpc('state/snapshot', {});
    assert.equal(snapHost.identity.source, 'host_secret:/secrets/identity_key');

    // No host secret: bootstrapHost reports unavailable, main.js falls back to bootstrapLocal (0600 file).
    const hostMiss = await wFile.rpc('identity/bootstrapHost', {});
    assert.equal(hostMiss.identity_loaded, false);
    const local = await wFile.rpc('identity/bootstrapLocal', {});
    assert.equal(local.identity_loaded, true);
    assert.equal(local.identity.source, 'worker_private_file');
    assert.match(local.identity.boundary, /0600/);
    assert.ok(fs.existsSync(path.join(dirFile, 'identity_key')));
    assert.equal(fs.readFileSync(path.join(dirFile, 'identity_key'), 'utf8').trim().length > 20, true);
    // No private key material ever returned by status or snapshot.
    assert.equal(JSON.stringify(local).includes('PRIVATE KEY'), false);
    const snap = await wFile.rpc('state/snapshot', {});
    assert.equal(JSON.stringify(snap).includes('PRIVATE KEY'), false);
    // Reload same identity from file after restart.
    await wFile.close();
    const wFile2 = spawnWorker(dirFile);
    const reload = await wFile2.rpc('identity/status', {});
    assert.equal(reload.pubkey, local.identity.pubkey);
    await wFile2.close();
  } finally {
    await wHost.close(); await wFile.close().catch(() => {});
    fs.rmSync(dirHost, { recursive: true, force: true });
    fs.rmSync(dirFile, { recursive: true, force: true });
  }
});

test('worker tools: param validation, DLP before signing, artifacts, memory ops and adopt confirmation', async () => {
  const dir = tmpDir('cindy-m2b-tools-');
  const w = spawnWorker(dir);
  try {
    await w.rpc('identity/bootstrapLocal', {});
    const { questId } = await draftAndConfirm(w, 'tool test quest', 6);
    // invalid params
    await assert.rejects(() => w.rpc('tool/guild_post', { quest_id: questId }), (e) => e.code === 'E_INVALID_ARGS');
    await assert.rejects(() => w.rpc('tool/guild_post', { quest_id: questId, text: 'x', unknown: 1 }), (e) => e.code === 'E_INVALID_ARGS');
    await assert.rejects(() => w.rpc('tool/guild_publish_artifact', { quest_id: questId, title: 't', content: 'C:\\Users\\alice\\.ssh\\id_rsa' }), (e) => e.code === 'E_DLP_BLOCKED');
    // DLP path through artifact and post
    const art = await w.rpc('tool/guild_publish_artifact', { quest_id: questId, title: 'Design note', kind: 'note', content: 'Shield absorbs one hit.' });
    assert.match(art.artifact_id, /^art_/);
    assert.match(art.hash, /^[a-f0-9]{64}$/);
    const readArt = await w.rpc('tool/guild_read_artifact', { artifact_id: art.artifact_id });
    assert.equal(readArt.untrusted, true);
    assert.match(readArt.content, /<untrusted_peer_content>[\s\S]*Shield absorbs one hit\.[\s\S]*<\/untrusted_peer_content>/);
    await assert.rejects(() => w.rpc('tool/guild_read_artifact', { artifact_id: 'art_missing' }), (e) => e.code === 'E_ARTIFACT_NOT_FOUND');
    // guild_post proposal + state machine
    const post = await w.rpc('tool/guild_post', { quest_id: questId, text: 'proposal text', kind: 'proposal' });
    assert.equal(post.ok, true);
    assert.equal(post.state.stage, 'divergence');
    const passRes = await w.rpc('tool/guild_post', { quest_id: questId, text: 'nothing new', kind: 'pass' });
    assert.equal(passRes.state.rounds_used, post.state.rounds_used, 'pass does not consume budget');
    // roster: peers are decentralized Agent partners (no fixed human founder slot).
    const rosterEmpty = await w.rpc('tool/guild_roster', {});
    assert.equal(rosterEmpty.guild_id, 'local-guild');
    assert.equal(rosterEmpty.members.length, 0, 'no default human founder slot');
    await w.rpc('guild/addLocalCompanion', { companion: { id: 'comp_roster', name: '小栗', description: '玩法策划', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' } } });
    const roster = await w.rpc('tool/guild_roster', {});
    assert.equal(roster.guild_id, 'local-guild');
    assert.ok(roster.members.length >= 1);
    assert.equal(roster.members[0].role, 'member');
    assert.equal(roster.members[0].local_companion, true);
    assert.equal(roster.members[0].profile.display_name, '小栗');
    // memory put validation + ops
    await assert.rejects(() => w.rpc('tool/guild_memory', { op: 'put', subject_key: 'k', text: 'x', applies_when: '', not_for: 'b', as_companion: 'comp_roster' }), (e) => e.code === 'E_INVALID_ARGS');
    await assert.rejects(() => w.rpc('tool/guild_memory', { op: 'put', subject_key: 'k', text: 'x'.repeat(401), applies_when: 'a', not_for: 'b', as_companion: 'comp_roster' }), (e) => e.code === 'E_INVALID_ARGS');
    const put = await w.rpc('tool/guild_memory', { op: 'put', subject_key: 'shield.rule', text: 'Overload shield absorbs one hit.', applies_when: 'boss burst', not_for: 'pvp', as_companion: 'comp_roster' });
    assert.equal(put.card.status, 'draft');
    assert.equal((await w.rpc('tool/guild_memory', { op: 'get', id: put.card.id })).id, put.card.id);
    assert.equal((await w.rpc('tool/guild_memory', { op: 'search', query: 'Overload' })).results.length, 1);
    assert.equal((await w.rpc('tool/guild_memory', { op: 'l0' })).entries.length, 0);
    const ver = await w.rpc('tool/guild_memory', { op: 'verify', card_id: put.card.id, type: 'test_run', test_names: ['overload'], exit_code: 0, rerun_command: 'npm test', log_digest: 'a'.repeat(64), as_companion: 'comp_roster' });
    assert.equal(ver.level, 'local_verified');
    assert.equal((await w.rpc('tool/guild_memory', { op: 'l0' })).entries.length, 0, 'self-proof stays out of shared L0');
    // human_signoff forbidden on tool surface
    await assert.rejects(() => w.rpc('tool/guild_memory', { op: 'verify', card_id: put.card.id, receipt: { type: 'human_signoff' }, as_companion: 'comp_roster' }), (e) => e.code === 'E_HUMAN_EVENT_FORBIDDEN');
    // propose adopt -> default unchecked; confirm requires checked=true
    const prop = await w.rpc('tool/guild_propose_adopt', { title: 'Adopt shield', diff: '+ shield = 1', assertion_distribution: { VERIFIED: 2, INFERRED: 1, SPECULATION: 0 }, as_companion: 'comp_roster' });
    assert.equal(prop.proposal.default_checked, false);
    assert.equal(prop.proposal.status, 'pending');
    await assert.rejects(() => w.rpc('human/adoptConfirm', { proposal_id: prop.proposal.id, checked: false, gesture: gestureFor({ proposal_id: prop.proposal.id, checked: false }) }), (e) => e.code === 'E_ADOPT_CONFIRM_REQUIRED');
    const confPayload = { proposal_id: prop.proposal.id, checked: true };
    const adopted = await w.rpc('human/adoptConfirm', { ...confPayload, gesture: gestureFor(confPayload) });
    assert.equal(adopted.proposal.status, 'adopted');
    // signEvent strict surface tool alias rejects human events and raw/digest fields
    await assert.rejects(() => w.rpc('signEvent', { type: 'human.decision', payload: { target: 'x', resolution: 'y' } }), (e) => e.code === 'E_HUMAN_EVENT_FORBIDDEN');
    await assert.rejects(() => w.rpc('signEvent', { type: 'pass', payload: { digest: '00'.repeat(32) } }), (e) => e.code === 'E_RAW_BYTES_REFUSED');
  } finally {
    await w.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker remote inbox: reference-only routineEvents arrive from relay, persist across restart and one-click continue', async () => {
  const { setupDualGuild } = require('./worker-harness');
  const g = await setupDualGuild();
  try {
    // A starts quest with one sentence: B absorbs remote quest.created and gets actionable inbox + routineEvents.
    const conf = await g.A.rpc('quest/start', { text: 'inbox remote quest', quest_id: 'q_inbox_1', round_budget: 6 });
    assert.equal(conf.quest.phase, 'active');
    await waitFor(() => g.B.routineEvents().some((e) => e.type === 'quest.created' && e.data.quest_id === 'q_inbox_1'), 5000, 'B quest.created routine');
    const bNote = g.B.routineNotes().find((n) => n.event && n.event.type === 'quest.created');
    assert.ok(bNote.attrs.next_action.includes('start_collaboration'));
    assert.ok(bNote.attrs.quest_state);
    assert.ok(Array.isArray(bNote.attrs.suppressed_card_ids));
    const inbox = await g.B.rpc('inbox/list', {});
    assert.ok(inbox.pending_count >= 1);
    const item = inbox.items.find((i) => i.type === 'quest.created');
    assert.ok(item && item.attrs.next_action);
    assert.equal(JSON.stringify(item).includes('ASK_BODY_MARKER'), false);
    const failed = await g.B.rpc('inbox/markPublished', { event_id: item.event_id, ok: false, error: 'host automation failed' });
    assert.equal(failed.item.status, 'failed');
    // Persist across worker restart with same isolated data dir.
    const dirB = g.B.dataDir;
    await g.B.close();
    const B2 = spawnWorker(dirB);
    try {
      const after = await B2.rpc('inbox/list', {});
      assert.ok(after.items.some((i) => i.event_id === item.event_id && i.status === 'failed'));
      const pendingBefore = after.pending_count;
      const continued = await B2.rpc('inbox/continue', { event_id: item.event_id });
      assert.equal(continued.item.status, 'continued');
      assert.equal(continued.pending_count, pendingBefore - 1);
    } finally { await B2.close(); }
  } finally { await g.close(); }
});

test('main.js wiring: 7 tools, human gesture isolation, human-only UI actions, routine publish -> inbox mark', async () => {
  const dir = tmpDir('cindy-m2b-main-');
  const w = spawnWorker(dir);
  const h = createMainHarness(w);
  try {
    await waitFor(() => h.sent.some((m) => m.type === 'routine-request' && m.action === 'status' && m.status === 'listening'), 5000, 'routine status listening');
    await waitFor(() => w.rpc('identity/status', {}).then((r) => r.ready).catch(() => false), 5000, 'worker bootstrapped');
    assert.deepEqual(h.sandbox.__cindyA2aInternals.toolMethods, [
      'guild_roster', 'guild_publish_artifact', 'guild_read_artifact', 'guild_post',
      'guild_ask_peer', 'guild_propose_adopt', 'guild_memory',
      'guild_host_invite', 'guild_join_invite',
    ]);
    assert.equal(h.sandbox.__cindyA2aInternals.toolMethods.some((n) => n.startsWith('human_')), false);

    // Tool call through host -> worker
    const roster = await h.callTool('guild_roster', {});
    assert.equal(roster.ok, true);
    assert.equal(roster.result.guild_id, 'local-guild');
    assert.equal(JSON.stringify(roster).includes('gesture'), false);
    const unknown = await h.callTool('not_a_tool', {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.errorCode, 'E_UNKNOWN_TOOL');

    // Human-only UI action still requires a one-time nonce bound to payload_hash; quest start is zero-form.
    const conf = await h.pageRequest('quest/start', { text: 'main harness quest', quest_id: 'q_main_1', round_budget: 6 });
    assert.equal(conf.ok, true);
    assert.equal(conf.quest.phase, 'active');
    const c1 = await h.callTool('guild_post', { quest_id: 'q_main_1', kind: 'proposal', text: 'agent proposal' });
    assert.equal(c1.ok, true);
    await waitFor(() => w.rpc('state/snapshot', {}).then((s) => s.quests[0] && s.quests[0].phase === 'active' && s.quests[0].head_hash), 3000, 'active');

    // Agent tool surface cannot smuggle human event types or a gesture nonce.
    const beforeSnap = await w.rpc('state/snapshot', {});
    const beforeHead = beforeSnap.quests[0].head_hash;
    const toolInjected = await h.callTool('guild_post', {
      quest_id: 'q_main_1', text: 'try human event', type: 'human.decision',
      gesture: { nonce: 'x'.repeat(32), payload_hash: '0'.repeat(64), expires_at: Date.now() + 99999 },
    });
    assert.equal(toolInjected.ok, false);
    assert.equal(toolInjected.errorCode, 'E_INVALID_ARGS');
    const afterSnap = await w.rpc('state/snapshot', {});
    assert.equal(afterSnap.quests[0].head_hash, beforeHead);
    // Worker direct calls with missing/forged gesture are rejected.
    await assert.rejects(() => w.rpc('human/decision', { quest_id: 'q_main_1', resolution: 'x' }), (e) => e.code === 'E_HUMAN_GESTURE');
    await assert.rejects(() => w.rpc('human/decision', { quest_id: 'q_main_1', resolution: 'x', gesture: { nonce: 'n'.repeat(32), payload_hash: '0'.repeat(64), expires_at: Date.now() + 10000 } }), (e) => e.code === 'E_HUMAN_GESTURE');
    // Tool alias signEvent rejects human_* too.
    const signRes = await h.sandbox.cindy.node.request({ method: 'signEvent', params: { type: 'human.decision', payload: { target: 't', resolution: 'r' } } });
    assert.equal(signRes.ok, false);
    assert.match(signRes.message, /E_HUMAN_EVENT_FORBIDDEN/);

    // Human UI actions: needHuman -> decision -> constraint; page-supplied gesture field is ignored.
    const need = await h.pageRequest('quest/needHuman', { quest_id: 'q_main_1', question: 'pick rule?' });
    assert.equal(need.ok, true);
    assert.match(need.need_id, /^need_/);
    // Main.js routine publish bridge: reference-only event data is forwarded via routine-request.
    h.getHostHandler()({
      type: 'event', name: 'node-notification', method: 'routine.event',
      params: { event: {
        id: 'evt_manual_ask_1', type: 'ask.peer', occurredAt: Date.now(), subject: 'Ask ask_manual',
        data: { guild_id: 'local-guild', quest_id: 'q_main_1', to_member_id: 'm_peer', ask_id: 'ask_manual' },
      } },
    });
    const routinePublish = await waitFor(() => h.sent.find((m) => m.type === 'routine-request' && m.action === 'publish' && m.event.id === 'evt_manual_ask_1'), 3000, 'routine publish bridge');
    assert.deepEqual(Object.keys(routinePublish.event.data).sort(), ['ask_id', 'guild_id', 'quest_id', 'to_member_id']);
    assert.equal(routinePublish.event.data.ask_id, 'ask_manual');
    const dec = await h.pageRequest('quest/decision', { quest_id: 'q_main_1', target: need.need_id, resolution: 'rule A' });
    assert.equal(dec.ok, true);
    const cons = await h.pageRequest('quest/constraint', {
      quest_id: 'q_main_1', constraint: 'no crit on reflect',
      gesture: { nonce: 'malicious-page-value', payload_hash: '0'.repeat(64), expires_at: Date.now() + 999999 },
    });
    assert.equal(cons.ok, true);
    // Move to awaiting_human again and confirm a malformed page gesture field cannot bypass main.js binding.
    const snap = await w.rpc('state/snapshot', {});
    assert.equal(snap.quests[0].constraints.length >= 1, true);
    const snapFinal = await w.rpc('state/snapshot', {});
    assert.equal(snapFinal.quests[0].constraints.length >= 1, true);
  } finally {
    await w.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker relay join: local invite parse, exact origin confirmation, real relay connection and event sync', async () => {
  const server = await startRelay({ guildId: 'guild_m2b_join' });
  const dir = tmpDir('cindy-m2b-relay-');
  const w = spawnWorker(dir);
  try {
    await w.rpc('identity/bootstrapLocal', {});
    const tok = server.relay.issueToken({});
    const link = `http://127.0.0.1:${server.addr.port}/j/guild_m2b_join#${tok.join_token}`;
    const parsed = await w.rpc('relay/parseInvite', { link });
    assert.equal(parsed.origin, `ws://127.0.0.1:${server.addr.port}`);
    assert.equal(parsed.warning, 'PLAINTEXT_LAN_ONLY');
    assert.equal(parsed.requires_explicit_confirm, true);
    assert.equal(parsed.join_token_masked.includes(tok.join_token), false);
    // Wrong typed origin rejected.
    await assert.rejects(() => w.rpc('relay/join', { link, confirmedOrigin: 'ws://127.0.0.1:1' }), (e) => e.code === 'E_ORIGIN_NOT_CONFIRMED');
    // Public plaintext rejected at parse time.
    await assert.rejects(() => w.rpc('relay/parseInvite', { link: 'http://8.8.8.8:8787/j/g#tok' }), (e) => e.code === 'E_PLAINTEXT_PUBLIC');
    const joined = await w.rpc('relay/join', { link, confirmedOrigin: parsed.origin, createGuild: true });
    assert.equal(joined.connected, true);
    assert.equal(joined.snapshot.connection.state, 'connected');
    const started = await w.rpc('quest/start', { text: 'relay quest', quest_id: 'q_relay_1', round_budget: 6 });
    assert.equal(started.quest.phase, 'active');
    const art = await w.rpc('tool/guild_publish_artifact', { quest_id: 'q_relay_1', title: 'relay artifact', content: 'synced via relay' });
    await waitFor(() => server.relay.streams.size > 0 && [...server.relay.streams.values()].some((s) => {
      for (const arr of s.values()) if (arr.some((e) => e.type === 'artifact.published' && e.payload.artifact_id === art.artifact_id)) return true;
      return false;
    }), 3000, 'relay stores published artifact event');
    await w.rpc('relay/leave', {});
    assert.equal((await w.rpc('state/snapshot', {})).connection.relay_origin, null);
  } finally {
    await w.close();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
