'use strict';
// Local-First signed append-only log.
// Each member owns one chain (seq starting at 1, prev_hash chain). The log is
// the source of truth: the relay can delay/hide, but it cannot forge entries.
// It also records gaps, equivocation evidence (two valid signatures at the
// same seq), public-key bindings, revocations/tombstones, and seen_heads
// withholding suspects.
const { Identity, verifySignedEvent, verifyBundleSignature, verifyHelloChallenge, makeErr } = require('./identity');
const { canonicalize } = require('./jcs');

const GENESIS_HASH = '0'.repeat(64);
const ADMISSION_TYPES = new Set(['member.admitted']);
const REVOCATION_TYPES = new Set(['member.revoked', 'member.tombstoned']);
const ADMIN_TYPES = new Set(['member.admitted', 'member.revoked', 'member.tombstoned']);

class SignedLog {
  constructor({ guildId, identity, now = () => Date.now() }) {
    if (typeof guildId !== 'string' || !guildId) throw makeErr('E_LOG_INVALID', 'guildId required');
    if (!(identity instanceof Identity)) throw makeErr('E_LOG_INVALID', 'identity required');
    this.guildId = guildId;
    this.identity = identity;
    this.now = now;
    this.memberId = null;
    /** @type {Map<string, Map<number, object>>} */
    this.streams = new Map();
    /** @type {Map<string, string>} member_id -> pubkey base64 */
    this.pubkeys = new Map();
    /** @type {Map<string, object>} */
    this.admissions = new Map();
    /** @type {Map<string, 'founder'|'admin'|'member'>} persisted via member.admitted payload.role */
    this.roles = new Map();
    /** @type {Map<string, {seq:number,type:string,event_id:string,reason?:string}>} */
    this.revocations = new Map();
    /** @type {Array<{member_id:string, seq:number, events:object[], detected_at:number}>} */
    this.equivocations = [];
    this.equivocationIndex = new Map(); // `${member_id}:${seq}` -> record
    /** @type {Array<{observer:string, stream_member:string, claimed_seq:number, local_head:number, event_id:string, detected_at:number}>} */
    this.withholdSuspects = [];
    /** Recently resolved transient withhold suspects (audit only; no longer active alerts). */
    this.withholdResolved = [];
    this.withholdKeys = new Set();
    this.seenHeadClaims = new Map(); // `${observer}->${stream}` -> max claimed
    this.frozen = false;
    this.freezeReason = null;
  }

  getMemberChain(memberId) {
    if (!this.streams.has(memberId)) this.streams.set(memberId, new Map());
    return this.streams.get(memberId);
  }

  maxSeq(memberId) {
    const chain = this.streams.get(memberId);
    if (!chain || chain.size === 0) return 0;
    let max = 0;
    for (const s of chain.keys()) if (s > max) max = s;
    return max;
  }

  /** Highest seq with no holes from 1..n (safe cursor for catch-up). */
  contiguousHead(memberId) {
    const chain = this.streams.get(memberId);
    if (!chain) return 0;
    let n = 0;
    while (chain.has(n + 1)) n++;
    return n;
  }

  headItem(memberId) {
    const chain = this.streams.get(memberId);
    const h = this.contiguousHead(memberId);
    return h > 0 ? chain.get(h) : null;
  }

  cursor() {
    const out = {};
    for (const m of this.streams.keys()) {
      const h = this.contiguousHead(m);
      if (h > 0) out[m] = h;
    }
    return out;
  }

  seenHeads() {
    const out = {};
    for (const m of this.streams.keys()) {
      const h = this.maxSeq(m);
      if (h > 0) out[m] = h;
    }
    return out;
  }

  /** Missing seq intervals [from_seq, to_seq] per member. */
  gaps() {
    const out = [];
    for (const [m, chain] of this.streams) {
      const max = this.maxSeq(m);
      if (max === 0) continue;
      let start = null;
      for (let s = 1; s <= max; s++) {
        if (!chain.has(s)) { if (start === null) start = s; }
        else if (start !== null) { out.push({ member_id: m, from_seq: start, to_seq: s - 1 }); start = null; }
      }
      if (start !== null) out.push({ member_id: m, from_seq: start, to_seq: max });
    }
    return out;
  }

  allEvents() {
    const out = [];
    const members = [...this.streams.keys()].sort();
    for (const m of members) {
      const chain = this.streams.get(m);
      for (const s of [...chain.keys()].sort((a, b) => a - b)) out.push(chain.get(s));
    }
    return out;
  }

  /** Bootstrap a new guild: founder self-admits with its generated pubkey. */
  bootstrapFounder() {
    if (this.pubkeys.size > 0) throw makeErr('E_LOG_STATE', 'guild already has admitted members');
    this.memberId = this.identity.pubkey ? this.memberId : this.memberId;
    const ev = this.appendLocal('member.admitted', {
      member_id: this.identityFingerprintMember(),
      pubkey: this.identity.publicKeyBase64,
      admitted_by: this.identityFingerprintMember(),
      role: 'founder',
    });
    return ev;
  }

  identityFingerprintMember() {
    return this.memberId || this._autoMemberId();
  }

  _autoMemberId() {
    return `m_${this.identity.fingerprint}`;
  }

  setMemberId(memberId) {
    if (this.memberId && this.memberId !== memberId) throw makeErr('E_LOG_STATE', 'member id already fixed');
    this.memberId = memberId;
  }

  ensureLocalMember(memberId, pubkey = null) {
    const id = memberId || this.memberId || this._autoMemberId();
    const want = pubkey || this.identity.publicKeyBase64;
    if (this.pubkeys.has(id)) {
      if (this.pubkeys.get(id) !== want) {
        throw makeErr('E_PUBKEY_CONFLICT', 'member id bound to a different public key');
      }
    }
    this.memberId = id;
    return id;
  }

  /**
   * Append a locally signed event (outbox-first). Returns the signed event.
   * opts: { ts, seenHeads, agentSurface, gesture, humanGestures, dlpBannedWords }
   */
  appendLocal(type, payload, opts = {}) {
    const signer = opts.identity || opts.signerIdentity || this.identity;
    const memberId = opts.memberId || this.memberId || this._autoMemberId();
    if (this.pubkeys.has(memberId) && this.pubkeys.get(memberId) !== signer.publicKeyBase64) {
      throw makeErr('E_PUBKEY_CONFLICT', 'member id bound to a different public key');
    }
    if (!this.memberId) this.memberId = memberId;
    if (this.revocations.has(memberId) && !REVOCATION_TYPES.has(type)) {
      throw makeErr('E_MEMBER_REVOKED', `member ${memberId} is revoked/tombstoned`);
    }
    if (this.frozen && !opts.allowFrozen) throw makeErr('E_FROZEN', `log frozen: ${this.freezeReason || 'equivocation'}`);
    const chain = this.getMemberChain(memberId);
    const seq = this.maxSeq(memberId) + 1;
    const prev = seq > 1 ? chain.get(seq - 1) : null;
    if (seq > 1 && !prev) throw makeErr('E_LOG_GAP', `cannot append at seq ${seq}: local chain has a gap`);
    const prevHash = prev ? prev.event_id : GENESIS_HASH;
    const seenHeads = opts.seenHeads === undefined ? this.seenHeads() : opts.seenHeads;
    // Self head is not yet in seenHeads; record current known heads.
    const ctx = {
      guildId: this.guildId,
      memberId,
      seq,
      prevHash,
      seenHeads,
      ts: opts.ts === undefined ? this.now() : opts.ts,
      agentSurface: !!opts.agentSurface,
      gesture: opts.gesture,
      humanGestures: opts.humanGestures,
      dlpBannedWords: opts.dlpBannedWords,
    };
    let event;
    if (opts.agentSurface) event = signer.signEventAsAgent(type, payload, ctx);
    else event = signer.signEvent(type, payload, ctx);
    const res = this.ingest(event, { local: true });
    if (!res.ok) throw makeErr(res.code || 'E_INGEST', res.reason || 'local ingest failed');
    return event;
  }

  _authorizeAdmission(event) {
    const payload = event.payload;
    if (!payload || typeof payload.member_id !== 'string' || !payload.member_id) {
      return { ok: false, code: 'E_ADMISSION_INVALID', reason: 'member_id required' };
    }
    if (typeof payload.pubkey !== 'string' || !payload.pubkey) {
      return { ok: false, code: 'E_ADMISSION_INVALID', reason: 'pubkey required' };
    }
    const existing = this.pubkeys.get(payload.member_id);
    if (existing && existing !== payload.pubkey) {
      return { ok: false, code: 'E_PUBKEY_CONFLICT', reason: 'member_id already bound to another public key' };
    }
    if (this.pubkeys.size === 0) {
      if (payload.member_id !== event.member_id) {
        return { ok: false, code: 'E_ADMISSION_UNAUTHORIZED', reason: 'bootstrap admission must be self-signed' };
      }
      if (payload.pubkey !== event.pubkey) {
        return { ok: false, code: 'E_PUBKEY_CONFLICT', reason: 'bootstrap pubkey mismatch' };
      }
      const bootstrapRole = payload.role === undefined ? 'founder' : payload.role;
      if (bootstrapRole !== 'founder') {
        return { ok: false, code: 'E_ADMISSION_UNAUTHORIZED', reason: 'bootstrap admission must carry role founder' };
      }
      return { ok: true, pubkey: payload.pubkey, bootstrap: true, role: 'founder' };
    }
    const signerPub = this.pubkeys.get(event.member_id);
    if (!signerPub) return { ok: false, code: 'E_UNKNOWN_MEMBER', reason: 'admitting member is not admitted' };
    if (event.pubkey !== signerPub) return { ok: false, code: 'E_PUBKEY_CONFLICT', reason: 'signer pubkey does not match admitted key' };
    if (this.revocations.has(event.member_id)) return { ok: false, code: 'E_MEMBER_REVOKED', reason: 'admitting member is revoked' };
    // Only founder or explicitly authorized admin may admit new members,
    // except an ordinary member may admit its own cryptographically bound local child identity.
    const signerRole = this.roles.get(event.member_id) || 'member';
    if (signerRole !== 'founder' && signerRole !== 'admin') {
      let localChildOk = false;
      if (payload.local_child === true && payload.parent_member_id === event.member_id && typeof payload.child_sig === 'string') {
        const nonce = canonicalize({
          guild_id: event.guild_id, parent_member_id: event.member_id,
          child_member_id: payload.member_id, child_pubkey: payload.pubkey,
        });
        try { localChildOk = verifyHelloChallenge({ nonce, pubkey: payload.pubkey, sig: payload.child_sig }); } catch { localChildOk = false; }
      }
      if (!localChildOk) {
        return { ok: false, code: 'E_ADMISSION_UNAUTHORIZED', reason: 'only founder/admin may admit members' };
      }
    }
    const requestedRole = payload.role === undefined ? 'member' : payload.role;
    if (requestedRole !== 'member' && requestedRole !== 'admin') {
      return { ok: false, code: 'E_ROLE_INVALID', reason: 'admission role must be member or admin' };
    }
    if (requestedRole === 'admin' && signerRole !== 'founder') {
      return { ok: false, code: 'E_ADMISSION_UNAUTHORIZED', reason: 'only founder may grant admin role' };
    }
    // Self-admission after bootstrap only works if signer is that member with matching key.
    if (payload.member_id === event.member_id && payload.pubkey !== signerPub) {
      return { ok: false, code: 'E_PUBKEY_CONFLICT', reason: 'self admission key mismatch' };
    }
    return { ok: true, pubkey: payload.pubkey, role: requestedRole };
  }

  _authorizeModeration(event) {
    const target = event.payload?.member_id;
    if (typeof target !== 'string' || !target) {
      return { ok: false, code: 'E_REVOCATION_INVALID', reason: 'target member_id required' };
    }
    if (!this.pubkeys.has(target)) {
      return { ok: false, code: 'E_UNKNOWN_MEMBER', reason: 'cannot revoke unknown member' };
    }
    const signerRole = this.roles.get(event.member_id) || 'member';
    const targetRole = this.roles.get(target) || 'member';
    if (this.revocations.has(event.member_id) && target !== event.member_id) {
      return { ok: false, code: 'E_MEMBER_REVOKED', reason: 'revoked member cannot moderate others' };
    }
    if (signerRole === 'founder') return { ok: true };
    if (signerRole === 'admin') {
      if (targetRole === 'founder') {
        return { ok: false, code: 'E_MODERATION_FORBIDDEN', reason: 'admin cannot revoke/tombstone founder' };
      }
      return { ok: true };
    }
    // Ordinary members may only tombstone/revoke themselves (their own member id).
    if (target === event.member_id) return { ok: true };
    return { ok: false, code: 'E_MODERATION_FORBIDDEN', reason: 'ordinary member can only revoke/tombstone self' };
  }

  _isHistoricalEvent(event, rev) {
    if (!rev) return false;
    if (Number.isInteger(rev.effective_seq)) return event.seq <= rev.effective_seq;
    if (typeof rev.effective_ts === 'number' && typeof event.ts === 'number') return event.ts <= rev.effective_ts;
    return false;
  }

  _pubkeyFor(event) {
    if (ADMISSION_TYPES.has(event.type)) {
      if (event.member_id === event.payload?.member_id && !this.pubkeys.has(event.member_id)) {
        return event.payload.pubkey;
      }
      if (this.pubkeys.has(event.member_id)) return this.pubkeys.get(event.member_id);
      // An admitting member's event carries its own pubkey.
      return event.pubkey;
    }
    return this.pubkeys.get(event.member_id) || null;
  }

  reconcileWithholdSuspects() {
    if (!this.withholdSuspects.length) return 0;
    const active = [];
    const resolved = [];
    for (const rec of this.withholdSuspects) {
      if (this.maxSeq(rec.stream_member) >= rec.claimed_seq) {
        const done = { ...rec, resolved_at: this.now() };
        resolved.push(done);
        this.withholdResolved.push(done);
        try { this.onWithholdResolved?.(done); } catch { /* best effort */ }
      } else {
        active.push(rec);
      }
    }
    if (this.withholdResolved.length > 100) this.withholdResolved = this.withholdResolved.slice(-100);
    this.withholdSuspects = active;
    return resolved.length;
  }

  _checkSeenHeads(event) {
    const heads = event.seen_heads || {};
    for (const [m, claimedSeq] of Object.entries(heads)) {
      if (!Number.isInteger(claimedSeq) || claimedSeq < 0) continue;
      const key = `${event.member_id}->${m}`;
      if ((this.seenHeadClaims.get(key) || 0) < claimedSeq) this.seenHeadClaims.set(key, claimedSeq);
      if (m === event.member_id) continue;
      const local = this.maxSeq(m);
      if (claimedSeq > local) {
        const k = `${event.member_id}|${m}|${claimedSeq}|${local}`;
        if (!this.withholdKeys.has(k)) {
          this.withholdKeys.add(k);
          const rec = {
            observer: event.member_id, stream_member: m, claimed_seq: claimedSeq,
            local_head: local, event_id: event.event_id, detected_at: this.now(),
          };
          this.withholdSuspects.push(rec);
          this.onWithholdSuspect?.(rec);
        }
      }
    }
  }

  ingest(event, opts = {}) {
    if (this.frozen && !opts.allowFrozen) {
      // Still store equivocation evidence? Frozen log rejects new business events.
      if (!opts.evidence) return { ok: false, status: 'frozen', code: 'E_FROZEN', reason: this.freezeReason || 'frozen' };
    }
    if (!event || typeof event !== 'object') return { ok: false, code: 'E_EVENT_INVALID', reason: 'not an object' };
    if (event.guild_id !== this.guildId) return { ok: false, code: 'E_GUILD_MISMATCH', reason: 'guild mismatch' };
    if (typeof event.member_id !== 'string' || !event.member_id) return { ok: false, code: 'E_EVENT_INVALID', reason: 'member_id required' };
    if (!Number.isInteger(event.seq) || event.seq < 1) return { ok: false, code: 'E_EVENT_INVALID', reason: 'bad seq' };

    const chain = this.getMemberChain(event.member_id);
    const existing = chain.get(event.seq);
    if (existing) {
      if (existing.event_id === event.event_id && existing.content_hash === event.content_hash) {
        return { ok: true, status: 'duplicate', event: existing };
      }
      // Equivocation: verify the second signature before recording both as
      // evidence. Never auto-pick a winner and freeze the log.
      const pub = this.pubkeys.get(event.member_id) || event.pubkey;
      const v = verifySignedEvent(event, pub);
      if (!v.ok) return { ok: false, status: 'rejected', code: v.code, reason: v.reason };
      const existingPub = this.pubkeys.get(event.member_id) || existing.pubkey;
      const v1 = existing.event_id && existing._verified ? { ok: true } : verifySignedEvent(existing, existingPub);
      if (!v1.ok) return { ok: false, status: 'rejected', code: v1.code, reason: v1.reason };
      const idxKey = `${event.member_id}:${event.seq}`;
      if (!this.equivocationIndex.has(idxKey)) {
        const rec = { member_id: event.member_id, seq: event.seq, events: [existing, event], detected_at: this.now() };
        this.equivocationIndex.set(idxKey, rec);
        this.equivocations.push(rec);
        this.frozen = true;
        this.freezeReason = `equivocation at ${event.member_id}#${event.seq}`;
        this.onEquivocation?.(rec);
      } else {
        const rec = this.equivocationIndex.get(idxKey);
        if (!rec.events.some((e) => e.event_id === event.event_id)) rec.events.push(event);
      }
      return { ok: false, status: 'equivocation', code: 'E_EQUIVOCATION', equivocation: true, frozen: true };
    }

    // Public-key binding + signature verification.
    let admission = null;
    if (ADMISSION_TYPES.has(event.type)) {
      admission = this._authorizeAdmission(event);
      if (!admission.ok) return { ok: false, status: 'rejected', ...admission };
    }
    let pubkey;
    if (ADMISSION_TYPES.has(event.type)) {
      pubkey = admission.bootstrap ? event.pubkey : (this.pubkeys.get(event.member_id) || event.pubkey);
      if (admission.bootstrap && event.pubkey !== event.payload.pubkey) {
        return { ok: false, status: 'rejected', code: 'E_PUBKEY_CONFLICT', reason: 'pubkey binding mismatch' };
      }
    } else {
      pubkey = this.pubkeys.get(event.member_id);
      if (!pubkey) return { ok: false, status: 'rejected', code: 'E_UNKNOWN_MEMBER', reason: 'member not admitted' };
      if (event.pubkey && event.pubkey !== pubkey) {
        return { ok: false, status: 'rejected', code: 'E_PUBKEY_CONFLICT', reason: 'event pubkey conflicts with admitted key' };
      }
      const rev = this.revocations.get(event.member_id);
      if (rev && !REVOCATION_TYPES.has(event.type)) {
        // Historical events produced before the revocation effective point are
        // still accepted for catch-up/chain completion; later events are not.
        if (!this._isHistoricalEvent(event, rev)) {
          return { ok: false, status: 'rejected', code: 'E_MEMBER_REVOKED', reason: `member revoked/tombstoned at seq ${rev.seq}` };
        }
      }
    }
    const verify = verifySignedEvent(event, pubkey);
    if (!verify.ok) return { ok: false, status: 'rejected', code: verify.code, reason: verify.reason };

    if (REVOCATION_TYPES.has(event.type)) {
      const authz = this._authorizeModeration(event);
      if (!authz.ok) return { ok: false, status: 'rejected', ...authz };
    }

    // Chain validation.
    const expectedSeq = this.maxSeq(event.member_id) + 1;
    const prev = event.seq > 1 ? chain.get(event.seq - 1) : null;
    if (event.seq === 1) {
      if (event.prev_hash !== GENESIS_HASH) {
        return { ok: false, status: 'rejected', code: 'E_PREV_HASH', reason: 'seq 1 must link genesis' };
      }
    } else if (prev) {
      if (event.prev_hash !== prev.event_id) {
        return { ok: false, status: 'rejected', code: 'E_PREV_HASH', reason: 'prev_hash does not link previous event' };
      }
    } else if (event.seq === expectedSeq) {
      return { ok: false, status: 'rejected', code: 'E_PREV_HASH', reason: 'missing previous event' };
    }
    // If seq > expectedSeq we accept into the store with a recorded gap; the
    // linkage is re-checked when the missing events arrive (see gaps()).

    if (ADMISSION_TYPES.has(event.type)) {
      if (!this.pubkeys.has(event.payload.member_id)) {
        this.pubkeys.set(event.payload.member_id, event.payload.pubkey);
      }
      if (!this.roles.has(event.payload.member_id)) {
        this.roles.set(event.payload.member_id, admission.bootstrap ? 'founder' : (admission.role || 'member'));
      }
      this.admissions.set(event.payload.member_id, event);
    }
    if (REVOCATION_TYPES.has(event.type)) {
      const target = event.payload.member_id;
      if (!this.revocations.has(target)) {
        const explicitSeq = event.payload.revoked_at_seq !== undefined ? event.payload.revoked_at_seq
          : (event.payload.effective_seq !== undefined ? event.payload.effective_seq : null);
        if (explicitSeq !== null && (!Number.isInteger(explicitSeq) || explicitSeq < 0)) {
          return { ok: false, status: 'rejected', code: 'E_REVOCATION_INVALID', reason: 'revoked_at_seq must be a non-negative integer' };
        }
        this.revocations.set(target, {
          seq: event.seq,
          type: event.type,
          event_id: event.event_id,
          reason: event.payload.reason || '',
          revoker: event.member_id,
          effective_seq: explicitSeq,
          effective_ts: typeof event.ts === 'number' ? event.ts : this.now(),
          revoked_at_seq: explicitSeq,
        });
      }
    }

    // Store + mark verified to avoid reverify on equivocation checks.
    Object.defineProperty(event, '_verified', { value: true, writable: true, enumerable: false, configurable: true });
    chain.set(event.seq, event);
    // A missing stream event may have just arrived out-of-order during catch-up:
    // auto-resolve any seen_heads withhold suspect it satisfies before scoring new claims.
    this.reconcileWithholdSuspects();
    this._checkSeenHeads(event);
    return { ok: true, status: opts.local ? 'local' : 'accepted', event };
  }

  /**
   * Validate a non-contiguous event's linkage once gaps fill. Returns list of
   * chain errors (does not delete evidence; surfaces them for human review).
   */
  verifyChains() {
    const errors = [];
    for (const [m, chain] of this.streams) {
      let prev = null;
      for (const s of [...chain.keys()].sort((a, b) => a - b)) {
        const ev = chain.get(s);
        const expectedPrev = s === 1 ? GENESIS_HASH : prev ? prev.event_id : null;
        if (expectedPrev !== null && ev.prev_hash !== expectedPrev) {
          errors.push({ member_id: m, seq: s, code: 'E_PREV_HASH', expected: expectedPrev, actual: ev.prev_hash });
        }
        prev = ev;
      }
    }
    return errors;
  }

  verifyAllSignatures() {
    const errors = [];
    for (const ev of this.allEvents()) {
      const pub = this.pubkeys.get(ev.member_id) || ev.pubkey;
      const r = verifySignedEvent(ev, pub);
      if (!r.ok) errors.push({ event_id: ev.event_id, member_id: ev.member_id, seq: ev.seq, ...r });
    }
    return errors;
  }

  /** Offline signed log package for catch-up when the relay lost history. */
  exportBundle() {
    const unsigned = {
      v: 'a2a/2',
      guild_id: this.guildId,
      exported_by: this.memberId || this._autoMemberId(),
      exported_at: this.now(),
      heads: this.cursor(),
      events: this.allEvents(),
      equivocations: this.equivocations.map((e) => ({ member_id: e.member_id, seq: e.seq, events: e.events })),
      gaps: this.gaps(),
    };
    return this.identity.signBundle(unsigned);
  }

  importBundle(bundle) {
    if (!bundle || typeof bundle !== 'object' || !Array.isArray(bundle.events)) {
      throw makeErr('E_BUNDLE_INVALID', 'bundle must contain events array');
    }
    if (bundle.guild_id !== this.guildId) throw makeErr('E_BUNDLE_INVALID', 'bundle guild mismatch');
    if (bundle.sig && bundle.signer) {
      if (!verifyBundleSignature(bundle)) throw makeErr('E_BUNDLE_SIGNATURE', 'bundle signature invalid');
      // The exporter must be a member this log can verify (admitted in bundle or locally).
      const exporter = bundle.exported_by;
      const exporterPub = bundle.signer;
      const bundledExporter = bundle.events.find((e) => e.type === 'member.admitted' && e.payload?.member_id === exporter);
      const expected = this.pubkeys.get(exporter) || bundledExporter?.payload?.pubkey;
      if (expected && expected !== exporterPub) throw makeErr('E_PUBKEY_CONFLICT', 'bundle signer key does not match member binding');
    }
    const report = { imported: 0, duplicates: 0, rejected: [], equivocations: 0, gaps: [], errors: [] };
    const events = bundle.events.slice();
    // Admissions first so chains/pubs are known, then member chains in seq order.
    const admissions = events.filter((e) => e.type === 'member.admitted');
    const rest = events.filter((e) => e.type !== 'member.admitted')
      .sort((a, b) => (a.member_id === b.member_id ? a.seq - b.seq : a.member_id.localeCompare(b.member_id)));
    for (const ev of [...admissions, ...rest]) {
      const r = this.ingest(ev, { evidence: true });
      if (r.ok) {
        if (r.status === 'duplicate') report.duplicates++;
        else report.imported++;
      } else if (r.status === 'equivocation') {
        report.equivocations++;
      } else {
        report.rejected.push({ event_id: ev?.event_id, type: ev?.type, code: r.code, reason: r.reason });
      }
    }
    report.gaps = this.gaps();
    report.errors = this.verifyChains();
    return report;
  }

  /** Helper for admission flow. role: 'member' (default) or 'admin' (founder only). */
  admitMember(memberId, pubkey, opts = {}) {
    const founder = this.memberId || this._autoMemberId();
    return this.appendLocal('member.admitted', {
      member_id: memberId, pubkey, admitted_by: founder, role: opts.role || 'member',
    }, opts);
  }
}

module.exports = { SignedLog, GENESIS_HASH, canonicalize };
