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
const { initialState, reduce, validateAnchor, commitHashFor } = require('../lib/state-machine');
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
  blindTimeoutMs: 10 * 60 * 1000,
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
    this.blindSecrets = new Map(Object.entries(this.state.blindSecrets || {}));
    this.readState = this.state.readState || { last_read_at: 0 };
    this.validationErrors = Array.isArray(this.state.validationErrors) ? this.state.validationErrors.slice(-50) : [];
    this._pendingBlindChecks = new Set();
    this._deadlineInFlight = new Set();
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
      blindSecrets: Object.fromEntries(this.blindSecrets),
      readState: this.readState,
      validationErrors: this.validationErrors.slice(-50),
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
        if (kind === 'event' && ev) {
          this._absorbRemoteEvent(ev).catch((e) => this._recordValidationError(e.code || 'E_REMOTE', e.message));
        }
        this._saveState();
        this._emitStateChanged();
      },
    });
    this.transport = transport;
    this.engine = engine;
    return { transport, engine };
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
      case 'quest.created': return `blind_commit: pull full quest state in seq order and submit a blind commitment (${fields.quest_id})`;
      case 'blind.unlocked': return `blind_reveal_or_critique: reveal your local commitment or start critique (${fields.quest_id})`;
      case 'round.advanced': return `critique_round_${fields.phase || 'critique'}: it is your turn as ${fields.next_member || fields.to_member_id} (${fields.quest_id})`;
      case 'ask.peer': return `answer_peer_ask: ${fields.ask_id || ''} for quest ${fields.quest_id}`;
      case 'human.needed': return `surface_human_decision: wait for human decision ${fields.need_id || ''} (${fields.quest_id})`;
      case 'human.decision': return `resume_after_human_decision: ${fields.decision_id || ''} (${fields.quest_id})`;
      case 'human.constraint': return `resume_with_human_constraint: seq ${fields.constraint_seq || ''} (${fields.quest_id})`;
      default: return 'review_guild_state';
    }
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
      blind_deadline_at: q.blind_deadline_at || null,
      wall_clock_ms: q.wall_clock_ms || null,
      blind_timeout_ms: q.blind_timeout_ms || null,
      wall_clock_expired: !!q.wall_clock_expired,
      claims: claims.slice(),
      assertion_summary: assertionSummary,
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
      const claim = {
        id: raw.id,
        text: reqString(raw, 'text', { max: 2000 }),
        level: reqString(raw, 'level', { max: 16 }),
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
    // Quest/state-machine events
    if (ev.type === 'anchor.locked') {
      const questId = ev.payload?.quest_id;
      if (!questId) return;
      let q = this.quests.get(questId);
      if (!q) {
        const st = initialState({ guildId: this.config.guildId, questId, roundBudget: ev.payload.round_budget || 6, now: this.now() });
        const participants = Array.isArray(ev.payload.participants) && ev.payload.participants.length
          ? ev.payload.participants.slice().sort()
          : [...this.log.pubkeys.keys()].filter((m) => !this.log.revocations.has(m)).sort();
        q = {
          draft: ev.payload.anchor || null, state: st, participants,
          epoch_id: null, deadline_at: null, blind_deadline_at: null,
          wall_clock_ms: ev.payload.wall_clock_ms || this.config.wallClockMs,
          blind_timeout_ms: ev.payload.blind_timeout_ms || this.config.blindTimeoutMs,
          claims: [], applied: [], created_event_id: null, next_member: null,
        };
        this.quests.set(questId, q);
      }
      if (!q.applied.includes(ev.event_id)) {
        const payload = { ...ev.payload, round_budget: ev.payload.round_budget || q.state.round_budget };
        const r = reduce(q.state, { type: 'anchor.locked', payload, event_id: ev.event_id, member_id: ev.member_id, ts: ev.ts });
        if (!r.ok) { this._recordValidationError(r.code, r.message); return; }
        q.state = r.state;
        q.draft = ev.payload.anchor || q.draft;
        q.participants = Array.isArray(ev.payload.participants) && ev.payload.participants.length
          ? ev.payload.participants.slice().sort()
          : (q.participants || [...this.log.pubkeys.keys()].sort());
        q.wall_clock_ms = ev.payload.wall_clock_ms || q.wall_clock_ms || this.config.wallClockMs;
        q.blind_timeout_ms = ev.payload.blind_timeout_ms || q.blind_timeout_ms || this.config.blindTimeoutMs;
        q.issuer = ev.payload.issuer || q.issuer || [...q.participants].sort()[0] || ev.member_id;
        q.deadline_at = ev.ts + q.wall_clock_ms;
        q.blind_deadline_at = ev.ts + q.blind_timeout_ms;
        if (!q.epoch_id) {
          try { const ep = this.memory.startEpoch({ questId }); q.epoch_id = ep.id; } catch { q.epoch_id = null; }
        }
        q.applied.push(ev.event_id);
      }
      this._saveState();
      this._emitStateChanged();
      return;
    }
    if (ev.type === 'quest.created') {
      const questId = ev.payload?.quest_id;
      if (!questId) return;
      let q = this.quests.get(questId);
      if (!q) {
        q = {
          draft: null, state: initialState({ guildId: this.config.guildId, questId, roundBudget: 6, now: this.now() }),
          participants: Array.isArray(ev.payload.participants) && ev.payload.participants.length
            ? ev.payload.participants.slice().sort()
            : [...this.log.pubkeys.keys()].sort(),
          epoch_id: null, deadline_at: null, blind_deadline_at: null, claims: [], applied: [], next_member: null,
          issuer: ev.member_id,
        };
        this.quests.set(questId, q);
      }
      if (!q.applied.includes(ev.event_id)) {
        const r = reduce(q.state, { type: 'quest.created', payload: { quest_id: questId }, event_id: ev.event_id, member_id: ev.member_id, ts: ev.ts });
        if (!r.ok) { this._recordValidationError(r.code, r.message); return; }
        q.state = r.state;
        q.created_event_id = ev.event_id;
        q.applied.push(ev.event_id);
      }
      if (!isOwn && this._isParticipant(q)) {
        this._emitRoutineRemote('quest.created', ev.event_id, {
          guild_id: this.config.guildId, quest_id: questId, to_member_id: this.log.memberId,
        }, `Quest ${questId}`, questId);
      }
      this._saveState();
      this._emitStateChanged();
      return;
    }
    const questEventTypes = new Set([
      'blind.commit', 'blind.reveal', 'blind.unlocked', 'critique.proposal', 'synthesis', 'pass',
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
      return;
    }
    if (!questEventTypes.has(ev.type)) return;
    const questId = ev.payload?.quest_id;
    if (!questId) return;
    const q = this.quests.get(questId);
    if (!q) return;
    if (q.applied.includes(ev.event_id)) return;
    // Validate remote claims before applying (record errors; never silently trust malformed claims).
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
    if (ev.type === 'blind.reveal') {
      this._scheduleBlindCheck(questId);
    }
    if (ev.type === 'blind.unlocked' && !isOwn && this._isParticipant(q)) {
      this._emitRoutineRemote('blind.unlocked', ev.event_id, {
        guild_id: this.config.guildId, quest_id: questId, to_member_id: this.log.memberId,
      }, `Blind unlocked ${questId}`, questId);
    }
    if (['critique.proposal', 'synthesis', 'pass'].includes(ev.type)) {
      const next = ev.payload?.next_member || this._nextSpeaker(questId, ev.member_id);
      q.next_member = next;
      if (ev.type !== 'pass' && !isOwn && next === this.log.memberId && q.state.phase === 'critique') {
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
    if (ev.type === 'draft.report') {
      if (!Array.isArray(q.state.needs_human)) q.state.needs_human = [];
      const needId = `deadline:${questId}`;
      if (!q.state.needs_human.some((n) => n.id === needId)) {
        q.state.needs_human.push({ id: needId, target: null, question: 'wall-clock deadline reached', requested_by: 'system', created_at: ev.ts || this.now() });
      }
      if (!isOwn) {
        this._emitRoutineRemote('human.needed', `${ev.event_id}:deadline`, {
          guild_id: this.config.guildId, quest_id: questId, need_id: needId,
        }, `Deadline ${questId}`, questId);
      }
    }
    this._saveState();
    this._emitStateChanged();
  }

  _scheduleBlindCheck(questId) {
    if (this._pendingBlindChecks.has(questId)) return;
    this._pendingBlindChecks.add(questId);
    setImmediate(() => {
      this._maybeAutoBlindUnlock(questId).catch((e) => this._recordValidationError(e.code || 'E_BLIND', e.message))
        .finally(() => this._pendingBlindChecks.delete(questId));
    });
  }

  async _maybeAutoBlindUnlock(questId) {
    const q = this.quests.get(questId);
    if (!q || !['blind_commit', 'blind_reveal'].includes(q.state.phase)) return;
    const participants = (q.participants && q.participants.length ? q.participants : [...this.log.pubkeys.keys()]).filter((m) => !this.log.revocations.has(m));
    const allRevealed = participants.length > 0 && participants.every((m) => q.state.commits?.[m] && q.state.reveals?.[m]);
    const deadlinePassed = typeof q.blind_deadline_at === 'number' && this.now() >= q.blind_deadline_at;
    if (!allRevealed && !deadlinePassed) return;
    const issuer = q.issuer || [...participants].sort()[0] || this.log.memberId;
    if (this.log.memberId !== issuer) return;
    if (q._unlockInFlight) return;
    q._unlockInFlight = true;
    try {
      if (!['blind_commit', 'blind_reveal'].includes(q.state.phase)) return;
      const dry = reduce(q.state, { type: 'blind.unlocked', payload: { quest_id: questId }, event_id: 'dry', member_id: this.log.memberId, ts: this.now() });
      if (!dry.ok) return;
      const ev = await this._appendEvent('blind.unlocked', { quest_id: questId }, { ts: this.now() });
      q.state = dry.state;
      q.unlocked_event_id = ev.event_id;
      q.applied.push(ev.event_id);
      this._saveState();
      this._emitStateChanged();
    } finally { q._unlockInFlight = false; }
  }

  async _applyWallClockDeadline(questId) {
    const q = this.quests.get(questId);
    if (!q || q.state.phase !== 'critique' || !q.deadline_at || this.now() < q.deadline_at) return;
    const participants = (q.participants && q.participants.length ? q.participants : [...this.log.pubkeys.keys()]).filter((m) => !this.log.revocations.has(m));
    const issuer = q.issuer || [...participants].sort()[0] || this.log.memberId;
    if (this.log.memberId !== issuer) return;
    if (this._deadlineInFlight.has(questId)) return;
    this._deadlineInFlight.add(questId);
    try {
      const dry = reduce(q.state, { type: 'draft.report', payload: { quest_id: questId, summary: 'wall-clock deadline reached', unresolved: true }, event_id: 'dry', member_id: this.log.memberId, ts: this.now() });
      if (!dry.ok) return;
      const ev = await this._appendEvent('draft.report', { quest_id: questId, summary: 'wall-clock deadline reached', unresolved: true }, { ts: this.now() });
      q.state = dry.state;
      q.wall_clock_expired = true;
      q.applied.push(ev.event_id);
      if (!Array.isArray(q.state.needs_human)) q.state.needs_human = [];
      const needId = `deadline:${questId}`;
      if (!q.state.needs_human.some((n) => n.id === needId)) {
        q.state.needs_human.push({ id: needId, target: null, question: 'wall-clock deadline reached', requested_by: 'system', created_at: ev.ts || this.now() });
      }
      this._saveState();
      this._emitStateChanged();
    } finally { this._deadlineInFlight.delete(questId); }
  }

  async _checkTimers() {
    for (const [questId, q] of [...this.quests.entries()]) {
      if (['blind_commit', 'blind_reveal'].includes(q.state.phase)) await this._maybeAutoBlindUnlock(questId);
      if (q.state.phase === 'critique') await this._applyWallClockDeadline(questId);
    }
  }

  _computeUnread() {
    const since = this.readState.last_read_at || 0;
    let n = 0;
    for (const x of this.inbox) {
      if ((x.status === 'pending' || x.status === 'failed') && (x.created_at || 0) > since) n++;
    }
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

  async _confirmAnchor(params) {
    this._ensureReady();
    const payload = { ...params };
    delete payload.gesture;
    const anchorErr = validateAnchor(payload.anchor);
    if (anchorErr) fail('E_ANCHOR_INVALID', anchorErr);
    const budget = payload.round_budget === undefined ? 6 : payload.round_budget;
    if (!Number.isInteger(budget) || budget < 3 || budget > 24) fail('E_INVALID_ARGS', 'round_budget must be 3..24');
    const wallClockMs = payload.wall_clock_ms === undefined ? this.config.wallClockMs : payload.wall_clock_ms;
    const blindTimeoutMs = payload.blind_timeout_ms === undefined ? this.config.blindTimeoutMs : payload.blind_timeout_ms;
    if (!Number.isInteger(wallClockMs) || wallClockMs < 50 || wallClockMs > 24 * 3600 * 1000) fail('E_INVALID_ARGS', 'wall_clock_ms must be 50..86400000');
    if (!Number.isInteger(blindTimeoutMs) || blindTimeoutMs < 50 || blindTimeoutMs > 24 * 3600 * 1000) fail('E_INVALID_ARGS', 'blind_timeout_ms must be 50..86400000');
    try { this.memory.l0(); } catch (e) { fail(e.code || 'E_L0_OVERFLOW', e.message); }
    const adapter = this._gestureAdapter(params.gesture, payload);
    const participants = [...this.log.pubkeys.keys()].filter((m) => !this.log.revocations.has(m)).sort();
    let state = initialState({ guildId: this.config.guildId, questId: payload.quest_id, roundBudget: budget, now: this.now() });
    const eventPayload = {
      quest_id: payload.quest_id, anchor: payload.anchor, round_budget: budget,
      wall_clock_ms: wallClockMs, blind_timeout_ms: blindTimeoutMs, participants,
      issuer: this.log.memberId,
    };
    const evLock = await this._appendEvent('anchor.locked', eventPayload, { ts: this.now() });
    adapter.ensureUsed();
    let r = reduce(state, { type: 'anchor.locked', payload: eventPayload, event_id: evLock.event_id, member_id: this.log.memberId, ts: evLock.ts });
    if (!r.ok) fail(r.code, r.message);
    state = r.state;
    let epochId = null;
    try { const ep = this.memory.startEpoch({ questId: payload.quest_id }); epochId = ep.id; } catch (e) { epochId = null; }
    const evCreated = await this._appendEvent('quest.created', { quest_id: payload.quest_id, participants }, { ts: this.now() });
    r = reduce(state, { type: 'quest.created', payload: { quest_id: payload.quest_id }, event_id: evCreated.event_id, member_id: this.log.memberId, ts: evCreated.ts });
    if (!r.ok) fail(r.code, r.message);
    state = r.state;
    const quest = {
      draft: payload.anchor, state, participants,
      epoch_id: epochId,
      deadline_at: evLock.ts + wallClockMs,
      blind_deadline_at: evLock.ts + blindTimeoutMs,
      wall_clock_ms: wallClockMs, blind_timeout_ms: blindTimeoutMs,
      next_member: participants[0] || this.log.memberId,
      issuer: this.log.memberId,
      created_event_id: evCreated.event_id, unlocked_event_id: null,
      claims: [], applied: [evLock.event_id, evCreated.event_id],
    };
    this.quests.set(payload.quest_id, quest);
    this._saveState();
    this._emitStateChanged();
    return { ok: true, quest: this._questSummary(payload.quest_id, quest), events: [evLock.event_id, evCreated.event_id], draft_only: false };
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
        blindTimeoutMs: this.config.blindTimeoutMs, wallClockMs: this.config.wallClockMs,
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
      case 'ui/questDraft': {
        checkKeys(p, ['text', 'quest_id'], 'params');
        const text = reqString(p, 'text', { max: 2000 });
        const questId = optString(p, 'quest_id', { max: 100 }) || `q_${crypto.randomBytes(4).toString('hex')}`;
        const dlpRes = dlpScan(text, { bannedWords: this.config.bannedWords });
        if (!dlpRes.ok) fail('E_DLP_BLOCKED', `DLP blocked: ${dlpRes.violations.map((v) => v.rule).join(',')}`);
        const anchor = {
          goal: text,
          in_scope: text,
          out_of_scope: '与目标无关的改动',
          done_criteria: '给出可复现的验证结果与证据',
        };
        if (this.quests.has(questId)) fail('E_QUEST_EXISTS', `quest ${questId} already exists`);
        this.quests.set(questId, { draft: anchor, state: initialState({ guildId: this.config.guildId, questId, roundBudget: 6, now: this.now() }), applied: [], claims: [] });
        this._saveState();
        this._emitStateChanged();
        return { quest_id: questId, anchor };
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
        checkKeys(p, ['bannedWords', 'hourlyLimit', 'cooldownMs', 'readOnlyWhitelist', 'partners', 'wallClockMs', 'blindTimeoutMs'], 'params');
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
        if (p.blindTimeoutMs !== undefined) {
          if (!Number.isInteger(p.blindTimeoutMs) || p.blindTimeoutMs < 50 || p.blindTimeoutMs > 86400000) fail('E_INVALID_ARGS', 'blindTimeoutMs must be 50..86400000');
          this.config.blindTimeoutMs = p.blindTimeoutMs;
        }
        this._saveState();
        this._emitStateChanged();
        return { ok: true, settings: this._snapshot().settings };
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
      case 'human/confirmAnchor': {
        checkKeys(p, ['quest_id', 'anchor', 'round_budget', 'wall_clock_ms', 'blind_timeout_ms', 'gesture'], 'params');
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
        const q = this._applyHumanEventToQuest(qid, 'human.decision', r.payload, r.ev);
        q.wall_clock_expired = false;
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
        this._saveState();
        this._emitStateChanged();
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
      'quest_id', 'text', 'kind', 'claims', 'need_id', 'question', 'goal',
      'in_scope', 'out_of_scope', 'done_criteria', 'wall_clock_ms', 'blind_timeout_ms',
    ], 'params');
    const kind = optString(p, 'kind', { max: 32 }) || 'proposal';
    const allowedKinds = ['anchor_draft', 'proposal', 'synthesis', 'pass', 'blind_commit', 'blind_reveal', 'blind_unlocked', 'need_human'];
    if (!allowedKinds.includes(kind)) fail('E_INVALID_ARGS', `kind must be one of ${allowedKinds.join('|')}`);

    // Chat-side 10-second draft entry: only produces anchor_draft for mainView;
    // locking still requires a human gesture in mainView.
    if (kind === 'anchor_draft') {
      const textVal = p.text !== undefined ? reqString(p, 'text', { max: 2000 })
        : (p.goal !== undefined ? reqString(p, 'goal', { max: 2000 }) : null);
      if (!textVal) fail('E_INVALID_ARGS', 'text (or goal) is required for anchor_draft');
      const questId = optString(p, 'quest_id', { max: 100 }) || `q_${crypto.randomBytes(4).toString('hex')}`;
      const existing = this.quests.get(questId);
      if (existing && existing.state && existing.state.phase !== 'anchor_draft') fail('E_QUEST_EXISTS', `quest ${questId} already locked/started`);
      const anchor = {
        goal: optString(p, 'goal', { max: 1000 }) || textVal,
        in_scope: optString(p, 'in_scope', { max: 1000 }) || textVal,
        out_of_scope: optString(p, 'out_of_scope', { max: 1000 }) || '与目标无关的改动',
        done_criteria: optString(p, 'done_criteria', { max: 1000 }) || '给出可复现的验证结果与证据',
      };
      const anchorErr = validateAnchor(anchor);
      if (anchorErr) fail('E_ANCHOR_INVALID', anchorErr);
      const dlpRes = dlpScan([anchor.goal, anchor.in_scope, anchor.out_of_scope, anchor.done_criteria].join('\n'), { bannedWords: this.config.bannedWords });
      if (!dlpRes.ok) fail('E_DLP_BLOCKED', `DLP blocked: ${dlpRes.violations.map((v) => v.rule).join(',')}`);
      const state = initialState({ guildId: this.config.guildId, questId, roundBudget: 6, now: this.now() });
      const draftState = reduce(state, { type: 'anchor.draft', payload: { anchor }, member_id: this.log.memberId, ts: this.now() });
      this.quests.set(questId, {
        draft: anchor, state: draftState.ok ? draftState.state : state,
        participants: [], epoch_id: null, deadline_at: null, blind_deadline_at: null,
        claims: [], applied: [], next_member: null, draft_source: this.log.memberId,
      });
      this._saveState();
      this._emitStateChanged();
      return { ok: true, kind: 'anchor_draft', quest_id: questId, anchor, draft_only: true, requires_human_confirm: true };
    }

    const questId = reqString(p, 'quest_id', { max: 100 });
    const q = this.quests.get(questId);
    if (!q) fail('E_QUEST_NOT_FOUND', `unknown quest ${questId}`);
    await this._checkTimers();
    if (q.wall_clock_expired || q.state.phase === 'awaiting_human' || q.state.phase === 'draft_report') {
      // allow pass/need_human/synthesis? wall-clock expiry freezes to human.
      if (!['need_human', 'pass'].includes(kind)) fail('E_DEADLINE_REACHED', 'quest wall-clock deadline reached; waiting for human');
    }

    if (kind === 'blind_commit') {
      const text = reqString(p, 'text', { max: 8000 });
      const nonce = crypto.randomBytes(24).toString('hex');
      const commitment = commitHashFor(nonce, text);
      const payload = { quest_id: questId, commitment };
      const dry = reduce(q.state, { type: 'blind.commit', payload, member_id: this.log.memberId, ts: this.now() });
      if (!dry.ok) fail(dry.code, dry.message);
      const ev = await this._appendEvent('blind.commit', payload, { agentSurface: true, ts: this.now() });
      q.state = dry.state;
      q.applied.push(ev.event_id);
      this.blindSecrets.set(questId, { nonce, content: text, commitment, created_at: this.now() });
      this._saveState();
      this._emitStateChanged();
      return {
        ok: true, kind, event_id: ev.event_id, commitment,
        blind_progress: {
          commits: Object.keys(q.state.commits || {}).length,
          reveals: Object.keys(q.state.reveals || {}).length,
          participants: (q.participants || []).length,
        },
        quest: this._questSummary(questId, q),
      };
    }
    if (kind === 'blind_reveal') {
      const secret = this.blindSecrets.get(questId);
      if (!secret) fail('E_BLIND_NO_COMMIT', 'no local blind commitment found for this quest');
      const payload = { quest_id: questId, nonce: secret.nonce, content: secret.content };
      const dry = reduce(q.state, { type: 'blind.reveal', payload, member_id: this.log.memberId, ts: this.now() });
      if (!dry.ok) fail(dry.code, dry.message);
      const ev = await this._appendEvent('blind.reveal', payload, { agentSurface: true, ts: this.now() });
      q.state = dry.state;
      q.applied.push(ev.event_id);
      this.blindSecrets.delete(questId);
      this._saveState();
      this._emitStateChanged();
      this._scheduleBlindCheck(questId);
      return {
        ok: true, kind, event_id: ev.event_id,
        blind_progress: {
          commits: Object.keys(q.state.commits || {}).length,
          reveals: Object.keys(q.state.reveals || {}).length,
          participants: (q.participants || []).length,
        },
        quest: this._questSummary(questId, q),
      };
    }
    if (kind === 'blind_unlocked') {
      const payload = { quest_id: questId };
      const dry = reduce(q.state, { type: 'blind.unlocked', payload, member_id: this.log.memberId, ts: this.now() });
      if (!dry.ok) fail(dry.code, dry.message);
      const ev = await this._appendEvent('blind.unlocked', payload, { agentSurface: true, ts: this.now() });
      q.state = dry.state;
      q.applied.push(ev.event_id);
      q.unlocked_event_id = ev.event_id;
      this._saveState();
      this._emitStateChanged();
      return { ok: true, kind, event_id: ev.event_id, quest: this._questSummary(questId, q) };
    }
    if (kind === 'need_human') {
      const question = p.text !== undefined ? reqString(p, 'text', { max: 2000 })
        : (p.question !== undefined ? reqString(p, 'question', { max: 2000 }) : null);
      if (!question) fail('E_INVALID_ARGS', 'text (question) is required for need_human');
      const needId = optString(p, 'need_id', { max: 120 }) || `need_${crypto.randomBytes(4).toString('hex')}`;
      const payload = { quest_id: questId, need_id: needId, question };
      const dry = reduce(q.state, { type: 'need.human', payload, member_id: this.log.memberId, ts: this.now() });
      if (!dry.ok) fail(dry.code, dry.message);
      const ev = await this._appendEvent('need.human', payload, { agentSurface: true, ts: this.now() });
      q.state = dry.state;
      q.applied.push(ev.event_id);
      this._saveState();
      this._emitStateChanged();
      return { ok: true, kind, event_id: ev.event_id, need_id: needId, quest: this._questSummary(questId, q) };
    }

    const text = reqString(p, 'text', { max: 8000 });
    const claims = p.claims !== undefined ? this._validateClaims(questId, p.claims, this.log.memberId) : [];
    let type, payload;
    if (kind === 'proposal') {
      type = 'critique.proposal';
      const next = this._nextSpeaker(questId, this.log.memberId);
      payload = { quest_id: questId, text, next_member: next, ...(claims.length ? { claims } : {}) };
    } else if (kind === 'synthesis') {
      type = 'synthesis';
      const next = this._nextSpeaker(questId, this.log.memberId);
      payload = { quest_id: questId, summary: text, next_member: next, ...(claims.length ? { claims } : {}) };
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
    this._saveState();
    this._emitStateChanged();
    return {
      ok: true, kind, event_id: ev.event_id, quest_id: questId,
      state: {
        phase: q.state.phase, stage: q.state.stage, round: q.state.round,
        rounds_used: q.state.rounds_used, round_budget: q.state.round_budget,
      },
      claims_count: claims.length,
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
