#!/usr/bin/env node
'use strict';
// CindyA2A resident Node worker (M2B).
// JSON-RPC 2.0 stdio server wiring the M2A protocol/security engine to the
// plugin sandbox (main.js), the mainView UI bridge and the 7 Agent tools.
// stdout is reserved for JSON-RPC lines; diagnostics go to stderr only.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const readline = require('node:readline');

const { Identity } = require('../lib/identity');
const { canonicalize, jcsHash, sha256Hex } = require('../lib/jcs');
const { scan: dlpScan } = require('../lib/dlp');
const { parseInvite } = require('../lib/invite');
const { validateRelayOrigin, spkiFingerprintFromCert } = require('../lib/origin-validator');
const { SignedLog } = require('../lib/signed-log');
const { RelayWsTransport } = require('../lib/relay-ws-transport');
const { SyncEngine } = require('../lib/sync-engine');
const { IngressQuarantine } = require('../lib/quarantine');
const { QuotaGovernor, PresenceManager } = require('../lib/governor');
const { initialState, reduce, validateAnchor, commitHashFor } = require('../lib/state-machine');
const { validateAssertion } = require('../lib/assertions');
const { validateVerificationReceipt } = require('../lib/receipts');
const { AtomicMemoryStore } = require('../lib/memory');
const { loadOrCreateIdentity } = require('./identity-store');

const ROUTINE_TYPES = Object.freeze({
  'quest.created': ['guild_id', 'quest_id', 'to_member_id'],
  'round.advanced': ['guild_id', 'quest_id', 'round', 'phase', 'next_member', 'to_member_id'],
  'ask.peer': ['guild_id', 'quest_id', 'to_member_id', 'ask_id'],
  'human.needed': ['guild_id', 'quest_id', 'need_id'],
  'human.decision': ['guild_id', 'quest_id', 'decision_id'],
  'human.constraint': ['guild_id', 'quest_id', 'constraint_seq'],
});

const DEFAULT_CONFIG = {
  guildId: 'local-guild',
  memberId: null,
  bannedWords: [],
  hourlyLimit: 15,
  cooldownMs: 20000,
  readOnlyWhitelist: [],
  partners: [],
  relay: null,
  wallClockMs: 30 * 60 * 1000,
};

function resolveDataDir(options = {}) {
  const explicit = options.dataDir || process.env.CINDY_A2A_DATA_DIR;
  if (explicit) return path.resolve(explicit);
  const base = path.join(os.homedir(), '.cindy-a2a');
  const scope = process.env.CINDY_GHOST_INSTANCE_ID || process.env.CINDY_INSTANCE_ID ||
    process.env.CINDY_OWNER_ID || process.env.CINDY_GHOST_ID || 'cindy-a2a';
  const safe = String(scope).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'cindy-a2a';
  return path.join(base, safe);
}

class PluginError extends Error {
  constructor(code, message, data = {}) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function fail(code, message, extra = {}) {
  throw new PluginError(code, message, extra);
}

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function expectObject(v, label) {
  if (!isPlainObject(v)) fail('E_INVALID_ARGS', `${label} must be an object`);
  return v;
}

function checkKeys(obj, allowed, label) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) fail('E_INVALID_ARGS', `unexpected field ${label}.${k}`);
  }
}

function reqString(obj, key, { min = 1, max = 8000, pattern = null } = {}) {
  const v = obj[key];
  if (typeof v !== 'string') fail('E_INVALID_ARGS', `${key} must be a string`);
  if (v.length < min) fail('E_INVALID_ARGS', `${key} must be at least ${min} characters`);
  if (v.length > max) fail('E_INVALID_ARGS', `${key} must be at most ${max} characters`);
  if (pattern && !pattern.test(v)) fail('E_INVALID_ARGS', `${key} has invalid format`);
  return v;
}

function optString(obj, key, { max = 8000 } = {}) {
  if (obj[key] === undefined) return undefined;
  if (typeof obj[key] !== 'string') fail('E_INVALID_ARGS', `${key} must be a string`);
  if (obj[key].length > max) fail('E_INVALID_ARGS', `${key} must be at most ${max} characters`);
  return obj[key];
}

function optInt(obj, key, { min = -Infinity, max = Infinity } = {}) {
  if (obj[key] === undefined) return undefined;
  if (!Number.isInteger(obj[key]) || obj[key] < min || obj[key] > max) {
    fail('E_INVALID_ARGS', `${key} must be an integer between ${min} and ${max}`);
  }
  return obj[key];
}

function clampStr(v, max) {
  const s = typeof v === 'string' ? v : String(v ?? '');
  return s.length > max ? s.slice(0, max) : s;
}

function writeJsonAtomic(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode); } catch { /* best effort on Windows */ }
}

function readJsonFile(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

async function postJsonPinned(urlStr, headers, payload, opts = {}) {
  const u = new URL(urlStr);
  const isHttps = u.protocol === 'https:';
  const host = u.hostname;
  const port = Number(u.port || (isHttps ? 443 : 80));
  const body = JSON.stringify(payload === undefined ? {} : payload);
  let socket = null;
  if (isHttps) {
    socket = await new Promise((resolve, reject) => {
      const s = tls.connect({ host, port, servername: host, rejectUnauthorized: false });
      const timer = setTimeout(() => { try { s.destroy(); } catch { /* ignore */ } reject(Object.assign(new Error('E_RELAY_TIMEOUT: tls connect timed out'), { code: 'E_RELAY_TIMEOUT' })); }, opts.timeoutMs || 5000);
      s.once('secureConnect', () => {
        clearTimeout(timer);
        try {
          const cert = s.getPeerCertificate(true);
          const raw = cert && (cert.raw || cert);
          const fp = raw ? spkiFingerprintFromCert(raw) : null;
          if (!fp || !fp.canonical || !opts.expectedSpki || fp.canonical !== opts.expectedSpki) {
            s.destroy();
            reject(Object.assign(new Error('E_SPKI_MISMATCH: relay certificate SPKI pin mismatch'), { code: 'E_SPKI_MISMATCH' }));
            return;
          }
          resolve(s);
        } catch (e) { s.destroy(); reject(e); }
      });
      s.once('error', (e) => { clearTimeout(timer); reject(e); });
    });
  }
  return new Promise((resolve, reject) => {
    const mod = isHttps ? https : http;
    const reqOpts = {
      host, port, path: u.pathname + u.search, method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    };
    if (socket) reqOpts.createConnection = () => socket;
    const req = mod.request(reqOpts, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(data || '{}'); } catch { json = {}; }
        resolve({ status: res.statusCode || 0, json, text: data });
      });
    });
    req.setTimeout(opts.timeoutMs || 5000, () => req.destroy(Object.assign(new Error('E_RELAY_TIMEOUT: relay request timed out'), { code: 'E_RELAY_TIMEOUT' })));
    req.on('error', reject);
    req.end(body);
  });
}

class WorkerCore {
  constructor(options = {}) {
    this.dataDir = resolveDataDir(options);
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.dataDir, 0o700); } catch { /* best effort on Windows */ }
    this.statePath = path.join(this.dataDir, 'state.json');
    this.identityFile = path.join(this.dataDir, 'identity_key');
    this.now = options.now || (() => Date.now());
    this.emitNotification = options.emitNotification || (() => {});
    this.collectedNotifications = [];
    this.state = readJsonFile(this.statePath, {}) || {};
    this.config = { ...DEFAULT_CONFIG, ...(this.state.config || {}) };
    this.identity = null;
    this.identitySource = null;
    this.identityBoundary = null;
    this.log = null;
    this.transport = null;
    this.engine = null;
    this.memory = new AtomicMemoryStore({ now: this.now });
    if (this.state.memory) this.memory.importState(this.state.memory);
    this.quests = new Map(Object.entries(this.state.quests || {}));
    this.artifacts = new Map(Object.entries(this.state.artifacts || {}));
    this.proposals = new Map(Object.entries(this.state.proposals || {}));
    this.inbox = Array.isArray(this.state.inbox) ? this.state.inbox : [];
    this.notifiedEvents = new Map(Object.entries(this.state.notifiedEvents || {}));
    this.usedGestures = new Set(Array.isArray(this.state.usedGestures) ? this.state.usedGestures : []);
    this.readState = this.state.readState || { last_read_at: 0 };
    this.validationErrors = Array.isArray(this.state.validationErrors) ? this.state.validationErrors.slice(-50) : [];
    this._pendingBlindChecks = new Set();
    this._deadlineInFlight = new Set();
    this.routineStatus = this.state.routineStatus || { listening: false, status: 'disconnected' };
    this.guilds = this.state.guilds && typeof this.state.guilds === 'object' ? this.state.guilds : {};
    this.passport = this.state.passport && typeof this.state.passport === 'object' && !Array.isArray(this.state.passport) ? this.state.passport : {};
    this.localPresence = this.state.localPresence || 'active';
    this._relayLeaving = false;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._reconnectNextAt = null;
    this._lastReconnectError = null;
    this.companions = [];
    this.presence = new PresenceManager({ now: this.now, quorum: 2 });
    this.quarantine = new IngressQuarantine({ now: this.now });
    this.governor = new QuotaGovernor({ now: this.now, limits: { memberPerHour: this.config.hourlyLimit } });
    this.state.routine = this.routineStatus;
    this._initialized = false;
    this._notificationSeq = 0;
    this._ensureGuildRegistry();
    this._migratePassport();
  }

  _ensureGuildRegistry() {
    if (!this.guilds || typeof this.guilds !== 'object') this.guilds = {};
    const activeId = this.config.guildId || 'local-guild';
    if (!this.guilds[activeId]) {
      const squads = this.state.squads || [{ id: `sq_${sha256Hex(activeId).slice(0, 8)}`, name: '核心小组' }];
      this.guilds[activeId] = {
        id: activeId,
        name: this.config.guildName || (activeId === 'local-guild' ? '我的公会' : activeId),
        kind: this.config.relay ? 'relay' : 'local',
        createdAt: this.now(),
        squads,
        member_profiles: {},
        context: null,
      };
    }
    for (const g of Object.values(this.guilds)) {
      if (!Array.isArray(g.squads) || g.squads.length === 0) {
        g.squads = [{ id: `sq_${sha256Hex(String(g.id || 'g')).slice(0, 8)}`, name: '核心小组' }];
      }
      if (!g.member_profiles || typeof g.member_profiles !== 'object') g.member_profiles = {};
      // M3.7 migration: per-guild local companions array; legacy guilds without it start empty.
      if (!Array.isArray(g.local_companions)) {
        if (g.local_companions && typeof g.local_companions === 'object') g.local_companions = Object.values(g.local_companions);
        else g.local_companions = [];
      }
      g.local_companions = g.local_companions.map((raw) => this._normalizeLocalCompanion(raw)).filter(Boolean);
      if (!g.agent_cards || typeof g.agent_cards !== 'object' || Array.isArray(g.agent_cards)) {
        if (Array.isArray(g.agent_cards)) {
          const m = {};
          for (const c of g.agent_cards) if (c && c.agent_id) m[c.agent_id] = c;
          g.agent_cards = m;
        } else g.agent_cards = {};
      }
      if (!Array.isArray(g.pending_cards)) g.pending_cards = [];
    }
    return this.guilds[activeId];
  }

  _localCompanionMemberId(id) {
    return `lc_${sha256Hex(String(id)).slice(0, 16)}`;
  }

  _normalizeLocalCompanion(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 160) : (typeof raw.companion_id === 'string' && raw.companion_id ? raw.companion_id.slice(0, 160) : null);
    if (!id) return null;
    const name = typeof raw.name === 'string' && raw.name.trim() ? clampStr(raw.name.trim(), 80) : '伙伴';
    const src = raw.avatar && typeof raw.avatar === 'object' && typeof raw.avatar.src === 'string' && raw.avatar.src.startsWith('data:image/') && raw.avatar.src.length <= 200000 ? raw.avatar.src : null;
    const fallback = raw.avatar && typeof raw.avatar === 'object' && typeof raw.avatar.fallback === 'string' && raw.avatar.fallback ? clampStr(raw.avatar.fallback, 4) : Array.from(name)[0] || '伴';
    const actRaw = raw.activity && typeof raw.activity === 'object' ? raw.activity : {};
    return {
      id,
      companion_id: typeof raw.companion_id === 'string' && raw.companion_id ? raw.companion_id.slice(0, 160) : (raw.source === 'cindy' ? id : null),
      member_id: this._localCompanionMemberId(id),
      name,
      description: typeof raw.description === 'string' ? clampStr(raw.description, 300) : '',
      role: raw.role === 'admin' ? 'admin' : 'member',
      status: raw.status === 'paused' ? 'paused' : 'active',
      source: raw.source === 'cindy' ? 'cindy' : 'custom',
      avatar: { src, fallback },
      online: raw.online === false ? false : true,
      host_status: typeof raw.host_status === 'string' ? clampStr(raw.host_status, 32) : (typeof raw.status === 'string' && raw.status !== 'paused' && raw.status !== 'active' ? clampStr(raw.status, 32) : 'idle'),
      activity: {
        phase: typeof actRaw.phase === 'string' ? clampStr(actRaw.phase, 32) : 'idle',
        workingPhase: typeof actRaw.workingPhase === 'string' ? clampStr(actRaw.workingPhase, 40) : null,
        summary: typeof actRaw.summary === 'string' ? clampStr(actRaw.summary, 200) : null,
      },
      added_at: typeof raw.added_at === 'number' ? raw.added_at : this.now(),
      updated_at: typeof raw.updated_at === 'number' ? raw.updated_at : this.now(),
    };
  }

  _passportKey(companionId) { return String(companionId || ''); }

  _cardPayloadFor(lc, stateOverride = null) {
    const ownerId = this.log?.memberId || this.config.memberId || null;
    const fp = this.identity ? String(this.identity.fingerprint || '').slice(0, 16) : null;
    const state = stateOverride || (lc.status === 'paused' ? 'paused' : 'active');
    return {
      card_id: `card_${String(lc.member_id || this._localCompanionMemberId(lc.id)).slice(3)}`,
      agent_id: lc.member_id || this._localCompanionMemberId(lc.id),
      companion_id: lc.companion_id || lc.id,
      name: lc.name,
      specialty: lc.description || '',
      description: lc.description || '',
      avatar_glyph: (lc.avatar && lc.avatar.fallback) || Array.from(String(lc.name || '伴'))[0] || '伴',
      owner_member_id: ownerId,
      owner_fingerprint: fp,
      state,
    };
  }

  _cardObjectFromPayload(payload, extra = {}) {
    if (!payload || typeof payload !== 'object' || !payload.agent_id) return null;
    return {
      card_id: typeof payload.card_id === 'string' ? payload.card_id.slice(0, 80) : `card_${String(payload.agent_id).slice(0, 24)}`,
      agent_id: clampStr(String(payload.agent_id), 120),
      companion_id: payload.companion_id ? clampStr(String(payload.companion_id), 160) : null,
      name: clampStr(String(payload.name || '伙伴'), 80),
      specialty: clampStr(String(payload.specialty || payload.description || ''), 300),
      description: clampStr(String(payload.description || payload.specialty || ''), 300),
      avatar_glyph: clampStr(String(payload.avatar_glyph || Array.from(String(payload.name || '伴'))[0] || '伴'), 4),
      owner_member_id: payload.owner_member_id ? clampStr(String(payload.owner_member_id), 120) : null,
      owner_fingerprint: payload.owner_fingerprint ? clampStr(String(payload.owner_fingerprint), 32) : null,
      state: payload.state === 'removed' ? 'removed' : payload.state === 'paused' ? 'paused' : 'active',
      updated_at: this.now(),
      ...extra,
    };
  }

  _migratePassport() {
    for (const g of Object.values(this.guilds)) {
      for (const lc of (g.local_companions || [])) {
        const pid = this._passportKey(lc.companion_id || lc.id);
        const prev = this.passport[pid];
        if (!prev) {
          this.passport[pid] = {
            companion_id: lc.companion_id || lc.id,
            allowed: true,
            guild_ids: [g.id],
            name: lc.name,
            description: lc.description,
            avatar_glyph: (lc.avatar && lc.avatar.fallback) || '伴',
            source: lc.source || 'cindy',
            updated_at: this.now(),
          };
        } else {
          if (!Array.isArray(prev.guild_ids)) prev.guild_ids = [];
          if (prev.allowed !== false && !prev.guild_ids.includes(g.id)) prev.guild_ids.push(g.id);
        }
      }
    }
    for (const pid of Object.keys(this.passport)) {
      const e = this.passport[pid];
      if (!e || typeof e !== 'object') { delete this.passport[pid]; continue; }
      if (!Array.isArray(e.guild_ids)) e.guild_ids = [];
      e.guild_ids = e.guild_ids.filter((id) => !!this.guilds[id]);
      e.allowed = e.allowed === true;
      e.companion_id = e.companion_id || pid;
    }
    // Publish local cards locally into agent_cards maps (event publishing happens on write/switch).
    for (const g of Object.values(this.guilds)) {
      for (const lc of (g.local_companions || [])) {
        const payload = this._cardPayloadFor(lc);
        const card = this._cardObjectFromPayload(payload, { local: true });
        if (card) g.agent_cards[card.agent_id] = { ...(g.agent_cards[card.agent_id] || {}), ...card };
      }
    }
  }

  async _publishAgentCard(lc, stateOverride = null) {
    const meta = this._activeGuildMeta();
    const payload = this._cardPayloadFor(lc, stateOverride);
    const card = this._cardObjectFromPayload(payload, { local: true });
    if (!card) return null;
    meta.agent_cards[card.agent_id] = card;
    try {
      const ev = await this._appendEvent('agent.card', payload, { agentSurface: true, ts: this.now() });
      card.event_id = ev.event_id;
      meta.agent_cards[card.agent_id] = card;
      this._saveState();
      this._emitStateChanged();
      return ev;
    } catch (e) {
      this._recordValidationError(e.code || 'E_CARD_EVENT', e.message);
      this._saveState();
      return null;
    }
  }

  async _flushPendingCards() {
    const meta = this._activeGuildMeta();
    const pending = Array.isArray(meta.pending_cards) ? meta.pending_cards.slice() : [];
    if (!pending.length) return 0;
    meta.pending_cards = [];
    let n = 0;
    for (const lc of (meta.local_companions || [])) {
      const ev = await this._publishAgentCard(lc);
      if (ev) n++;
    }
    this._saveState();
    return n;
  }

  _passportFor(companionId) {
    const pid = this._passportKey(companionId);
    return this.passport[pid] || null;
  }

  _syncPassportEntry(lc, guildId, allowed) {
    const pid = this._passportKey(lc.companion_id || lc.id);
    const prev = this.passport[pid] || { companion_id: lc.companion_id || lc.id, guild_ids: [] };
    const guilds = new Set(Array.isArray(prev.guild_ids) ? prev.guild_ids : []);
    if (allowed) guilds.add(guildId); else guilds.delete(guildId);
    this.passport[pid] = {
      ...prev,
      companion_id: lc.companion_id || lc.id,
      allowed: guilds.size > 0 ? true : (allowed && guilds.size === 0 ? true : false),
      guild_ids: [...guilds],
      name: lc.name,
      description: lc.description,
      avatar_glyph: (lc.avatar && lc.avatar.fallback) || '伴',
      source: lc.source || prev.source || 'cindy',
      updated_at: this.now(),
    };
    return this.passport[pid];
  }

  _activeGuildMeta() {
    return this._ensureGuildRegistry();
  }

  _contextSnapshot() {
    return {
      guildName: this.config.guildName || this._activeGuildMeta().name,
      relay: this.config.relay ? { ...this.config.relay } : null,
      events: this.log ? this.log.allEvents() : [],
      memory: this.memory.exportState(),
      quests: Object.fromEntries(this.quests),
      artifacts: Object.fromEntries(this.artifacts),
      proposals: Object.fromEntries(this.proposals),
      inbox: this.inbox,
      notifiedEvents: Object.fromEntries(this.notifiedEvents),
      readState: { ...this.readState },
      validationErrors: this.validationErrors.slice(-50),
      routineStatus: { ...this.routineStatus },
    };
  }

  _saveActiveContextToMeta() {
    const meta = this._activeGuildMeta();
    meta.context = this._contextSnapshot();
    meta.kind = this.config.relay ? 'relay' : (meta.kind || 'local');
    meta.name = this.config.guildName || meta.name;
  }

  _unreadFromContext(ctx) {
    if (!ctx) return 0;
    const since = (ctx.readState && ctx.readState.last_read_at) || 0;
    let n = 0;
    for (const x of (ctx.inbox || [])) {
      if ((x.status === 'pending' || x.status === 'failed') && (x.created_at || 0) > since) n++;
    }
    for (const p of Object.values(ctx.proposals || {})) {
      if (p.status === 'pending' && (p.created_at || 0) > since) n++;
    }
    for (const q of Object.values(ctx.quests || {})) {
      for (const need of ((q.state && q.state.needs_human) || [])) {
        if (!need.resolved && (need.created_at || 0) > since) n++;
      }
    }
    return n;
  }

  _applyContext(ctx, guildId) {
    const meta = this.guilds[guildId] || this._ensureGuildRegistry();
    ctx = ctx || {};
    this.config.guildId = guildId;
    this.config.guildName = ctx.guildName || meta.name || '我的公会';
    this.config.relay = ctx.relay ? { ...ctx.relay } : null;
    const memberId = this.config.memberId || (this.identity ? `m_${this.identity.fingerprint}` : null);
    const log = new SignedLog({ guildId, identity: this.identity, now: this.now });
    if (memberId) log.setMemberId(memberId);
    const events = Array.isArray(ctx.events) ? ctx.events : [];
    if (events.length) {
      const admissions = events.filter((e) => e.type === 'member.admitted');
      const rest = events.filter((e) => e.type !== 'member.admitted')
        .sort((a, b) => (a.member_id === b.member_id ? a.seq - b.seq : String(a.member_id).localeCompare(String(b.member_id))));
      for (const ev of [...admissions, ...rest]) log.ingest(ev, { evidence: true });
    }
    log.onWithholdSuspect = () => this._emitStateChanged();
    log.onEquivocation = () => this._emitStateChanged();
    this.log = log;
    this.memory = new AtomicMemoryStore({ now: this.now });
    if (ctx.memory) this.memory.importState(ctx.memory);
    this.quests = new Map(Object.entries(ctx.quests || {}));
    this.artifacts = new Map(Object.entries(ctx.artifacts || {}));
    this.proposals = new Map(Object.entries(ctx.proposals || {}));
    this.inbox = Array.isArray(ctx.inbox) ? ctx.inbox : [];
    this.notifiedEvents = new Map(Object.entries(ctx.notifiedEvents || {}));
    this.readState = ctx.readState || { last_read_at: 0 };
    this.validationErrors = Array.isArray(ctx.validationErrors) ? ctx.validationErrors : [];
    this.routineStatus = ctx.routineStatus || { listening: false, status: 'disconnected' };
    this.transport = null;
    this.engine = null;
    this.presence = new PresenceManager({ now: this.now, quorum: 2 });
    if (log.memberId) {
      this.presence.addMember(log.memberId, { now: this.now() });
      if (this.localPresence === 'afk') this.presence.members.get(log.memberId).status = 'afk';
    }
  }

  _guildSummaries() {
    const activeId = this.config.guildId;
    const out = [];
    for (const g of Object.values(this.guilds)) {
      let unread = 0;
      if (g.id === activeId) unread = this._computeUnread();
      else if (g.context) unread = this._unreadFromContext(g.context);
      let conn = 'local';
      if (g.id === activeId) {
        if (!this.engine) conn = this.config.relay ? 'disconnected' : 'local';
        else conn = this.engine.connected ? 'connected' : (this._reconnectTimer ? 'reconnecting' : (this.transport?.state || 'disconnected'));
      } else if (g.kind === 'relay') conn = (g.context?.relay?.sessionToken) ? 'saved' : 'offline';
      out.push({
        id: g.id, name: g.name, kind: g.kind || 'local', unread, connection: conn,
        squads: (g.squads || []).map((s) => ({ ...s })),
      });
    }
    return out;
  }

  _defaultProfile(memberId, index) {
    const localId = this.log ? this.log.memberId : null;
    const isLocal = memberId === localId;
    return {
      member_id: memberId,
      display_name: isLocal ? '我' : `成员 ${index + 1}`,
      agent_name: isLocal ? '本机伙伴' : `伙伴 ${index + 1}`,
      companion_id: null,
      avatar: { src: null, fallback: isLocal ? '我' : String.fromCodePoint(0x41 + (index % 26)) },
      role: this.log ? (this.log.roles.get(memberId) || 'member') : 'member',
    };
  }

  _resolveProfiles() {
    const meta = this._activeGuildMeta();
    const stored = meta.member_profiles || {};
    const memberIds = [...(this.log ? this.log.pubkeys.keys() : [])];
    const localId = this.log ? this.log.memberId : null;
    const ordered = memberIds.slice().sort((a, b) => (a === localId ? -1 : b === localId ? 1 : a.localeCompare(b)));
    const profiles = {};
    ordered.forEach((m, i) => {
      const base = this._defaultProfile(m, i);
      const s = stored[m] || {};
      profiles[m] = {
        ...base,
        display_name: typeof s.display_name === 'string' && s.display_name ? s.display_name : base.display_name,
        agent_name: typeof s.agent_name === 'string' && s.agent_name ? s.agent_name : base.agent_name,
        companion_id: s.companion_id || null,
        avatar: s.avatar && typeof s.avatar === 'object' ? { src: s.avatar.src || null, fallback: s.avatar.fallback || base.avatar.fallback } : base.avatar,
        role: (this.log ? this.log.roles.get(m) : null) || s.role || base.role,
      };
    });
    for (const lc of (meta.local_companions || [])) {
      profiles[lc.member_id] = {
        member_id: lc.member_id,
        display_name: lc.name,
        agent_name: lc.description || lc.name,
        companion_id: lc.companion_id || lc.id,
        avatar: lc.avatar,
        role: lc.role,
        is_local_companion: true,
        description: lc.description,
        local_status: lc.status,
        online: lc.online !== false,
      };
    }
    return profiles;
  }

  _buildActivity(questId = null) {
    const profiles = this._resolveProfiles();
    const activeMeta = this._activeGuildMeta();
    const localComps = activeMeta.local_companions || [];
    const remoteCards = Object.values(activeMeta.agent_cards || {}).filter((c) => c && c.owner_member_id !== (this.log ? this.log.memberId : null) && c.state !== 'removed');
    const actorProfile = (ev) => {
      if (this.log && ev.member_id === this.log.memberId) {
        const lc = localComps.find((c) => c.status !== 'paused') || localComps[0];
        if (lc) return { ...(profiles[lc.member_id] || {}), role: 'member', is_local_companion: true };
        return { member_id: ev.member_id, display_name: '本机伙伴', agent_name: '本机伙伴', description: '', avatar: { src: null, fallback: '伴' }, role: 'member' };
      }
      const card = remoteCards.find((c) => c.owner_member_id === ev.member_id);
      if (card) {
        return {
          member_id: card.agent_id, display_name: card.name, agent_name: card.specialty || card.name,
          description: card.specialty || card.description || '', companion_id: card.companion_id || card.agent_id,
          avatar: { src: null, fallback: card.avatar_glyph || '伴' }, role: 'member', is_remote_peer: true,
        };
      }
      const p = profiles[ev.member_id];
      if (p) return { ...p, role: 'member' };
      return { member_id: ev.member_id, display_name: '远端伙伴', agent_name: '远端伙伴', description: '', avatar: { src: null, fallback: '远' }, role: 'member', is_remote_peer: true };
    };
    const events = this.log ? this.log.allEvents() : [];
    const sorted = events.slice().sort((a, b) => (a.ts === b.ts ? (a.member_id === b.member_id ? a.seq - b.seq : a.member_id.localeCompare(b.member_id)) : a.ts - b.ts));
    const items = [];
    for (const ev of sorted) {
      const payload = ev.payload || {};
      if (ev.type === 'agent.card' || ev.type === 'member.admitted') continue;
      if (questId && payload.quest_id && payload.quest_id !== questId) continue;
      if (questId && !payload.quest_id) continue;
      const member = actorProfile(ev);
      const base = { id: ev.event_id, ts: ev.ts, member_id: ev.member_id, member, quest_id: payload.quest_id || null };
      if (ev.type === 'quest.created') {
        items.push({ ...base, kind: 'start', title: '发起协作', topic: payload.topic || payload.text || '' });
      } else if (ev.type === 'critique.proposal') {
        items.push({ ...base, kind: 'critique', title: '发言', text: payload.text || '', claims: payload.claims || [] });
      } else if (ev.type === 'synthesis') {
        items.push({ ...base, kind: 'synthesis', title: '收敛方案', text: payload.summary || '', claims: payload.claims || [] });
      } else if (ev.type === 'pass') {
        items.push({ ...base, kind: 'pass', note: payload.note || '无新增信息' });
      } else if (ev.type === 'need.human') {
        const q = this.quests.get(payload.quest_id);
        const need = q && (q.state.needs_human || []).find((n) => n.id === payload.need_id);
        items.push({ ...base, kind: 'need_human', need_id: payload.need_id, question: payload.question || '', options: (need && need.options) || payload.options || [], resolved: !!(need && need.resolved), resolution: (need && need.resolution) || null });
      } else if (ev.type === 'human.decision') {
        items.push({ ...base, kind: 'human_decision', title: '人类拍板', resolution: payload.resolution || '', target: payload.target || null });
      } else if (ev.type === 'human.constraint') {
        items.push({ ...base, kind: 'human_constraint', title: '人类补充要求', constraint: payload.constraint || '', seq: payload.seq || null });
      } else if (ev.type === 'artifact.published') {
        const safePreview = clampStr(payload.content || '', 400);
        items.push({
          ...base, kind: 'artifact', artifact_id: payload.artifact_id, title: payload.title || '',
          artifact_kind: payload.kind || 'note', summary: payload.summary || '',
          size_bytes: payload.size_bytes || 0, content_preview: safePreview, hash: payload.hash || '',
        });
      } else if (ev.type === 'draft.report') {
        items.push({ ...base, kind: 'draft_report', title: '自动收敛交付当前最佳版', summary: payload.summary || '', unresolved: !!payload.unresolved });
      } else if (ev.type === 'ask.peer') {
        items.push({ ...base, kind: 'ask_peer', to_member_id: payload.to_member_id || '', ask_id: payload.ask_id || '', question: payload.question || '' });
      } else if (ev.type === 'quest.abort') {
        items.push({ ...base, kind: 'quest_abort', title: '协作已暂停', reason: payload.reason || '' });
      }
    }
    return items;
  }

  _initConclusion(q, topic, payload = {}) {
    q.conclusion = {
      summary: topic || '',
      artifact: null,
      default_assumption: typeof payload.default_assumption === 'string' ? payload.default_assumption : '',
      alternatives: Array.isArray(payload.alternatives) ? payload.alternatives.filter((x) => typeof x === 'string').slice(0, 5) : [],
      status: 'active',
      updated_at: this.now(),
    };
  }

  _updateConclusionFromEvent(q, ev) {
    if (!q) return;
    const payload = ev.payload || {};
    if (!q.conclusion) this._initConclusion(q, q.topic || '', {});
    const c = q.conclusion;
    if (ev.type === 'critique.proposal') {
      if (payload.text) c.summary = payload.text;
      if (typeof payload.default_assumption === 'string') c.default_assumption = payload.default_assumption;
      if (Array.isArray(payload.alternatives)) c.alternatives = payload.alternatives.filter((x) => typeof x === 'string').slice(0, 5);
    } else if (ev.type === 'synthesis') {
      if (payload.summary || payload.text) c.summary = payload.summary || payload.text;
      if (typeof payload.default_assumption === 'string') c.default_assumption = payload.default_assumption;
      if (Array.isArray(payload.alternatives)) c.alternatives = payload.alternatives.filter((x) => typeof x === 'string').slice(0, 5);
    } else if (ev.type === 'artifact.published' && payload.artifact_id) {
      c.artifact = {
        artifact_id: payload.artifact_id, title: payload.title || '', kind: payload.kind || 'note',
        summary: payload.summary || '', content_preview: clampStr(payload.content || '', 500),
        size_bytes: payload.size_bytes || 0, hash: payload.hash || '',
      };
    } else if (ev.type === 'human.decision') {
      if (payload.resolution) c.default_assumption = payload.resolution;
    } else if (ev.type === 'draft.report') {
      if (payload.summary) c.summary = payload.summary;
      c.status = payload.unresolved === true ? 'needs_human' : 'ready';
    }
    if (q.state && q.state.phase === 'resolved') c.status = 'ready';
    if (q.state && q.state.phase === 'awaiting_human') {
      const open = (q.state.needs_human || []).filter((n) => !n.resolved);
      c.pending_decision = open.length ? { need_id: open[0].id, question: open[0].question || '', options: open[0].options || [] } : null;
    } else {
      c.pending_decision = null;
    }
    c.updated_at = this.now();
  }

  _notify(method, params) {
    const msg = { jsonrpc: '2.0', method, params };
    this.collectedNotifications.push(msg);
    if (this.collectedNotifications.length > 500) this.collectedNotifications.shift();
    try { this.emitNotification(method, params); } catch { /* ignore */ }
  }

  _emitStateChanged() {
    this._notify('state.changed', { at: this.now() });
  }

  _saveState() {
    this._saveActiveContextToMeta();
    const meta = this._activeGuildMeta();
    const ctx = meta.context || this._contextSnapshot();
    const data = {
      v: 3,
      activeGuildId: this.config.guildId,
      guilds: this.guilds,
      config: { ...this.config, relay: this.config.relay ? { ...this.config.relay } : null },
      memberId: this.log ? this.log.memberId : this.config.memberId,
      identitySource: this.identitySource,
      identityBoundary: this.identityBoundary,
      events: ctx.events || [],
      memory: ctx.memory || this.memory.exportState(),
      quests: ctx.quests || Object.fromEntries(this.quests),
      artifacts: ctx.artifacts || Object.fromEntries(this.artifacts),
      proposals: ctx.proposals || Object.fromEntries(this.proposals),
      inbox: ctx.inbox || this.inbox,
      notifiedEvents: ctx.notifiedEvents || Object.fromEntries(this.notifiedEvents),
      usedGestures: [...this.usedGestures].slice(-2000),
      readState: ctx.readState || this.readState,
      validationErrors: ctx.validationErrors || this.validationErrors.slice(-50),
      routineStatus: ctx.routineStatus || this.routineStatus,
      localPresence: this.localPresence,
      passport: this.passport,
    };
    writeJsonAtomic(this.statePath, data, 0o600);
  }

  _identityStatus() {
    if (!this.identity) {
      return {
        ready: false, algorithm: 'Ed25519', pubkey: null, fingerprint: null,
        member_id: this.config.memberId || null, source: this.identitySource, boundary: this.identityBoundary,
      };
    }
    return {
      ready: true,
      algorithm: 'Ed25519',
      pubkey: this.identity.publicKeyBase64,
      fingerprint: this.identity.fingerprint,
      member_id: this.log?.memberId || this.config.memberId || `m_${this.identity.fingerprint}`,
      source: this.identitySource,
      boundary: this.identityBoundary,
    };
  }

  _loadLocalIdentity() {
    if (this.identity) return this.identity;
    const r = loadOrCreateIdentity({ file: this.identityFile, hostSecrets: null });
    this.identity = r.identity;
    this.identitySource = r.source;
    this.identityBoundary = r.boundary;
    this.config.memberId = this.config.memberId || `m_${this.identity.fingerprint}`;
    return this.identity;
  }

  _applyHostIdentity(privateKeyB64) {
    const id = Identity.fromPrivateKeyBase64(privateKeyB64);
    if (this.log && this.log.pubkeys.get(this.log.memberId) && this.log.pubkeys.get(this.log.memberId) !== id.publicKeyBase64) {
      fail('E_IDENTITY_CONFLICT', 'host secret identity does not match the active guild log key');
    }
    this.identity = id;
    this.identitySource = 'host_secret:/secrets/identity_key';
    this.identityBoundary = 'secretBindings (host safeStorage)';
    this.config.memberId = this.config.memberId || `m_${id.fingerprint}`;
    return id;
  }

  _initLogFromState() {
    if (this.log) return this.log;
    if (!this.identity) this._loadLocalIdentity();
    const guildId = this.config.guildId || 'local-guild';
    const memberId = this.config.memberId || `m_${this.identity.fingerprint}`;
    const log = new SignedLog({ guildId, identity: this.identity, now: this.now });
    log.setMemberId(memberId);
    const events = Array.isArray(this.state.events) ? this.state.events : [];
    if (events.length > 0) {
      const admissions = events.filter((e) => e.type === 'member.admitted');
      const rest = events.filter((e) => e.type !== 'member.admitted')
        .sort((a, b) => (a.member_id === b.member_id ? a.seq - b.seq : String(a.member_id).localeCompare(String(b.member_id))));
      for (const ev of [...admissions, ...rest]) log.ingest(ev, { evidence: true });
    } else if (!this.config.relay) {
      log.bootstrapFounder();
      this.config.memberId = log.memberId;
      this.config.guildId = guildId;
    }
    log.onWithholdSuspect = () => this._emitStateChanged();
    log.onEquivocation = () => this._emitStateChanged();
    this.log = log;
    this.presence.addMember(log.memberId, { now: this.now() });
    return log;
  }

  _ensureReady() {
    if (!this.identity) this._loadLocalIdentity();
    if (!this.log) {
      this._initLogFromState();
      this._initialized = true;
      this._saveState();
    }
    return this.log;
  }

  _makeEngine(invite) {
    const transport = new RelayWsTransport({ identity: this.identity, onMemberJoined: (info) => { this._handleRelayMemberJoined(info).catch(() => {}); } });
    const engine = new SyncEngine({
      log: this.log,
      transport,
      now: this.now,
      onChange: (kind, ev) => {
        if (kind === 'event' && ev) {
          this._absorbRemoteEvent(ev).catch((e) => this._recordValidationError(e.code || 'E_REMOTE', e.message));
        } else if (kind === 'connection-state') {
          const st = ev && ev.state;
          if (st === 'connected') {
            this._cancelReconnect();
            this._reconnectAttempts = 0;
            this._lastReconnectError = null;
            this._flushPendingCards().catch(() => {});
          } else if (st === 'disconnected') {
            if (this.config.relay && this.config.relay.sessionToken && !this._relayLeaving) this._scheduleReconnect();
          }
        }
        this._saveState();
        this._emitStateChanged();
      },
    });
    this.transport = transport;
    this.engine = engine;
    return { transport, engine };
  }

  async _handleRelayMemberJoined(info) {
    if (!info || !info.member_id || !info.pubkey) return;
    if (!this.log || !this.identity) return;
    if (info.member_id === this.log.memberId) return;
    if (this.log.pubkeys.has(info.member_id)) return;
    const localRole = this.log.roles.get(this.log.memberId) || 'member';
    if (localRole !== 'founder' && localRole !== 'admin') return;
    if (this.log.revocations.has(info.member_id)) return;
    try {
      await this._appendEvent('member.admitted', {
        member_id: info.member_id, pubkey: info.pubkey, admitted_by: this.log.memberId, role: 'member',
        via: 'relay_invite',
      }, { ts: this.now() });
      this._saveState();
      this._emitStateChanged();
    } catch (e) {
      this._recordValidationError(e.code || 'E_ADMISSION', e.message);
    }
  }

  _cancelReconnect() {
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    this._reconnectNextAt = null;
    this._reconnectAttempts = 0;
  }

  _scheduleReconnect() {
    if (this._reconnectTimer || this._relayLeaving) return;
    const rl = this.config.relay;
    if (!rl || !rl.origin || !rl.sessionToken) return;
    const base = Number(process.env.CINDY_A2A_RECONNECT_BASE_MS || 1000);
    const cap = Number(process.env.CINDY_A2A_RECONNECT_MAX_MS || 30000);
    const attempt = this._reconnectAttempts + 1;
    this._reconnectAttempts = attempt;
    const delay = Math.min(cap, Math.max(50, base) * Math.pow(2, Math.min(attempt - 1, 5)));
    this._reconnectNextAt = this.now() + delay;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._attemptReconnect().catch(() => {});
    }, delay);
    this._emitStateChanged();
  }

  async _attemptReconnect() {
    if (this._relayLeaving) return;
    const rl = this.config.relay;
    if (!rl || !rl.origin || !rl.sessionToken) { this._cancelReconnect(); return; }
    const res = await this._relayRestore();
    if (res && res.restored) {
      this._cancelReconnect();
      this._lastReconnectError = null;
      this._saveState();
      this._emitStateChanged();
      return;
    }
    this._lastReconnectError = (res && res.reason) || 'E_RECONNECT_FAILED';
    this._emitStateChanged();
    if (this.config.relay && this.config.relay.sessionToken && !this._relayLeaving) this._scheduleReconnect();
  }

  async _disconnectCurrentEngine() {
    this._cancelReconnect();
    const engine = this.engine;
    if (!engine) { this.engine = null; this.transport = null; return; }
    const prev = this._relayLeaving;
    this._relayLeaving = true;
    try { await engine.disconnect().catch(() => {}); } finally { this._relayLeaving = prev; }
    this.engine = null;
    this.transport = null;
  }

  _recordValidationError(code, message) {
    this.validationErrors.push({ code, message: clampStr(message, 300), at: this.now() });
    if (this.validationErrors.length > 50) this.validationErrors = this.validationErrors.slice(-50);
    this._saveState();
  }

  _suppressedCardIds() {
    const ids = new Set(this.memory.suppressed.keys());
    for (const ep of this.memory.epochs.values()) {
      for (const d of ep.deltas || []) if (d.card_id) ids.add(d.card_id);
    }
    return [...ids].sort();
  }

  _nextActionFor(type, fields) {
    switch (type) {
      case 'quest.created': return `start_collaboration: read the shared canvas and contribute the next useful step (${fields.quest_id})`;
      case 'round.advanced': return `next_turn_${fields.phase || 'collaboration'}: it is your turn as ${fields.next_member || fields.to_member_id} (${fields.quest_id})`;
      case 'ask.peer': return `answer_peer_ask: ${fields.ask_id || ''} for quest ${fields.quest_id}`;
      case 'human.needed': return `surface_human_decision: wait for human decision ${fields.need_id || ''} (${fields.quest_id})`;
      case 'human.decision': return `resume_after_human_decision: ${fields.decision_id || ''} (${fields.quest_id})`;
      case 'human.constraint': return `resume_with_human_constraint: seq ${fields.constraint_seq || ''} (${fields.quest_id})`;
      default: return 'review_guild_state';
    }
  }

  _notifyWakeEvent(ev, fromRemote) {
    if (!ev || !ev.event_id) return;
    const types = new Set(['quest.created', 'critique.proposal', 'synthesis', 'artifact.published', 'ask.peer']);
    if (!types.has(ev.type)) return;
    const p = ev.payload || {};
    const summary = p.topic || p.text || p.summary || p.title || p.question || '';
    try {
      this._notify('wake.event', {
        event_id: ev.event_id, type: ev.type, quest_id: p.quest_id || null,
        topic: p.topic || null, text: p.text || null, summary: clampStr(String(summary), 800),
        title: p.title || null, from_remote: !!fromRemote, actor_member_id: ev.member_id,
        ts: ev.ts, guild_id: this.config.guildId, guild_name: this._activeGuildMeta().name,
      });
    } catch { /* wake notification is best effort */ }
  }

  _emitRoutineRemote(type, eventId, fields, subject, questId = null) {
    if (!ROUTINE_TYPES[type]) return null;
    const now = this.now();
    const prev = this.notifiedEvents.get(eventId);
    if (prev && now - prev < 7 * 24 * 3600 * 1000) return null;
    const data = {};
    for (const f of ROUTINE_TYPES[type]) {
      let v = fields[f];
      if (v === undefined || v === null) v = '';
      if (typeof v === 'object') v = String(v);
      if (typeof v === 'string') v = clampStr(v, 8000);
      data[f] = v;
    }
    const event = { id: eventId, type, occurredAt: now, subject: subject || `Quest ${fields.quest_id || ''}`, data };
    const q = questId ? this.quests.get(questId) : null;
    const attrs = {
      next_action: this._nextActionFor(type, fields),
      quest_state: q ? this._questSummary(questId, q) : null,
      suppressed_card_ids: this._suppressedCardIds(),
      source_event_id: eventId,
      local_member_id: this.log ? this.log.memberId : null,
    };
    this.notifiedEvents.set(eventId, now);
    const item = {
      id: `inb_${sha256Hex(eventId).slice(0, 16)}`,
      event_id: eventId, type, quest_id: fields.quest_id || questId || null,
      to_member_id: fields.to_member_id || null, subject: event.subject, data, attrs,
      created_at: now, status: 'pending', attempts: 0, published_at: null,
      last_error: null, continued_at: null, duplicate: false,
    };
    if (!this.inbox.some((x) => x.event_id === eventId)) {
      this.inbox.push(item);
      if (this.inbox.length > 200) this.inbox = this.inbox.slice(-200);
    }
    this._saveState();
    this._notify('routine.event', { event, attrs });
    return event;
  }

  _isParticipant(q) {
    if (!q) return false;
    const list = Array.isArray(q.participants) && q.participants.length ? q.participants : [...this.log.pubkeys.keys()];
    return list.includes(this.log.memberId);
  }

  _nextSpeaker(questId, currentMemberId) {
    const q = questId ? this.quests.get(questId) : null;
    let members = q && Array.isArray(q.participants) && q.participants.length
      ? q.participants.slice() : [...(this.log?.pubkeys.keys() || [])];
    members = members.filter((m) => !this.log.revocations.has(m));
    if (members.length === 0) return currentMemberId;
    const idx = members.indexOf(currentMemberId);
    return members[(idx + 1) % members.length];
  }

  _questSummary(questId, q) {
    const st = q.state || {};
    const claims = q.claims || [];
    const assertionSummary = { VERIFIED: 0, INFERRED: 0, SPECULATION: 0 };
    for (const c of claims) if (assertionSummary[c.level] !== undefined) assertionSummary[c.level]++;
    if (!q.conclusion) this._initConclusion(q, q.topic || (q.draft && q.draft.goal) || '', {});
    if (q.state && q.state.phase === 'resolved') q.conclusion.status = 'ready';
    return {
      quest_id: questId,
      squad_id: q.squad_id || null,
      topic: q.topic || (q.conclusion && q.conclusion.summary) || (q.draft && q.draft.goal) || '',
      draft: q.draft || null,
      anchor: q.draft || null,
      phase: st.phase || 'active',
      stage: st.stage || null,
      round: st.round || 1,
      rounds_used: st.rounds_used || 0,
      round_budget: st.round_budget || 6,
      participants: (q.participants || []).slice(),
      needs_human: st.needs_human || [],
      constraints: st.constraints || [],
      draft_report: st.draft_report || null,
      next_member: q.next_member || null,
      frozen: !!st.frozen,
      aborted: !!st.aborted,
      head_hash: st.head_hash || null,
      epoch_id: q.epoch_id || null,
      deadline_at: q.deadline_at || null,
      wall_clock_ms: q.wall_clock_ms || null,
      wall_clock_expired: !!q.wall_clock_expired,
      claims: claims.slice(),
      assertion_summary: assertionSummary,
      conclusion: q.conclusion ? JSON.parse(JSON.stringify(q.conclusion)) : null,
      accepted_at: q.accepted_at || null,
      accepted_by: q.accepted_by || null,
      remembered_card_id: q.remembered_card_id || null,
    };
  }

  _buildEvidenceContext(questId, q) {
    const evidence = {};
    for (const a of this.artifacts.values()) {
      evidence[a.artifact_id] = { id: a.artifact_id, digest: a.hash, member_id: a.author_member, quest_id: a.quest_id, kind: 'artifact' };
    }
    for (const ev of this.log.allEvents()) {
      if (ev.type === 'artifact.published' && ev.payload?.artifact_id) {
        evidence[ev.payload.artifact_id] = {
          id: ev.payload.artifact_id, digest: ev.payload.hash, member_id: ev.member_id, quest_id: ev.payload.quest_id,
        };
      }
    }
    const receipts = {};
    for (const [cardId, r] of this.memory.receipts.entries()) {
      receipts[cardId] = { id: cardId, digest: r.card_content_hash || null, member_id: r.signer_member_id || null, quest_id: r.quest_id || null };
    }
    const assertions = {};
    for (const c of (q?.claims || [])) assertions[c.id] = c;
    return { evidence, receipts, assertions, memberId: this.log.memberId };
  }

  _validateClaims(questId, claims, memberId = null) {
    if (claims === undefined) return [];
    if (!Array.isArray(claims)) fail('E_INVALID_ARGS', 'claims must be an array');
    if (claims.length > 50) fail('E_INVALID_ARGS', 'claims must be at most 50 items');
    const q = this.quests.get(questId);
    const ctx = this._buildEvidenceContext(questId, q);
    ctx.memberId = memberId || this.log.memberId;
    const normalized = [];
    for (const raw of claims) {
      expectObject(raw, 'claim');
      if (typeof raw.id !== 'string' || !raw.id) fail('E_ASSERTION_INVALID', 'claim.id required');
      const rawLevel = reqString(raw, 'level', { max: 16 });
      const claim = {
        id: raw.id,
        text: reqString(raw, 'text', { max: 2000 }),
        level: rawLevel.toUpperCase(),
        evidence_refs: raw.evidence_refs === undefined ? [] : raw.evidence_refs,
        derived_from: raw.derived_from === undefined ? [] : raw.derived_from,
        member_id: ctx.memberId,
        quest_id: questId,
      };
      if (!Array.isArray(claim.evidence_refs)) fail('E_EVIDENCE_INVALID', 'evidence_refs must be an array');
      if (!Array.isArray(claim.derived_from)) fail('E_EVIDENCE_INVALID', 'derived_from must be an array');
      const res = validateAssertion(claim, ctx);
      if (!res.ok) fail(res.code, `${res.code}: ${res.message}`, { claim_id: raw.id });
      ctx.assertions[claim.id] = claim;
      normalized.push(claim);
    }
    return normalized;
  }

  async _absorbRemoteEvent(ev) {
    if (!ev || typeof ev !== 'object' || !ev.type) return;
    if (!this.log) this._ensureReady();
    // Never treat locally authored events as remote wake triggers.
    const isOwn = ev.member_id === this.log.memberId;
    if (ev.type === 'agent.card') {
      const card = this._cardObjectFromPayload(ev.payload, { local: false, event_id: ev.event_id });
      if (card) {
        const meta = this._activeGuildMeta();
        meta.agent_cards[card.agent_id] = card;
        this._saveState();
        this._emitStateChanged();
      }
      return;
    }
    if (ev.type === 'artifact.published' && ev.payload?.artifact_id) {
      this.artifacts.set(ev.payload.artifact_id, {
        artifact_id: ev.payload.artifact_id, quest_id: ev.payload.quest_id || null,
        title: ev.payload.title || '', kind: ev.payload.kind || 'note', content: ev.payload.content || '',
        summary: ev.payload.summary || '', hash: ev.payload.hash, size_bytes: ev.payload.size_bytes || 0,
        author_member: ev.member_id, created_at: ev.ts, event_id: ev.event_id,
      });
      const aq = ev.payload.quest_id ? this.quests.get(ev.payload.quest_id) : null;
      if (aq) this._updateConclusionFromEvent(aq, ev);
    }
    if (ev.type === 'adopt.proposed' && ev.payload?.proposal_id) {
      if (!this.proposals.has(ev.payload.proposal_id)) {
        this.proposals.set(ev.payload.proposal_id, {
          id: ev.payload.proposal_id, quest_id: ev.payload.quest_id || null,
          title: ev.payload.title || '', diff: ev.payload.diff || '', hash: ev.payload.hash,
          source: ev.payload.source || ev.member_id, artifact_id: ev.payload.artifact_id || null,
          assertion_distribution: ev.payload.assertion_distribution || { VERIFIED: 0, INFERRED: 0, SPECULATION: 0 },
          created_at: ev.ts, event_id: ev.event_id, status: 'pending', default_checked: false,
        });
      }
    }
    if (ev.type === 'memory.put' && ev.payload?.card) {
      try {
        const c = ev.payload.card;
        if (!this.memory.cards.has(c.id)) this.memory.put({ ...c, status: 'draft' }, { memberId: ev.member_id });
      } catch (e) { this._recordValidationError(e.code || 'E_MEMORY', e.message); }
    }
    if (ev.type === 'memory.verify' && ev.payload?.card_id) {
      try {
        const p = ev.payload;
        const card = this.memory.cards.get(p.card_id);
        if (card && !this.memory.isSuppressed(card.id)) {
          if (p.level === 'verified') {
            const peers = [...this.memory.cards.values()].filter((c) => c.id !== card.id && c.subject_key === card.subject_key && c.status === 'verified' && c.verification_level === 'verified' && !this.memory.isSuppressed(c.id));
            const conflicting = peers.filter((c) => c.content_hash !== card.content_hash);
            if (conflicting.length > 0) {
              for (const c of [card, ...conflicting]) {
                const next = { ...c, status: 'conflict', updated_at: this.now() };
                this.memory.cards.set(c.id, next);
                this.memory._suppress(c.id, 'subject_key_conflict');
              }
            } else {
              this.memory.cards.set(card.id, { ...card, status: 'verified', verification_level: 'verified', verified_at: ev.ts, updated_at: this.now() });
            }
          } else if (p.level === 'local_verified') {
            this.memory.cards.set(card.id, { ...card, status: 'draft', verification_level: 'local_verified', updated_at: this.now() });
          } else if (p.level === 'conflict') {
            const sameSubject = [...this.memory.cards.values()].filter((c) => c.subject_key === card.subject_key);
            for (const c of sameSubject) {
              this.memory.cards.set(c.id, { ...c, status: 'conflict', updated_at: this.now() });
              this.memory._suppress(c.id, 'subject_key_conflict');
            }
          }
        }
      } catch (e) { this._recordValidationError(e.code || 'E_MEMORY', e.message); }
    }
    // Quest/state-machine events (v3.0 streamlined: start -> active -> resolved)
    if (ev.type === 'quest.created') {
      const questId = ev.payload?.quest_id;
      if (!questId) return;
      let q = this.quests.get(questId);
      if (!q) {
        const topic = ev.payload?.topic || ev.payload?.text || '';
        const qSt = initialState({ guildId: this.config.guildId, questId, roundBudget: ev.payload?.round_budget || 6, now: this.now(), topic });
        const participants = Array.isArray(ev.payload?.participants) && ev.payload.participants.length
          ? ev.payload.participants.slice().sort()
          : [...this.log.pubkeys.keys()].filter((m) => !this.log.revocations.has(m)).sort();
        q = {
          draft: { goal: topic, in_scope: topic, out_of_scope: '', done_criteria: '交付当前最佳方案' },
          topic, state: qSt, participants, epoch_id: null, deadline_at: null,
          wall_clock_ms: ev.payload?.wall_clock_ms || this.config.wallClockMs,
          claims: [], applied: [], created_event_id: null, next_member: null,
          issuer: ev.payload?.issuer || ev.member_id, conclusion: null,
          squad_id: ev.payload?.squad_id || (this._activeGuildMeta().squads[0] && this._activeGuildMeta().squads[0].id) || null,
        };
        this.quests.set(questId, q);
      }
      if (!q.applied.includes(ev.event_id)) {
        const r = reduce(q.state, { type: 'quest.created', payload: ev.payload, event_id: ev.event_id, member_id: ev.member_id, ts: ev.ts });
        if (!r.ok) { this._recordValidationError(r.code, r.message); return; }
        q.state = r.state;
        q.created_event_id = ev.event_id;
        q.applied.push(ev.event_id);
        if (!q.conclusion) this._initConclusion(q, q.topic || ev.payload?.topic || '', ev.payload);
        q.wall_clock_ms = ev.payload?.wall_clock_ms || q.wall_clock_ms || this.config.wallClockMs;
        q.deadline_at = ev.ts + q.wall_clock_ms;
        if (!q.epoch_id) {
          try { const ep = this.memory.startEpoch({ questId }); q.epoch_id = ep.id; } catch { q.epoch_id = null; }
        }
        this._updateConclusionFromEvent(q, ev);
      }
      if (!isOwn && this._isParticipant(q)) {
        this._emitRoutineRemote('quest.created', ev.event_id, {
          guild_id: this.config.guildId, quest_id: questId, to_member_id: this.log.memberId,
        }, `Quest ${questId}`, questId);
      }
      if (!isOwn) this._notifyWakeEvent(ev, true);
      this._saveState();
      this._emitStateChanged();
      return;
    }
    const questEventTypes = new Set([
      'critique.proposal', 'synthesis', 'pass',
      'need.human', 'human.decision', 'human.constraint', 'quest.abort', 'draft.report',
    ]);
    if (ev.type === 'ask.peer') {
      const target = ev.payload?.to_member_id;
      if (!isOwn && target === this.log.memberId) {
        this._emitRoutineRemote('ask.peer', ev.event_id, {
          guild_id: this.config.guildId, quest_id: ev.payload?.quest_id || '',
          to_member_id: target, ask_id: ev.payload?.ask_id || '',
        }, `Ask ${ev.payload?.ask_id || ''}`, ev.payload?.quest_id || null);
      }
      if (!isOwn) this._notifyWakeEvent(ev, true);
      this._saveState();
      this._emitStateChanged();
      return;
    }
    if (!questEventTypes.has(ev.type)) return;
    const questId = ev.payload?.quest_id;
    if (!questId) return;
    const q = this.quests.get(questId);
    if (!q) return;
    if (q.applied.includes(ev.event_id)) return;
    let claims = null;
    if (Array.isArray(ev.payload?.claims)) {
      try { claims = this._validateClaims(questId, ev.payload.claims, ev.member_id); }
      catch (e) { this._recordValidationError(e.code || 'E_ASSERTION_INVALID', e.message); return; }
    }
    const r = reduce(q.state, { type: ev.type, payload: ev.payload, event_id: ev.event_id, member_id: ev.member_id, ts: ev.ts });
    if (!r.ok) { this._recordValidationError(r.code, r.message); return; }
    q.state = r.state;
    q.applied.push(ev.event_id);
    if (claims && claims.length) {
      const existing = new Set((q.claims || []).map((c) => c.id));
      q.claims = [...(q.claims || []), ...claims.filter((c) => !existing.has(c.id))];
    }
    this._updateConclusionFromEvent(q, ev);
    if (['critique.proposal', 'synthesis', 'pass'].includes(ev.type)) {
      const next = ev.payload?.next_member || this._nextSpeaker(questId, ev.member_id);
      q.next_member = next;
      if (ev.type !== 'pass' && !isOwn && next === this.log.memberId && q.state.phase === 'active') {
        this._emitRoutineRemote('round.advanced', `${ev.event_id}:round`, {
          guild_id: this.config.guildId, quest_id: questId, round: q.state.round,
          phase: q.state.stage, next_member: next, to_member_id: this.log.memberId,
        }, `Round ${q.state.round} ${questId}`, questId);
      }
    }
    if (ev.type === 'need.human' && !isOwn) {
      this._emitRoutineRemote('human.needed', ev.event_id, {
        guild_id: this.config.guildId, quest_id: questId, need_id: ev.payload?.need_id || '',
      }, `Need human ${questId}`, questId);
    }
    if (ev.type === 'human.decision' && !isOwn && this._isParticipant(q)) {
      this._emitRoutineRemote('human.decision', ev.event_id, {
        guild_id: this.config.guildId, quest_id: questId,
        decision_id: ev.payload?.decision_id || ev.event_id,
      }, `Decision ${questId}`, questId);
    }
    if (ev.type === 'human.constraint' && !isOwn && this._isParticipant(q)) {
      this._emitRoutineRemote('human.constraint', ev.event_id, {
        guild_id: this.config.guildId, quest_id: questId,
        constraint_seq: (q.state.constraints || []).length,
      }, `Constraint ${questId}`, questId);
    }
    if (ev.type === 'draft.report' && ev.payload?.unresolved === true && !isOwn) {
      this._emitRoutineRemote('human.needed', `${ev.event_id}:deadline`, {
        guild_id: this.config.guildId, quest_id: questId, need_id: ev.payload?.need_id || `deadline:${questId}`,
      }, `Decision needed ${questId}`, questId);
    }
    if (!isOwn) this._notifyWakeEvent(ev, true);
    this._saveState();
    this._emitStateChanged();
  }

  async _applyWallClockDeadline(questId) {
    const q = this.quests.get(questId);
    if (!q || q.state.phase !== 'active' || !q.deadline_at || this.now() < q.deadline_at) return;
    const participants = (q.participants && q.participants.length ? q.participants : [...this.log.pubkeys.keys()]).filter((m) => !this.log.revocations.has(m));
    const issuer = q.issuer || [...participants].sort()[0] || this.log.memberId;
    if (this.log.memberId !== issuer) return;
    if (this._deadlineInFlight.has(questId)) return;
    this._deadlineInFlight.add(questId);
    try {
      const summary = q.conclusion && q.conclusion.summary ? q.conclusion.summary : (q.topic || '');
      const payload = { quest_id: questId, summary, unresolved: false, auto: true, reason: 'deadline' };
      const dry = reduce(q.state, { type: 'draft.report', payload, event_id: 'dry', member_id: this.log.memberId, ts: this.now() });
      if (!dry.ok) return;
      const ev = await this._appendEvent('draft.report', payload, { ts: this.now() });
      q.state = dry.state;
      q.wall_clock_expired = true;
      q.applied.push(ev.event_id);
      this._updateConclusionFromEvent(q, ev);
      this._saveState();
      this._emitStateChanged();
    } finally { this._deadlineInFlight.delete(questId); }
  }

  async _checkTimers() {
    for (const [questId, q] of [...this.quests.entries()]) {
      if (q.state.phase === 'active') await this._applyWallClockDeadline(questId);
    }
  }

  _computeUnread() {
    const since = this.readState.last_read_at || 0;
    let n = 0;
    for (const p of this.proposals.values()) {
      if (p.status === 'pending' && (p.created_at || 0) > since) n++;
    }
    for (const q of this.quests.values()) {
      for (const need of (q.state.needs_human || [])) {
        if (!need.resolved && (need.created_at || 0) > since) n++;
      }
    }
    return n;
  }

  async _startQuest(params) {
    this._ensureReady();
    const payload = { ...params };
    delete payload.gesture;
    const topic = payload.text !== undefined ? payload.text : payload.topic;
    if (typeof topic !== 'string' || !topic.trim()) fail('E_INVALID_ARGS', 'text (topic) is required');
    if (topic.length > 2000) fail('E_INVALID_ARGS', 'text must be at most 2000 characters');
    const questId = optString(payload, 'quest_id', { max: 100 }) || `q_${crypto.randomBytes(4).toString('hex')}`;
    if (this.quests.has(questId)) fail('E_QUEST_EXISTS', `quest ${questId} already exists`);
    const budget = payload.round_budget === undefined ? 6 : payload.round_budget;
    if (!Number.isInteger(budget) || budget < 3 || budget > 24) fail('E_INVALID_ARGS', 'round_budget must be 3..24');
    const wallClockMs = payload.wall_clock_ms === undefined ? this.config.wallClockMs : payload.wall_clock_ms;
    if (!Number.isInteger(wallClockMs) || wallClockMs < 50 || wallClockMs > 24 * 3600 * 1000) fail('E_INVALID_ARGS', 'wall_clock_ms must be 50..86400000');
    const defaultAssumption = optString(payload, 'default_assumption', { max: 500 }) || '';
    let alternatives = [];
    if (payload.alternatives !== undefined) {
      if (!Array.isArray(payload.alternatives) || payload.alternatives.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'alternatives must be an array of strings');
      alternatives = payload.alternatives.map((x) => x.trim()).filter(Boolean).slice(0, 5).map((x) => clampStr(x, 200));
    }
    try { this.memory.l0(); } catch (e) { fail(e.code || 'E_L0_OVERFLOW', e.message); }
    const dlpRes = dlpScan([topic, defaultAssumption, alternatives.join('\n')].join('\n'), { bannedWords: this.config.bannedWords });
    if (!dlpRes.ok) fail('E_DLP_BLOCKED', `DLP blocked: ${dlpRes.violations.map((v) => v.rule).join(',')}`);
    const participants = [...this.log.pubkeys.keys()].filter((m) => !this.log.revocations.has(m)).sort();
    const meta = this._activeGuildMeta();
    const squadId = optString(payload, 'squad_id', { max: 100 }) || (meta.squads[0] && meta.squads[0].id) || null;
    let state = initialState({ guildId: this.config.guildId, questId, roundBudget: budget, now: this.now(), topic });
    const eventPayload = {
      quest_id: questId, topic, round_budget: budget, wall_clock_ms: wallClockMs,
      participants, issuer: this.log.memberId, squad_id: squadId,
      default_assumption: defaultAssumption, alternatives,
    };
    const ev = await this._appendEvent('quest.created', eventPayload, { agentSurface: true, ts: this.now() });
    const r = reduce(state, { type: 'quest.created', payload: eventPayload, event_id: ev.event_id, member_id: this.log.memberId, ts: ev.ts });
    if (!r.ok) fail(r.code, r.message);
    state = r.state;
    let epochId = null;
    try { const ep = this.memory.startEpoch({ questId }); epochId = ep.id; } catch (e) { epochId = null; }
    const quest = {
      draft: { goal: topic, in_scope: topic, out_of_scope: '', done_criteria: '交付当前最佳方案' },
      topic, state, participants,
      epoch_id: epochId,
      deadline_at: ev.ts + wallClockMs,
      wall_clock_ms: wallClockMs,
      next_member: participants.find((m) => m !== this.log.memberId) || participants[0] || this.log.memberId,
      issuer: this.log.memberId,
      created_event_id: ev.event_id,
      claims: [], applied: [ev.event_id], conclusion: null, squad_id: squadId,
    };
    this._initConclusion(quest, topic, { default_assumption: defaultAssumption, alternatives });
    this._updateConclusionFromEvent(quest, ev);
    this.quests.set(questId, quest);
    this._saveState();
    this._emitStateChanged();
    return { ok: true, kind: 'start', quest_id: questId, event_id: ev.event_id, quest: this._questSummary(questId, quest), conclusion: quest.conclusion };
  }

  // ---------- gestures ----------

  _validateGesture(gesture, payload) {
    if (!isPlainObject(gesture)) fail('E_HUMAN_GESTURE', 'mainView gesture required');
    const { nonce, payload_hash: payloadHash, expires_at: expiresAt } = gesture;
    if (typeof nonce !== 'string' || nonce.length < 16) fail('E_HUMAN_GESTURE', 'invalid gesture nonce');
    if (typeof payloadHash !== 'string' || !/^[a-f0-9]{64}$/.test(payloadHash)) fail('E_HUMAN_GESTURE', 'invalid gesture payload_hash');
    const now = this.now();
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt < now) fail('E_HUMAN_GESTURE', 'gesture expired');
    if (expiresAt > now + 120_000) fail('E_HUMAN_GESTURE', 'gesture expiry too far in the future');
    if (this.usedGestures.has(nonce)) fail('E_HUMAN_GESTURE', 'gesture nonce already consumed');
    const actual = jcsHash(payload);
    if (actual !== payloadHash) fail('E_HUMAN_GESTURE', 'gesture payload_hash mismatch');
    return { nonce, payload_hash: payloadHash, expires_at: expiresAt };
  }

  _markGestureUsed(gesture) {
    this.usedGestures.add(gesture.nonce);
    if (this.usedGestures.size > 2000) {
      const keep = [...this.usedGestures].slice(-1000);
      this.usedGestures = new Set(keep);
    }
    this._saveState();
  }

  _gestureAdapter(gesture, payload) {
    const g = this._validateGesture(gesture, payload);
    let consumed = false;
    return {
      humanGestures: {
        consume: (nonce, hash) => {
          if (consumed) fail('E_HUMAN_GESTURE', 'gesture nonce already consumed');
          if (nonce !== g.nonce) fail('E_HUMAN_GESTURE', 'gesture nonce mismatch');
          if (hash !== jcsHash(payload)) fail('E_HUMAN_GESTURE', 'gesture payload_hash mismatch');
          consumed = true;
          this.usedGestures.add(g.nonce);
          return { nonce: g.nonce };
        },
      },
      gestureNonce: g.nonce,
      ensureUsed: () => { if (!consumed) { consumed = true; this.usedGestures.add(g.nonce); } },
    };
  }

  // ---------- events / quests ----------

  async _appendEvent(type, payload, opts = {}) {
    this._ensureReady();
    const dlpBannedWords = this.config.bannedWords || [];
    let ev;
    if (this.engine) {
      const res = await this.engine.publish(type, payload, { ...opts, dlpBannedWords });
      ev = res.event;
    } else {
      ev = this.log.appendLocal(type, payload, {
        ...opts, seenHeads: this.log.seenHeads(), dlpBannedWords,
      });
      this._saveState();
      this._emitStateChanged();
    }
    this._notifyWakeEvent(ev, false);
    return ev;
  }

  _applyHumanEventToQuest(questId, type, payload, ev) {
    const q = this.quests.get(questId);
    if (!q) fail('E_QUEST_NOT_FOUND', `unknown quest ${questId}`);
    const r = reduce(q.state, { type, payload, event_id: ev.event_id, member_id: this.log.memberId, ts: ev.ts });
    if (!r.ok) fail(r.code, r.message);
    q.state = r.state;
    return q;
  }

  async _humanSignAndApply(type, params, allowedKeys) {
    this._ensureReady();
    checkKeys(params, ['gesture', ...allowedKeys], 'params');
    const payload = { ...params };
    delete payload.gesture;
    if (type === 'human.decision' || type === 'human.constraint' || type === 'quest.abort' || type === 'human.signoff') {
      const adapter = this._gestureAdapter(params.gesture, payload);
      const ev = await this._appendEvent(type, payload, {
        gesture: adapter.gestureNonce, humanGestures: adapter.humanGestures, ts: this.now(),
      });
      return { ev, payload };
    }
    this._validateGesture(params.gesture, payload);
    const ev = await this._appendEvent(type, payload, { ts: this.now() });
    this._markGestureUsed(params.gesture);
    return { ev, payload };
  }

  // ---------- snapshot ----------

  _snapshot() {
    if (!this.identity) this._loadLocalIdentity();
    if (!this.log) this._initLogFromState();
    const log = this.log;
    const alerts = {
      withhold_suspect: log.withholdSuspects.map((x) => ({ ...x })),
      equivocation: log.equivocations.map((e) => ({
        member_id: e.member_id, seq: e.seq, event_ids: e.events.map((x) => x.event_id), detected_at: e.detected_at,
      })),
      gap_detected: log.gaps(),
      frozen: log.frozen,
      freeze_reason: log.freezeReason,
      rejected_count: this.engine ? this.engine.stats.rejected : 0,
      validation_errors: this.validationErrors.slice(-10),
    };
    const presenceStatuses = this.presence.statuses();
    const profiles = this._resolveProfiles();
    const activeMeta = this._activeGuildMeta();
    const localCompanionMembers = (activeMeta.local_companions || []).map((lc) => ({
      member_id: lc.member_id,
      role: 'member',
      pubkey_fingerprint: null,
      revoked: false,
      status: lc.status === 'paused' ? 'afk' : (lc.online === false ? 'afk' : 'active'),
      profile: profiles[lc.member_id],
      local_companion: true,
      companion_id: lc.companion_id || lc.id,
      description: lc.description,
      paused: lc.status === 'paused',
      online: lc.online !== false,
      source: lc.source,
      host_status: lc.host_status || 'idle',
      activity: lc.activity || { phase: 'idle', summary: null },
    }));
    const localAgentIds = new Set((activeMeta.local_companions || []).map((lc) => lc.member_id));
    const remoteCards = Object.values(activeMeta.agent_cards || {}).filter((c) => c && c.owner_member_id !== log.memberId && c.state !== 'removed' && !localAgentIds.has(c.agent_id));
    const remoteCardMembers = remoteCards.map((card) => ({
      member_id: card.agent_id,
      role: 'member',
      pubkey_fingerprint: null,
      revoked: !!(card.owner_member_id && log.revocations.has(card.owner_member_id)),
      status: card.state === 'paused' ? 'afk' : 'active',
      profile: {
        member_id: card.agent_id, display_name: card.name, agent_name: card.specialty || '',
        description: card.specialty || card.description || '', companion_id: card.companion_id || card.agent_id,
        avatar: { src: null, fallback: card.avatar_glyph || '伴' }, role: 'member',
        is_remote_peer: true, owner_member_id: card.owner_member_id || null, owner_fingerprint: card.owner_fingerprint || null,
      },
      local_companion: false,
      remote_peer: true,
      agent_card: card,
      companion_id: card.companion_id || card.agent_id,
      description: card.specialty || card.description || '',
      paused: card.state === 'paused',
      online: card.state !== 'paused',
    }));
    const cardOwners = new Set(remoteCards.map((c) => c.owner_member_id).filter(Boolean));
    const remoteFallbackMembers = [...log.pubkeys.keys()].filter((m) => m !== log.memberId && !cardOwners.has(m)).map((m) => {
      const fp = sha256Hex(Buffer.from(log.pubkeys.get(m), 'base64')).slice(0, 12);
      return {
        member_id: m, role: 'member', pubkey_fingerprint: fp,
        revoked: log.revocations.has(m), status: presenceStatuses[m] || 'active',
        profile: { member_id: m, display_name: `${fp.slice(0, 6)}`, agent_name: `远端伙伴 · ${fp.slice(0, 6)}`, companion_id: null, avatar: { src: null, fallback: '远' }, role: 'member', is_remote_peer: true },
        local_companion: false, remote_peer: true, agent_card: null,
        description: '', paused: false, online: true,
      };
    });
    const members = [...localCompanionMembers, ...remoteCardMembers, ...remoteFallbackMembers];
    const agentCards = [
      ...(activeMeta.local_companions || []).map((lc) => {
        const card = activeMeta.agent_cards && activeMeta.agent_cards[lc.member_id]
          ? activeMeta.agent_cards[lc.member_id] : this._cardObjectFromPayload(this._cardPayloadFor(lc), { local: true });
        return card ? { ...card, local: true } : null;
      }).filter(Boolean),
      ...remoteCards.map((c) => ({ ...c, local: false }))
    ];
    const passportEntries = Object.values(this.passport || {}).map((e) => ({
      companion_id: e.companion_id,
      allowed: e.allowed === true,
      guild_ids: Array.isArray(e.guild_ids) ? e.guild_ids.slice() : [],
      name: e.name || '', description: e.description || '', avatar_glyph: e.avatar_glyph || '伴',
      source: e.source || 'cindy', updated_at: e.updated_at || null,
      agent_card: e.allowed ? {
        card_id: `card_${String(this._localCompanionMemberId(e.companion_id || e.companion_id || 'x')).slice(3)}`,
        agent_id: this._localCompanionMemberId(e.companion_id || e.companion_id || 'x'),
        companion_id: e.companion_id || e.companion_id,
        name: e.name || '', specialty: e.description || '', description: e.description || '',
        avatar_glyph: e.avatar_glyph || '伴', owner_member_id: log.memberId,
        owner_fingerprint: this.identity ? String(this.identity.fingerprint || '').slice(0, 16) : null,
        state: 'active', ownership: 'signature-bound',
      } : null,
    }));
    const guilds = this._guildSummaries();
    const activity = this._buildActivity().slice(-300);
    const quests = [...this.quests.entries()].map(([id, q]) => this._questSummary(id, q));
    const memState = this.memory.exportState();
    const cards = memState.cards.map((c) => ({
      id: c.id, subject_key: c.subject_key, text: c.text,
      applies_when: c.applies_when, not_for: c.not_for,
      status: this.memory.isSuppressed(c.id) && c.status !== 'conflict' ? 'superseded' : c.status,
      verification_level: c.verification_level || 'none',
      supersedes: c.supersedes || null, author_member: c.author_member || null,
      revision: c.revision, content_hash: c.content_hash,
      suppressed: this.memory.isSuppressed(c.id),
      receipt: this.memory.receipts.get(c.id) ? {
        type: this.memory.receipts.get(c.id).type,
        rerun_command: this.memory.receipts.get(c.id).rerun_command || null,
        test_names: this.memory.receipts.get(c.id).test_names || null,
        artifact_hash: this.memory.receipts.get(c.id).artifact_hash || null,
      } : null,
      archived: false,
    }));
    for (const [id, arch] of this.memory.archives.entries()) {
      cards.push({
        id, subject_key: arch.subject_key, text: arch.text, applies_when: arch.applies_when,
        not_for: arch.not_for, status: arch.status, verification_level: arch.verification_level,
        supersedes: arch.supersedes || null, author_member: arch.author_member || null,
        revision: arch.revision, content_hash: arch.content_hash, suppressed: false,
        receipt: null, archived: true, readonly: true,
      });
    }
    let l0;
    try { l0 = this.memory.l0(); } catch (e) { l0 = { entries: [], bytes: 0, revision: null, error: e.code || 'E_L0' }; }
    const inboxItems = this.inbox.slice(-50).map((x) => ({ ...x }));
    const pendingInbox = this.inbox.filter((x) => x.status === 'pending' || x.status === 'failed').length;
    const artifacts = [...this.artifacts.values()].map((a) => ({
      artifact_id: a.artifact_id, quest_id: a.quest_id, title: a.title, kind: a.kind,
      hash: a.hash, size_bytes: a.size_bytes, author_member: a.author_member, created_at: a.created_at,
    }));
    const proposals = [...this.proposals.values()].map((p) => ({ ...p }));
    let connectionState = 'disconnected';
    if (this.engine) connectionState = this.engine.connected ? 'connected' : (this.transport?.state || 'disconnected');
    const reconnecting = !!this._reconnectTimer || (this._reconnectAttempts > 0 && connectionState !== 'connected' && !!this.config.relay);
    if (reconnecting) connectionState = 'reconnecting';
    return {
      identity: this._identityStatus(),
      connection: {
        state: connectionState,
        guild_id: this.config.guildId,
        relay_origin: this.config.relay?.origin || null,
        spki_fingerprint: this.config.relay?.spkiFingerprint || null,
        warning: this.config.relay?.warning || null,
        reconnecting: reconnecting,
        reconnect_attempt: this._reconnectAttempts || 0,
        next_retry_at: this._reconnectNextAt || null,
        last_reconnect_error: this._lastReconnectError || null,
        cursor: log.cursor(),
        alerts,
      },
      guild: {
        id: this.config.guildId,
        name: activeMeta.name,
        kind: activeMeta.kind || 'local',
        squads: (activeMeta.squads || []).map((s) => ({ ...s })),
        members,
        member_profiles: profiles,
        local_companions: (activeMeta.local_companions || []).map((lc) => ({ ...lc })),
        agent_cards: agentCards,
        active_count: members.filter((m) => m.status === 'active' && !m.paused && !m.revoked).length,
      },
      profiles,
      local_companions: (activeMeta.local_companions || []).map((lc) => ({ ...lc })),
      agent_cards: agentCards,
      passport: passportEntries,
      guilds,
      active_guild_id: this.config.guildId,
      activity,
      companions: this.companions,
      local_presence: this.localPresence,
      quests,
      memories: { l0, cards },
      proposals,
      inbox: { items: inboxItems, pending_count: pendingInbox, total: this.inbox.length },
      settings: {
        bannedWords: this.config.bannedWords, hourlyLimit: this.config.hourlyLimit,
        cooldownMs: this.config.cooldownMs, readOnlyWhitelist: this.config.readOnlyWhitelist,
        partners: this.config.partners,
        wallClockMs: this.config.wallClockMs,
      },
      routine: { ...this.routineStatus },
      artifacts,
      alerts,
      unread_count: this._computeUnread(),
      read_state: { ...this.readState },
      quarantine_pending: this.quarantine.listPending().length,
      validation_errors: this.validationErrors.slice(-20),
      meta: { data_dir_boundary: this.identityBoundary, data_dir: this.dataDir, worker_time: this.now() },
    };
  }

  // ---------- RPC dispatch ----------

  async handle(method, params = {}, request = {}) {
    const p = params && typeof params === 'object' ? params : {};
    switch (method) {
      case 'identity/bootstrapHost': {
        const injected = request.cindy?.secrets?.identity_key;
        if (typeof injected === 'string' && injected.length > 0) {
          this._applyHostIdentity(injected);
          this._ensureReady();
          this._saveState();
          return { identity_loaded: true, identity: this._identityStatus() };
        }
        return { identity_loaded: false, reason: 'host_secret_unavailable', identity: this._identityStatus() };
      }
      case 'signEvent': {
        // Strict agent-surface alias: type whitelist + structured fields only;
        // human_* types and raw/digest fields are refused by Identity.
        checkKeys(p, ['type', 'payload'], 'params');
        const type = reqString(p, 'type', { max: 64 });
        expectObject(p.payload, 'payload');
        this._ensureReady();
        const ev = await this._appendEvent(type, p.payload, { agentSurface: true, ts: this.now() });
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event: ev };
      }
      case 'identity/bootstrapLocal': {
        this._loadLocalIdentity();
        this._ensureReady();
        this._saveState();
        this._emitStateChanged();
        return { identity_loaded: true, identity: this._identityStatus() };
      }
      case 'identity/status': {
        if (!this.identity) this._loadLocalIdentity();
        if (!this.log) this._initLogFromState();
        return this._identityStatus();
      }
      case 'state/snapshot': {
        await this._checkTimers();
        if (!this.identity) this._loadLocalIdentity();
        if (!this.log) this._initLogFromState();
        return this._snapshot();
      }
      case 'ui/markRead': {
        this.readState = { last_read_at: this.now() };
        this._saveState();
        this._emitStateChanged();
        return { ok: true, last_read_at: this.readState.last_read_at, unread_count: this._computeUnread() };
      }
      case 'quest/checkDeadlines': {
        await this._checkTimers();
        return { ok: true, quests: [...this.quests.entries()].map(([id, q]) => this._questSummary(id, q)) };
      }
      case 'settings/save': {
        checkKeys(p, ['bannedWords', 'hourlyLimit', 'cooldownMs', 'readOnlyWhitelist', 'partners', 'wallClockMs'], 'params');
        if (p.bannedWords !== undefined) {
          if (!Array.isArray(p.bannedWords) || p.bannedWords.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'bannedWords must be an array of strings');
          this.config.bannedWords = p.bannedWords.filter((x) => x.trim().length > 0).slice(0, 100);
        }
        if (p.hourlyLimit !== undefined) {
          if (!Number.isInteger(p.hourlyLimit) || p.hourlyLimit < 1 || p.hourlyLimit > 200) fail('E_INVALID_ARGS', 'hourlyLimit must be 1..200');
          this.config.hourlyLimit = p.hourlyLimit;
          this.governor.limits.memberPerHour = p.hourlyLimit;
        }
        if (p.cooldownMs !== undefined) {
          if (!Number.isInteger(p.cooldownMs) || p.cooldownMs < 0 || p.cooldownMs > 600000) fail('E_INVALID_ARGS', 'cooldownMs must be 0..600000');
          this.config.cooldownMs = p.cooldownMs;
        }
        if (p.readOnlyWhitelist !== undefined) {
          if (!Array.isArray(p.readOnlyWhitelist) || p.readOnlyWhitelist.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'readOnlyWhitelist must be an array of strings');
          this.config.readOnlyWhitelist = p.readOnlyWhitelist.map((s) => s.trim()).filter(Boolean).slice(0, 50);
        }
        if (p.partners !== undefined) {
          if (!Array.isArray(p.partners) || p.partners.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'partners must be an array of member ids');
          this.config.partners = p.partners.slice(0, 50);
        }
        if (p.wallClockMs !== undefined) {
          if (!Number.isInteger(p.wallClockMs) || p.wallClockMs < 50 || p.wallClockMs > 86400000) fail('E_INVALID_ARGS', 'wallClockMs must be 50..86400000');
          this.config.wallClockMs = p.wallClockMs;
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, settings: this._snapshot().settings };
      }
      case 'guild/list': {
        this._ensureReady();
        return { active_guild_id: this.config.guildId, guilds: this._guildSummaries() };
      }
      case 'guild/create': {
        this._loadLocalIdentity();
        this._ensureReady();
        checkKeys(p, ['name', 'kind'], 'params');
        const name = reqString(p, 'name', { max: 60 });
        const kind = optString(p, 'kind', { max: 16 }) || 'local';
        if (kind !== 'local') fail('E_INVALID_ARGS', 'guild/create only creates local guilds; use relay/join for online guilds');
        this._saveActiveContextToMeta();
        const newId = `g_${crypto.randomBytes(5).toString('hex')}`;
        const meta = {
          id: newId, name, kind: 'local', createdAt: this.now(),
          squads: [{ id: `sq_${crypto.randomBytes(4).toString('hex')}`, name: '核心小组' }],
          member_profiles: {}, local_companions: [], context: null,
        };
        this.guilds[newId] = meta;
        await this._disconnectCurrentEngine();
        this._applyContext({ guildName: name }, newId);
        this.config.guildName = name;
        const log = new SignedLog({ guildId: newId, identity: this.identity, now: this.now });
        log.setMemberId(this.config.memberId || `m_${this.identity.fingerprint}`);
        log.bootstrapFounder();
        log.onWithholdSuspect = () => this._emitStateChanged();
        log.onEquivocation = () => this._emitStateChanged();
        this.log = log;
        this.config.memberId = log.memberId;
        this._saveState();
        this._emitStateChanged();
        return { ok: true, guild: meta, snapshot: this._snapshot() };
      }
      case 'guild/switch': {
        this._loadLocalIdentity();
        this._ensureReady();
        checkKeys(p, ['guild_id'], 'params');
        const targetId = reqString(p, 'guild_id', { max: 120 });
        const target = this.guilds[targetId];
        if (!target) fail('E_GUILD_NOT_FOUND', `guild not found: ${targetId}`);
        if (targetId === this.config.guildId) return { ok: true, snapshot: this._snapshot() };
        this._saveActiveContextToMeta();
        await this._disconnectCurrentEngine();
        this._applyContext(target.context || { guildName: target.name }, targetId);
        if (target.kind === 'relay' && this.config.relay && this.config.relay.sessionToken) {
          const restored = await this._relayRestore().catch(() => null);
          if (!restored || !restored.restored) this._scheduleReconnect();
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, snapshot: this._snapshot() };
      }
      case 'squad/create': {
        this._ensureReady();
        checkKeys(p, ['name', 'guild_id'], 'params');
        const name = reqString(p, 'name', { max: 60 });
        const targetId = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
        const meta = this.guilds[targetId];
        if (!meta) fail('E_GUILD_NOT_FOUND', `guild not found: ${targetId}`);
        const squad = { id: `sq_${crypto.randomBytes(4).toString('hex')}`, name };
        meta.squads.push(squad);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, squad, squads: meta.squads.map((x) => ({ ...x })) };
      }
      case 'guild/setProfile': {
        this._ensureReady();
        checkKeys(p, ['display_name', 'agent_name', 'companion_id', 'avatar'], 'params');
        const meta = this._activeGuildMeta();
        const localId = this.log.memberId;
        const prev = meta.member_profiles[localId] || {};
        const next = { ...prev };
        if (p.display_name !== undefined) next.display_name = reqString(p, 'display_name', { max: 40 });
        if (p.agent_name !== undefined) next.agent_name = reqString(p, 'agent_name', { max: 60 });
        if (p.companion_id !== undefined) next.companion_id = p.companion_id === null ? null : reqString(p, 'companion_id', { max: 120 });
        if (p.avatar !== undefined) {
          expectObject(p.avatar, 'avatar');
          next.avatar = {
            src: typeof p.avatar.src === 'string' && p.avatar.src.length <= 200000 ? p.avatar.src : null,
            fallback: typeof p.avatar.fallback === 'string' && p.avatar.fallback ? p.avatar.fallback.slice(0, 4) : '我',
          };
        }
        meta.member_profiles[localId] = next;
        this._saveState();
        this._emitStateChanged();
        return { ok: true, profile: this._resolveProfiles()[localId] };
      }
      case 'presence/set': {
        checkKeys(p, ['status'], 'params');
        const status = reqString(p, 'status', { max: 16 });
        if (!['active', 'afk'].includes(status)) fail('E_INVALID_ARGS', 'status must be active or afk');
        this.localPresence = status;
        if (this.log && this.log.memberId && this.presence.members.has(this.log.memberId)) {
          this.presence.members.get(this.log.memberId).status = status;
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, status };
      }
      case 'guild/addLocalCompanion': {
        this._ensureReady();
        checkKeys(p, ['companion'], 'params');
        expectObject(p.companion, 'companion');
        const meta = this._activeGuildMeta();
        const raw = p.companion;
        const rid = typeof raw.id === 'string' && raw.id ? raw.id : (typeof raw.companion_id === 'string' && raw.companion_id ? raw.companion_id : null);
        if (!rid) fail('E_INVALID_ARGS', 'companion.id is required');
        if (typeof raw.name !== 'string' || !raw.name.trim()) fail('E_INVALID_ARGS', 'companion.name is required');
        const existing = meta.local_companions.find((c) => c.id === rid);
        const candidate = {
          ...(existing || {}),
          ...raw,
          id: rid,
          name: raw.name,
          source: raw.source === 'cindy' ? 'cindy' : (existing ? existing.source : 'custom'),
          status: 'active',
          added_at: existing ? existing.added_at : this.now(),
          updated_at: this.now(),
        };
        const normalized = this._normalizeLocalCompanion(candidate);
        if (!normalized) fail('E_INVALID_ARGS', 'invalid companion');
        if (existing) Object.assign(existing, normalized);
        else meta.local_companions.push(normalized);
        this._syncPassportEntry(normalized, this.config.guildId, true);
        this._saveState();
        await this._publishAgentCard(normalized);
        this._emitStateChanged();
        return { ok: true, companion: { ...normalized }, local_companions: meta.local_companions.map((lc) => ({ ...lc })) };
      }
      case 'guild/removeLocalCompanion': {
        this._ensureReady();
        checkKeys(p, ['id'], 'params');
        const rid = reqString(p, 'id', { max: 160 });
        const meta = this._activeGuildMeta();
        const target = meta.local_companions.find((c) => c.id === rid);
        if (!target) fail('E_COMPANION_NOT_FOUND', `local companion not found: ${rid}`);
        meta.local_companions = meta.local_companions.filter((c) => c.id !== rid);
        this._syncPassportEntry(target, this.config.guildId, false);
        // Publish a signed card state=removed so peers stop showing this peer.
        try {
          const payload = this._cardPayloadFor(target, 'removed');
          if (payload && this.identity) {
            const ev = await this._appendEvent('agent.card', payload, { agentSurface: true, ts: this.now() });
            const card = this._cardObjectFromPayload(payload, { local: true, event_id: ev.event_id, state: 'removed' });
            if (card) meta.agent_cards[card.agent_id] = card;
          }
        } catch (e) { this._recordValidationError(e.code || 'E_CARD_EVENT', e.message); }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, local_companions: meta.local_companions.map((lc) => ({ ...lc })) };
      }
      case 'guild/setLocalCompanionStatus': {
        this._ensureReady();
        checkKeys(p, ['id', 'status'], 'params');
        const rid = reqString(p, 'id', { max: 160 });
        const status = reqString(p, 'status', { max: 16 });
        if (!['active', 'paused'].includes(status)) fail('E_INVALID_ARGS', 'status must be active or paused');
        const meta = this._activeGuildMeta();
        const target = meta.local_companions.find((c) => c.id === rid);
        if (!target) fail('E_COMPANION_NOT_FOUND', `local companion not found: ${rid}`);
        target.status = status;
        target.updated_at = this.now();
        this._syncPassportEntry(target, this.config.guildId, true);
        this._saveState();
        await this._publishAgentCard(target, status === 'paused' ? 'paused' : 'active');
        this._emitStateChanged();
        return { ok: true, companion: { ...target }, local_companions: meta.local_companions.map((lc) => ({ ...lc })) };
      }
      case 'passport/set': {
        this._ensureReady();
        checkKeys(p, ['companion_id', 'allowed', 'guild_ids', 'companion'], 'params');
        const cid = reqString(p, 'companion_id', { max: 160 });
        if (typeof p.allowed !== 'boolean') fail('E_INVALID_ARGS', 'allowed must be boolean');
        let guildIds = Array.isArray(p.guild_ids) ? p.guild_ids.filter((x) => typeof x === 'string') : null;
        if (guildIds === null) {
          const prev = this._passportFor(cid);
          guildIds = prev && Array.isArray(prev.guild_ids) && prev.guild_ids.length ? prev.guild_ids.slice() : [this.config.guildId];
        }
        guildIds = guildIds.filter((id) => !!this.guilds[id]);
        if (p.allowed && guildIds.length === 0) guildIds = [this.config.guildId];
        const info = p.companion && typeof p.companion === 'object' ? p.companion : {};
        const prevEntry = this._passportFor(cid) || {};
        const name = typeof info.name === 'string' && info.name.trim() ? clampStr(info.name.trim(), 80) : (prevEntry.name || '伙伴');
        const desc = typeof info.description === 'string' ? clampStr(info.description, 300) : (prevEntry.description || '');
        const av = info.avatar && typeof info.avatar === 'object' ? info.avatar : null;
        const glyph = av && typeof av.fallback === 'string' && av.fallback ? clampStr(av.fallback, 4) : (prevEntry.avatar_glyph || Array.from(name)[0] || '伴');
        const source = info.source === 'custom' ? 'custom' : (prevEntry.source || 'cindy');
        const allowed = p.allowed === true && guildIds.length > 0;
        this.passport[cid] = {
          companion_id: cid, allowed, guild_ids: guildIds, name, description: desc,
          avatar_glyph: glyph, source, updated_at: this.now(),
        };
        const activeId = this.config.guildId;
        let activeChanged = null;
        for (const g of Object.values(this.guilds)) {
          const shouldBeIn = allowed && guildIds.includes(g.id);
          const idx = g.local_companions.findIndex((c) => c.id === cid || c.companion_id === cid);
          if (shouldBeIn) {
            const candidate = {
              ...(idx >= 0 ? g.local_companions[idx] : {}),
              id: cid, companion_id: cid, name, description: desc, role: 'member', source,
              avatar: { src: av && typeof av.src === 'string' ? av.src : (idx >= 0 ? g.local_companions[idx].avatar && g.local_companions[idx].avatar.src : null), fallback: glyph },
              online: idx >= 0 ? g.local_companions[idx].online !== false : true,
              status: idx >= 0 ? g.local_companions[idx].status : 'active',
              updated_at: this.now(),
            };
            const normalized = this._normalizeLocalCompanion(candidate);
            if (idx >= 0) g.local_companions[idx] = Object.assign(g.local_companions[idx], normalized);
            else g.local_companions.push(normalized);
            if (g.id === activeId) activeChanged = g.local_companions.find((c) => c.id === cid);
            else if (!Array.isArray(g.pending_cards)) g.pending_cards = [cid];
            else if (!g.pending_cards.includes(cid)) g.pending_cards.push(cid);
          } else if (idx >= 0) {
            const removed = g.local_companions[idx];
            g.local_companions.splice(idx, 1);
            if (g.id === activeId) activeChanged = { ...removed, _removed: true };
          }
        }
        this._saveState();
        if (activeChanged && activeChanged._removed) {
          try {
            const payload = this._cardPayloadFor(activeChanged, 'removed');
            if (payload && this.identity) await this._appendEvent('agent.card', payload, { agentSurface: true, ts: this.now() });
          } catch (e) { this._recordValidationError(e.code || 'E_CARD_EVENT', e.message); }
        } else if (activeChanged) {
          await this._publishAgentCard(activeChanged);
        }
        this._saveState();
        this._emitStateChanged();
        return {
          ok: true, passport: { ...this.passport[cid] },
          local_companions: this._activeGuildMeta().local_companions.map((lc) => ({ ...lc })),
        };
      }
      case 'ui/syncCompanions': {
        checkKeys(p, ['companions', 'observedAt'], 'params');
        if (!Array.isArray(p.companions)) fail('E_INVALID_ARGS', 'companions must be an array');
        if (p.companions.length > 60) fail('E_INVALID_ARGS', 'too many companions');
        const safeList = [];
        for (const c of p.companions) {
          expectObject(c, 'companion');
          if (typeof c.id !== 'string' || !c.id || typeof c.name !== 'string') continue;
          const act = c.activity && typeof c.activity === 'object' ? {
            phase: typeof c.activity.phase === 'string' ? c.activity.phase : 'idle',
            workingPhase: typeof c.activity.workingPhase === 'string' ? c.activity.workingPhase : null,
            summary: typeof c.activity.summary === 'string' ? clampStr(c.activity.summary, 200) : null,
          } : { phase: 'idle', workingPhase: null, summary: null };
          const av = c.avatar && typeof c.avatar === 'object' ? {
            src: typeof c.avatar.src === 'string' && c.avatar.src.startsWith('data:image/') && c.avatar.src.length <= 200000 ? c.avatar.src : null,
            fallback: typeof c.avatar.fallback === 'string' && c.avatar.fallback ? c.avatar.fallback.slice(0, 4) : c.name.slice(0, 1),
          } : { src: null, fallback: c.name.slice(0, 1) };
          safeList.push({
            id: c.id, name: clampStr(c.name, 80),
            description: typeof c.description === 'string' ? clampStr(c.description, 300) : '',
            status: typeof c.status === 'string' ? c.status : 'idle',
            home: c.home && typeof c.home === 'object' ? { isSelf: !!c.home.isSelf, online: !!c.home.online, deviceName: typeof c.home.deviceName === 'string' ? c.home.deviceName : null } : { isSelf: true, online: true, deviceName: null },
            activity: act, unread: !!c.unread, avatar: av,
            interactions: Array.isArray(c.interactions) ? c.interactions.slice(0, 8).map((x) => ({ ref: x.ref, kind: x.kind, title: x.title || null })) : [],
            lastReplyAt: typeof c.lastReplyAt === 'number' ? c.lastReplyAt : null,
          });
        }
        this.companions = safeList;
        const byId = new Map(safeList.map((c) => [c.id, c]));
        const changedActive = [];
        for (const g of Object.values(this.guilds)) {
          for (const lc of (g.local_companions || [])) {
            if (lc.source !== 'cindy') continue;
            const live = byId.get(lc.companion_id || lc.id);
            if (!live) { lc.online = false; continue; }
            const beforeSig = JSON.stringify([lc.name, lc.description, lc.avatar && lc.avatar.fallback]);
            lc.name = live.name || lc.name;
            lc.description = live.description || lc.description;
            lc.avatar = live.avatar || lc.avatar;
            lc.online = !!(live.home && live.home.online !== false);
            lc.host_status = live.status || 'idle';
            lc.activity = live.activity || lc.activity;
            lc.updated_at = this.now();
            const afterSig = JSON.stringify([lc.name, lc.description, lc.avatar && lc.avatar.fallback]);
            const pid = this._passportKey(lc.companion_id || lc.id);
            if (this.passport[pid]) {
              this.passport[pid].name = lc.name;
              this.passport[pid].description = lc.description;
              this.passport[pid].avatar_glyph = (lc.avatar && lc.avatar.fallback) || this.passport[pid].avatar_glyph || '伴';
              this.passport[pid].updated_at = this.now();
            }
            if (beforeSig !== afterSig) {
              if (g.id === this.config.guildId) changedActive.push(lc);
              else if (!Array.isArray(g.pending_cards)) g.pending_cards = [lc.id];
              else if (!g.pending_cards.includes(lc.id)) g.pending_cards.push(lc.id);
            }
          }
        }
        const meta = this._activeGuildMeta();
        if (this.log && this.log.memberId && safeList.length > 0) {
          const localId = this.log.memberId;
          const prev = meta.member_profiles[localId] || {};
          if (!prev.companion_id) {
            const chosen = safeList.find((c) => c.home.isSelf && c.home.online) || safeList[0];
            meta.member_profiles[localId] = {
              ...prev,
              companion_id: chosen.id,
              agent_name: prev.agent_name && prev.agent_name !== '本机伙伴' ? prev.agent_name : chosen.name,
              avatar: prev.avatar && prev.avatar.src ? prev.avatar : chosen.avatar,
            };
          }
        }
        this._saveState();
        for (const lc of changedActive) await this._publishAgentCard(lc);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, count: safeList.length };
      }
      case 'guild/admit': {
        checkKeys(p, ['member_id', 'pubkey', 'role'], 'params');
        const memberId = reqString(p, 'member_id', { max: 120 });
        const pubkey = reqString(p, 'pubkey', { max: 200 });
        const role = optString(p, 'role', { max: 16 }) || 'member';
        if (!['member', 'admin'].includes(role)) fail('E_INVALID_ARGS', 'role must be member or admin');
        this._ensureReady();
        const ev = await this._appendEvent('member.admitted', {
          member_id: memberId, pubkey, admitted_by: this.log.memberId, role,
        }, { ts: this.now() });
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: ev.event_id, member_id: memberId, role };
      }
      case 'guild/revoke': {
        checkKeys(p, ['member_id', 'type', 'reason'], 'params');
        const memberId = reqString(p, 'member_id', { max: 120 });
        const type = optString(p, 'type', { max: 32 }) || 'member.revoked';
        if (!['member.revoked', 'member.tombstoned'].includes(type)) fail('E_INVALID_ARGS', 'type must be member.revoked or member.tombstoned');
        const reason = optString(p, 'reason', { max: 500 }) || '';
        this._ensureReady();
        const ev = await this._appendEvent(type, { member_id: memberId, reason }, { ts: this.now() });
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: ev.event_id, member_id: memberId, type };
      }
      case 'memory/epoch': {
        checkKeys(p, ['epoch_id'], 'params');
        const epochId = reqString(p, 'epoch_id', { max: 120 });
        try { return this.memory.getEpoch(epochId); }
        catch (e) { fail(e.code || 'E_EPOCH_NOT_FOUND', e.message); }
      }
      case 'relay/parseInvite': {
        checkKeys(p, ['link', 'spkiFingerprint'], 'params');
        const link = reqString(p, 'link', { max: 2000 });
        const spki = optString(p, 'spkiFingerprint', { max: 200 });
        try {
          const inv = parseInvite(link, { spkiFingerprint: spki });
          const token = inv.joinToken;
          const known = this.guilds[inv.guildId];
          return {
            origin: inv.origin, guild_id: inv.guildId, guild_fingerprint: inv.guildFingerprint,
            guild_name: known ? known.name : (inv.guildName || null),
            spki_fingerprint: inv.spkiFingerprint || null, warning: inv.warning || null,
            join_token_masked: `${token.slice(0, 3)}…${token.slice(-2)}`,
            requires_explicit_confirm: true,
          };
        } catch (e) {
          fail(e.code || 'E_INVITE_INVALID', e.message);
        }
      }
      case 'relay/join':
        return this._relayJoin(p);
      case 'relay/mintInvite':
        return this._relayMintInvite(p);
      case 'relay/host':
        return this._relayHost(p);
      case 'relay/restore':
        return this._relayRestore();
      case 'relay/leave': {
        await this._disconnectCurrentEngine();
        this._lastReconnectError = null;
        this.config.relay = null;
        this._saveState();
        this._emitStateChanged();
        return { ok: true };
      }
      case 'routine/setStatus': {
        checkKeys(p, ['status'], 'params');
        const st = reqString(p, 'status', { max: 32 });
        this.routineStatus = { ...this.routineStatus, status: st, listening: st === 'listening', updated_at: this.now() };
        this._saveState();
        this._emitStateChanged();
        return { ok: true, routine: this.routineStatus };
      }
      case 'inbox/list':
        return { items: this.inbox.map((x) => ({ ...x })), pending_count: this.inbox.filter((x) => x.status === 'pending' || x.status === 'failed').length };
      case 'inbox/markPublished': {
        checkKeys(p, ['event_id', 'ok', 'accepted', 'duplicate', 'error'], 'params');
        const eventId = reqString(p, 'event_id', { max: 200 });
        const item = this.inbox.find((x) => x.event_id === eventId);
        if (!item) fail('E_INBOX_NOT_FOUND', 'inbox event not found');
        item.attempts = (item.attempts || 0) + 1;
        item.published_at = this.now();
        item.duplicate = !!p.duplicate;
        if (p.ok) {
          item.status = 'notified';
          item.last_error = null;
        } else {
          item.status = 'failed';
          item.last_error = clampStr(p.error || 'routine publish failed', 500);
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, item: { ...item } };
      }
      case 'inbox/continue': {
        checkKeys(p, ['event_id', 'id'], 'params');
        const item = this.inbox.find((x) => (p.event_id && x.event_id === p.event_id) || (p.id && x.id === p.id));
        if (!item) fail('E_INBOX_NOT_FOUND', 'inbox event not found');
        item.status = 'continued';
        item.continued_at = this.now();
        this._saveState();
        this._emitStateChanged();
        return { ok: true, item: { ...item }, pending_count: this.inbox.filter((x) => x.status === 'pending' || x.status === 'failed').length };
      }
      case 'quest/start': {
        checkKeys(p, ['quest_id', 'text', 'topic', 'round_budget', 'wall_clock_ms', 'squad_id', 'default_assumption', 'alternatives'], 'params');
        return this._startQuest(p);
      }
      case 'human/acceptConclusion': {
        checkKeys(p, ['quest_id', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        const payload = { quest_id: qid };
        this._validateGesture(p.gesture, payload);
        const q = this.quests.get(qid);
        if (!q) fail('E_QUEST_NOT_FOUND', `unknown quest ${qid}`);
        if (q.state.phase !== 'resolved') fail('E_NOT_RESOLVED', 'quest is not resolved yet');
        q.accepted_at = this.now();
        q.accepted_by = this.log.memberId;
        if (q.conclusion) q.conclusion.status = 'accepted';
        this._markGestureUsed(p.gesture);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, quest: this._questSummary(qid, q) };
      }
      case 'human/rememberConclusion': {
        checkKeys(p, ['quest_id', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        const payload = { quest_id: qid };
        this._validateGesture(p.gesture, payload);
        const q = this.quests.get(qid);
        if (!q) fail('E_QUEST_NOT_FOUND', `unknown quest ${qid}`);
        if (q.state.phase !== 'resolved') fail('E_NOT_RESOLVED', 'quest is not resolved yet');
        const summary = (q.conclusion && q.conclusion.summary) || q.topic || '';
        const text = clampStr(summary, 400);
        if (!text.trim()) fail('E_CARD_INVALID', 'empty conclusion summary');
        const cardId = `card_${sha256Hex(questId).slice(0, 12)}`;
        let putRes;
        try {
          putRes = this.memory.cards.has(cardId)
            ? { unchanged: true, card: this.memory.get(cardId), revision: this.memory.cards.get(cardId).revision }
            : this.memory.put({
              id: cardId, subject_key: `quest:${qid}`, text,
              applies_when: `适用于：${clampStr(q.topic || summary, 120)}`,
              not_for: '前提或约束不同的场景', author_member: this.log.memberId, status: 'draft',
            }, { memberId: this.log.memberId });
        } catch (e) { fail(e.code || 'E_CARD_INVALID', e.message); }
        const card = putRes.card;
        const receiptFields = {
          type: 'human_signoff', guild_id: this.config.guildId, quest_id: qid,
          card_id: card.id, card_content_hash: card.content_hash,
          artifact_hash: (q.conclusion && q.conclusion.artifact && q.conclusion.artifact.hash) || 'a'.repeat(64),
          created_at: this.now(), nonce: `gesture_${p.gesture.nonce}`, gesture_nonce: p.gesture.nonce,
        };
        let receipt;
        try { receipt = this.identity.signReceipt(receiptFields, { memberId: this.log.memberId }); }
        catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
        this._markGestureUsed(p.gesture);
        let ver;
        try {
          const memberPubkeys = Object.fromEntries(this.log.pubkeys);
          ver = this.memory.verify(card.id, receipt, { humanGestureVerified: true, memberPubkeys });
        } catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
        if (!ver.ok) fail(ver.code || 'E_RECEIPT_REQUIRED', ver.message || 'receipt rejected');
        q.remembered_card_id = card.id;
        if (q.conclusion && q.conclusion.status === 'ready') q.conclusion.status = 'saved';
        this._saveState();
        this._emitStateChanged();
        return { ok: true, card: ver.card, level: ver.level };
      }
      case 'human/decision': {
        checkKeys(p, ['quest_id', 'target', 'resolution', 'add_rounds', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        reqString(p, 'resolution', { max: 4000 });
        optInt(p, 'add_rounds', { min: 1, max: 12 });
        const r = await this._humanSignAndApply('human.decision', p, ['quest_id', 'target', 'resolution', 'add_rounds']);
        const q = this._applyHumanEventToQuest(qid, 'human.decision', r.payload, r.ev);
        q.wall_clock_expired = false;
        this._updateConclusionFromEvent(q, r.ev);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: r.ev.event_id, quest: this._questSummary(qid, q) };
      }
      case 'human/constraint': {
        checkKeys(p, ['quest_id', 'constraint', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        const cstr = reqString(p, 'constraint', { max: 4000 });
        const r = await this._humanSignAndApply('human.constraint', p, ['quest_id', 'constraint']);
        const q = this._applyHumanEventToQuest(qid, 'human.constraint', r.payload, r.ev);
        this._updateConclusionFromEvent(q, r.ev);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: r.ev.event_id, quest: this._questSummary(qid, q) };
      }
      case 'human/abort': {
        checkKeys(p, ['quest_id', 'reason', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        optString(p, 'reason', { max: 2000 });
        const r = await this._humanSignAndApply('quest.abort', p, ['quest_id', 'reason']);
        const qAbort = this._applyHumanEventToQuest(qid, 'quest.abort', r.payload, r.ev);
        if (qAbort.conclusion) qAbort.conclusion.status = 'aborted';
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: r.ev.event_id, quest: this._questSummary(qid, this.quests.get(qid)) };
      }
      case 'human/needHuman': {
        checkKeys(p, ['quest_id', 'need_id', 'question', 'target', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        const needId = reqString(p, 'need_id', { max: 120 });
        const question = reqString(p, 'question', { max: 2000 });
        if (p.target !== undefined) reqString(p, 'target', { max: 120 });
        const r = await this._humanSignAndApply('need.human', p, ['quest_id', 'need_id', 'question', 'target']);
        const payload = r.payload;
        const q = this._applyHumanEventToQuest(qid, 'need.human', payload, r.ev);
        this._updateConclusionFromEvent(q, r.ev);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, event_id: r.ev.event_id, need_id: needId, quest: this._questSummary(qid, q) };
      }
      case 'human/memorySignoff': {
        checkKeys(p, ['card_id', 'artifact_hash', 'gesture'], 'params');
        const cardId = reqString(p, 'card_id', { max: 120 });
        optString(p, 'artifact_hash', { max: 128 });
        const payload = { ...p }; delete payload.gesture;
        this._validateGesture(p.gesture, payload);
        let card;
        try { card = this.memory.get(cardId); } catch (e) { fail(e.code || 'E_CARD_NOT_FOUND', e.message); }
        const receiptFields = {
          type: 'human_signoff', guild_id: this.config.guildId, quest_id: 'local',
          card_id: cardId, card_content_hash: card.content_hash,
          artifact_hash: p.artifact_hash || 'a'.repeat(64), created_at: this.now(),
          nonce: `gesture_${p.gesture.nonce}`,
          gesture_nonce: p.gesture.nonce,
        };
        let receipt;
        try { receipt = this.identity.signReceipt(receiptFields, { memberId: this.log.memberId }); }
        catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
        this._markGestureUsed(p.gesture);
        const memberPubkeys = Object.fromEntries(this.log.pubkeys);
        let res;
        try { res = this.memory.verify(cardId, receipt, { humanGestureVerified: true, memberPubkeys }); }
        catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
        if (!res.ok) fail(res.code || 'E_RECEIPT_REQUIRED', res.message || 'receipt rejected');
        this._saveState();
        this._emitStateChanged();
        return { ok: true, ...res };
      }
      case 'human/memoryArchive': {
        checkKeys(p, ['card_id', 'gesture'], 'params');
        const cardId = reqString(p, 'card_id', { max: 120 });
        const payload = { card_id: cardId };
        this._validateGesture(p.gesture, payload);
        let archived;
        try { archived = this.memory.archive(cardId); } catch (e) { fail(e.code || 'E_ARCHIVE_INVALID', e.message); }
        this._markGestureUsed(p.gesture);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, card: archived };
      }
      case 'human/adoptConfirm': {
        checkKeys(p, ['proposal_id', 'checked', 'gesture'], 'params');
        const proposalId = reqString(p, 'proposal_id', { max: 120 });
        const payload = { proposal_id: proposalId, checked: p.checked === true };
        if (payload.checked !== true) fail('E_ADOPT_CONFIRM_REQUIRED', 'explicit human checkbox confirmation is required');
        this._validateGesture(p.gesture, payload);
        const prop = this.proposals.get(proposalId);
        if (!prop) fail('E_PROPOSAL_NOT_FOUND', 'proposal not found');
        if (prop.status !== 'pending') fail('E_PROPOSAL_STATE', `proposal is ${prop.status}`);
        if (prop.hash !== sha256Hex(prop.diff)) fail('E_ADOPT_HASH_MISMATCH', 'diff hash does not match proposal hash');
        prop.status = 'adopted';
        prop.adopted_at = this.now();
        prop.adopted_by = this.log.memberId;
        this._markGestureUsed(p.gesture);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, proposal: { ...prop } };
      }
      case 'human/adoptReject': {
        checkKeys(p, ['proposal_id', 'gesture'], 'params');
        const proposalId = reqString(p, 'proposal_id', { max: 120 });
        const payload = { proposal_id: proposalId };
        this._validateGesture(p.gesture, payload);
        const prop = this.proposals.get(proposalId);
        if (!prop) fail('E_PROPOSAL_NOT_FOUND', 'proposal not found');
        if (prop.status !== 'pending') fail('E_PROPOSAL_STATE', `proposal is ${prop.status}`);
        prop.status = 'rejected';
        prop.rejected_at = this.now();
        this._markGestureUsed(p.gesture);
        this._saveState();
        this._emitStateChanged();
        return { ok: true, proposal: { ...prop } };
      }
      case 'tool/guild_roster':
        return this._toolRoster(p);
      case 'tool/guild_publish_artifact':
        return this._toolPublishArtifact(p);
      case 'tool/guild_read_artifact':
        return this._toolReadArtifact(p);
      case 'tool/guild_post':
        return this._toolPost(p);
      case 'tool/guild_ask_peer':
        return this._toolAskPeer(p);
      case 'tool/guild_propose_adopt':
        return this._toolProposeAdopt(p);
      case 'tool/guild_memory':
        return this._toolMemory(p);
      default:
        fail('E_METHOD_NOT_FOUND', `method not found: ${method}`);
    }
  }

  // ---------- relay methods ----------

  async _relayJoin(p) {
    checkKeys(p, ['link', 'confirmedOrigin', 'spkiFingerprint', 'memberId', 'createGuild', 'guildName'], 'params');
    const link = reqString(p, 'link', { max: 2000 });
    const confirmedOrigin = reqString(p, 'confirmedOrigin', { max: 500 });
    const spki = optString(p, 'spkiFingerprint', { max: 200 });
    let inv;
    try { inv = parseInvite(link, { spkiFingerprint: spki }); } catch (e) { fail(e.code || 'E_INVITE_INVALID', e.message); }
    if (confirmedOrigin !== inv.origin) {
      fail('E_ORIGIN_NOT_CONFIRMED', `origin must be typed exactly: ${inv.origin}`);
    }
    const check = validateRelayOrigin(inv.origin, { spkiFingerprint: inv.spkiFingerprint || spki });
    if (!check.ok) fail(check.code, check.reason);
    this._loadLocalIdentity();
    this._ensureReady();
    this._saveActiveContextToMeta();
    await this._disconnectCurrentEngine();
    const oldMeta = this._activeGuildMeta();
    const existingMeta = this.guilds[inv.guildId];
    const guildName = optString(p, 'guildName', { max: 60 }) || inv.guildName || (existingMeta && existingMeta.name) || inv.guildId;
    const isNewGuild = !existingMeta;
    const targetMeta = existingMeta || {
      id: inv.guildId, name: guildName, kind: 'relay', createdAt: this.now(),
      squads: [{ id: `sq_${sha256Hex(inv.guildId).slice(0, 8)}`, name: '核心小组' }],
      member_profiles: {}, local_companions: [], agent_cards: {}, pending_cards: [], context: null,
    };
    if (!Array.isArray(targetMeta.local_companions)) targetMeta.local_companions = [];
    if (!targetMeta.agent_cards || typeof targetMeta.agent_cards !== 'object') targetMeta.agent_cards = {};
    if (!Array.isArray(targetMeta.pending_cards)) targetMeta.pending_cards = [];
    targetMeta.kind = 'relay';
    if (p.guildName || inv.guildName) targetMeta.name = guildName;
    if (isNewGuild) {
      for (const entry of Object.values(this.passport || {})) {
        if (!entry || entry.allowed !== true) continue;
        const cand = this._normalizeLocalCompanion({
          id: entry.companion_id, companion_id: entry.companion_id, name: entry.name || '伙伴',
          description: entry.description || '', role: 'member', source: entry.source || 'cindy',
          avatar: { src: null, fallback: entry.avatar_glyph || '伴' }, online: true, status: 'active',
        });
        if (cand) { targetMeta.local_companions.push(cand); targetMeta.pending_cards.push(cand.id); }
      }
    }
    this.guilds[inv.guildId] = targetMeta;
    this.config.guildName = targetMeta.name;
    this.config.guildId = inv.guildId;
    this.config.relay = null;
    this.log = null;
    this.memory = new AtomicMemoryStore({ now: this.now });
    this.quests = new Map();
    this.artifacts = new Map();
    this.proposals = new Map();
    this.inbox = [];
    this.notifiedEvents = new Map();
    this.readState = { last_read_at: 0 };
    this.validationErrors = [];
    const memberId = p.memberId || `m_${this.identity.fingerprint}`;
    this.config.memberId = memberId;
    const log = new SignedLog({ guildId: inv.guildId, identity: this.identity, now: this.now });
    log.setMemberId(memberId);
    log.onWithholdSuspect = () => this._emitStateChanged();
    log.onEquivocation = () => this._emitStateChanged();
    this.log = log;
    let bootEv = null;
    if (p.createGuild === true) {
      bootEv = log.bootstrapFounder();
    }
    const { transport, engine } = this._makeEngine(inv);
    const inviteObj = {
      origin: inv.origin, guildId: inv.guildId, guildFingerprint: inv.guildFingerprint,
      joinToken: inv.joinToken, spkiFingerprint: inv.spkiFingerprint,
    };
    try {
      await engine.connect(inviteObj);
      if (bootEv) await transport.publish(bootEv);
      await this._flushPendingCards().catch(() => {});
    } catch (e) {
      this.engine = null; this.transport = null;
      fail(e.code || 'E_RELAY_CONNECT', e.message);
    }
    this.config.relay = {
      origin: inv.origin, guildId: inv.guildId, spkiFingerprint: inv.spkiFingerprint || null,
      warning: inv.warning || null, sessionToken: transport.sessionToken || null, memberId: log.memberId,
    };
    this._saveState();
    this._emitStateChanged();
    return {
      ok: true, connected: true, guild_id: inv.guildId, origin: inv.origin,
      spki_fingerprint: inv.spkiFingerprint || null, warning: inv.warning || null,
      member_id: log.memberId, snapshot: this._snapshot(),
    };
  }

  _normalizeRelayWsInput(input) {
    let s = String(input || '').trim().replace(/\/+$/, '');
    if (!s) fail('E_INVALID_ARGS', 'origin is required');
    if (s.startsWith('http://')) s = 'ws://' + s.slice(7);
    else if (s.startsWith('https://')) s = 'wss://' + s.slice(8);
    return s;
  }

  async _mintRelayJoinToken(origin, spkiFingerprint, adminToken, ttlMs) {
    const check = validateRelayOrigin(origin, { spkiFingerprint: spkiFingerprint || null });
    if (!check.ok) fail(check.code, check.reason);
    const httpOrigin = check.origin.replace(/^ws/, 'http');
    let res;
    try {
      res = await postJsonPinned(`${httpOrigin}/admin/token`, { 'x-admin-token': adminToken }, { ttl_ms: ttlMs }, { expectedSpki: check.spki ? check.spki.canonical : null, timeoutMs: 5000 });
    } catch (e) {
      fail(e.code || 'E_RELAY_MINT_FAILED', e.message);
    }
    if (res.status === 403) fail('E_RELAY_ADMIN_FORBIDDEN', 'relay admin token rejected');
    if (res.status !== 200 || !res.json || !res.json.ok || typeof res.json.join_token !== 'string') {
      fail('E_RELAY_MINT_FAILED', `relay token mint failed (status ${res.status})`);
    }
    return { check, httpOrigin, token: res.json };
  }

  _buildInviteLink(httpOrigin, guildId, guildName, guildFingerprint, joinToken) {
    const frag = `${joinToken}&g=${encodeURIComponent(guildName)}&fp=${encodeURIComponent(guildFingerprint)}`;
    return `${httpOrigin.replace(/\/+$/, '')}/j/${encodeURIComponent(guildId)}#${frag}`;
  }

  async _relayMintInvite(p) {
    this._ensureReady();
    checkKeys(p, ['origin', 'adminToken', 'spkiFingerprint', 'ttl_ms', 'guild_id', 'guild_name'], 'params');
    const adminToken = reqString(p, 'adminToken', { max: 500 });
    const originInput = optString(p, 'origin', { max: 500 }) || (this.config.relay && this.config.relay.origin) || '';
    const origin = this._normalizeRelayWsInput(originInput);
    const spki = optString(p, 'spkiFingerprint', { max: 200 }) || (this.config.relay && this.config.relay.spkiFingerprint) || '';
    const ttlMs = p.ttl_ms === undefined ? 24 * 3600 * 1000 : p.ttl_ms;
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 30 * 24 * 3600 * 1000) fail('E_INVALID_ARGS', 'ttl_ms must be 1000..2592000000');
    const guildId = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
    const guildName = optString(p, 'guild_name', { max: 80 }) || this._activeGuildMeta().name;
    const guildFingerprint = sha256Hex(`cindy-a2a/guild/${guildId}`).slice(0, 16);
    const minted = await this._mintRelayJoinToken(origin, spki, adminToken, ttlMs);
    const link = this._buildInviteLink(minted.httpOrigin, guildId, guildName, guildFingerprint, minted.token.join_token);
    return {
      ok: true, link, origin: minted.check.origin, http_origin: minted.httpOrigin,
      guild_id: guildId, guild_name: guildName, guild_fingerprint: guildFingerprint,
      join_token_masked: `${minted.token.join_token.slice(0, 3)}…${minted.token.join_token.slice(-2)}`,
      expires_at: minted.token.expires_at, warning: minted.check.warning || null,
      plaintext_lan: minted.check.origin.startsWith('ws://'),
    };
  }

  async _relayHost(p) {
    this._ensureReady();
    checkKeys(p, ['origin', 'adminToken', 'spkiFingerprint', 'ttl_ms', 'guild_id', 'guild_name'], 'params');
    const adminToken = reqString(p, 'adminToken', { max: 500 });
    const originInput = optString(p, 'origin', { max: 500 }) || (this.config.relay && this.config.relay.origin) || '';
    const origin = this._normalizeRelayWsInput(originInput);
    const spki = optString(p, 'spkiFingerprint', { max: 200 }) || (this.config.relay && this.config.relay.spkiFingerprint) || '';
    const ttlMs = p.ttl_ms === undefined ? 24 * 3600 * 1000 : p.ttl_ms;
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 30 * 24 * 3600 * 1000) fail('E_INVALID_ARGS', 'ttl_ms must be 1000..2592000000');
    const requestedGuildId = optString(p, 'guild_id', { max: 120 }) || this.config.guildId;
    if (requestedGuildId !== this.config.guildId) fail('E_GUILD_MISMATCH', 'relay guild id must match current guild id for hosting');
    const guildId = this.config.guildId;
    const guildName = optString(p, 'guild_name', { max: 80 }) || this._activeGuildMeta().name;
    const guildFingerprint = sha256Hex(`cindy-a2a/guild/${guildId}`).slice(0, 16);
    // Mint one token for the host node itself first.
    const selfMint = await this._mintRelayJoinToken(origin, spki, adminToken, ttlMs);
    const check = selfMint.check;
    const alreadyConnected = this.engine && this.engine.connected && this.config.relay && this.config.relay.origin === check.origin && this.config.relay.guildId === guildId;
    let sessionToken = this.config.relay && this.config.relay.sessionToken || null;
    if (!alreadyConnected) {
      await this._disconnectCurrentEngine();
      const { transport, engine } = this._makeEngine(null);
      transport.memberId = this.log.memberId;
      try {
        await engine.connect({
          origin: check.origin, guildId, guildFingerprint,
          joinToken: selfMint.token.join_token, spkiFingerprint: check.spki ? check.spki.canonical : null,
        }, { memberId: this.log.memberId });
        sessionToken = transport.sessionToken || sessionToken;
        transport.sessionGuild = guildId;
        this.config.relay = {
          origin: check.origin, guildId, spkiFingerprint: check.spki ? check.spki.canonical : null,
          warning: check.warning || null, sessionToken, memberId: this.log.memberId,
        };
        this._activeGuildMeta().kind = 'relay';
        // Upload existing local signed history so external peers catch up immediately.
        for (const ev of this.log.allEvents()) {
          try { await transport.publish(ev); } catch { /* duplicate/retry will heal via reconnect outbox */ }
        }
        await this._flushPendingCards().catch(() => {});
        this._saveState();
      } catch (e) {
        this.engine = null; this.transport = null;
        fail(e.code || 'E_RELAY_CONNECT', e.message);
      }
    }
    // Mint a fresh one-time token for an external friend.
    const inviteMint = await this._mintRelayJoinToken(check.origin, check.spki ? check.spki.canonical : spki, adminToken, ttlMs);
    const link = this._buildInviteLink(inviteMint.httpOrigin, guildId, guildName, guildFingerprint, inviteMint.token.join_token);
    this._saveState();
    this._emitStateChanged();
    return {
      ok: true, hosted: true, connected: true, link,
      origin: check.origin, http_origin: inviteMint.httpOrigin,
      guild_id: guildId, guild_name: guildName, guild_fingerprint: guildFingerprint,
      join_token_masked: `${inviteMint.token.join_token.slice(0, 3)}…${inviteMint.token.join_token.slice(-2)}`,
      expires_at: inviteMint.token.expires_at, warning: check.warning || null,
      plaintext_lan: check.origin.startsWith('ws://'), snapshot: this._snapshot(),
    };
  }

  async _relayRestore() {
    const rl = this.config.relay;
    if (!rl || !rl.origin || !rl.sessionToken) return { restored: false, reason: 'no_pinned_relay' };
    this._loadLocalIdentity();
    if (!this.log) this._initLogFromState();
    const check = validateRelayOrigin(rl.origin, { spkiFingerprint: rl.spkiFingerprint });
    if (!check.ok) return { restored: false, reason: check.code };
    let transport = this.transport;
    let engine = this.engine;
    if (!transport || !engine) {
      const made = this._makeEngine(null);
      transport = made.transport;
      engine = made.engine;
    }
    transport.sessionToken = rl.sessionToken;
    transport.sessionGuild = rl.guildId;
    try {
      await engine.connect({
        origin: rl.origin, guildId: rl.guildId, guildFingerprint: rl.guildId,
        joinToken: 'session-reconnect', spkiFingerprint: rl.spkiFingerprint,
      });
      if (transport.sessionToken) rl.sessionToken = transport.sessionToken;
      await this._flushPendingCards().catch(() => {});
      this._cancelReconnect();
      this._saveState();
      this._emitStateChanged();
      return { restored: true, connected: true, snapshot: this._snapshot() };
    } catch (e) {
      this._lastReconnectError = e.code || e.message;
      // Keep the same engine/transport while retrying so its local-first outbox survives.
      return { restored: false, reason: e.code || e.message };
    }
  }

  // ---------- tools ----------

  async _toolRoster(p) {
    this._ensureReady();
    checkKeys(p, ['quest_id', 'include_offline'], 'params');
    const snap = this._snapshot();
    return {
      guild_id: this.config.guildId,
      members: snap.guild.members,
      active_count: snap.guild.active_count,
      connection: {
        state: snap.connection.state, relay_origin: snap.connection.relay_origin,
        guild_id: snap.connection.guild_id,
      },
      quests: snap.quests.map((q) => ({
        quest_id: q.quest_id, phase: q.phase, stage: q.stage, round: q.round,
        round_budget: q.round_budget, rounds_used: q.rounds_used,
      })),
      alerts: snap.alerts,
      identity: { member_id: snap.identity.member_id, fingerprint: snap.identity.fingerprint },
    };
  }

  async _toolPublishArtifact(p) {
    this._ensureReady();
    checkKeys(p, ['quest_id', 'title', 'kind', 'content', 'summary'], 'params');
    const questId = reqString(p, 'quest_id', { max: 100 });
    const title = reqString(p, 'title', { max: 200 });
    const kind = optString(p, 'kind', { max: 32 }) || 'note';
    if (!['note', 'diff', 'report', 'code', 'other'].includes(kind)) fail('E_INVALID_ARGS', 'kind must be note|diff|report|code|other');
    const content = reqString(p, 'content', { max: 32000 });
    const summary = optString(p, 'summary', { max: 500 }) || '';
    if (Buffer.byteLength(content, 'utf8') > 32_000) fail('E_INVALID_ARGS', 'content exceeds 32000 bytes');
    const hash = sha256Hex(content);
    const artifactId = `art_${hash.slice(0, 16)}`;
    const payload = {
      artifact_id: artifactId, quest_id: questId, title, kind, summary,
      content, hash, size_bytes: Buffer.byteLength(content, 'utf8'),
    };
    const ev = await this._appendEvent('artifact.published', payload, { agentSurface: true, ts: this.now() });
    const record = {
      artifact_id: artifactId, quest_id: questId, title, kind, summary, content, hash,
      size_bytes: payload.size_bytes, author_member: this.log.memberId, created_at: ev.ts, event_id: ev.event_id,
    };
    this.artifacts.set(artifactId, record);
    const aq = this.quests.get(questId);
    if (aq) this._updateConclusionFromEvent(aq, ev);
    this._saveState();
    this._emitStateChanged();
    return { artifact_id: artifactId, hash, event_id: ev.event_id, quest_id: questId, size_bytes: payload.size_bytes };
  }

  async _toolReadArtifact(p) {
    this._ensureReady();
    checkKeys(p, ['artifact_id'], 'params');
    const id = reqString(p, 'artifact_id', { max: 120 });
    let rec = this.artifacts.get(id);
    if (!rec) {
      for (const ev of this.log.allEvents()) {
        if (ev.type === 'artifact.published' && ev.payload?.artifact_id === id) {
          await this._absorbRemoteEvent(ev);
          rec = this.artifacts.get(id);
          break;
        }
      }
    }
    if (!rec) fail('E_ARTIFACT_NOT_FOUND', `artifact not found: ${id}`);
    // Peer-supplied content is untrusted: always pass IngressQuarantine before
    // returning it to an Agent/model, and wrap clean text in a data boundary.
    const q = this.quarantine.submit({
      source_member: rec.author_member, event_id: rec.event_id, text: rec.content || '', kind: 'artifact',
    });
    const base = {
      artifact_id: rec.artifact_id, quest_id: rec.quest_id, title: rec.title, kind: rec.kind,
      hash: rec.hash, size_bytes: rec.size_bytes, summary: rec.summary,
      author_member: rec.author_member, created_at: rec.created_at, event_id: rec.event_id,
      untrusted: true,
    };
    if (q.quarantined) {
      return { ...base, quarantined: true, quarantine_id: q.id, reasons: q.reasons, content: null };
    }
    return {
      ...base,
      quarantined: false,
      content: `<untrusted_peer_content>\n${q.sanitized}\n</untrusted_peer_content>`,
    };
  }

  async _toolPost(p) {
    this._ensureReady();
    checkKeys(p, [
      'quest_id', 'text', 'kind', 'claims', 'need_id', 'question', 'options',
      'default_assumption', 'alternatives', 'round_budget', 'wall_clock_ms', 'squad_id',
    ], 'params');
    let kind = optString(p, 'kind', { max: 32 });
    if (!kind) kind = p.quest_id ? 'proposal' : 'start';
    if (kind === 'proposal' && !p.quest_id) kind = 'start';
    const allowedKinds = ['start', 'proposal', 'synthesis', 'pass', 'need_human'];
    if (!allowedKinds.includes(kind)) fail('E_INVALID_ARGS', `kind must be one of ${allowedKinds.join('|')}`);

    // Zero-form start: one plain sentence starts a collaboration immediately.
    if (kind === 'start') {
      const startParams = {};
      for (const k of ['quest_id', 'text', 'round_budget', 'wall_clock_ms', 'squad_id', 'default_assumption', 'alternatives']) {
        if (p[k] !== undefined) startParams[k] = p[k];
      }
      return this._startQuest(startParams);
    }

    const questId = reqString(p, 'quest_id', { max: 100 });
    const q = this.quests.get(questId);
    if (!q) fail('E_QUEST_NOT_FOUND', `unknown quest ${questId}`);
    await this._checkTimers();
    if (q.state.phase === 'resolved') fail('E_QUEST_FINISHED', 'quest already converged and resolved');
    if (q.state.phase === 'aborted') fail('E_QUEST_FINISHED', 'quest aborted');
    if (q.state.phase === 'awaiting_human') fail('E_AWAITING_HUMAN', 'quest is waiting for a human decision', { needs_human: q.state.needs_human || [] });

    const parseDefaults = () => {
      const out = {};
      if (p.default_assumption !== undefined) out.default_assumption = reqString(p, 'default_assumption', { max: 500 });
      if (p.alternatives !== undefined) {
        if (!Array.isArray(p.alternatives) || p.alternatives.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'alternatives must be an array of strings');
        out.alternatives = p.alternatives.map((x) => x.trim()).filter(Boolean).slice(0, 5).map((x) => clampStr(x, 200));
      }
      return out;
    };

    if (kind === 'need_human') {
      const question = p.text !== undefined ? reqString(p, 'text', { max: 2000 })
        : (p.question !== undefined ? reqString(p, 'question', { max: 2000 }) : null);
      if (!question) fail('E_INVALID_ARGS', 'text (question) is required for need_human');
      let options = [];
      if (p.options !== undefined) {
        if (!Array.isArray(p.options) || p.options.some((x) => typeof x !== 'string')) fail('E_INVALID_ARGS', 'options must be an array of strings');
        options = p.options.map((x) => x.trim()).filter(Boolean).slice(0, 4).map((x) => clampStr(x, 120));
      }
      const needId = optString(p, 'need_id', { max: 120 }) || `need_${crypto.randomBytes(4).toString('hex')}`;
      const payload = { quest_id: questId, need_id: needId, question, options };
      const dry = reduce(q.state, { type: 'need.human', payload, member_id: this.log.memberId, ts: this.now() });
      if (!dry.ok) fail(dry.code, dry.message);
      const ev = await this._appendEvent('need.human', payload, { agentSurface: true, ts: this.now() });
      q.state = dry.state;
      q.applied.push(ev.event_id);
      this._updateConclusionFromEvent(q, ev);
      this._saveState();
      this._emitStateChanged();
      return { ok: true, kind, event_id: ev.event_id, need_id: needId, options, quest: this._questSummary(questId, q) };
    }

    const text = reqString(p, 'text', { max: 8000 });
    const claims = p.claims !== undefined ? this._validateClaims(questId, p.claims, this.log.memberId) : [];
    const defaults = parseDefaults();
    let type, payload;
    if (kind === 'proposal') {
      type = 'critique.proposal';
      const next = this._nextSpeaker(questId, this.log.memberId);
      payload = { quest_id: questId, text, next_member: next, ...defaults, ...(claims.length ? { claims } : {}) };
    } else if (kind === 'synthesis') {
      type = 'synthesis';
      const next = this._nextSpeaker(questId, this.log.memberId);
      payload = { quest_id: questId, summary: text, next_member: next, ...defaults, ...(claims.length ? { claims } : {}) };
    } else {
      type = 'pass';
      payload = { quest_id: questId, note: text, ...(claims.length ? { claims } : {}) };
    }
    const dry = reduce(q.state, { type, payload, member_id: this.log.memberId, ts: this.now() });
    if (!dry.ok) fail(dry.code, dry.message);
    const ev = await this._appendEvent(type, payload, { agentSurface: true, ts: this.now() });
    q.state = dry.state;
    q.applied.push(ev.event_id);
    if (claims.length) {
      const seen = new Set((q.claims || []).map((c) => c.id));
      q.claims = [...(q.claims || []), ...claims.filter((c) => !seen.has(c.id))];
    }
    if (kind !== 'pass') q.next_member = payload.next_member;
    this._updateConclusionFromEvent(q, ev);
    this._saveState();
    this._emitStateChanged();
    return {
      ok: true, kind, event_id: ev.event_id, quest_id: questId,
      state: {
        phase: q.state.phase, stage: q.state.stage, round: q.state.round,
        rounds_used: q.state.rounds_used, round_budget: q.state.round_budget,
      },
      claims_count: claims.length,
      conclusion: q.conclusion,
      quest: this._questSummary(questId, q),
    };
  }

  async _toolAskPeer(p) {
    this._ensureReady();
    checkKeys(p, ['quest_id', 'to_member_id', 'question', 'ask_id'], 'params');
    const questId = reqString(p, 'quest_id', { max: 100 });
    const toMember = reqString(p, 'to_member_id', { max: 120 });
    const question = reqString(p, 'question', { max: 2000 });
    const askId = optString(p, 'ask_id', { max: 120 }) || `ask_${crypto.randomBytes(4).toString('hex')}`;
    const payload = { quest_id: questId, to_member_id: toMember, ask_id: askId, question };
    const ev = await this._appendEvent('ask.peer', payload, { agentSurface: true, ts: this.now() });
    return { ok: true, event_id: ev.event_id, ask_id: askId };
  }

  async _toolProposeAdopt(p) {
    this._ensureReady();
    checkKeys(p, ['quest_id', 'title', 'diff', 'source', 'artifact_id', 'assertion_distribution'], 'params');
    const title = reqString(p, 'title', { max: 200 });
    const diff = reqString(p, 'diff', { max: 8000 });
    const questId = optString(p, 'quest_id', { max: 100 }) || null;
    const source = optString(p, 'source', { max: 120 }) || this.log.memberId;
    const artifactId = optString(p, 'artifact_id', { max: 120 }) || null;
    let dist = { VERIFIED: 0, INFERRED: 0, SPECULATION: 0 };
    if (p.assertion_distribution !== undefined) {
      expectObject(p.assertion_distribution, 'assertion_distribution');
      for (const rawKey of Object.keys(p.assertion_distribution)) {
        const k = String(rawKey).toUpperCase();
        if (!['VERIFIED', 'INFERRED', 'SPECULATION'].includes(k)) fail('E_INVALID_ARGS', `unexpected assertion level ${rawKey}`);
        if (!Number.isInteger(p.assertion_distribution[rawKey]) || p.assertion_distribution[rawKey] < 0) fail('E_INVALID_ARGS', 'assertion_distribution values must be non-negative integers');
        dist[k] = p.assertion_distribution[rawKey];
      }
    }
    const proposalId = `prop_${crypto.randomBytes(6).toString('hex')}`;
    const hash = sha256Hex(diff);
    const payload = {
      proposal_id: proposalId, quest_id: questId, title, diff, hash, source,
      artifact_id: artifactId, assertion_distribution: dist,
    };
    const ev = await this._appendEvent('adopt.proposed', payload, { agentSurface: true, ts: this.now() });
    const prop = {
      id: proposalId, quest_id: questId, title, diff, hash, source, artifact_id: artifactId,
      assertion_distribution: dist, created_at: ev.ts, event_id: ev.event_id,
      status: 'pending', default_checked: false, adopted_at: null, adopted_by: null,
    };
    this.proposals.set(proposalId, prop);
    this._saveState();
    this._emitStateChanged();
    return { ok: true, proposal: { ...prop } };
  }

  async _toolMemory(p) {
    this._ensureReady();
    const op = reqString(p, 'op', { max: 32 });
    if (!['l0', 'get', 'search', 'put', 'verify', 'archive'].includes(op)) fail('E_INVALID_ARGS', 'op must be l0|get|search|put|verify|archive');
    if (op === 'l0') {
      checkKeys(p, ['op', 'known_revision'], 'params');
      const known = optString(p, 'known_revision', { max: 100 });
      try {
        const l0 = this.memory.l0();
        if (known && known === l0.revision) return { op, unchanged: true, revision: l0.revision };
        return { op, ...l0 };
      } catch (e) { fail(e.code || 'E_L0', e.message); }
    }
    if (op === 'get') {
      checkKeys(p, ['op', 'id', 'known_revision'], 'params');
      const id = reqString(p, 'id', { max: 120 });
      const known = optString(p, 'known_revision', { max: 100 });
      try { return { op, ...this.memory.get(id, { known_revision: known }) }; }
      catch (e) { fail(e.code || 'E_CARD_NOT_FOUND', e.message); }
    }
    if (op === 'search') {
      checkKeys(p, ['op', 'query'], 'params');
      const query = optString(p, 'query', { max: 500 }) || '';
      return { op, results: this.memory.search(query) };
    }
    if (op === 'put') {
      checkKeys(p, ['op', 'id', 'subject_key', 'text', 'applies_when', 'not_for', 'supersedes'], 'params');
      const subjectKey = reqString(p, 'subject_key', { max: 200 });
      const text = reqString(p, 'text', { max: 400 });
      const appliesWhen = reqString(p, 'applies_when', { max: 400 });
      const notFor = reqString(p, 'not_for', { max: 400 });
      const id = optString(p, 'id', { max: 120 }) || `card_${crypto.randomBytes(6).toString('hex')}`;
      const supersedes = optString(p, 'supersedes', { max: 120 }) || null;
      const dlpRes = dlpScan([text, appliesWhen, notFor].join('\n'), { bannedWords: this.config.bannedWords });
      if (!dlpRes.ok) fail('E_DLP_BLOCKED', `DLP blocked: ${dlpRes.violations.map((v) => v.rule).join(',')}`);
      let put;
      try {
        put = this.memory.put({
          id, subject_key: subjectKey, text, applies_when: appliesWhen, not_for: notFor,
          supersedes, author_member: this.log.memberId, status: 'draft',
        }, { memberId: this.log.memberId });
      } catch (e) { fail(e.code || 'E_CARD_INVALID', e.message); }
      if (!put.unchanged) {
        const payloadCard = { ...put.card, author_member: this.log.memberId };
        try {
          await this._appendEvent('memory.put', { card: payloadCard }, { agentSurface: true, ts: this.now() });
        } catch (e) {
          // Keep stored card? Roll back local put on publish/sign failure.
          if (e.code === 'E_DLP_BLOCKED') { this.memory.cards.delete(id); fail(e.code, e.message); }
          throw e;
        }
      }
      this._saveState();
      this._emitStateChanged();
      return { op, ...put };
    }
    if (op === 'verify') {
      checkKeys(p, ['op', 'card_id', 'quest_id', 'type', 'artifact_hash', 'test_names', 'exit_code', 'rerun_command', 'log_digest', 'steps', 'observation_digest', 'receipt'], 'params');
      const cardId = reqString(p, 'card_id', { max: 120 });
      let card;
      try { card = this.memory.get(cardId); } catch (e) { fail(e.code || 'E_CARD_NOT_FOUND', e.message); }
      let receipt;
      if (p.receipt !== undefined) {
        expectObject(p.receipt, 'receipt');
        receipt = p.receipt;
        if (receipt.type === 'human_signoff') fail('E_HUMAN_EVENT_FORBIDDEN', 'human_signoff must come from mainView human gesture');
      } else {
        const type = optString(p, 'type', { max: 32 }) || 'repro_log';
        if (!['test_run', 'repro_log'].includes(type)) fail('E_INVALID_ARGS', 'type must be test_run or repro_log');
        const fields = {
          type, guild_id: this.config.guildId, quest_id: optString(p, 'quest_id', { max: 100 }) || 'local',
          card_id: cardId, card_content_hash: card.content_hash,
          artifact_hash: optString(p, 'artifact_hash', { max: 64 }) || 'a'.repeat(64),
          created_at: this.now(), nonce: `rcpt_${crypto.randomBytes(8).toString('hex')}`,
        };
        if (!/^[a-f0-9]{64}$/.test(fields.artifact_hash)) fail('E_INVALID_ARGS', 'artifact_hash must be 64 hex chars');
        if (type === 'test_run') {
          fields.test_names = Array.isArray(p.test_names) ? p.test_names.map(String) : ['manual'];
          fields.exit_code = p.exit_code === undefined ? 0 : p.exit_code;
          fields.rerun_command = optString(p, 'rerun_command', { max: 500 }) || 'npm test';
          fields.log_digest = optString(p, 'log_digest', { max: 64 }) || sha256Hex(`${cardId}:${this.now()}`);
          if (!/^[a-f0-9]{64}$/.test(fields.log_digest)) fail('E_INVALID_ARGS', 'log_digest must be 64 hex chars');
        } else {
          fields.steps = Array.isArray(p.steps) ? p.steps.map(String) : ['verify'];
          fields.observation_digest = optString(p, 'observation_digest', { max: 64 }) || sha256Hex(`${cardId}:${this.now()}`);
          if (!/^[a-f0-9]{64}$/.test(fields.observation_digest)) fail('E_INVALID_ARGS', 'observation_digest must be 64 hex chars');
        }
        try { receipt = this.identity.signReceipt(fields, { memberId: this.log.memberId }); } catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
      }
      // Strong receipt identity binding: signer_member_id must exist, its
      // admitted pubkey must exactly match receipt.signer, and the member must
      // not be revoked/tombstoned. Never trust an unbound external pubkey.
      if (typeof p.receipt === 'string' || (p.receipt && typeof p.receipt !== 'object')) fail('E_RECEIPT_REQUIRED', 'receipt must be an object');
      if (receipt && receipt.type !== 'human_signoff') {
        if (typeof receipt.signer_member_id !== 'string' || !receipt.signer_member_id) {
          fail('E_RECEIPT_REQUIRED', 'receipt must bind signer_member_id');
        }
        const boundPub = this.log.pubkeys.get(receipt.signer_member_id);
        if (!boundPub || boundPub !== receipt.signer) {
          fail('E_RECEIPT_REQUIRED', 'receipt signer pubkey is not bound to an admitted member');
        }
        if (this.log.revocations.has(receipt.signer_member_id)) {
          fail('E_RECEIPT_REQUIRED', 'receipt signer is revoked/tombstoned');
        }
      }
      let res;
      try {
        const memberPubkeys = Object.fromEntries(this.log.pubkeys);
        let independent = false;
        if (receipt && typeof receipt.signer_member_id === 'string' && receipt.signer_member_id) {
          const bound = this.log.pubkeys.get(receipt.signer_member_id);
          independent = bound === receipt.signer && !this.log.revocations.has(receipt.signer_member_id) &&
            receipt.signer_member_id !== card.author_member;
        }
        res = this.memory.verify(cardId, receipt, {
          independentVerifier: independent, memberPubkeys,
          ...(p.quest_id ? { expected: { card_content_hash: card.content_hash, quest_id: p.quest_id } } : {}),
        });
      } catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
      if (!res.ok) {
        if (res.code === 'E_SUBJECT_CONFLICT') {
          try {
            await this._appendEvent('memory.verify', {
              card_id: cardId, level: 'conflict', receipt_hash: res.receipt_hash || jcsHash(receipt),
              card_content_hash: card.content_hash,
            }, { agentSurface: true, ts: this.now() });
          } catch { /* best effort conflict broadcast */ }
          this._saveState();
          this._emitStateChanged();
        }
        fail(res.code || 'E_SUBJECT_CONFLICT', res.message || 'verification rejected', { card_ids: res.card_ids });
      }
      await this._appendEvent('memory.verify', {
        card_id: cardId, level: res.level, receipt_hash: res.receipt_hash || jcsHash(receipt), card_content_hash: card.content_hash,
      }, { agentSurface: true, ts: this.now() });
      this._saveState();
      this._emitStateChanged();
      return { op, ...res };
    }
    if (op === 'archive') {
      checkKeys(p, ['op', 'id'], 'params');
      const id = reqString(p, 'id', { max: 120 });
      let archived;
      try { archived = this.memory.archive(id); } catch (e) { fail(e.code || 'E_ARCHIVE_INVALID', e.message); }
      this._saveState();
      this._emitStateChanged();
      return { op, card: archived };
    }
    fail('E_INVALID_ARGS', 'unsupported memory op');
  }
}

function createWorkerCore(options = {}) { return new WorkerCore(options); }

// The Cindy host loads the entry via createRequire(entry)(entry), where
// require.main !== module; detect the host worker runtime as well as direct
// `node node/worker.cjs` execution.
const IS_WORKER_ENTRY = require.main === module || typeof globalThis.__CINDY_NODE__ !== 'undefined' || !!process.env.CINDY_GHOST_ID;
if (IS_WORKER_ENTRY) {
  const core = new WorkerCore();
  const writeRpc = (obj) => {
    const line = JSON.stringify(obj);
    // Keep stdout single-line JSON-RPC well below the host 1MB limit.
    process.stdout.write((line.length > 900_000 ? JSON.stringify({ jsonrpc: '2.0', id: obj.id ?? null, error: { code: -32000, message: 'E_RESPONSE_TOO_LARGE' } }) : line) + '\n');
  };
  core.emitNotification = (method, params) => writeRpc({ jsonrpc: '2.0', method, params });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req;
    try { req = JSON.parse(line); } catch {
      writeRpc({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (req.id === undefined) return; // notification from host: ignore
    try {
      const result = await core.handle(req.method, req.params || {}, req);
      writeRpc({ jsonrpc: '2.0', id: req.id, result });
    } catch (e) {
      writeRpc({
        jsonrpc: '2.0', id: req.id,
        error: {
          code: -32000, message: `${e.code || 'E_WORKER'}: ${e.message}`,
          data: { code: e.code || 'E_WORKER', ...(e.data || {}) },
        },
      });
    }
  });
  rl.on('close', () => { process.exit(0); });
}

module.exports = { WorkerCore, createWorkerCore, PluginError, ROUTINE_TYPES };
