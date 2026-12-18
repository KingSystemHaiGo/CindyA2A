'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { tmpDir } = require('./helpers');
const { spawnWorker, wait, waitFor } = require('./worker-harness');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');
const { resolveChromePath } = require('./browser-harness');
const CHROME_PATH = resolveChromePath();
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==';

function waitHtml(fn, ms = 8000, label = 'page condition') { return waitFor(fn, ms, label); }

test('M3.7 local companions per guild: batch add, pause/resume, remove, live sync, isolation and legacy migration', async () => {
  const dir = tmpDir('cindy-m37-lc-');
  let w = spawnWorker(dir);
  try {
    await w.rpc('identity/bootstrapLocal', {});
    const init = await w.rpc('state/snapshot', {});
    assert.ok(Array.isArray(init.guild.local_companions));
    assert.equal(init.guild.local_companions.length, 0);
    const initialGuildId = init.active_guild_id;
    const c1 = { id: 'comp_ha', companion_id: 'comp_ha', name: '哈基米老师', description: '架构把关 · 证据核验', role: 'member', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: TINY_PNG, fallback: '哈' }, online: true, host_status: 'running', activity: { phase: 'running', workingPhase: 'thinking', summary: '核对边界' } };
    const c2 = { id: 'comp_wang', companion_id: 'comp_wang', name: '小王同学', description: '产品体验 · 协作推进', role: 'admin', source: 'cindy', home: { isSelf: true, online: true }, avatar: { src: null, fallback: '王' }, online: true, host_status: 'idle' };
    await assert.rejects(() => w.rpc('guild/addLocalCompanion', { companion: { id: 'x' } }), (e) => e.code === 'E_INVALID_ARGS');
    await w.rpc('guild/addLocalCompanion', { companion: c1 });
    await w.rpc('guild/addLocalCompanion', { companion: c2 });
    let snap = await w.rpc('state/snapshot', {});
    assert.equal(snap.guild.local_companions.length, 2);
    assert.deepEqual(snap.guild.local_companions.map((c) => c.name), ['哈基米老师', '小王同学']);
    assert.equal(snap.guild.local_companions[0].role, 'member');
    assert.equal(snap.guild.local_companions[1].role, 'admin');
    const localMembers = snap.guild.members.filter((m) => m.local_companion);
    assert.equal(localMembers.length, 2);
    assert.ok(localMembers.every((m) => m.profile && m.profile.avatar && m.description && m.role));
    assert.equal(localMembers.find((m) => m.companion_id === 'comp_ha').host_status, 'running');
    // Pause/resume is per companion and immediately reflected in member status.
    await w.rpc('guild/setLocalCompanionStatus', { id: 'comp_ha', status: 'paused' });
    snap = await w.rpc('state/snapshot', {});
    assert.equal(snap.guild.local_companions.find((c) => c.id === 'comp_ha').status, 'paused');
    const pausedMember = snap.guild.members.find((m) => m.companion_id === 'comp_ha');
    assert.equal(pausedMember.paused, true);
    assert.equal(pausedMember.status, 'afk');
    await w.rpc('guild/setLocalCompanionStatus', { id: 'comp_ha', status: 'active' });
    // Per-guild isolation: a second guild starts empty and keeps its own selection.
    const created = await w.rpc('guild/create', { name: '星火联调公会' });
    assert.equal(created.snapshot.guild.local_companions.length, 0);
    const secondGuildId = created.snapshot.active_guild_id;
    await w.rpc('guild/addLocalCompanion', { companion: c1 });
    assert.deepEqual((await w.rpc('state/snapshot', {})).guild.local_companions.map((c) => c.id), ['comp_ha']);
    await w.rpc('guild/switch', { guild_id: initialGuildId });
    snap = await w.rpc('state/snapshot', {});
    assert.deepEqual(snap.guild.local_companions.map((c) => c.id), ['comp_ha', 'comp_wang']);
    // Remove one.
    await w.rpc('guild/removeLocalCompanion', { id: 'comp_wang' });
    snap = await w.rpc('state/snapshot', {});
    assert.deepEqual(snap.guild.local_companions.map((c) => c.id), ['comp_ha']);
    await assert.rejects(() => w.rpc('guild/removeLocalCompanion', { id: 'missing' }), (e) => e.code === 'E_COMPANION_NOT_FOUND');
    // Custom local partner fallback works when host companions are unavailable.
    const custom = { id: 'custom_e2e', name: '小助手', description: '数值核对', role: 'member', source: 'custom', avatar: { src: null, fallback: '助' }, online: true };
    await w.rpc('guild/addLocalCompanion', { companion: custom });
    snap = await w.rpc('state/snapshot', {});
    assert.equal(snap.guild.local_companions.find((c) => c.id === 'custom_e2e').source, 'custom');
    await w.rpc('guild/removeLocalCompanion', { id: 'custom_e2e' });
    // Live host sync refreshes selected companion metadata in every guild without losing paused/active state.
    await w.rpc('ui/syncCompanions', {
      observedAt: Date.now(),
      companions: [
        { id: 'comp_ha', name: '哈基米老师', description: '架构把关 · 更新', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: false }, avatar: { src: TINY_PNG, fallback: '哈' } },
        { id: 'comp_wang', name: '小王同学', description: '产品体验 · 协作推进', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, avatar: { src: null, fallback: '王' } }
      ]
    });
    snap = await w.rpc('state/snapshot', {});
    const synced = snap.guild.local_companions.find((c) => c.id === 'comp_ha');
    assert.equal(synced.description, '架构把关 · 更新');
    assert.equal(synced.online, false);
    assert.equal(synced.status, 'active', 'live sync must not override paused/active selection state');
    // Persist across worker restart.
    await w.close();
    w = spawnWorker(dir);
    snap = await w.rpc('state/snapshot', {});
    assert.equal(snap.active_guild_id, initialGuildId);
    assert.deepEqual(snap.guild.local_companions.map((c) => c.id), ['comp_ha']);
    assert.equal(snap.guild.local_companions[0].description, '架构把关 · 更新');
    await w.rpc('guild/switch', { guild_id: secondGuildId });
    snap = await w.rpc('state/snapshot', {});
    assert.deepEqual(snap.guild.local_companions.map((c) => c.id), ['comp_ha']);
    // Legacy migration: state without per-guild local_companions must load cleanly.
    await w.close();
    const statePath = path.join(dir, 'state.json');
    const doc = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    for (const g of Object.values(doc.guilds)) delete g.local_companions;
    delete doc.local_companions;
    fs.writeFileSync(statePath, JSON.stringify(doc));
    w = spawnWorker(dir);
    snap = await w.rpc('state/snapshot', {});
    assert.ok(Array.isArray(snap.guild.local_companions));
    assert.equal(snap.guild.local_companions.length, 0);
    assert.equal(snap.identity.ready, true);
  } finally {
    try { await w.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- zero-dependency Chrome DevTools Protocol harness ----------
async function launchChrome() {
  if (!fs.existsSync(CHROME_PATH)) throw new Error(`Chrome/Chromium not found at ${CHROME_PATH}`);
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-m37-chrome-'));
  const child = spawn(CHROME_PATH, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--remote-debugging-port=0',
    '--user-data-dir=' + userDir, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const portFile = path.join(userDir, 'DevToolsActivePort');
  await waitFor(() => fs.existsSync(portFile), 10000, 'Chrome DevToolsActivePort');
  const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
  const targets = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    const list = await res.json();
    const page = list.find((t) => t.type === 'page');
    return page ? page : null;
  }, 5000, 'Chrome page target');
  const ws = new WebSocket(targets.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
      else p.resolve(msg.result);
    }
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression, awaitPromise = true) {
    const res = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (res && res.exceptionDetails) throw new Error('evaluate failed: ' + (res.exceptionDetails.exception && res.exceptionDetails.exception.description || res.exceptionDetails.text));
    return res && res.result ? res.result.value : undefined;
  }
  async function navigate(url) {
    await send('Page.navigate', { url });
    await waitHtml(async () => (await evaluate('document.readyState')) === 'complete', 10000, 'document ready');
  }
  async function reload() {
    await send('Page.reload', { ignoreCache: true });
    await waitHtml(async () => (await evaluate('document.readyState')) === 'complete', 10000, 'document ready after reload');
  }
  async function close() {
    const exitPromise = new Promise((resolve) => { if (child.exitCode !== null) resolve(); else child.once('exit', resolve); });
    try { await Promise.race([send('Browser.close'), wait(300)]); } catch { /* ignore */ }
    try { ws.close(); } catch { /* ignore */ }
    try {
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        await Promise.race([new Promise((resolve) => killer.once('exit', resolve)), wait(1000)]);
        killer.unref();
      } else child.kill('SIGKILL');
    } catch { /* ignore */ }
    await Promise.race([exitPromise, wait(600)]);
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    try { child.unref(); } catch { /* ignore */ }
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return { send, evaluate, navigate, reload, close };
}

const BROWSER_BRIDGE_POLYFILL = `(function () {
  class BridgeBroadcastChannel {
    constructor(name) {
      var self = this;
      this.name = name;
      this.onmessage = null;
      this._es = new EventSource('/bridge/events?name=' + encodeURIComponent(name));
      this._ready = new Promise(function (resolve) { self._es.onopen = resolve; });
      this._es.onmessage = function (ev) {
        try {
          var data = JSON.parse(ev.data);
          if (self.onmessage) self.onmessage({ data: data });
        } catch (e) { /* ignore */ }
      };
    }
    postMessage(data) {
      var self = this;
      this._ready.then(function () {
        return fetch('/bridge/send', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(data)
        });
      }).catch(function () {});
    }
  }
  window.BroadcastChannel = BridgeBroadcastChannel;
})();`;

function createBridgeServer() {
  const channels = [];
  const clients = new Set();
  class NodeBridgeChannel {
    constructor(name) { this.name = name; this.onmessage = null; channels.push(this); }
    postMessage(data) { broadcastSse(data); }
  }
  function broadcastSse(data) {
    const payload = 'data: ' + JSON.stringify(data) + '\n\n';
    for (const res of clients) { try { res.write(payload); } catch { /* ignore */ } }
  }
  function fromPage(data) {
    for (const ch of channels) { try { if (ch.onmessage) ch.onmessage({ data }); } catch { /* ignore */ } }
  }
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png' };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/wake') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }
    if (url.pathname === '/bridge/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (url.pathname === '/bridge/send' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        try { fromPage(JSON.parse(body)); } catch { /* ignore */ }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }
    let rel = decodeURIComponent(url.pathname === '/' ? '/main.html' : url.pathname);
    const file = path.resolve(PLUGIN_DIR, '.' + rel);
    if (!file.startsWith(path.resolve(PLUGIN_DIR) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return {
    server, NodeBridgeChannel, broadcastSse,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return server.address().port;
    },
    async close() {
      for (const res of clients) { try { res.end(); } catch { /* ignore */ } }
      clients.clear();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await Promise.race([new Promise((resolve) => server.close(resolve)), wait(600)]);
    }
  };
}

function loadMainInVm(workerHolder, bridge, sent, hostState) {
  const sandbox = {
    console, setTimeout, clearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer,
    BroadcastChannel: bridge.NodeBridgeChannel,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    cindy: {
      onHostMessage(fn) { hostState.hostHandler = fn; },
      async send(msg) { sent.push(msg); return { ok: true, accepted: 1, duplicate: false }; },
      companions: {
        async list() {
          return { observedAt: Date.now(), companions: [
            { id: 'comp_ha', name: '哈基米老师', description: '架构把关 · 证据核验', status: 'idle', activity: { phase: 'idle' }, home: { isSelf: true, online: true }, interactions: [] },
            { id: 'comp_wang', name: '小王同学', description: '产品体验 · 协作推进', status: 'running', activity: { phase: 'running', workingPhase: 'thinking', summary: '整理协作计划' }, home: { isSelf: true, online: true }, interactions: [] }
          ] };
        },
        async avatar({ companionId }) { return { src: companionId === 'comp_ha' ? TINY_PNG : null, fallback: companionId === 'comp_ha' ? '哈' : '王' }; },
        async watch() { return { subscriptionId: 'sub_e2e' }; }
      },
      node: {
        async request(req) {
          try {
            const result = await workerHolder.worker.rpc(req.method, req.params || {});
            return { ok: true, result };
          } catch (e) {
            return { ok: false, errorCode: e.code || 'E_WORKER', message: e.message };
          }
        }
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
}

async function setInput(cdp, selector, value, blur) {
  const ok = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.focus();
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    ${blur ? 'el.blur();' : ''}
    return true;
  })()`);
  assert.equal(ok, true, `input not found: ${selector}`);
}

async function auditIconCentering(cdp) {
  return cdp.evaluate(`(() => {
    const items = [];
    const buttons = Array.from(document.querySelectorAll('button'));
    for (const b of buttons) {
      const st = getComputedStyle(b);
      const br = b.getBoundingClientRect();
      if (br.width <= 0 || br.height <= 0 || st.display === 'none' || st.visibility === 'hidden') continue;
      const svgs = Array.from(b.children).filter((c) => c.tagName.toLowerCase() === 'svg');
      if (!svgs.length) continue;
      const iconOnly = svgs.length === 1 && b.children.length === 1;
      for (const svg of svgs) {
        const sr = svg.getBoundingClientRect();
        const sst = getComputedStyle(svg);
        items.push({
          label: b.id || b.getAttribute('aria-label') || b.className || 'button',
          iconOnly,
          dx: Number(Math.abs((sr.left + sr.width / 2) - (br.left + br.width / 2)).toFixed(2)),
          dy: Number(Math.abs((sr.top + sr.height / 2) - (br.top + br.height / 2)).toFixed(2)),
          width: Math.round(sr.width), height: Math.round(sr.height),
          display: sst.display, viewBox: svg.getAttribute('viewBox'), strokeWidth: svg.getAttribute('stroke-width')
        });
      }
    }
    const avatars = [];
    for (const av of document.querySelectorAll('.avatar')) {
      if (av.querySelector('img') || av.offsetParent === null) continue;
      const st = getComputedStyle(av);
      const ar = av.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(av);
      const tr = range.getBoundingClientRect();
      if (!tr.width || !tr.height) continue;
      avatars.push({
        label: av.textContent || '',
        dx: Number(Math.abs((tr.left + tr.width / 2) - (ar.left + ar.width / 2)).toFixed(2)),
        dy: Number(Math.abs((tr.top + tr.height / 2) - (ar.top + ar.height / 2)).toFixed(2)),
        display: st.display, lineHeight: st.lineHeight, padding: st.padding
      });
    }
    return { items, avatars };
  })()`);
}

test('M3.7 real-worker E2E + Chrome icon centering: create guild, batch add two local partners, verify member sidebar, remove one, start quest, auto-save settings and reload persistence', { timeout: 120000 }, async () => {
  const dir = tmpDir('cindy-m37-e2e-');
  const workerHolder = { worker: null };
  const sent = [];
  const hostState = { hostHandler: null };
  const bridge = createBridgeServer();
  const port = await bridge.start();
  let cdp = null;
  const attachWorker = (w) => {
    w.onNotification((msg) => {
      if (hostState.hostHandler) {
        hostState.hostHandler({ type: 'event', name: 'node-notification', method: msg.method, params: msg.params });
      }
    });
  };
  try {
    let worker = spawnWorker(dir);
    workerHolder.worker = worker;
    attachWorker(worker);
    await worker.rpc('identity/bootstrapLocal', {});
    loadMainInVm(workerHolder, bridge, sent, hostState);
    await waitFor(() => hostState.hostHandler, 3000, 'main.js host handler');
    await waitFor(async () => (await worker.rpc('identity/status', {})).ready === true, 3000, 'worker ready');
    cdp = await launchChrome();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: BROWSER_BRIDGE_POLYFILL });
    await cdp.navigate(`http://127.0.0.1:${port}/main.html?theme=light`);
    await waitHtml(async () => await cdp.evaluate(`!!(document.querySelector('#guild-rail-list .guild-icon') && document.querySelector('#empty-quest') && !document.querySelector('#empty-quest').classList.contains('hidden'))`), 10000, 'initial main render');

    // 1. Create a new local guild -> manage partners modal opens automatically for local partner picking.
    await cdp.evaluate(`document.querySelector('#open-guild-modal-btn').click()`);
    await waitHtml(async () => await cdp.evaluate(`!document.querySelector('#modal-guild').classList.contains('hidden')`), 3000, 'guild modal');
    await setInput(cdp, '#new-guild-name-input', '星火联调公会', false);
    await cdp.evaluate(`document.querySelector('#create-local-guild-btn').click()`);
    await waitHtml(async () => await cdp.evaluate(`!document.querySelector('#modal-partners').classList.contains('hidden') && document.querySelectorAll('.partner-card').length === 2`), 8000, 'partner modal after guild create');
    assert.equal(await cdp.evaluate(`document.querySelector('#partners-guide').classList.contains('hidden')`), false, 'guide banner shown after guild creation');

    // 2. Batch add two local partners by toggling both cards; immediate effect, no save button.
    await cdp.evaluate(`Array.from(document.querySelectorAll('.partner-card .partner-toggle')).forEach((b) => b.click())`);
    await waitHtml(async () => await cdp.evaluate(`document.querySelectorAll('.partner-card.selected').length === 2`), 8000, 'two local partners selected');
    await waitHtml(async () => (await worker.rpc('state/snapshot', {})).guild.local_companions.length === 2, 5000, 'worker persists two local partners');
    const snapAfterAdd = await worker.rpc('state/snapshot', {});
    assert.deepEqual(snapAfterAdd.guild.local_companions.map((c) => c.name).sort(), ['哈基米老师', '小王同学'].sort());
    assert.ok(snapAfterAdd.guild.local_companions.every((c) => c.avatar && (c.avatar.src === null || c.avatar.src.startsWith('data:image/'))));
    assert.ok(snapAfterAdd.guild.local_companions.some((c) => c.avatar.src && c.avatar.src.startsWith('data:image/')));

    // 3. Close modal, open member sidebar and verify both local partners render as independent roles.
    await cdp.evaluate(`document.querySelector('[data-close="modal-partners"]').click()`);
    await cdp.evaluate(`document.querySelector('#members-toggle').click()`);
    await waitHtml(async () => await cdp.evaluate(`document.querySelectorAll('.member-row.local-companion').length === 2`), 5000, 'member sidebar shows two local partners');
    const memberText = await cdp.evaluate(`Array.from(document.querySelectorAll('.member-row.local-companion')).map((r) => r.textContent)`);
    assert.ok(memberText.some((t) => t.includes('哈基米老师') && t.includes('架构把关')));
    assert.ok(memberText.some((t) => t.includes('小王同学') && t.includes('产品体验')));

    // 4. Pause then remove one partner from member sidebar actions.
    const pauseWorked = await cdp.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.member-row.local-companion')).find((r) => r.textContent.includes('哈基米老师'));
      if (!row) return false;
      row.querySelector('.member-action-btn').click();
      return true;
    })()`);
    assert.equal(pauseWorked, true);
    await waitHtml(async () => await cdp.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.member-row.local-companion')).find((r) => r.textContent.includes('哈基米老师'));
      return !!(row && row.textContent.includes('已暂停'));
    })()`), 5000, 'pause state reflected');
    const removeWorked = await cdp.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.member-row.local-companion')).find((r) => r.textContent.includes('哈基米老师'));
      if (!row) return false;
      row.querySelector('.member-action-btn.danger').click();
      return true;
    })()`);
    assert.equal(removeWorked, true);
    await waitHtml(async () => await cdp.evaluate(`document.querySelectorAll('.member-row.local-companion').length === 1 && document.querySelector('.member-row.local-companion').textContent.includes('小王同学')`), 5000, 'remove one partner');
    const snapAfterRemove = await worker.rpc('state/snapshot', {});
    assert.deepEqual(snapAfterRemove.guild.local_companions.map((c) => c.name), ['小王同学']);

    // 5. Start a collaboration from one sentence.
    await cdp.evaluate(`document.querySelector('#members-toggle').click()`);
    await cdp.evaluate(`document.querySelector('#open-quest-btn').click()`);
    await waitHtml(async () => await cdp.evaluate(`!document.querySelector('#modal-quest').classList.contains('hidden')`), 3000, 'quest modal');
    await setInput(cdp, '#quest-start-input', '验证本地伙伴入会与协作', false);
    await cdp.evaluate(`document.querySelector('#quest-start-btn').click()`);
    await waitHtml(async () => await cdp.evaluate(`!document.querySelector('#quest-workspace').classList.contains('hidden') && document.querySelector('#conclusion-summary').textContent.includes('验证本地伙伴入会与协作')`), 8000, 'quest workspace rendered');
    assert.equal((await worker.rpc('state/snapshot', {})).quests.length, 1);

    // 6. Auto-save settings: nickname blur saves profile, hourly limit change saves config, toast says 已保存.
    await cdp.evaluate(`document.querySelector('#open-settings-btn').click()`);
    await waitHtml(async () => await cdp.evaluate(`!document.querySelector('#modal-settings').classList.contains('hidden')`), 3000, 'settings modal');
    await setInput(cdp, '#settings-display-name', '阿澈', true);
    await waitHtml(async () => await cdp.evaluate(`document.querySelector('#settings-toast').classList.contains('visible') && document.querySelector('#settings-toast').textContent.includes('已保存')`), 5000, 'save toast after nickname blur');
    await setInput(cdp, '#settings-hourly', '17', true);
    await waitHtml(async () => (await worker.rpc('state/snapshot', {})).settings.hourlyLimit === 17, 5000, 'hourly setting auto-saved to worker');
    const localId = (await worker.rpc('state/snapshot', {})).identity.member_id;
    assert.equal((await worker.rpc('state/snapshot', {})).profiles[localId].display_name, '阿澈');

    // 7. Restart the real worker from disk and reload the page: settings, partner and quest persist.
    const oldWorker = worker;
    workerHolder.worker = { rpc: async () => { throw Object.assign(new Error('worker restarting'), { code: 'E_WORKER_RESTARTING' }); } };
    await oldWorker.close();
    worker = spawnWorker(dir);
    workerHolder.worker = worker;
    attachWorker(worker);
    await worker.rpc('identity/status', {});
    await cdp.reload();
    await waitHtml(async () => await cdp.evaluate(`!!(document.querySelector('#guild-rail-list .guild-icon') && document.querySelector('#active-guild-name').textContent === '星火联调公会')`), 10000, 'reloaded guild');
    await cdp.evaluate(`document.querySelector('#open-settings-btn').click()`);
    await waitHtml(async () => await cdp.evaluate(`!document.querySelector('#modal-settings').classList.contains('hidden') && document.querySelector('#settings-hourly').value === '17' && document.querySelector('#settings-display-name').value === '阿澈'`), 8000, 'reloaded settings persisted');
    await cdp.evaluate(`document.querySelector('[data-close="modal-settings"]').click()`);
    await cdp.evaluate(`document.querySelector('#members-toggle').click()`);
    await waitHtml(async () => await cdp.evaluate(`document.querySelectorAll('.member-row.local-companion').length === 1 && document.querySelector('.member-row.local-companion').textContent.includes('小王同学')`), 6000, 'reloaded partner persisted');
    assert.equal((await worker.rpc('state/snapshot', {})).quests.length, 1);

    // 8. Icon/SVG centering audit on real rendered main UI + partner modal + settings modal.
    await cdp.evaluate(`document.querySelector('#manage-partners-topbar-btn').click()`);
    await waitHtml(async () => await cdp.evaluate(`!document.querySelector('#modal-partners').classList.contains('hidden') && document.querySelectorAll('.partner-card').length === 2`), 4000, 'partner modal open for audit');
    const auditPartners = await auditIconCentering(cdp);
    await cdp.evaluate(`document.querySelector('[data-close="modal-partners"]').click()`);
    await cdp.evaluate(`document.querySelector('#open-settings-btn').click()`);
    await waitHtml(async () => await cdp.evaluate(`!document.querySelector('#modal-settings').classList.contains('hidden')`), 3000, 'settings modal open for audit');
    const auditSettingsModal = await auditIconCentering(cdp);
    const auditMain = await auditIconCentering(cdp);
    const allAudits = [auditMain, auditPartners, auditSettingsModal];
    const iconItems = allAudits.flatMap((a) => a.items);
    assert.ok(iconItems.length >= 10, `expected rendered icon glyphs, got ${iconItems.length}`);
    for (const it of iconItems) {
      assert.equal(it.viewBox, '0 0 24 24', `icon viewBox: ${it.label}`);
      assert.equal(it.strokeWidth, '1.75', `icon strokeWidth: ${it.label}`);
      assert.equal(it.display, 'block', `icon display:block: ${it.label}`);
      assert.ok(it.width === 16 || it.width === 18 || it.width === 14, `icon size 14/16/18: ${it.label} ${it.width}`);
      assert.ok(it.dy <= 1.5, `icon vertical center off by ${it.dy}px: ${it.label}`);
      if (it.iconOnly) assert.ok(it.dx <= 1.5, `icon horizontal center off by ${it.dx}px: ${it.label}`);
    }
    const avatars = allAudits.flatMap((a) => a.avatars);
    assert.ok(avatars.length >= 1, 'expected text avatars for centering audit');
    for (const av of avatars) {
      assert.ok(av.display === 'inline-flex' || av.display === 'flex', `avatar display: ${av.label} (${av.display})`);
      assert.equal(av.padding, '0px', `avatar padding: ${av.label}`);
      assert.ok(av.dx <= 1.5 && av.dy <= 1.5, `avatar text center off (${av.dx}, ${av.dy}): ${av.label}`);
    }
    // Settings page standalone (real worker, no demo): auto-save + reload persistence, centered layout and icon centering.
    await cdp.navigate(`http://127.0.0.1:${port}/settings.html?theme=light`);
    await waitHtml(async () => await cdp.evaluate(`document.querySelector('#settings-hourly') && document.querySelector('#settings-hourly').value === '17' && document.querySelector('#settings-display-name').value === '阿澈'`), 8000, 'settings page populated from worker');
    await waitHtml(async () => await cdp.evaluate(`document.querySelectorAll('#settings-companion-picker .outbound-chip').length >= 1 && document.querySelectorAll('#settings-companion-picker .companion-card').length === 0 && !/主名片|选择出战伙伴/.test(document.getElementById('modal-settings') ? document.getElementById('modal-settings').textContent : document.body.textContent)`), 5000, 'settings page outbound summary without single-select cards');
    await setInput(cdp, '#settings-hourly', '18', true);
    await waitHtml(async () => await cdp.evaluate(`document.querySelector('#settings-toast').classList.contains('visible') && document.querySelector('#settings-toast').textContent.includes('已保存')`), 5000, 'settings page auto-save toast');
    await waitHtml(async () => (await worker.rpc('state/snapshot', {})).settings.hourlyLimit === 18, 5000, 'settings page auto-save to worker');
    await cdp.reload();
    await waitHtml(async () => await cdp.evaluate(`document.querySelector('#settings-hourly') && document.querySelector('#settings-hourly').value === '18'`), 8000, 'settings page reload persistence');
    const settingsLayout = await cdp.evaluate(`(() => {
      const wrap = document.querySelector('.settings-wrap');
      const title = document.querySelector('#settings-page-title');
      const sub = document.querySelector('#settings-page-sub');
      const tech = document.querySelector('#settings-tech-panel');
      return {
        wrapWidth: Math.round(wrap.getBoundingClientRect().width),
        hasSave: !!document.querySelector('#settings-save') || !!document.querySelector('#settings-save-profile'),
        hasBareAgentInput: !!document.querySelector('#settings-agent-name'),
        techHidden: tech.classList.contains('hidden'),
        subCount: document.querySelectorAll('#settings-page-sub').length,
        bodyScrollHeight: document.documentElement.scrollHeight,
        viewportHeight: window.innerHeight,
        titleText: title.textContent, subText: sub.textContent
      };
    })()`);
    assert.ok(settingsLayout.wrapWidth <= 720 && settingsLayout.wrapWidth >= 600, `settings reading width ${settingsLayout.wrapWidth}`);
    assert.equal(settingsLayout.hasSave, false);
    assert.equal(settingsLayout.hasBareAgentInput, false);
    assert.equal(settingsLayout.techHidden, true, 'tech details collapsed by default');
    assert.equal(settingsLayout.subCount, 1);
    const auditSettingsPage = await auditIconCentering(cdp);
    for (const it of auditSettingsPage.items) {
      assert.ok(it.dy <= 1.5, `settings page icon vertical center off by ${it.dy}px: ${it.label}`);
      if (it.iconOnly) assert.ok(it.dx <= 1.5, `settings page icon horizontal center off by ${it.dx}px: ${it.label}`);
    }
    for (const av of auditSettingsPage.avatars) {
      assert.ok(av.dx <= 1.5 && av.dy <= 1.5, `settings avatar center off (${av.dx}, ${av.dy}): ${av.label}`);
    }
    const maxOffset = iconItems.reduce((m, it) => Math.max(m, it.dy, it.iconOnly ? it.dx : 0), 0);
    assert.ok(maxOffset <= 1.5);
    const maxDx = iconItems.filter((it) => it.iconOnly).reduce((m, it) => Math.max(m, it.dx), 0);
    const maxDy = iconItems.reduce((m, it) => Math.max(m, it.dy), 0);
    const maxAvatarDx = avatars.reduce((m, it) => Math.max(m, it.dx), 0);
    const maxAvatarDy = avatars.reduce((m, it) => Math.max(m, it.dy), 0);
    console.log(`[M3.7 centering] iconGlyphs=${iconItems.length} maxIconDx=${maxDx.toFixed(2)}px maxIconDy=${maxDy.toFixed(2)}px avatarGlyphs=${avatars.length} maxAvatarDx=${maxAvatarDx.toFixed(2)}px maxAvatarDy=${maxAvatarDy.toFixed(2)}px`);
  } finally {
    if (cdp) { try { await cdp.close(); } catch { /* ignore */ } }
    try { await bridge.close(); } catch { /* ignore */ }
    try { if (workerHolder.worker) await workerHolder.worker.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
