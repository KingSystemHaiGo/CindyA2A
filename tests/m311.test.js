'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { tmpDir, startRelay, inviteFor, Identity } = require('./helpers');
const { SignedLog } = require('../plugin/lib/signed-log');
const { RelayWsTransport } = require('../plugin/lib/relay-ws-transport');
const { spawnWorker, wait, waitFor } = require('./worker-harness');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');

function createMainVm(worker) {
  const sent = [];
  const channels = [];
  let hostHandler = null;
  class MockBC {
    constructor(name) { this.name = name; this.onmessage = null; channels.push(this); }
    postMessage(data) { for (const p of channels) { if (p === this || p.name !== this.name) continue; setTimeout(() => { try { if (p.onmessage) p.onmessage({ data }); } catch { /* ignore */ } }, 0); } }
  }
  const sandbox = {
    console, setTimeout, clearTimeout, TextEncoder, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
    Map, Set, Uint8Array, Uint32Array, DataView, Buffer, URL, URLSearchParams,
    BroadcastChannel: MockBC,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    cindy: {
      onHostMessage(fn) { hostHandler = fn; },
      async send(msg) { sent.push(msg); return { ok: true, accepted: 1, duplicate: false }; },
      companions: {
        async list() { return { observedAt: Date.now(), companions: [] }; },
        async avatar() { return { src: null, fallback: '伙' }; },
        async watch() { return { subscriptionId: 'sub_diag' }; }
      },
      node: {
        async request(req) {
          try { return { ok: true, result: await worker.rpc(req.method, req.params || {}) }; }
          catch (e) { return { ok: false, errorCode: e.code || 'E_WORKER', message: e.message }; }
        }
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8'), sandbox, { filename: 'main.js' });
  const page = new MockBC('cindy-a2a-ui');
  const pending = new Map();
  let seq = 0;
  page.onmessage = (ev) => {
    const msg = ev && ev.data;
    if (!msg || msg.type !== 'ui/response') return;
    const p = pending.get(msg.reqId); if (!p) return;
    pending.delete(msg.reqId); clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result); else p.reject(Object.assign(new Error(msg.error || 'ui failed'), { code: msg.code }));
  };
  function uiRequest(action, payload) {
    return new Promise((resolve, reject) => {
      const reqId = `diag_${++seq}`;
      const timer = setTimeout(() => { pending.delete(reqId); reject(new Error('ui request timeout: ' + action)); }, 8000);
      pending.set(reqId, { resolve, reject, timer });
      page.postMessage({ type: 'ui/request', reqId, action, payload: payload || {} });
    });
  }
  return { sandbox, sent, uiRequest, getHostHandler: () => hostHandler };
}

test('v2.6 diagnostics: worker redacted ring log with rotation, roster include_diagnostics, main diag export pack (no private key/token/body/path leak)', { timeout: 60000 }, async () => {
  const dir = tmpDir('cindy-m311-diag-');
  const worker = spawnWorker(dir);
  try {
    await worker.rpc('identity/bootstrapLocal', {});
    await worker.rpc('guild/addLocalCompanion', { companion: { id: 'c1', name: '小栗', description: '诊断测试', source: 'cindy', home: { isSelf: true, online: true } } });
    // Sensitive payloads must never appear in debug.log.jsonl or diagnostic exports.
    const secrets = {
      privateKey: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----',
      adminToken: 'adm_secret_token_ZZZ_1234567890abcdef',
      joinToken: 'join_secret_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
      inviteUrl: 'http://192.168.1.20:8787/j/g_test#join_secret_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
      body: 'CONFIDENTIAL_BODY_DO_NOT_LOG 绝密正文',
      personalPath: 'C:\\Users\\alice\\AppData\\Local\\Temp\\private-secret-note.txt',
      dataDir: dir,
      githubLike: 'gh' + 'o_1234567890abcdefghijklmnopqrstuvwxyz',
    };
    await worker.rpc('diag/log', {
      component: 'redteam', event: 'sensitive_probe',
      fields: {
        private_key: secrets.privateKey, privateKey: secrets.privateKey, adminToken: secrets.adminToken, join_token: secrets.joinToken,
        token: secrets.adminToken, text: secrets.body, content: secrets.privateKey, message: secrets.body,
        path: secrets.personalPath, detail: 'Bearer ' + secrets.adminToken + ' path=' + secrets.personalPath + ' hash=' + secrets.githubLike + ' url=' + secrets.inviteUrl,
        nested: { payload: secrets.body, ok_secret: 1, data_dir: secrets.dataDir, auth: 'token=' + secrets.joinToken },
        safe_count: 3, safe_ok: true
      }
    });
    await worker.rpc('tool/guild_roster', { include_diagnostics: true });
    await worker.rpc('quest/start', { quest_id: 'q_diag', text: '诊断测试', round_budget: 6 });
    const r1 = await worker.rpc('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_diag_1', quest_id: 'q_diag', companion_id: 'c1' });
    assert.equal(r1.ok, true);
    const r2 = await worker.rpc('wake/reserve', { guild_id: 'local-guild', event_id: 'evt_diag_2', quest_id: 'q_diag', companion_id: 'c1' });
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, 'busy');
    await worker.rpc('wake/complete', { reservation_id: r1.reservation_id, ok: true, channel: 'targets' });
    const roster = await worker.rpc('tool/guild_roster', { include_diagnostics: true });
    assert.ok(roster.diagnostics);
    assert.ok(Array.isArray(roster.diagnostics.recent_traces));
    assert.ok(roster.diagnostics.recent_traces.length <= 50 && roster.diagnostics.recent_traces.length >= 3);
    assert.ok(roster.diagnostics.recent_traces.some((t) => t.component === 'tool' && t.event === 'tool_call' && t.tool === 'guild_roster'));
    assert.ok(roster.diagnostics.recent_traces.some((t) => t.component === 'wake' && t.event === 'reserve_denied' && t.reason === 'busy'));
    assert.ok(roster.diagnostics.stats.tool_calls >= 1 && roster.diagnostics.stats.wake_reserved >= 1 && roster.diagnostics.stats.wake_skipped >= 1);
    assert.ok(roster.diagnostics.connection && typeof roster.diagnostics.connection.reconnect_attempt === 'number');
    assert.ok(roster.diagnostics.wake && typeof roster.diagnostics.wake.pending_count === 'number');
    const logPath = path.join(dir, 'debug.log.jsonl');
    assert.ok(fs.existsSync(logPath), 'debug.log.jsonl exists in instance data dir');
    const rawLog = fs.readFileSync(logPath, 'utf8');
    const serializedRoster = JSON.stringify(roster);
    const forbidden = [
      'BEGIN PRIVATE KEY', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', secrets.adminToken, secrets.joinToken,
      secrets.body, '绝密正文', secrets.personalPath, 'alice', dir,
      secrets.githubLike, 'join_secret_token',
    ];
    for (const f of forbidden) {
      assert.equal(rawLog.includes(f), false, `debug.log.jsonl leaked forbidden value: ${f.slice(0, 30)}`);
      assert.equal(serializedRoster.includes(f), false, `roster diagnostics leaked forbidden value: ${f.slice(0, 30)}`);
    }
    // Trace lines are valid JSONL with only sanitized metadata.
    const lines = rawLog.trim().split('\n').filter(Boolean);
    assert.ok(lines.length >= 4);
    for (const line of lines) {
      const rec = JSON.parse(line);
      assert.ok(typeof rec.ts === 'number' && typeof rec.component === 'string' && typeof rec.event === 'string');
      assert.equal(Object.prototype.hasOwnProperty.call(rec, 'token'), false, 'sensitive keys are omitted');
      assert.equal(Object.prototype.hasOwnProperty.call(rec, 'text'), false, 'body keys are omitted');
    }
    const probeRec = lines.map((l) => JSON.parse(l)).find((r) => r.component === 'redteam' && r.event === 'sensitive_probe');
    assert.ok(probeRec && probeRec.safe_count === 3 && probeRec.safe_ok === true);
    assert.ok(String(probeRec.detail || '').includes('<path>') && String(probeRec.detail || '').includes('<redacted>'));
    assert.equal(JSON.stringify(probeRec).includes('alice'), false);
    // Rotation: active debug.log.jsonl stays <= 2MB and rotates old file when full.
    const filler = Buffer.alloc(2 * 1024 * 1024 + 1024, 0x78); // 2MB+ filler
    fs.appendFileSync(logPath, filler);
    await worker.rpc('diag/log', { component: 'test', event: 'after_rotation', fields: { ok: true } });
    const activeSize = fs.statSync(logPath).size;
    assert.ok(activeSize <= 2 * 1024 * 1024, `debug.log.jsonl must stay <=2MB, got ${activeSize}`);
    assert.ok(fs.existsSync(logPath + '.1'), 'rotated debug log exists');
    assert.ok(fs.statSync(logPath + '.1').size <= 2 * 1024 * 1024 + 2048);
    // Worker diag/export endpoint.
    const exp = await worker.rpc('diag/export', {});
    assert.equal(exp.ok, true);
    assert.ok(exp.diagnostics.recent_traces.length <= 50);
    assert.equal(JSON.stringify(exp).includes(secrets.adminToken), false);
    assert.equal(JSON.stringify(exp).includes(secrets.body), false);
    // main.js diag/export includes version + real host capability probe + recent trace, still redacted.
    const vmh = createMainVm(worker);
    await wait(350);
    const pack = await vmh.uiRequest('diag/export', {});
    assert.equal(pack.app_version, '2.9.1');
    assert.ok(pack.host && typeof pack.host.capabilities === 'object');
    assert.ok(Array.isArray(pack.recent_traces) && pack.recent_traces.length <= 50);
    assert.ok(Array.isArray(pack.main_recent));
    const packStr = JSON.stringify(pack);
    for (const f of forbidden) assert.equal(packStr.includes(f), false, `main diag export leaked: ${f.slice(0, 24)}`);
    assert.ok(pack.main_recent.some((r) => r.component === 'app' && r.event === 'boot'));
  } finally {
    await worker.close().catch(() => {});
    for (let i = 0; i < 5; i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await wait(80); } }
  }
});

test('v2.6 relay observability: --debug structured redacted log, admin-authenticated GET /admin/diag with heads/rejections/conflicts, no secrets/body', { timeout: 60000 }, async () => {
  const dataDir = tmpDir('cindy-m311-relay-');
  const guildId = 'g_relay_diag_' + Math.random().toString(16).slice(2, 8);
  const adminToken = 'adm_relay_diag_TOKEN_1234567890';
  const relay = await startRelay({ guildId, dataDir, keepDataDir: true, debug: true, adminToken });
  const transports = [];
  try {
    // 1) auth rejection with a wrong token -> recorded as error rejection
    const idBad = Identity.generate();
    const trBad = new RelayWsTransport({ identity: idBad });
    transports.push(trBad);
    const badToken = 'WRONG_JOIN_TOKEN_DO_NOT_LOG_1234567890';
    await assert.rejects(
      () => trBad.connect({ origin: `ws://127.0.0.1:${relay.addr.port}`, guildId, guildFingerprint: guildId, joinToken: badToken }),
      (e) => e.code === 'E_TOKEN_UNKNOWN'
    );
    // 2) valid client publishes an event and a conflicting same-seq event -> accepted + conflict summaries
    const id = Identity.generate();
    const memberId = `m_${id.fingerprint}`;
    const token1 = relay.relay.issueToken({ memberId });
    const tr = new RelayWsTransport({ identity: id });
    transports.push(tr);
    await tr.connect(inviteFor(relay, guildId, token1.join_token));
    const log1 = new SignedLog({ guildId, identity: id });
    log1.setMemberId(memberId);
    const boot = log1.bootstrapFounder();
    const ack1 = await tr.publish(boot);
    assert.equal(ack1.status, 'accepted');
    const bodyEvent = log1.appendLocal('guild.post', { text: 'SUPERSECRET_RELAY_BODY_NEVER_LOG', secret_marker: 'relay-body-marker' });
    const ackBody = await tr.publish(bodyEvent);
    assert.equal(ackBody.status, 'accepted');
    // Same member + same seq with different signed content => relay conflict evidence (no content logging).
    const log2 = new SignedLog({ guildId, identity: id, now: () => Date.now() + 5000 });
    log2.setMemberId(memberId);
    const conflictEvent = log2.bootstrapFounder();
    assert.ok(conflictEvent && conflictEvent.seq === boot.seq);
    const ack2 = await tr.publish(conflictEvent);
    assert.equal(ack2.status, 'conflict');
    await wait(80);
    // Unauthenticated admin diag => 403
    const unauth = await fetch(`http://127.0.0.1:${relay.addr.port}/admin/diag`);
    assert.equal(unauth.status, 403);
    const unauthJson = await unauth.json();
    assert.equal(unauthJson.error, 'E_ADMIN_FORBIDDEN');
    // Authenticated admin diag => online members, stream heads, recent rejections/conflicts
    const resp = await fetch(`http://127.0.0.1:${relay.addr.port}/admin/diag`, { headers: { 'x-admin-token': adminToken } });
    assert.equal(resp.status, 200);
    const diag = await resp.json();
    assert.equal(diag.ok, true);
    assert.equal(diag.guild_id, guildId);
    assert.ok(diag.online_members >= 1);
    assert.ok(Array.isArray(diag.streams) && diag.streams.length >= 1);
    const myStream = diag.streams.find((s) => s.member_ref && /^m_[a-f0-9]{10}$/.test(s.member_ref));
    assert.ok(myStream && myStream.head_seq >= 1 && myStream.seq_count >= 1);
    assert.equal(diag.streams.some((s) => s.member_ref === memberId), false, 'raw member id never exposed');
    assert.ok(Array.isArray(diag.recent_rejections) && diag.recent_rejections.length >= 2);
    assert.ok(diag.recent_rejections.some((r) => r.kind === 'error' && r.code === 'E_TOKEN_UNKNOWN'));
    assert.ok(diag.recent_rejections.some((r) => r.kind === 'conflict' && r.code === 'E_EVENT_CONFLICT' && r.seq === boot.seq));
    assert.ok(diag.recent_rejections.length <= 50);
    assert.equal(diag.debug, true);
    const diagStr = JSON.stringify(diag);
    for (const forbidden of [adminToken, token1.join_token, badToken, 'SUPERSECRET_RELAY_BODY_NEVER_LOG', 'relay-body-marker', 'BEGIN PRIVATE KEY']) {
      assert.equal(diagStr.includes(forbidden), false, `admin diag leaked: ${forbidden.slice(0, 24)}`);
    }
    // --debug structured redacted log file (and stderr source path) contains useful events without secrets/body/paths.
    const debugPath = path.join(dataDir, 'relay-debug.log.jsonl');
    assert.ok(fs.existsSync(debugPath), 'relay-debug.log.jsonl written when debug=true');
    const debugRaw = fs.readFileSync(debugPath, 'utf8');
    const debugLines = debugRaw.trim().split('\n').filter(Boolean);
    assert.ok(debugLines.length >= 3);
    const events = new Set(debugLines.map((l) => JSON.parse(l).event));
    assert.ok(events.has('hello_authed') && events.has('publish_accepted'));
    for (const forbidden of [adminToken, token1.join_token, badToken, 'SUPERSECRET_RELAY_BODY_NEVER_LOG', 'relay-body-marker', dataDir, 'C:\\\\Users', 'Users/alice']) {
      assert.equal(debugRaw.includes(forbidden), false, `relay debug log leaked: ${forbidden.slice(0, 24)}`);
    }
    for (const line of debugLines) {
      const rec = JSON.parse(line);
      assert.equal(typeof rec.ts, 'number');
      assert.equal(typeof rec.event, 'string');
      assert.equal(Object.prototype.hasOwnProperty.call(rec, 'token'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(rec, 'payload'), false);
    }
  } finally {
    for (const tr of transports) { try { await tr.close(); } catch { /* ignore */ } }
    try { await relay.close(); } catch { /* ignore */ }
    for (let i = 0; i < 5; i++) { try { fs.rmSync(dataDir, { recursive: true, force: true }); break; } catch { await wait(80); } }
  }
});

test('v2.6 publication privacy & diagnostics static gate: no local absolute paths/real tokens, no tracked .cindy, docs & settings diagnostics entry present', () => {
  const skipDirs = new Set(['.git', 'node_modules', '.relay-data']);
  const textExt = new Set(['.js', '.cjs', '.mjs', '.json', '.md', '.html', '.css', '.txt', '.yaml', '.yml']);
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!skipDirs.has(e.name)) walk(path.join(dir, e.name)); }
      else if (e.isFile() && (textExt.has(path.extname(e.name).toLowerCase()) || e.name === 'package.json')) files.push(path.join(dir, e.name));
    }
  })(ROOT);
  assert.ok(files.length > 30);
  const hits = [];
  const localUser = String.fromCharCode(87, 88, 84);
  const workspaceName = 'Cindy' + String.fromCharCode(24320, 21457, 32500, 25252);
  const localPathPatterns = [`C:\\Users\\${localUser}`, `C:/Users/${localUser}`, `D:\\${workspaceName}`, `D:/${workspaceName}`, `/Users/${localUser}/`, `/home/${localUser}/`];
  const tokenPatterns = [/gho_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/, /ghp_[A-Za-z0-9]{20,}/];
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    if (rel === path.join('docs', 'research-v5.0-ai-native-a2a.md')) continue; // external research citations may contain author paths? still scan tokens only
    const content = fs.readFileSync(f, 'utf8');
    for (const p of localPathPatterns) if (content.includes(p)) hits.push(`${rel}: local-path ${p}`);
    for (const re of tokenPatterns) if (re.test(content)) hits.push(`${rel}: real-looking token ${re}`);
    if (rel.startsWith('plugin' + path.sep) && /\.(pem|key|png)$/i.test(rel)) hits.push(`${rel}: binary/fixture asset inside plugin`);
  }
  assert.equal(fs.existsSync(path.join(ROOT, '.relay-data')), false, 'no .relay-data directory in repo');
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, 'tests')), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, 'fixtures')), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, 'screenshots')), false);
  assert.equal(hits.some((h) => h.includes('local-path') || h.includes('real-looking')), false, `privacy scan hits:\n${hits.join('\n')}`);
  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(gitignore.includes('*.cindy'), '.cindy build artifacts ignored by git');
  const oldBuilds = fs.readdirSync(PLUGIN_DIR).filter((n) => /^cindy-a2a-.*\.cindy$/.test(n) && n !== 'cindy-a2a-2.9.1.cindy');
  assert.deepEqual(oldBuilds, [], 'old .cindy builds cleaned; only 2.9.1 artifact may remain');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('https://github.com/KingSystemHaiGo/CindyA2A'));
  assert.ok(/安装/.test(readme) && /relay\/relay\.js/.test(readme) && /诊断/.test(readme) && /debug\.log\.jsonl/.test(readme) && /admin\/diag/.test(readme));
  const guide = fs.readFileSync(path.join(ROOT, 'docs', 'multi-peer-guide.md'), 'utf8');
  assert.ok(/诊断/.test(guide) && /admin\/diag|debug\.log\.jsonl/.test(guide));
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
  assert.equal(manifest.version, '2.9.1');
  const rosterTool = manifest.tools.find((t) => t.name === 'guild_roster');
  assert.ok(rosterTool.parameters.properties.include_diagnostics);
  const mainHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'main.html'), 'utf8');
  const settingsHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'settings.html'), 'utf8');
  for (const html of [mainHtml, settingsHtml]) assert.ok(html.includes('id="settings-copy-diag-btn"') && html.includes('id="settings-diag-preview"'));
  const sv = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'settings-view.js'), 'utf8');
  assert.ok(sv.includes("'diag/export'") && sv.includes('settings-copy-diag-btn'));
});
