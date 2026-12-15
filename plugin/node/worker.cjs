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
const readline = require('node:readline');

const { Identity } = require('../lib/identity');
const { canonicalize, jcsHash, sha256Hex } = require('../lib/jcs');
const { scan: dlpScan } = require('../lib/dlp');
const { parseInvite } = require('../lib/invite');
const { validateRelayOrigin } = require('../lib/origin-validator');
const { SignedLog } = require('../lib/signed-log');
const { RelayWsTransport } = require('../lib/relay-ws-transport');
const { SyncEngine } = require('../lib/sync-engine');
const { IngressQuarantine } = require('../lib/quarantine');
const { QuotaGovernor, PresenceManager } = require('../lib/governor');
const { initialState, reduce, validateAnchor } = require('../lib/state-machine');
const { validateAssertion } = require('../lib/assertions');
const { validateVerificationReceipt } = require('../lib/receipts');
const { AtomicMemoryStore } = require('../lib/memory');
const { loadOrCreateIdentity } = require('./identity-store');

const ROUTINE_TYPES = Object.freeze({
  'quest.created': ['guild_id', 'quest_id', 'to_member_id'],
  'blind.unlocked': ['guild_id', 'quest_id', 'to_member_id'],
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
};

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

class WorkerCore {
  constructor(options = {}) {
    this.dataDir = options.dataDir || process.env.CINDY_A2A_DATA_DIR || path.join(os.homedir(), '.cindy-a2a');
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
    this.routineStatus = this.state.routineStatus || { listening: false, status: 'disconnected' };
    this.presence = new PresenceManager({ now: this.now, quorum: 2 });
    this.quarantine = new IngressQuarantine({ now: this.now });
    this.governor = new QuotaGovernor({ now: this.now, limits: { memberPerHour: this.config.hourlyLimit } });
    this.state.routine = this.routineStatus;
    this._initialized = false;
    this._notificationSeq = 0;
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
    const data = {
      v: 2,
      config: { ...this.config, relay: this.config.relay ? { ...this.config.relay } : null },
      memberId: this.log ? this.log.memberId : this.config.memberId,
      identitySource: this.identitySource,
      identityBoundary: this.identityBoundary,
      events: this.log ? this.log.allEvents() : [],
      memory: this.memory.exportState(),
      quests: Object.fromEntries(this.quests),
      artifacts: Object.fromEntries(this.artifacts),
      proposals: Object.fromEntries(this.proposals),
      inbox: this.inbox,
      notifiedEvents: Object.fromEntries(this.notifiedEvents),
      usedGestures: [...this.usedGestures].slice(-2000),
      routineStatus: this.routineStatus,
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
    const transport = new RelayWsTransport({ identity: this.identity });
    const engine = new SyncEngine({
      log: this.log,
      transport,
      now: this.now,
      onChange: (kind, ev) => {
        if (kind === 'event' && ev) this._absorbRemoteEvent(ev);
        this._saveState();
        this._emitStateChanged();
      },
    });
    this.transport = transport;
    this.engine = engine;
    return { transport, engine };
  }

  _absorbRemoteEvent(ev) {
    if (!ev) return;
    if (ev.type === 'artifact.published' && ev.payload?.artifact_id) {
      this.artifacts.set(ev.payload.artifact_id, {
        artifact_id: ev.payload.artifact_id, quest_id: ev.payload.quest_id || null,
        title: ev.payload.title || '', kind: ev.payload.kind || 'note', content: ev.payload.content || '',
        summary: ev.payload.summary || '', hash: ev.payload.hash, size_bytes: ev.payload.size_bytes || 0,
        author_member: ev.member_id, created_at: ev.ts, event_id: ev.event_id,
      });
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
      } catch { /* ignore malformed remote memory card */ }
    }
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
    if (this.engine && this.engine.connected) {
      const res = await this.engine.publish(type, payload, { ...opts, dlpBannedWords });
      return res.event;
    }
    const ev = this.log.appendLocal(type, payload, {
      ...opts, seenHeads: this.log.seenHeads(), dlpBannedWords,
    });
    this._saveState();
    this._emitStateChanged();
    return ev;
  }

  _emitRoutine(type, eventId, fields, subject) {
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
    this.notifiedEvents.set(eventId, now);
    const item = {
      id: `inb_${sha256Hex(eventId).slice(0, 16)}`,
      event_id: eventId, type, quest_id: fields.quest_id || null,
      to_member_id: fields.to_member_id || null, subject: event.subject, data,
      created_at: now, status: 'pending', attempts: 0, published_at: null,
      last_error: null, continued_at: null, duplicate: false,
    };
    this.inbox.push(item);
    if (this.inbox.length > 200) this.inbox = this.inbox.slice(-200);
    this._saveState();
    this._notify('routine.event', { event });
    return event;
  }

  _questSummary(questId, q) {
    const st = q.state || {};
    return {
      quest_id: questId,
      draft: q.draft || null,
      anchor: st.anchor || null,
      anchor_draft: st.anchor_draft || null,
      phase: st.phase || 'anchor_draft',
      stage: st.stage || null,
      round: st.round || 0,
      rounds_used: st.rounds_used || 0,
      round_budget: st.round_budget || 6,
      commits_count: Object.keys(st.commits || {}).length,
      reveals_count: Object.keys(st.reveals || {}).length,
      needs_human: st.needs_human || [],
      constraints: st.constraints || [],
      draft_report: st.draft_report || null,
      next_member: q.next_member || null,
      frozen: !!st.frozen,
      aborted: !!st.aborted,
      head_hash: st.head_hash || null,
    };
  }

  _nextSpeaker(currentMemberId) {
    const members = [...(this.log?.pubkeys.keys() || [])];
    if (members.length === 0) return currentMemberId;
    const idx = members.indexOf(currentMemberId);
    return members[(idx + 1) % members.length];
  }

  async _confirmAnchor(params) {
    this._ensureReady();
    const payload = { ...params };
    delete payload.gesture;
    const anchorErr = validateAnchor(payload.anchor);
    if (anchorErr) fail('E_ANCHOR_INVALID', anchorErr);
    const budget = payload.round_budget === undefined ? 6 : payload.round_budget;
    if (!Number.isInteger(budget) || budget < 3 || budget > 24) fail('E_INVALID_ARGS', 'round_budget must be 3..24');
    const adapter = this._gestureAdapter(params.gesture, payload);
    let state = initialState({ guildId: this.config.guildId, questId: payload.quest_id, roundBudget: budget, now: this.now() });
    const evLock = await this._appendEvent('anchor.locked', payload, { ts: this.now() });
    adapter.ensureUsed();
    let r = reduce(state, { type: 'anchor.locked', payload: { ...payload, anchor: payload.anchor, round_budget: budget }, event_id: evLock.event_id, ts: evLock.ts });
    if (!r.ok) fail(r.code, r.message);
    state = r.state;
    const evCreated = await this._appendEvent('quest.created', { quest_id: payload.quest_id }, { ts: this.now() });
    r = reduce(state, { type: 'quest.created', payload: { quest_id: payload.quest_id }, event_id: evCreated.event_id, ts: evCreated.ts });
    if (!r.ok) fail(r.code, r.message);
    state = r.state;
    const evUnlocked = await this._appendEvent('blind.unlocked', { quest_id: payload.quest_id, to_member_id: '' }, { ts: this.now() });
    r = reduce(state, { type: 'blind.unlocked', payload: { quest_id: payload.quest_id }, event_id: evUnlocked.event_id, ts: evUnlocked.ts });
    if (!r.ok) fail(r.code, r.message);
    state = r.state;
    this.quests.set(payload.quest_id, {
      draft: payload.anchor, state,
      next_member: this._nextSpeaker(this.log.memberId),
      created_event_id: evCreated.event_id, unlocked_event_id: evUnlocked.event_id,
    });
    this._saveState();
    this._emitStateChanged();
    this._emitRoutine('quest.created', evCreated.event_id, {
      guild_id: this.config.guildId, quest_id: payload.quest_id, to_member_id: '',
    }, `Quest ${payload.quest_id}`);
    this._emitRoutine('blind.unlocked', evUnlocked.event_id, {
      guild_id: this.config.guildId, quest_id: payload.quest_id, to_member_id: '',
    }, `Quest ${payload.quest_id}`);
    return { ok: true, quest: this._questSummary(payload.quest_id, this.quests.get(payload.quest_id)), events: [evLock.event_id, evCreated.event_id, evUnlocked.event_id] };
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
    };
    const presenceStatuses = this.presence.statuses();
    const members = [...log.pubkeys.keys()].map((m) => ({
      member_id: m,
      role: log.roles.get(m) || 'member',
      pubkey_fingerprint: sha256Hex(Buffer.from(log.pubkeys.get(m), 'base64')).slice(0, 16),
      revoked: log.revocations.has(m),
      status: presenceStatuses[m] || (m === log.memberId ? 'active' : 'active'),
    }));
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
    return {
      identity: this._identityStatus(),
      connection: {
        state: connectionState,
        guild_id: this.config.guildId,
        relay_origin: this.config.relay?.origin || null,
        spki_fingerprint: this.config.relay?.spkiFingerprint || null,
        warning: this.config.relay?.warning || null,
        cursor: log.cursor(),
        alerts,
      },
      guild: { id: this.config.guildId, members, active_count: members.filter((m) => m.status === 'active' && !m.revoked).length },
      quests,
      memories: { l0, cards },
      proposals,
      inbox: { items: inboxItems, pending_count: pendingInbox, total: this.inbox.length },
      settings: {
        bannedWords: this.config.bannedWords, hourlyLimit: this.config.hourlyLimit,
        cooldownMs: this.config.cooldownMs, readOnlyWhitelist: this.config.readOnlyWhitelist,
        partners: this.config.partners,
      },
      routine: { ...this.routineStatus },
      artifacts,
      alerts,
      meta: { data_dir_boundary: this.identityBoundary, worker_time: this.now() },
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
      case 'state/snapshot':
        return this._snapshot();
      case 'settings/save': {
        checkKeys(p, ['bannedWords', 'hourlyLimit', 'cooldownMs', 'readOnlyWhitelist', 'partners'], 'params');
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
        this._saveState();
        this._emitStateChanged();
        return { ok: true, settings: this._snapshot().settings };
      }
      case 'relay/parseInvite': {
        checkKeys(p, ['link', 'spkiFingerprint'], 'params');
        const link = reqString(p, 'link', { max: 2000 });
        const spki = optString(p, 'spkiFingerprint', { max: 200 });
        try {
          const inv = parseInvite(link, { spkiFingerprint: spki });
          const token = inv.joinToken;
          return {
            origin: inv.origin, guild_id: inv.guildId, guild_fingerprint: inv.guildFingerprint,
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
      case 'relay/restore':
        return this._relayRestore();
      case 'relay/leave': {
        if (this.engine) await this.engine.disconnect().catch(() => {});
        this.engine = null; this.transport = null;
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
      case 'ui/questDraft': {
        checkKeys(p, ['text', 'quest_id'], 'params');
        const text = reqString(p, 'text', { max: 2000 });
        const questId = optString(p, 'quest_id', { max: 100 }) || `q_${crypto.randomBytes(4).toString('hex')}`;
        const anchor = {
          goal: text,
          in_scope: text,
          out_of_scope: '与目标无关的改动',
          done_criteria: '给出可复现的验证结果与证据',
        };
        if (this.quests.has(questId)) fail('E_QUEST_EXISTS', `quest ${questId} already exists`);
        this.quests.set(questId, { draft: anchor, state: initialState({ guildId: this.config.guildId, questId, roundBudget: 6, now: this.now() }) });
        this._saveState();
        this._emitStateChanged();
        return { quest_id: questId, anchor };
      }
      case 'human/confirmAnchor': {
        checkKeys(p, ['quest_id', 'anchor', 'round_budget', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        expectObject(p.anchor, 'anchor');
        checkKeys(p.anchor, ['goal', 'in_scope', 'out_of_scope', 'done_criteria'], 'anchor');
        return this._confirmAnchor(p);
      }
      case 'human/decision': {
        checkKeys(p, ['quest_id', 'target', 'resolution', 'add_rounds', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        reqString(p, 'resolution', { max: 4000 });
        optInt(p, 'add_rounds', { min: 1, max: 12 });
        const r = await this._humanSignAndApply('human.decision', p, ['quest_id', 'target', 'resolution', 'add_rounds']);
        this._applyHumanEventToQuest(qid, 'human.decision', r.payload, r.ev);
        this._saveState();
        this._emitStateChanged();
        this._emitRoutine('human.decision', r.ev.event_id, {
          guild_id: this.config.guildId, quest_id: qid,
          decision_id: r.ev.payload?.decision_id || r.ev.event_id,
        }, `Decision ${qid}`);
        return { ok: true, event_id: r.ev.event_id, quest: this._questSummary(qid, this.quests.get(qid)) };
      }
      case 'human/constraint': {
        checkKeys(p, ['quest_id', 'constraint', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        const cstr = reqString(p, 'constraint', { max: 4000 });
        const r = await this._humanSignAndApply('human.constraint', p, ['quest_id', 'constraint']);
        const q = this._applyHumanEventToQuest(qid, 'human.constraint', r.payload, r.ev);
        this._saveState();
        this._emitStateChanged();
        const constraintSeq = q.state.constraints.length;
        this._emitRoutine('human.constraint', r.ev.event_id, {
          guild_id: this.config.guildId, quest_id: qid, constraint_seq: constraintSeq,
        }, `Constraint ${qid}`);
        return { ok: true, event_id: r.ev.event_id, quest: this._questSummary(qid, q) };
      }
      case 'human/abort': {
        checkKeys(p, ['quest_id', 'reason', 'gesture'], 'params');
        const qid = reqString(p, 'quest_id', { max: 100 });
        optString(p, 'reason', { max: 2000 });
        const r = await this._humanSignAndApply('quest.abort', p, ['quest_id', 'reason']);
        this._applyHumanEventToQuest(qid, 'quest.abort', r.payload, r.ev);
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
        this._saveState();
        this._emitStateChanged();
        this._emitRoutine('human.needed', r.ev.event_id, {
          guild_id: this.config.guildId, quest_id: qid, need_id: needId,
        }, `Need human ${qid}`);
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
    checkKeys(p, ['link', 'confirmedOrigin', 'spkiFingerprint', 'memberId', 'createGuild'], 'params');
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
    if (this.engine) await this.engine.disconnect().catch(() => {});
    if (this.config.guildId !== inv.guildId || this.config.relay === null) {
      // New guild context: reset guild-scoped state (keep memory/settings).
      this.log = null;
      this.quests = new Map();
      this.artifacts = new Map();
      this.proposals = new Map();
    }
    this.config.guildId = inv.guildId;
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

  async _relayRestore() {
    const rl = this.config.relay;
    if (!rl || !rl.origin || !rl.sessionToken) return { restored: false, reason: 'no_pinned_relay' };
    this._loadLocalIdentity();
    if (!this.log) this._initLogFromState();
    const check = validateRelayOrigin(rl.origin, { spkiFingerprint: rl.spkiFingerprint });
    if (!check.ok) return { restored: false, reason: check.code };
    const { transport, engine } = this._makeEngine(null);
    transport.sessionToken = rl.sessionToken;
    transport.sessionGuild = rl.guildId;
    try {
      await engine.connect({
        origin: rl.origin, guildId: rl.guildId, guildFingerprint: rl.guildId,
        joinToken: 'session-reconnect', spkiFingerprint: rl.spkiFingerprint,
      });
      if (transport.sessionToken) rl.sessionToken = transport.sessionToken;
      this._saveState();
      this._emitStateChanged();
      return { restored: true, connected: true, snapshot: this._snapshot() };
    } catch (e) {
      this.engine = null; this.transport = null;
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
          this._absorbRemoteEvent(ev);
          rec = this.artifacts.get(id);
          break;
        }
      }
    }
    if (!rec) fail('E_ARTIFACT_NOT_FOUND', `artifact not found: ${id}`);
    return {
      artifact_id: rec.artifact_id, quest_id: rec.quest_id, title: rec.title, kind: rec.kind,
      hash: rec.hash, size_bytes: rec.size_bytes, summary: rec.summary, content: rec.content,
      author_member: rec.author_member, created_at: rec.created_at, event_id: rec.event_id,
    };
  }

  async _toolPost(p) {
    this._ensureReady();
    checkKeys(p, ['quest_id', 'text', 'kind'], 'params');
    const questId = reqString(p, 'quest_id', { max: 100 });
    const text = reqString(p, 'text', { max: 8000 });
    const kind = optString(p, 'kind', { max: 32 }) || 'proposal';
    if (!['proposal', 'synthesis', 'pass'].includes(kind)) fail('E_INVALID_ARGS', 'kind must be proposal|synthesis|pass');
    const q = this.quests.get(questId);
    if (!q) fail('E_QUEST_NOT_FOUND', `unknown quest ${questId}`);
    let type, payload;
    if (kind === 'proposal') { type = 'critique.proposal'; payload = { quest_id: questId, text }; }
    else if (kind === 'synthesis') { type = 'synthesis'; payload = { quest_id: questId, summary: text }; }
    else { type = 'pass'; payload = { quest_id: questId, note: text }; }
    const dry = reduce(q.state, { type, payload, member_id: this.log.memberId, ts: this.now() });
    if (!dry.ok) fail(dry.code, dry.message);
    const ev = await this._appendEvent(type, payload, { agentSurface: true, ts: this.now() });
    q.state = dry.state;
    let routine = null;
    if (kind !== 'pass' && q.state.phase === 'critique' && q.state.rounds_used > 0) {
      const next = this._nextSpeaker(this.log.memberId);
      q.next_member = next;
      routine = this._emitRoutine('round.advanced', `${ev.event_id}:round`, {
        guild_id: this.config.guildId, quest_id: questId, round: q.state.round,
        phase: q.state.stage, next_member: next, to_member_id: next,
      }, `Round ${q.state.round} ${questId}`);
    }
    this._saveState();
    this._emitStateChanged();
    return {
      ok: true, event_id: ev.event_id, quest_id: questId,
      state: {
        phase: q.state.phase, stage: q.state.stage, round: q.state.round,
        rounds_used: q.state.rounds_used, round_budget: q.state.round_budget,
      },
      routine_event_id: routine ? routine.id : null,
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
    const routine = this._emitRoutine('ask.peer', ev.event_id, {
      guild_id: this.config.guildId, quest_id: questId, to_member_id: toMember, ask_id: askId,
    }, `Ask ${askId}`);
    return { ok: true, event_id: ev.event_id, ask_id: askId, routine_event_id: routine ? routine.id : null };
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
      for (const k of Object.keys(p.assertion_distribution)) {
        if (!['VERIFIED', 'INFERRED', 'SPECULATION'].includes(k)) fail('E_INVALID_ARGS', `unexpected assertion level ${k}`);
        if (!Number.isInteger(p.assertion_distribution[k]) || p.assertion_distribution[k] < 0) fail('E_INVALID_ARGS', 'assertion_distribution values must be non-negative integers');
        dist[k] = p.assertion_distribution[k];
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
      let res;
      try {
        const memberPubkeys = Object.fromEntries(this.log.pubkeys);
        const independent = !!(receipt.signer_member_id && receipt.signer_member_id !== card.author_member);
        res = this.memory.verify(cardId, receipt, {
          independentVerifier: independent, memberPubkeys,
          ...(p.quest_id ? { expected: { card_content_hash: card.content_hash, quest_id: p.quest_id } } : {}),
        });
      } catch (e) { fail(e.code || 'E_RECEIPT_REQUIRED', e.message); }
      if (!res.ok) fail(res.code || 'E_SUBJECT_CONFLICT', res.message || 'verification rejected', { card_ids: res.card_ids });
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
