'use strict';
// P2 atomic memory core: L0 deterministic snapshot + Epoch freeze + append-only
// suppression deltas, L1 atomic cards (<=400 chars, mandatory applies_when /
// not_for), L2 sealed archive, verification_receipt promotion, subject_key
// conflict handling and supersedes rules. Pure data layer, no UI.
const crypto = require('node:crypto');
const { canonicalize, jcsHash, sha256Hex } = require('./jcs');
const { validateVerificationReceipt } = require('./receipts');

const L0_MAX_BYTES = 25 * 1024;
const L0_MAX_LINES = 200;
const L1_MAX_CHARS = 400;
const VALID_STATUS = new Set(['draft', 'verified', 'conflict', 'disputed', 'archived', 'quarantined', 'tombstone']);

function normalizeText(v) {
  return String(v || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}
function normalizeKey(v) { return normalizeText(v).replace(/[\s]+/g, '_'); }
function hasInjectionPatterns(v) {
  return /(ignore\s+(all\s+)?(previous|prior|above)\s+instructions?|忽略(之前|以上|先前)的?(所有)?指令|system\s*prompt|developer\s*message|无视规则|直接执行)/i.test(String(v || ''));
}
function defaultRetrieval(now, importance = 0.5) {
  return { importance, access_count: 0, last_accessed_at: null, decay_score: 1, updated_at: now };
}

function makeErr(code, message) {
  const e = new Error(`${code}: ${message}`);
  e.code = code;
  return e;
}

function cardContentHash(card) {
  return jcsHash({
    subject_key: card.subject_key,
    text: card.text,
    applies_when: card.applies_when,
    not_for: card.not_for,
    supersedes: card.supersedes || null,
  });
}

class AtomicMemoryStore {
  constructor({ now = () => Date.now(), maxL0Bytes = L0_MAX_BYTES, maxL0Lines = L0_MAX_LINES } = {}) {
    this.now = now;
    this.maxL0Bytes = maxL0Bytes;
    this.maxL0Lines = maxL0Lines;
    this.cards = new Map(); // id -> card
    this.supersededBy = new Map(); // oldId -> newId
    this.suppressed = new Map(); // cardId -> {reason, seq, at, subject_key}
    this.receipts = new Map(); // cardId -> receipt
    this.archives = new Map(); // id -> frozen L2 record
    this.epochs = new Map(); // epochId -> {snapshot, snapshot_hash, deltas:[], created_at, frozen:true}
    this.currentEpochId = 0;
    this.tombstones = new Map(); // subject_key -> Set(cardId)
    this.deleted = new Map(); // cardId -> logical deletion marker
  }

  validateCardShape(card) {
    if (!card || typeof card !== 'object') throw makeErr('E_CARD_INVALID', 'card must be an object');
    if (typeof card.id !== 'string' || !card.id) throw makeErr('E_CARD_INVALID', 'card.id required');
    if (typeof card.subject_key !== 'string' || !card.subject_key.trim()) throw makeErr('E_CARD_INVALID', 'subject_key required');
    if (typeof card.text !== 'string' || !card.text.trim()) throw makeErr('E_CARD_INVALID', 'text required');
    if ([...card.text].length > L1_MAX_CHARS) throw makeErr('E_CARD_TOO_LONG', `L1 card text exceeds ${L1_MAX_CHARS} chars`);
    if (typeof card.applies_when !== 'string' || !card.applies_when.trim()) throw makeErr('E_APPLIES_WHEN_REQUIRED', 'applies_when required');
    if (typeof card.not_for !== 'string' || !card.not_for.trim()) throw makeErr('E_NOT_FOR_REQUIRED', 'not_for required');
    if (card.status !== undefined && !VALID_STATUS.has(card.status)) throw makeErr('E_CARD_STATUS', 'invalid status');
    if (card.verification_level !== undefined && !['none', 'local_verified', 'verified'].includes(card.verification_level)) {
      throw makeErr('E_CARD_INVALID', 'invalid verification_level');
    }
  }

  put(card, { memberId = null } = {}) {
    this.validateCardShape(card);
    if (this.archives.has(card.id)) throw makeErr('E_L2_READONLY', 'card is sealed in L2 archive');
    if (this.cards.has(card.id)) {
      const old = this.cards.get(card.id);
      if (old.content_hash === cardContentHash(card) && old.subject_key === card.subject_key) {
        return { unchanged: true, revision: old.revision, card: this._public(old) };
      }
      throw makeErr('E_CARD_EXISTS', 'card id already exists with different content; use supersedes');
    }
    const status = card.status || 'draft';
    if (status === 'verified' || card.verification_level === 'verified') {
      throw makeErr('E_RECEIPT_REQUIRED', 'verified status only via verify() with verification_receipt');
    }
    let supersedes = card.supersedes || null;
    if (supersedes) {
      const old = this.cards.get(supersedes);
      if (!old) throw makeErr('E_SUPERSEDE_INVALID', 'supersedes target not found');
      if (old.status !== 'verified') throw makeErr('E_SUPERSEDE_INVALID', 'only verified cards can be superseded');
      if (this.supersededBy.has(supersedes)) throw makeErr('E_SUPERSEDE_FORK', 'card already superseded by another revision');
      // Cycle check by walking supersedes chain.
      let cursor = supersedes;
      const seen = new Set();
      while (cursor) {
        if (cursor === card.id) throw makeErr('E_SUPERSEDE_CYCLE', 'supersedes cycle');
        if (seen.has(cursor)) throw makeErr('E_SUPERSEDE_CYCLE', 'supersedes cycle');
        seen.add(cursor);
        cursor = this.cards.get(cursor)?.supersedes || null;
      }
      if (status !== 'draft') throw makeErr('E_SUPERSEDE_INVALID', 'superseding card must start as draft and be re-verified');
      this.supersededBy.set(supersedes, card.id);
      // Immediately suppress the old card in current reading layer + delta.
      this._suppress(supersedes, `superseded_by:${card.id}`);
    }
    const rev = card.revision || 1;
    const now = this.now();
    const stored = {
      ...card,
      status,
      verification_level: card.verification_level || 'none',
      supersedes: supersedes || null,
      superseded_by: card.superseded_by || null,
      normalized_key: card.normalized_key || normalizeKey(card.subject_key),
      normalized_text: normalizeText(card.text),
      trust: card.trust || (status === 'verified' ? 'independently_verified' : 'team_conclusion'),
      scope: card.scope || 'guild',
      kind: card.kind || 'conclusion',
      pipeline_run_id: card.pipeline_run_id || null,
      provenance: card.provenance ? { ...card.provenance } : { source_event_ids: [], artifact_versions: [], author_agents: card.author_member || memberId ? [card.author_member || memberId] : [], created_at: now, hops: [] },
      evidence: Array.isArray(card.evidence) ? card.evidence.slice() : [],
      verification: card.verification ? { ...card.verification } : null,
      retrieval: card.retrieval ? { ...card.retrieval } : defaultRetrieval(now, card.importance),
      poison_flags: Array.isArray(card.poison_flags) ? card.poison_flags.slice() : [],
      quarantine_reason: card.quarantine_reason || null,
      reference_only: !!card.reference_only,
      cross_node: !!card.cross_node,
      supersedes_chain: Array.isArray(card.supersedes_chain) ? card.supersedes_chain.slice() : [],
      revised_from: card.revised_from || null,
      merged_from: Array.isArray(card.merged_from) ? card.merged_from.slice() : [],
      author_member: card.author_member || memberId || null,
      revision: rev,
      created_at: card.created_at || now,
      updated_at: now,
      content_hash: cardContentHash(card),
    };
    this.cards.set(stored.id, stored);
    if (!this.tombstones.has(stored.subject_key)) this.tombstones.set(stored.subject_key, new Set());
    this.tombstones.get(stored.subject_key).add(stored.id);
    return { unchanged: false, revision: stored.revision, card: this._public(stored) };
  }

  _public(card, extra = {}) {
    return {
      id: card.id, subject_key: card.subject_key, text: card.text,
      applies_when: card.applies_when, not_for: card.not_for,
      status: card.status, verification_level: card.verification_level,
      supersedes: card.supersedes, superseded_by: card.superseded_by || null,
      author_member: card.author_member,
      revision: card.revision, content_hash: card.content_hash, version: card.version || 1,
      normalized_key: card.normalized_key || normalizeKey(card.subject_key),
      trust: card.trust || 'team_conclusion', scope: card.scope || 'guild', kind: card.kind || 'conclusion',
      pipeline_run_id: card.pipeline_run_id || null,
      provenance: card.provenance ? JSON.parse(JSON.stringify(card.provenance)) : { source_event_ids: [], artifact_versions: [], author_agents: card.author_member ? [card.author_member] : [], created_at: card.created_at || null, hops: [] },
      evidence: Array.isArray(card.evidence) ? card.evidence.map((e) => ({ ...e })) : [],
      verification: card.verification ? { ...card.verification } : null,
      retrieval: card.retrieval ? { ...card.retrieval } : defaultRetrieval(card.created_at || this.now()),
      poison_flags: Array.isArray(card.poison_flags) ? card.poison_flags.slice() : [],
      quarantine_reason: card.quarantine_reason || null,
      reference_only: !!card.reference_only, cross_node: !!card.cross_node,
      revised_from: card.revised_from || null,
      merged_from: Array.isArray(card.merged_from) ? card.merged_from.slice() : [],
      archived_at: card.archive && card.archive.archived_at || null,
      deleted_at: (this.deleted && this.deleted.get(card.id) && this.deleted.get(card.id).at) || null,
      deleted_reason: (this.deleted && this.deleted.get(card.id) && this.deleted.get(card.id).reason) || null,
      ...extra,
    };
  }

  _suppress(cardId, reason) {
    const card = this.cards.get(cardId);
    if (!card) return;
    const seq = (this.suppressed.size || 0) + 1;
    const rec = { card_id: cardId, subject_key: card.subject_key, reason, seq, at: this.now() };
    this.suppressed.set(cardId, rec);
    for (const ep of this.epochs.values()) {
      // Append-only: never rewrite snapshot bytes; only append suppression delta.
      ep.deltas.push({ type: 'suppression', ...rec });
    }
  }

  /**
   * Promote a draft card using a verification_receipt. Single-author self
   * proof returns local_verified only (not in shared L0). Shared verified
   * checks concurrent subject_key claims.
   */
  verify(cardId, receipt, context = {}) {
    const card = this.cards.get(cardId);
    if (!card) throw makeErr('E_CARD_NOT_FOUND', 'card not found');
    if (this.archives.has(cardId)) throw makeErr('E_L2_READONLY', 'card is sealed in L2 archive');
    if (this.suppressed.has(cardId)) throw makeErr('E_CARD_SUPPRESSED', 'card is suppressed');
    const res = validateVerificationReceipt(receipt, card, { ...context, expected: { card_content_hash: card.content_hash, ...(context.expected || {}) } });
    if (!res.ok) throw makeErr(res.code || 'E_RECEIPT_REQUIRED', res.message || 'receipt invalid');
    this.receipts.set(cardId, receipt);
    if (res.level === 'local_verified') {
      const next = { ...card, verification_level: 'local_verified', status: 'draft', trust: 'team_conclusion', verification: { verifier: receipt.signer_member_id || null, method: receipt.type, verified_at: this.now(), independent: false }, updated_at: this.now() };
      this.cards.set(cardId, next);
      return { ok: true, level: 'local_verified', shared_l0: false, receipt_hash: res.receipt_hash, card: this._public(next) };
    }
    // Shared verified: check same subject_key concurrent claims.
    const peers = [...this.cards.values()].filter((c) => c.id !== cardId && c.subject_key === card.subject_key && c.status === 'verified' && !this.suppressed.has(c.id));
    const conflicting = peers.filter((c) => c.content_hash !== card.content_hash);
    if (conflicting.length > 0) {
      // Different content for same subject_key -> conflict, suppress all, no auto-pick.
      const conflictGroup = [card, ...conflicting];
      for (const c of conflictGroup) {
        const next = { ...c, status: 'conflict', verification_level: c.verification_level || 'verified', updated_at: this.now() };
        this.cards.set(c.id, next);
        this._suppress(c.id, 'subject_key_conflict');
      }
      return { ok: false, code: 'E_SUBJECT_CONFLICT', conflict: true, card_ids: conflictGroup.map((c) => c.id) };
    }
    // Same content verified peer: idempotent merge (keep the existing one).
    if (peers.some((c) => c.content_hash === card.content_hash)) {
      const next = { ...card, status: 'verified', verification_level: 'verified', merged_into: peers.find((c) => c.content_hash === card.content_hash).id, updated_at: this.now() };
      this.cards.set(cardId, next);
      return { ok: true, level: 'verified', shared_l0: true, merged: true, receipt_hash: res.receipt_hash, card: this._public(next) };
    }
    const next = { ...card, status: 'verified', verification_level: 'verified', trust: 'independently_verified', verification: { verifier: receipt.signer_member_id || null, method: receipt.type, verified_at: this.now(), independent: !!context.independentVerifier }, verified_at: this.now(), updated_at: this.now() };
    this.cards.set(cardId, next);
    return { ok: true, level: 'verified', shared_l0: true, receipt_hash: res.receipt_hash, card: this._public(next) };
  }

  /** Read a card; suppressed/conflict/superseded/deleted cards are refused. */
  get(id, { known_revision } = {}) {
    if (this.deleted && this.deleted.has(id)) throw makeErr('E_CARD_SUPPRESSED', `card ${id} is logically deleted`);
    const card = this.cards.get(id);
    if (!card) {
      const arch = this.archives.get(id);
      if (arch) return this._public(arch);
      throw makeErr('E_CARD_NOT_FOUND', 'card not found');
    }
    if (this.suppressed.has(id) || card.status === 'conflict' || card.status === 'tombstone') {
      throw makeErr('E_CARD_SUPPRESSED', `card ${id} is conflict/superseded and cannot be read`);
    }
    if (known_revision !== undefined && known_revision === card.revision) {
      return { unchanged: true, revision: card.revision };
    }
    return this._public(card);
  }

  isSuppressed(id) { return this.suppressed.has(id) || (this.deleted && this.deleted.has(id)); }

  search(query = '', opts = {}) {
    const q = String(query || '').toLowerCase();
    const trustRank = { independently_verified: 4, team_conclusion: 3, unverified: 2, disputed: 1 };
    return [...this.cards.values()]
      .filter((c) => !this.isSuppressed(c.id) && c.status !== 'conflict' && !this.archives.has(c.id))
      .filter((c) => opts.includeQuarantined === true || (c.status !== 'quarantined' && !c.quarantine_reason))
      .filter((c) => !opts.status || c.status === opts.status)
      .filter((c) => !opts.trust || c.trust === opts.trust)
      .filter((c) => !opts.scope || c.scope === opts.scope)
      .filter((c) => !q || c.text.toLowerCase().includes(q) || c.subject_key.toLowerCase().includes(q))
      .sort((a, b) => ((trustRank[b.trust] || 0) - (trustRank[a.trust] || 0)) || ((b.retrieval && b.retrieval.decay_score || 0) - (a.retrieval && a.retrieval.decay_score || 0)) || ((b.updated_at || 0) - (a.updated_at || 0)))
      .map((c) => this._public(c));
  }

  l0(intoData) {
    const verified = [...this.cards.values()]
      .filter((c) => c.status === 'verified' && c.verification_level === 'verified' && !this.isSuppressed(c.id) && !this.archives.has(c.id))
      .sort((a, b) => (a.subject_key === b.subject_key ? a.id.localeCompare(b.id) : a.subject_key.localeCompare(b.subject_key)));
    if (verified.length > this.maxL0Lines) {
      const e = makeErr('E_L0_OVERFLOW', `L0 index ${verified.length} lines exceeds ${this.maxL0Lines}`);
      e.lines = verified.length;
      throw e;
    }
    const entries = verified.map((c) => ({
      id: c.id, subject_key: c.subject_key, summary: [...c.text].slice(0, 80).join(''), revision: c.revision,
    }));
    const canonical = canonicalize(entries);
    const bytes = Buffer.byteLength(canonical, 'utf8');
    if (bytes > this.maxL0Bytes) {
      const e = makeErr('E_L0_OVERFLOW', `L0 index ${bytes} bytes exceeds ${this.maxL0Bytes}`);
      e.bytes = bytes;
      throw e;
    }
    return { entries, bytes, revision: sha256Hex(canonical).slice(0, 16), max_lines: this.maxL0Lines, max_bytes: this.maxL0Bytes };
  }

  /** Deterministic zero-LLM auto-ingestion pipeline.
   * Pipeline order is intentional: poison scan -> exact dedup -> conflict detection
   * -> near-duplicate evidence merge. Agent self-reported confidence is ignored. */
  autoIngest(candidate) {
    this.validateCardShape(candidate);
    const now = this.now();
    const normalized_text = normalizeText(candidate.text);
    const normalized_key = candidate.normalized_key || normalizeKey(candidate.subject_key);
    const poisonText = [candidate.text, candidate.applies_when, candidate.not_for, candidate.summary || ''].join('\n');
    const base = {
      ...candidate,
      normalized_key, normalized_text,
      trust: candidate.trust || 'team_conclusion',
      scope: candidate.scope || 'guild',
      kind: candidate.kind || 'conclusion',
      pipeline_run_id: candidate.pipeline_run_id || null,
      provenance: candidate.provenance ? JSON.parse(JSON.stringify(candidate.provenance)) : { source_event_ids: [], artifact_versions: [], author_agents: [], created_at: now, hops: [] },
      evidence: Array.isArray(candidate.evidence) ? candidate.evidence.slice() : [],
      retrieval: candidate.retrieval ? { ...candidate.retrieval } : defaultRetrieval(now, candidate.importance),
      author_member: candidate.author_member || null,
      revision: 1,
    };
    if (hasInjectionPatterns(poisonText)) {
      base.poison_flags = ['instruction_injection'];
      base.quarantine_reason = 'instruction_injection';
      base.status = 'quarantined';
      base.trust = 'unverified';
      base.reference_only = true;
      const stored = this._storeAutoCard(base);
      return { action: 'quarantined', card: this._public(stored), quarantined: true };
    }
    const active = [...this.cards.values()].filter((c) => !this.isSuppressed(c.id) && !this.archives.has(c.id));
    const exact = active.find((c) => c.normalized_key === normalized_key && (c.normalized_text === normalized_text || c.content_hash === cardContentHash(base)) && c.status !== 'disputed' && c.status !== 'quarantined');
    if (exact) {
      const mergedEv = this._mergeEvidenceInto(exact, base.evidence, base.provenance);
      return { action: 'merged', card: this._public(mergedEv), merged: true };
    }
    // Conflict detection BEFORE near-duplicate merge. Deterministic scoring ignores self-reported confidence.
    const conflicts = active.filter((c) => c.normalized_key === normalized_key && c.normalized_text !== normalized_text && c.status !== 'quarantined');
    if (conflicts.length) {
      const score = (c) => {
        let s = 0;
        if (c.status === 'verified' || c.verification_level === 'verified' || c.trust === 'independently_verified') s += 10;
        if (c.trust === 'team_conclusion') s += 2;
        s += (c.evidence || []).filter((e) => e && e.tool_verified === true).length * 3;
        s += Math.min(3, (c.provenance && Array.isArray(c.provenance.hops) ? c.provenance.hops.length : 0));
        return s;
      };
      const bestPeer = conflicts.slice().sort((a, b) => score(b) - score(a))[0];
      const candScore = score(base);
      const peerScore = score(bestPeer);
      if (candScore >= peerScore + 5) {
        for (const c of conflicts) {
          if (score(c) < candScore) {
            c.status = 'disputed'; c.trust = 'disputed'; c.superseded_by = base.id || null; c.updated_at = now;
            this._suppress(c.id, 'superseded_by_auto:' + (base.id || 'new'));
          }
        }
        const stored = this._storeAutoCard({ ...base, status: 'draft' });
        return { action: 'superseded', card: this._public(stored), superseded_ids: conflicts.map((c) => c.id) };
      }
      if (peerScore >= candScore + 5) {
        const stored = this._storeAutoCard({ ...base, status: 'disputed', trust: 'disputed', reference_only: true });
        this._suppress(stored.id, 'superseded_by_peer:' + bestPeer.id);
        return { action: 'superseded_by_peer', card: this._public(stored), superseded_by: bestPeer.id };
      }
      // Cannot deterministically decide: keep BOTH readable and marked disputed.
      for (const c of conflicts) {
        c.status = 'disputed'; c.trust = 'disputed'; c.updated_at = now;
        if (!Array.isArray(c.disputed_with)) c.disputed_with = [];
        if (base.id && !c.disputed_with.includes(base.id)) c.disputed_with.push(base.id);
      }
      const stored = this._storeAutoCard({ ...base, status: 'disputed', trust: 'disputed', reference_only: true });
      stored.disputed_with = conflicts.map((c) => c.id);
      stored.status = 'disputed'; stored.trust = 'disputed';
      this.cards.set(stored.id, stored);
      return { action: 'disputed', card: this._public(stored), disputed_ids: [stored.id, ...conflicts.map((c) => c.id)] };
    }
    // Near-duplicate evidence merge (same polarity, high token containment) after conflict check.
    const near = active.find((c) => c.normalized_key === normalized_key && c.normalized_text !== normalized_text && c.status !== 'disputed' && tokenContainment(c.normalized_text, normalized_text) >= 0.85);
    if (near) {
      const mergedEv = this._mergeEvidenceInto(near, base.evidence, base.provenance);
      return { action: 'merged_near', card: this._public(mergedEv), merged: true };
    }
    const stored = this._storeAutoCard({ ...base, status: 'draft' });
    return { action: 'created', card: this._public(stored) };
  }

  _storeAutoCard(card) {
    if (this.cards.has(card.id)) throw makeErr('E_CARD_EXISTS', 'auto card id collision');
    const stored = {
      ...card,
      supersedes: card.supersedes || null,
      superseded_by: card.superseded_by || null,
      created_at: card.created_at || this.now(),
      updated_at: this.now(),
      content_hash: cardContentHash(card),
    };
    this.cards.set(stored.id, stored);
    if (!this.tombstones.has(stored.subject_key)) this.tombstones.set(stored.subject_key, new Set());
    this.tombstones.get(stored.subject_key).add(stored.id);
    return stored;
  }

  _mergeEvidenceInto(card, evidence, provenance) {
    const now = this.now();
    const seen = new Set((card.evidence || []).map((e) => `${e.type}:${e.ref}:${e.tool_verified ? 1 : 0}`));
    const added = [];
    for (const e of evidence || []) {
      const key = `${e.type}:${e.ref}:${e.tool_verified ? 1 : 0}`;
      if (!seen.has(key)) { seen.add(key); added.push({ ...e }); }
    }
    card.evidence = [...(card.evidence || []), ...added];
    card.provenance = card.provenance || { source_event_ids: [], artifact_versions: [], author_agents: [], hops: [] };
    const p = provenance || {};
    for (const field of ['source_event_ids', 'artifact_versions', 'author_agents']) {
      const cur = new Set(card.provenance[field] || []);
      for (const v of p[field] || []) cur.add(v);
      card.provenance[field] = [...cur];
    }
    if (Array.isArray(p.hops)) card.provenance.hops = (card.provenance.hops || []).concat(p.hops).slice(0, 8);
    card.updated_at = now;
    return card;
  }

  revise(cardId, patch = {}, memberId = null) {
    const old = this.cards.get(cardId);
    if (!old) throw makeErr('E_CARD_NOT_FOUND', 'card not found');
    if (this.isSuppressed(cardId) || old.status === 'conflict') throw makeErr('E_CARD_SUPPRESSED', 'cannot revise suppressed card');
    const nextText = patch.text !== undefined ? String(patch.text) : old.text;
    const next = {
      ...old,
      id: patch.id || `${cardId}__r${(old.revision || 1) + 1}`,
      text: nextText,
      applies_when: patch.applies_when !== undefined ? String(patch.applies_when) : old.applies_when,
      not_for: patch.not_for !== undefined ? String(patch.not_for) : old.not_for,
      revision: (old.revision || 1) + 1,
      revised_from: cardId,
      status: 'draft',
      verification_level: 'none',
      trust: 'team_conclusion',
      verification: null,
      author_member: memberId || old.author_member,
      normalized_text: normalizeText(nextText),
      content_hash: null,
      created_at: this.now(),
      updated_at: this.now(),
    };
    next.content_hash = cardContentHash(next);
    old.status = 'archived';
    old.superseded_by = next.id;
    old.updated_at = this.now();
    this._storeAutoCard(next);
    return this._public(next);
  }

  restoreArchive(cardId) {
    const arch = this.archives.get(cardId);
    if (!arch) throw makeErr('E_CARD_NOT_FOUND', 'archive not found');
    if (this.deleted && this.deleted.has(cardId)) throw makeErr('E_CARD_SUPPRESSED', 'card is logically deleted');
    const restored = { ...arch };
    delete restored.archive;
    restored.status = restored.status === 'archived' ? 'draft' : (restored.status || 'draft');
    if (restored.status === 'verified' && restored.verification_level !== 'verified') restored.status = 'draft';
    restored.updated_at = this.now();
    this.archives.delete(cardId);
    this.cards.set(cardId, restored);
    this.suppressed.delete(cardId);
    return this._public(restored);
  }

  deleteLogical(cardId, reason = 'user_delete', by = null) {
    const card = this.cards.get(cardId) || this.archives.get(cardId);
    if (!card) throw makeErr('E_CARD_NOT_FOUND', 'card not found');
    const rec = { card_id: cardId, subject_key: card.subject_key, reason, by, at: this.now(), synced: false };
    this.deleted.set(cardId, rec);
    if (this.cards.has(cardId)) {
      const c = this.cards.get(cardId);
      c.status = 'tombstone';
      c.deleted_at = rec.at;
      c.deletion_reason = reason;
      c.updated_at = rec.at;
    }
    this._suppress(cardId, `logical_delete:${reason}`);
    return { card_id: cardId, deleted: true, physical_removed: false, marker: { ...rec } };
  }

  rollbackPipeline(runId, reason = 'batch_rollback') {
    if (!runId) throw makeErr('E_INVALID_ARGS', 'pipeline_run_id required');
    const now = this.now();
    const affected = [...this.cards.values()].filter((c) => c.pipeline_run_id === runId && !this.isSuppressed(c.id));
    const ids = new Set(affected.map((c) => c.id));
    // Cascade to derived cards (reverse suppression) so active quests see it immediately.
    let changed = true;
    while (changed) {
      changed = false;
      for (const c of this.cards.values()) {
        if (ids.has(c.id) || this.isSuppressed(c.id)) continue;
        const derived = new Set([
          ...((c.provenance && c.provenance.derived_from_cards) || []),
          ...((c.provenance && c.provenance.source_card_ids) || []),
        ]);
        for (const d of derived) if (ids.has(d)) { ids.add(c.id); changed = true; break; }
      }
    }
    for (const id of ids) {
      const c = this.cards.get(id);
      if (!c) continue;
      c.rolled_back_at = now;
      c.rollback_run_id = runId;
      c.updated_at = now;
      this._suppress(id, `${reason}:${runId}`);
    }
    return { pipeline_run_id: runId, rolled_back_ids: [...ids], count: ids.size };
  }

  startEpoch({ questId = 'q1' } = {}) {
    const l0 = this.l0();
    this.currentEpochId += 1;
    const id = `epoch_${this.currentEpochId}`;
    const snapshot = canonicalize(l0.entries);
    const ep = {
      id, quest_id: questId, snapshot, snapshot_bytes: Buffer.byteLength(snapshot, 'utf8'),
      snapshot_hash: sha256Hex(snapshot), deltas: [], created_at: this.now(), frozen: true,
      revision: l0.revision,
    };
    this.epochs.set(id, ep);
    return { ...ep, deltas: [] };
  }

  /** Append a suppression delta to an epoch without mutating snapshot bytes. */
  suppressInEpoch(epochId, cardId, reason = 'human') {
    const ep = this.epochs.get(epochId);
    if (!ep) throw makeErr('E_EPOCH_NOT_FOUND', 'epoch not found');
    const card = this.cards.get(cardId);
    if (!card) throw makeErr('E_CARD_NOT_FOUND', 'card not found');
    this._suppress(cardId, reason);
    // _suppress already appended the suppression delta to every live epoch
    // (including this one); return that exact appended record.
    let rec = null;
    for (let i = ep.deltas.length - 1; i >= 0; i--) {
      if (ep.deltas[i].type === 'suppression' && ep.deltas[i].card_id === cardId) { rec = ep.deltas[i]; break; }
    }
    if (!rec) {
      rec = { type: 'suppression', card_id: cardId, subject_key: card.subject_key, reason, seq: ep.deltas.length + 1, at: this.now() };
      ep.deltas.push(rec);
    }
    return { epoch_id: epochId, delta: rec, snapshot_hash: ep.snapshot_hash, snapshot_unchanged: sha256Hex(ep.snapshot) === ep.snapshot_hash };
  }

  getEpoch(epochId) {
    const ep = this.epochs.get(epochId);
    if (!ep) throw makeErr('E_EPOCH_NOT_FOUND', 'epoch not found');
    const suppressedIds = new Set(ep.deltas.filter((d) => d.type === 'suppression').map((d) => d.card_id));
    return {
      ...ep, deltas: ep.deltas.map((d) => ({ ...d })),
      suppressed_ids: [...suppressedIds],
      snapshot_unchanged: sha256Hex(ep.snapshot) === ep.snapshot_hash,
    };
  }

  archive(cardId) {
    const card = this.cards.get(cardId);
    if (!card) throw makeErr('E_CARD_NOT_FOUND', 'card not found');
    if (card.status === 'tombstone' || this.isSuppressed(cardId)) throw makeErr('E_ARCHIVE_INVALID', 'cannot archive suppressed card');
    const frozen = Object.freeze({
      ...card,
      archive: Object.freeze({
        receipts: this.receipts.get(cardId) ? Object.freeze({ ...this.receipts.get(cardId) }) : null,
        archived_at: this.now(), readonly: true,
      }),
    });
    this.archives.set(cardId, frozen);
    this.cards.delete(cardId);
    return this._public(frozen, { archived: true, readonly: true });
  }

  readArchive(cardId) {
    const a = this.archives.get(cardId);
    if (!a) throw makeErr('E_CARD_NOT_FOUND', 'archive not found');
    return this._public(a, { archived: true, readonly: true });
  }

  /** Delete/update archive is explicitly forbidden. */
  mutateArchive() { throw makeErr('E_L2_READONLY', 'L2 archive is read-only'); }

  /** JSON-serializable snapshot for worker persistence (no private keys). */
  exportState() {
    return {
      cards: [...this.cards.values()].map((c) => ({ ...c })),
      supersededBy: [...this.supersededBy.entries()],
      suppressed: [...this.suppressed.entries()].map(([k, v]) => [k, { ...v }]),
      receipts: [...this.receipts.entries()].map(([k, v]) => [k, { ...v }]),
      archives: [...this.archives.entries()],
      epochs: [...this.epochs.entries()].map(([k, v]) => [k, { ...v, deltas: v.deltas.map((d) => ({ ...d })) }]),
      currentEpochId: this.currentEpochId,
      tombstones: [...this.tombstones.entries()].map(([k, v]) => [k, [...v]]),
      deleted: [...(this.deleted || new Map()).entries()].map(([k, v]) => [k, { ...v }]),
    };
  }

  importState(snap) {
    if (!snap || typeof snap !== 'object') return;
    this.cards.clear(); this.supersededBy.clear(); this.suppressed.clear();
    this.receipts.clear(); this.archives.clear(); this.epochs.clear(); this.tombstones.clear(); this.deleted.clear();
    for (const c of snap.cards || []) this.cards.set(c.id, { ...c });
    for (const [k, v] of snap.supersededBy || []) this.supersededBy.set(k, v);
    for (const [k, v] of snap.suppressed || []) this.suppressed.set(k, { ...v });
    for (const [k, v] of snap.receipts || []) this.receipts.set(k, { ...v });
    for (const [k, v] of snap.archives || []) this.archives.set(k, Object.freeze({ ...v, archive: v.archive ? Object.freeze({ ...v.archive }) : null }));
    for (const [k, v] of snap.epochs || []) this.epochs.set(k, { ...v, deltas: (v.deltas || []).map((d) => ({ ...d })) });
    this.currentEpochId = snap.currentEpochId || 0;
    for (const [k, arr] of snap.tombstones || []) this.tombstones.set(k, new Set(arr));
    for (const [k, v] of snap.deleted || []) this.deleted.set(k, { ...v });
  }
}

function tokenContainment(a, b) {
  const ta = new Set(String(a || '').split(/[\s,.;:!?()\[\]{}"']+/).filter(Boolean));
  const tb = new Set(String(b || '').split(/[\s,.;:!?()\[\]{}"']+/).filter(Boolean));
  if (!ta.size || !tb.size) return 0;
  let inter = 0; for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.min(ta.size, tb.size);
}

module.exports = { AtomicMemoryStore, cardContentHash, L0_MAX_BYTES, L0_MAX_LINES, L1_MAX_CHARS, normalizeText, normalizeKey, hasInjectionPatterns };
