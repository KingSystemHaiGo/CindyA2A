'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { wait, waitFor } = require('./worker-harness');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');
function chromeCandidates(platform = process.platform) {
  const envPath = process.env.CHROME_PATH;
  const common = [];
  if (platform === 'win32') {
    common.push(
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    );
  } else if (platform === 'darwin') {
    common.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    );
  } else {
    common.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  return envPath ? [envPath, ...common] : common;
}
function resolveChromePath(platform = process.platform) {
  for (const cand of chromeCandidates(platform)) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return process.env.CHROME_PATH || chromeCandidates(platform)[0];
}
const CHROME_PATH = resolveChromePath();

async function launchChrome(opts = {}) {
  if (!fs.existsSync(CHROME_PATH)) throw new Error(`Chrome/Chromium not found at ${CHROME_PATH}`);
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-browser-'));
  const child = spawn(CHROME_PATH, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--remote-debugging-port=0',
    '--user-data-dir=' + userDir, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const portFile = path.join(userDir, 'DevToolsActivePort');
  await waitFor(() => fs.existsSync(portFile), 10000, 'Chrome DevToolsActivePort');
  const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
  const target = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    const list = await res.json();
    return list.find((t) => t.type === 'page') || null;
  }, 5000, 'Chrome page target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id !== undefined) {
      const p = pending.get(msg.id); if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP error')); else p.resolve(msg.result);
    }
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq; pending.set(id, { resolve, reject });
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
    await waitFor(async () => (await evaluate('document.readyState')) === 'complete', 10000, 'document ready');
  }
  async function reload() {
    await send('Page.reload', { ignoreCache: true });
    await waitFor(async () => (await evaluate('document.readyState')) === 'complete', 10000, 'document ready after reload');
  }
  async function setViewport(width, height) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  }
  async function screenshot(file) {
    const res = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(res.data, 'base64'));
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
  return { send, evaluate, navigate, reload, setViewport, screenshot, close };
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
        try { var data = JSON.parse(ev.data); if (self.onmessage) self.onmessage({ data: data }); } catch (e) { /* ignore */ }
      };
    }
    postMessage(data) {
      var self = this;
      this._ready.then(function () {
        return fetch('/bridge/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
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
      req.on('data', (c) => { body += c; });
      req.on('end', () => { try { fromPage(JSON.parse(body)); } catch { /* ignore */ } res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
      return;
    }
    const rel = decodeURIComponent(url.pathname === '/' ? '/main.html' : url.pathname);
    const file = path.resolve(PLUGIN_DIR, '.' + rel);
    if (!file.startsWith(path.resolve(PLUGIN_DIR) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return {
    server, NodeBridgeChannel, broadcastSse, fromPage,
    async start() { await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); return server.address().port; },
    async close() {
      for (const res of clients) { try { res.end(); } catch { /* ignore */ } }
      clients.clear();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await Promise.race([new Promise((resolve) => server.close(resolve)), wait(600)]);
    }
  };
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
  if (!ok) throw new Error(`input not found: ${selector}`);
}

async function auditIconCentering(cdp) {
  return cdp.evaluate(`(() => {
    const items = [];
    for (const b of Array.from(document.querySelectorAll('button'))) {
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
          label: b.id || b.getAttribute('aria-label') || b.className || 'button', iconOnly,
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
        display: st.display, padding: st.padding
      });
    }
    return { items, avatars };
  })()`);
}

module.exports = { ROOT, PLUGIN_DIR, CHROME_PATH, resolveChromePath, chromeCandidates, launchChrome, BROWSER_BRIDGE_POLYFILL, createBridgeServer, setInput, auditIconCentering };
