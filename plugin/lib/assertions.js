'use strict';
// Three-level assertion hard validation:
//   VERIFIED / INFERRED / SPECULATION
// - VERIFIED requires at least one resolvable direct evidence_ref.
// - A VERIFIED claim derived from someone else's SPECULATION without new
//   direct evidence is rejected with E_ASSERTION_UPGRADE.
// - Missing/unresolvable/mismatched evidence_ref is E_EVIDENCE_INVALID.
const { canonicalize, jcsHash } = require('./jcs');

const LEVELS = new Set(['VERIFIED', 'INFERRED', 'SPECULATION']);

function bad(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

/**
 * context = {
 *   evidence: { [refId]: { id, digest?, member_id?, quest_id?, kind? } },
 *   assertions: { [id]: { id, level, member_id, text } },
 *   receipts: { [refId]: { id, card_content_hash?, signer? } },
 *   memberId: author of the assertion being validated
 * }
 * A ref can be a string id or {id, digest?}.
 */
function validateAssertion(assertion, context = {}) {
  if (!assertion || typeof assertion !== 'object') return bad('E_ASSERTION_INVALID', 'assertion object required');
  if (typeof assertion.id !== 'string' || !assertion.id) return bad('E_ASSERTION_INVALID', 'assertion.id required');
  if (typeof assertion.text !== 'string' || !assertion.text.trim()) return bad('E_ASSERTION_INVALID', 'assertion.text required');
  if (!LEVELS.has(assertion.level)) return bad('E_ASSERTION_LEVEL', `invalid level: ${assertion.level}`);
  const evidenceRefs = Array.isArray(assertion.evidence_refs) ? assertion.evidence_refs : [];
  const derivedFrom = Array.isArray(assertion.derived_from) ? assertion.derived_from : [];
  const evidence = context.evidence || {};
  const receipts = context.receipts || {};
  const assertions = context.assertions || {};

  // 1. All evidence_refs must resolve, and if a digest is supplied it must match.
  const resolved = [];
  for (const ref of evidenceRefs) {
    const id = typeof ref === 'string' ? ref : ref && (ref.id || ref.artifact_id);
    if (typeof id !== 'string' || !id) return bad('E_EVIDENCE_INVALID', 'evidence_ref id required');
    const ev = evidence[id] || receipts[id];
    if (!ev) return bad('E_EVIDENCE_INVALID', `evidence_ref not found: ${id}`);
    if (ev.quest_id && assertion.quest_id && ev.quest_id !== assertion.quest_id) {
      return bad('E_EVIDENCE_INVALID', `evidence_ref belongs to another quest: ${id}`);
    }
    if (typeof ref === 'object' && ref.digest !== undefined) {
      const actual = ev.digest || ev.content_hash || null;
      if (!actual || actual !== ref.digest) return bad('E_EVIDENCE_INVALID', `evidence digest mismatch: ${id}`);
    }
    resolved.push({ id, ev });
  }

  // 2. derived_from must reference known assertions.
  const derived = [];
  for (const d of derivedFrom) {
    const id = typeof d === 'string' ? d : d && d.id;
    const a = assertions[id];
    if (!a) return bad('E_EVIDENCE_INVALID', `derived_from not found: ${id}`);
    derived.push({ id, a });
  }

  // 3. VERIFIED must carry direct evidence (cannot be only a citation of a
  // conclusion/assertion or someone else's speculation).
  if (assertion.level === 'VERIFIED') {
    if (resolved.length === 0) {
      const fromSpeculation = derived.some(({ a }) => a.level === 'SPECULATION' && a.member_id && context.memberId && a.member_id !== context.memberId);
      return bad(fromSpeculation ? 'E_ASSERTION_UPGRADE' : 'E_EVIDENCE_INVALID', fromSpeculation
        ? 'cannot upgrade another member\'s SPECULATION to VERIFIED without direct evidence'
        : 'VERIFIED requires at least one resolvable evidence_ref');
    }
    // Evidence that merely points at a derived assertion id does not count as
    // new direct evidence when the underlying source is a SPECULATION.
    const derivedIds = new Set(derived.map((x) => x.id));
    const onlyDerivedRefs = resolved.every(({ id }) => derivedIds.has(id));
    if (onlyDerivedRefs) {
      const fromSpec = derived.some(({ a }) => a.level === 'SPECULATION');
      if (fromSpec) return bad('E_ASSERTION_UPGRADE', 'derived speculation needs new direct evidence to become VERIFIED');
    }
  }

  // 4. Cap: assertions derived without direct evidence can at most be INFERRED.
  if (assertion.level === 'INFERRED') {
    if (resolved.length === 0 && derived.length === 0) {
      return bad('E_ASSERTION_LEVEL', 'INFERRED requires evidence_refs or derived_from');
    }
  }
  // 5. SPECULATION is always allowed (but is clearly labelled).
  return { ok: true, normalized: { ...assertion, evidence_refs: evidenceRefs, derived_from: derivedFrom } };
}

function enforceNoFactualityLaundering(assertions) {
  // Convenience helper: returns violations where a VERIFIED assertion cites
  // only a SPECULATION of another member.
  const byId = Object.fromEntries(assertions.map((a) => [a.id, a]));
  const violations = [];
  for (const a of assertions) {
    if (a.level !== 'VERIFIED') continue;
    const derived = (a.derived_from || []).map((d) => byId[typeof d === 'string' ? d : d.id]).filter(Boolean);
    const hasSpec = derived.some((d) => d.level === 'SPECULATION');
    if (hasSpec && (!a.evidence_refs || a.evidence_refs.length === 0)) {
      violations.push({ id: a.id, code: 'E_ASSERTION_UPGRADE' });
    }
  }
  return violations;
}

module.exports = { LEVELS, validateAssertion, enforceNoFactualityLaundering, jcsHash, canonicalize };
