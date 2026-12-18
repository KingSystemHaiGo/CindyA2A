'use strict';
// Zero-server hosted relay + automatic cloudflared tunnel manager.
// The relay runs in-process inside the plugin Worker (no Node child process);
// only the optional cloudflared public tunnel is spawned as an external child.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createRelay } = require('./relay-server');

const COMMON_CLOUDFLARED_PATHS = {
  win32: [
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin', 'cloudflared.exe'),
    path.join(process.env.USERPROFILE || '', 'scoop', 'shims', 'cloudflared.exe'),
  ],
  darwin: [
    '/opt/homebrew/bin/cloudflared',
    '/usr/local/bin/cloudflared',
    '/usr/bin/cloudflared',
  ],
  linux: [
    '/usr/local/bin/cloudflared',
    '/usr/bin/cloudflared',
    '/snap/bin/cloudflared',
  ],
};

function isExecutableFile(file, platform, fsImpl = fs) {
  try {
    const st = fsImpl.statSync(file);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    fsImpl.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

function findCloudflared({ platform = process.platform, env = process.env, fsImpl = fs } = {}) {
  const isWin = platform === 'win32';
  const name = isWin ? 'cloudflared.exe' : 'cloudflared';
  // Use the target platform's path rules so detection can be unit-tested for
  // win32/macOS regardless of the machine running the tests.
  const pathImpl = isWin ? path.win32 : path.posix;
  const pathVar = env.PATH || env.Path || '';
  const dirs = String(pathVar).split(isWin ? ';' : ':').filter(Boolean);
  for (const dir of dirs) {
    const cand = pathImpl.join(dir, name);
    if (isExecutableFile(cand, platform, fsImpl)) return cand;
  }
  const extras = COMMON_CLOUDFLARED_PATHS[platform] || COMMON_CLOUDFLARED_PATHS.linux;
  for (const cand of extras) {
    if (cand && isExecutableFile(cand, platform, fsImpl)) return cand;
  }
  return null;
}

function detectLanAddress(interfaces = os.networkInterfaces()) {
  const candidates = [];
  for (const list of Object.values(interfaces || {})) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (!info || info.internal) continue;
      const family = info.family === 'IPv4' || info.family === 4 ? 'IPv4' : String(info.family);
      if (family !== 'IPv4') continue;
      const address = String(info.address || '');
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(address)) continue;
      if (address.startsWith('169.254.')) continue;
      const b = address.split('.').map(Number);
      const isPrivate = b[0] === 10 || (b[0] === 172 && b[1] >= 16 && b[1] <= 31) || (b[0] === 192 && b[1] === 168);
      if (!isPrivate) continue;
      candidates.push(address);
    }
  }
  return candidates[0] || null;
}

function waitChildExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!child || typeof child.once !== 'function') return resolve(true);
    if (child.exitCode !== undefined && child.exitCode !== null) return resolve(true);
    if (child.signalCode !== undefined && child.signalCode !== null) return resolve(true);
    let done = false;
    const finish = (exited) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (child.removeListener) { child.removeListener('exit', onExit); child.removeListener('close', onExit); } } catch { /* ignore */ }
      resolve(exited === true);
    };
    const onExit = () => finish(true);
    try { child.once('exit', onExit); child.once('close', onExit); } catch { return finish(true); }
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (timer.unref) timer.unref();
  });
}

class HostedRelayManager {
  constructor(options = {}) {
    this.createRelayImpl = options.createRelay || createRelay;
    this.spawnImpl = options.spawn || spawn;
    this.fs = options.fs || fs;
    this.platform = options.platform || process.platform;
    this.env = options.env || process.env;
    this.findCloudflared = options.findCloudflared || (() => findCloudflared({ platform: this.platform, env: this.env, fsImpl: this.fs }));
    this.networkInterfaces = options.networkInterfaces || (() => os.networkInterfaces());
    this.lanAddressOverride = options.lanAddress || null;
    this.tunnelTimeoutMs = Number(options.tunnelTimeoutMs) > 0 ? Number(options.tunnelTimeoutMs) : 20000;
    this.stopGraceMs = Number(options.stopGraceMs) > 0 ? Number(options.stopGraceMs) : 1500;
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
    this._stopRequested = false;
    this.baseDataDir = options.dataDir || (process.env.CINDY_A2A_DATA_DIR
      ? path.join(process.env.CINDY_A2A_DATA_DIR, 'hosted-relay')
      : path.join(os.homedir(), '.cindy-a2a', 'hosted-relay'));
    this._relay = null;
    this._child = null;
    this._stopping = null;
    this._state = 'stopped';
    this._guildId = null;
    this._mode = null;
    this._effectiveMode = null;
    this._adminToken = null;
    this._localOrigin = null;
    this._publicOrigin = null;
    this._warning = null;
    this._guidance = null;
    this._tunnelPid = null;
    this._fallbackFromTunnel = false;
    this._lanAddress = null;
    this._startedAt = null;
  }

  get running() { return this._state === 'running'; }

  snapshot() {
    return {
      running: this._state === 'running',
      state: this._state,
      guild_id: this._guildId,
      mode: this._effectiveMode,
      requested_mode: this._mode,
      local_origin: this._localOrigin,
      public_origin: this._publicOrigin,
      plaintext_lan: !!(this._publicOrigin && this._publicOrigin.startsWith('ws://')),
      warning: this._warning,
      guidance: this._guidance,
      tunnel_pid: this._tunnelPid,
      fallback_from_tunnel: this._fallbackFromTunnel,
      lan_address: this._lanAddress,
      started_at: this._startedAt,
    };
  }

  planMode(requestedMode = 'auto') {
    const cl = this.findCloudflared();
    if (requestedMode === 'lan') return { effective_mode: 'lan', cloudflared: cl || null };
    if (requestedMode === 'tunnel') {
      if (!cl) {
        return {
          effective_mode: null, cloudflared: null, missing: true,
          guidance: '未检测到 cloudflared：请安装 cloudflared（macOS: brew install cloudflared；Windows: winget install Cloudflare.cloudflared），或改用局域网模式 / 填入手工配置的 wss:// 中继地址。',
        };
      }
      return { effective_mode: 'tunnel', cloudflared: cl };
    }
    return cl ? { effective_mode: 'tunnel', cloudflared: cl } : { effective_mode: 'lan', cloudflared: null };
  }

  async start({ guildId, mode = 'auto' } = {}) {
    if (!guildId) throw Object.assign(new Error('E_INVALID_ARGS: guildId required'), { code: 'E_INVALID_ARGS' });
    if (this.running) await this.stop();
    const planned = this.planMode(mode);
    if (planned.missing) {
      const missGuidance = (planned.guidance || '未检测到 cloudflared') + ' 如确需局域网明文，请显式选择 mode: "lan" 并重新通过确认弹窗批准。';
      throw Object.assign(new Error('E_CLOUDFLARED_MISSING: 未检测到 cloudflared'), { code: 'E_CLOUDFLARED_MISSING', data: { guidance: missGuidance }, guidance: missGuidance });
    }
    const effectiveMode = planned.effective_mode;
    try {
      return await this._startWithMode(guildId, mode, effectiveMode, planned.cloudflared);
    } catch (e) {
      await this.stop().catch(() => {});
      if (effectiveMode === 'tunnel') {
        const guidance = '公网加密隧道启动失败，已停止且不会静默降级为局域网明文。如确需局域网明文，请在确认弹窗中显式选择 mode: "lan" 重新审批；或检查 cloudflared 是否可正常运行。';
        const code = (e && e.code) || 'E_TUNNEL_FAILED';
        const err = Object.assign(new Error(code + ': ' + (e && e.message || 'cloudflared tunnel failed')), {
          code, data: { ...(e && e.data ? e.data : {}), guidance },
          guidance,
        });
        throw err;
      }
      throw e;
    }
  }

  async _startWithMode(guildId, requestedMode, effectiveMode, cloudflaredBin) {
    this._state = 'starting';
    this._guildId = guildId;
    this._mode = requestedMode;
    this._effectiveMode = effectiveMode;
    this._warning = null;
    this._guidance = null;
    this._fallbackFromTunnel = false;
    this._child = null;
    this._tunnelPid = null;
    const safeGuild = String(guildId).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    const dataDir = path.join(this.baseDataDir, safeGuild);
    try { this.fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }); } catch { /* relay will report */ }
    try { if (typeof this.fs.chmodSync === 'function') this.fs.chmodSync(dataDir, 0o700); } catch { /* best effort on Windows */ }
    const bindHost = effectiveMode === 'lan' ? '0.0.0.0' : '127.0.0.1';
    const adminToken = crypto.randomBytes(18).toString('base64url');
    const relay = this.createRelayImpl({
      guildId, dataDir, host: bindHost, port: 0, adminToken,
      publicOrigin: null, debug: false,
    });
    this._relay = relay;
    this._adminToken = adminToken;
    let addr;
    try {
      addr = await relay.listen(0, bindHost);
    } catch (e) {
      this._relay = null; this._state = 'stopped';
      throw Object.assign(new Error('E_HOSTED_RELAY_LISTEN: ' + (e.message || e)), { code: 'E_HOSTED_RELAY_LISTEN' });
    }
    this._localOrigin = `ws://127.0.0.1:${addr.port}`;
    this._lanAddress = this.lanAddressOverride || detectLanAddress(this.networkInterfaces());

    if (effectiveMode === 'lan') {
      const lanIp = this._lanAddress || '127.0.0.1';
      this._publicOrigin = `ws://${lanIp}:${addr.port}`;
      this._warning = 'PLAINTEXT_LAN_ONLY';
      this._guidance = this._lanAddress
        ? '当前是局域网明文 ws:// 模式，仅同一局域网设备可加入；外网访问请安装 cloudflared 自动加密隧道，或填写 wss:// 中继地址。'
        : '未发现局域网地址，当前仅本机 127.0.0.1 明文可连；外网访问请安装 cloudflared 或填写 wss:// 中继地址。';
      relay.opts.publicOrigin = this._publicOrigin;
    } else {
      let tunnelUrl;
      try {
        tunnelUrl = await this._startTunnel(cloudflaredBin, addr.port);
      } catch (e) {
        throw Object.assign(new Error((e && e.code || 'E_TUNNEL_FAILED') + ': ' + (e.message || 'cloudflared tunnel failed')), { code: (e && e.code) || 'E_TUNNEL_FAILED' });
      }
      this._publicOrigin = tunnelUrl.replace(/^https:/i, 'wss:');
      this._warning = null;
      relay.opts.publicOrigin = this._publicOrigin;
    }
    this._startedAt = Date.now();
    this._state = 'running';
    return this.snapshot();
  }

  _markTunnelFailed(message, code) {
    if (this._stopRequested || this._state !== 'running') return;
    const relay = this._relay;
    this._relay = null;
    this._child = null;
    this._tunnelPid = null;
    this._state = 'error';
    this._publicOrigin = null;
    this._localOrigin = null;
    this._warning = code || 'TUNNEL_EXITED';
    this._guidance = `cloudflared 隧道已中途退出（${message}），托管中继已停止对外服务；请重新一键开启联机，或改用自定义 wss:// 中继。`;
    if (relay) {
      try { Promise.resolve(relay.close()).catch(() => {}); } catch { /* ignore */ }
    }
    try { if (this.onStateChange) this.onStateChange(this.snapshot()); } catch { /* ignore */ }
  }

  _startTunnel(bin, port) {
    if (!bin) return Promise.reject(Object.assign(new Error('cloudflared binary missing'), { code: 'E_CLOUDFLARED_MISSING' }));
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawnImpl(bin, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], {
          stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        });
      } catch (e) {
        reject(Object.assign(new Error(e.message || 'failed to spawn cloudflared'), { code: 'E_TUNNEL_SPAWN' }));
        return;
      }
      this._child = child;
      this._tunnelPid = child.pid || null;
      let settled = false;
      let buffer = '';
      const runtimeFailure = (message, code) => {
        if (!settled) return;
        if (this._child !== child) return;
        this._markTunnelFailed(message, code);
      };
      const finish = (err, url) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try { if (child.removeListener) { child.removeListener('exit', onExit); child.removeListener('error', onError); } } catch { /* ignore */ }
          reject(err);
        } else {
          resolve(url);
        }
      };
      const scan = (chunk) => {
        buffer += String(chunk || '');
        if (buffer.length > 16000) buffer = buffer.slice(-8000);
        const m = buffer.match(/https:\/\/([a-z0-9][a-z0-9-]*\.trycloudflare\.com)/i);
        if (m) finish(null, `https://${m[1].toLowerCase()}`);
      };
      const onExit = (code, signal) => {
        if (!settled) {
          finish(Object.assign(new Error(`cloudflared exited before tunnel was ready (code ${code})`), { code: 'E_TUNNEL_EXITED' }));
          return;
        }
        runtimeFailure(`code ${code == null ? 'null' : code}, signal ${signal || 'null'}`, 'TUNNEL_EXITED');
      };
      const onError = (e) => {
        if (!settled) {
          finish(Object.assign(new Error(e && e.message || 'cloudflared spawn error'), { code: 'E_TUNNEL_SPAWN' }));
          return;
        }
        runtimeFailure(e && e.message || 'cloudflared error', 'TUNNEL_ERROR');
      };
      try {
        if (child.stdout && child.stdout.on) child.stdout.on('data', scan);
        if (child.stderr && child.stderr.on) child.stderr.on('data', scan);
        if (child.once) { child.once('exit', onExit); child.once('error', onError); }
      } catch (e) {
        finish(Object.assign(new Error(e && e.message || 'cloudflared stream error'), { code: 'E_TUNNEL_SPAWN' }));
        return;
      }
      const timer = setTimeout(() => {
        try { if (child && typeof child.kill === 'function') child.kill('SIGTERM'); } catch { /* ignore */ }
        finish(Object.assign(new Error('timed out waiting for trycloudflare.com URL'), { code: 'E_TUNNEL_TIMEOUT' }));
      }, this.tunnelTimeoutMs);
      if (timer.unref) timer.unref();
    });
  }

  stop() {
    if (this._stopping) return this._stopping;
    this._stopRequested = true;
    const run = (async () => {
      const child = this._child;
      this._child = null;
      this._tunnelPid = null;
      if (child) {
        const exitedPromise = waitChildExit(child, this.stopGraceMs);
        try { if (typeof child.kill === 'function') child.kill('SIGTERM'); } catch { /* ignore */ }
        const exited = await exitedPromise;
        if (!exited) {
          try { if (typeof child.kill === 'function') child.kill('SIGKILL'); } catch { /* ignore */ }
          await waitChildExit(child, Math.min(800, this.stopGraceMs));
        }
      }
      const relay = this._relay;
      this._relay = null;
      if (relay) {
        try { await Promise.race([relay.close(), new Promise((r) => setTimeout(r, 1500))]); } catch { /* ignore */ }
      }
      this._state = 'stopped';
      this._adminToken = null;
      this._localOrigin = null;
      this._publicOrigin = null;
      this._tunnelPid = null;
      this._warning = null;
      this._guidance = null;
    })();
    this._stopping = run.finally(() => { this._stopping = null; this._stopRequested = false; });
    return this._stopping;
  }

  stopSync() {
    const child = this._child;
    this._child = null;
    if (child) {
      try { if (typeof child.kill === 'function') child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    try { if (this._relay && typeof this._relay.close === 'function') this._relay.close(); } catch { /* ignore */ }
    this._relay = null;
    this._state = 'stopped';
    this._tunnelPid = null;
  }
}

module.exports = { HostedRelayManager, findCloudflared, detectLanAddress, COMMON_CLOUDFLARED_PATHS };
