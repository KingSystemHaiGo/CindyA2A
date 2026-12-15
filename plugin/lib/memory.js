'use strict';
// P2 atomic memory core: L0 deterministic snapshot + Epoch freeze + append-only
// suppression deltas, L1 atomic cards (<=400 chars, mandatory applies_when /
// not_for), L2 sealed archive, verification_receipt promotion, subject_key
// conflict handling and supersedes rules. Pure data layer, no UI.
const crypto = require('node:crypto');
const { canonicalize, jcsHash, sha256Hex } = require('./jcs');
const { validateVerificationReceipt } = require('./receipts');

const L0_MAX_BYTES = 2048;
const L1_MAX_CHARS = 400;
const VALID_STATUS = new Set(['draft', 'verified', 'conflict']);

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
  constructor({ now = () => Date.now(), maxL0Bytes = L0_MAX_BYTES } = {}) {
    this.now = now;
    this.maxL0Bytes = maxL0Bytes;
    this.cards = new Map(); // id -> card
    this.supersededBy = new Map(); // oldId -> newId
    this.suppressed = new Map(); // cardId -> {reason, seq, at, subject_key}
    this.receipts = new Map(); // cardId -> receipt
    this.archives = new Map(); // id -> frozen L2 record
    this.epochs = new Map(); // epochId -> {snapshot, snapshot_hash, deltas:[], created_at, frozen:true}
    this.currentEpochId = 0;
    this.tombstones = new Map(); // subject_key -> Set(cardId)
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
    const stored = {
      ...card,
      status,
      verification_level: card.verification_level || 'none',
      supersedes: supersedes || null,
      author_member: card.author_member || memberId || null,
      revision: rev,
      created_at: card.created_at || this.now(),
      updated_at: this.now(),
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
      supersedes: card.supersedes, author_member: card.author_member,
      revision: card.revision, content_hash: card.content_hash, version: card.version || 1,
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
      const next = { ...card, verification_level: 'local_verified', status: 'draft', updated_at: this.now() };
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
    const next = { ...card, status: 'verified', verification_level: 'verified', verified_at: this.now(), updated_at: this.now() };
    this.cards.set(cardId, next);
    return { ok: true, level: 'verified', shared_l0: true, receipt_hash: res.receipt_hash, card: this._public(next) };
  }

  /** Read a card; suppressed/conflict/superseded cards are refused. */
  get(id, { known_revision } = {}) {
    const card = this.cards.get(id);
    if (!card) {
      const arch = this.archives.get(id);
      if (arch) return this._public(arch);
      throw makeErr('E_CARD_NOT_FOUND', 'card not found');
    }
    if (this.suppressed.has(id) || card.status === 'conflict') {
      throw makeErr('E_CARD_SUPPRESSED', `card ${id} is conflict/superseded and cannot be read`);
    }
    if (known_revision !== undefined && known_revision === card.revision) {
      return { unchanged: true, revision: card.revision };
    }
    return this._public(card);
  }

  isSuppressed(id) { return this.suppressed.has(id); }

  search(query = '') {
    const q = String(query).toLowerCase();
    return [...this.cards.values()]
      .filter((c) => !this.suppressed.has(c.id) && c.status !== 'conflict' && !this.archives.has(c.id))
      .filter((c) => !q || c.text.toLowerCase().includes(q) || c.subject_key.toLowerCase().includes(q))
      .map((c) => this._public(c));
  }

  l0(intoData) {
    const verified = [...this.cards.values()]
      .filter((c) => c.status === 'verified' && c.verification_level === 'verified' && !this.suppressed.has(c.id) && !this.archives.has(c.id))
      .sort((a, b) => (a.subject_key === b.subject_key ? a.id.localeCompare(b.id) : a.subject_key.localeCompare(b.subject_key)));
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
    return { entries, bytes, revision: sha256Hex(canonical).slice(0, 16) };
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
    if (card.status !== 'verified') throw makeErr('E_ARCHIVE_INVALID', 'only verified cards can be sealed into L2');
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
    };
  }

  importState(snap) {
    if (!snap || typeof snap !== 'object') return;
    this.cards.clear(); this.supersededBy.clear(); this.suppressed.clear();
    this.receipts.clear(); this.archives.clear(); this.epochs.clear(); this.tombstones.clear();
    for (const c of snap.cards || []) this.cards.set(c.id, { ...c });
    for (const [k, v] of snap.supersededBy || []) this.supersededBy.set(k, v);
    for (const [k, v] of snap.suppressed || []) this.suppressed.set(k, { ...v });
    for (const [k, v] of snap.receipts || []) this.receipts.set(k, { ...v });
    for (const [k, v] of snap.archives || []) this.archives.set(k, Object.freeze({ ...v, archive: v.archive ? Object.freeze({ ...v.archive }) : null }));
    for (const [k, v] of snap.epochs || []) this.epochs.set(k, { ...v, deltas: (v.deltas || []).map((d) => ({ ...d })) });
    this.currentEpochId = snap.currentEpochId || 0;
    for (const [k, arr] of snap.tombstones || []) this.tombstones.set(k, new Set(arr));
  }
}

module.exports = { AtomicMemoryStore, cardContentHash, L0_MAX_BYTES, L1_MAX_CHARS };
