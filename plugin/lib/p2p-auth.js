'use strict';
// Shared P2P hub/guest authentication helpers. The transport itself is already
// Noise-encrypted; this adds explicit Ed25519 identity pinning on top so the
// DHT cannot redirect a guest to another host holding the same public topic.
const crypto = require('node:crypto');
const { verifyHelloChallenge } = require('./identity');

const P2P_PROTOCOL_VERSION = 1;

function sha256HexBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256HexString(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function hostFingerprintFromPubkey(pubkeyBase64) {
  try {
    return sha256HexBuffer(Buffer.from(String(pubkeyBase64 || ''), 'base64'));
  } catch { return ''; }
}

function verifyHostKey({ hostPubkey, hostFingerprint }) {
  if (typeof hostPubkey !== 'string' || !hostPubkey || typeof hostFingerprint !== 'string') return false;
  // Require at least 64 bits of SHA-256 fingerprint (16 hex chars) and reject
  // non-hex / overlong values so a truncated 1-4 char hf can never match.
  if (!/^[0-9a-f]{16,64}$/i.test(hostFingerprint)) return false;
  const fp = hostFingerprintFromPubkey(hostPubkey);
  return !!fp && fp.slice(0, hostFingerprint.length) === hostFingerprint.toLowerCase();
}

function proofIdForMember(memberId) {
  return 'member:' + String(memberId || '');
}

function proofIdForJoinToken(token) {
  return 'join:' + sha256HexString(token);
}

function buildAuthNonce({ guildId, challenge, hostPubkey, guestPubkey, proofId }) {
  return 'cindy-a2a/p2p-auth/v1|' + JSON.stringify([
    P2P_PROTOCOL_VERSION, String(guildId || ''), String(challenge || ''),
    String(hostPubkey || ''), String(guestPubkey || ''), String(proofId || ''),
  ]);
}

function buildOkNonce({ guildId, challenge, guestPubkey, hostPubkey }) {
  return 'cindy-a2a/p2p-ok/v1|' + JSON.stringify([
    P2P_PROTOCOL_VERSION, String(guildId || ''), String(challenge || ''),
    String(guestPubkey || ''), String(hostPubkey || ''),
  ]);
}

function verifyHelloSig({ nonce, pubkey, sig }) {
  return verifyHelloChallenge({ nonce, pubkey, sig });
}

module.exports = {
  P2P_PROTOCOL_VERSION,
  sha256HexString,
  sha256HexBuffer,
  hostFingerprintFromPubkey,
  verifyHostKey,
  proofIdForMember,
  proofIdForJoinToken,
  buildAuthNonce,
  buildOkNonce,
  verifyHelloSig,
};
