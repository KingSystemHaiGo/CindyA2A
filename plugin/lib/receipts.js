'use strict';
// verification_receipt validation for draft -> local_verified / verified.
// Fixed binding: {guild_id, quest_id, card_id, card_content_hash,
// artifact_hash, created_at, nonce}. Missing/forged/cross-card reuse fails
// with E_RECEIPT_REQUIRED. Single-author self-proof is local_verified only;
// shared verified requires an independent member rerun or human signoff/double
// signature.
const { verifyReceiptSignature } = require('./identity');
const { jcsHash } = require('./jcs');

const RECEIPT_TYPES = new Set(['test_run', 'repro_log', 'human_signoff']);
const BOUND_FIELDS = ['guild_id', 'quest_id', 'card_id', 'card_content_hash', 'artifact_hash', 'created_at', 'nonce'];

function fail(code = 'E_RECEIPT_REQUIRED', message) {
  return { ok: false, code, message };
}

function sha256HexRe(s) {
  return typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
}

/**
 * card: {id, guild_id, quest_id?, text?, content_hash?, author_member?}
 * context: {expected?: {card_content_hash, artifact_hash}, humanGestureVerified?,
 *           independentVerifier?, verifiedBy?: string[]}
 */
function validateVerificationReceipt(receipt, card, context = {}) {
  if (!receipt || typeof receipt !== 'object') return fail('E_RECEIPT_REQUIRED', 'receipt required');
  if (!card || typeof card !== 'object') return fail('E_RECEIPT_REQUIRED', 'card required');
  if (!RECEIPT_TYPES.has(receipt.type)) return fail('E_RECEIPT_REQUIRED', 'unknown receipt type');
  for (const f of BOUND_FIELDS) {
    if (receipt[f] === undefined || receipt[f] === null || receipt[f] === '') {
      return fail('E_RECEIPT_REQUIRED', `receipt missing bound field ${f}`);
    }
  }
  for (const f of ['card_content_hash', 'artifact_hash']) {
    if (!sha256HexRe(receipt[f])) return fail('E_RECEIPT_REQUIRED', `${f} must be a sha256 hex digest`);
  }
  if (typeof receipt.created_at !== 'number' || !Number.isFinite(receipt.created_at)) {
    return fail('E_RECEIPT_REQUIRED', 'created_at must be numeric');
  }
  if (typeof receipt.nonce !== 'string' || receipt.nonce.length < 8) {
    return fail('E_RECEIPT_REQUIRED', 'nonce required');
  }
  // Cross-card / cross-guild / digest binding.
  if (card.id && receipt.card_id !== card.id) return fail('E_RECEIPT_REQUIRED', 'receipt card_id mismatch');
  if (card.guild_id && receipt.guild_id !== card.guild_id) return fail('E_RECEIPT_REQUIRED', 'receipt guild_id mismatch');
  const cardHash = card.content_hash || jcsHash({ text: card.text, subject_key: card.subject_key, applies_when: card.applies_when, not_for: card.not_for });
  if (receipt.card_content_hash !== cardHash) return fail('E_RECEIPT_REQUIRED', 'receipt card_content_hash mismatch');
  if (context.expected) {
    if (context.expected.card_content_hash && receipt.card_content_hash !== context.expected.card_content_hash) {
      return fail('E_RECEIPT_REQUIRED', 'receipt reused for another card content');
    }
    if (context.expected.artifact_hash && receipt.artifact_hash !== context.expected.artifact_hash) {
      return fail('E_RECEIPT_REQUIRED', 'artifact_hash mismatch');
    }
    if (context.expected.quest_id && receipt.quest_id !== context.expected.quest_id) {
      return fail('E_RECEIPT_REQUIRED', 'quest_id mismatch');
    }
  }
  if (typeof receipt.signer !== 'string' || !receipt.signer) return fail('E_RECEIPT_REQUIRED', 'receipt signer required');
  if (!verifyReceiptSignature(receipt)) return fail('E_RECEIPT_REQUIRED', 'receipt signature invalid');

  // Receipt-type specific payload summary checks.
  if (receipt.type === 'test_run') {
    if (!Array.isArray(receipt.test_names) || receipt.test_names.length === 0) return fail('E_RECEIPT_REQUIRED', 'test_run requires test_names');
    if (receipt.exit_code !== 0) return fail('E_RECEIPT_REQUIRED', 'test_run requires exit_code 0');
    if (typeof receipt.rerun_command !== 'string' || !receipt.rerun_command.trim()) return fail('E_RECEIPT_REQUIRED', 'test_run requires rerun_command');
    if (!sha256HexRe(receipt.log_digest)) return fail('E_RECEIPT_REQUIRED', 'test_run requires log_digest sha256');
  } else if (receipt.type === 'repro_log') {
    if (!Array.isArray(receipt.steps) || receipt.steps.length === 0) return fail('E_RECEIPT_REQUIRED', 'repro_log requires steps');
    if (!sha256HexRe(receipt.observation_digest)) return fail('E_RECEIPT_REQUIRED', 'repro_log requires observation_digest sha256');
  } else if (receipt.type === 'human_signoff') {
    if (!receipt.gesture_nonce) return fail('E_RECEIPT_REQUIRED', 'human_signoff requires mainView gesture nonce');
    if (!context.humanGestureVerified) return fail('E_RECEIPT_REQUIRED', 'human_signoff gesture was not verified');
  }

  // Two-track promotion: author-only self-proof is local_verified; shared
  // verified needs an independent member rerun, human signoff, or double sign.
  // Compare identities in the SAME dimension (member_id vs member_id, or
  // pubkey vs pubkey), never a pubkey string against a member_id.
  const author = card.author_member || null;
  const signerMemberId = typeof receipt.signer_member_id === 'string' && receipt.signer_member_id
    ? receipt.signer_member_id : null;
  const authorPubkey = context.authorPubkey ||
    (context.memberPubkeys && author ? context.memberPubkeys[author] : null) || null;
  let signerIdentityKnown = false;
  let signerIsAuthor = false;
  if (author) {
    if (signerMemberId) {
      signerIdentityKnown = true;
      signerIsAuthor = signerMemberId === author;
    } else if (authorPubkey) {
      signerIdentityKnown = true;
      signerIsAuthor = receipt.signer === authorPubkey;
    } else if (receipt.signer === author) {
      // Legacy cards may store the author as its pubkey.
      signerIdentityKnown = true;
      signerIsAuthor = true;
    }
  }
  const independent = !!context.independentVerifier ||
    (Array.isArray(context.verifiedBy) && context.verifiedBy.some((m) => m !== author)) ||
    (receipt.type === 'human_signoff' && context.humanGestureVerified &&
      signerIdentityKnown && !signerIsAuthor);
  const { sig, domain, ...unsignedReceipt } = receipt;
  return {
    ok: true,
    level: independent ? 'verified' : 'local_verified',
    scope: independent ? 'shared_l0' : 'local_only',
    receipt_hash: jcsHash(unsignedReceipt),
  };
}

module.exports = { validateVerificationReceipt, RECEIPT_TYPES, BOUND_FIELDS };
