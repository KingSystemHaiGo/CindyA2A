'use strict';
// Ed25519 identity + strict signing surface.
// Key invariant (spec v2.0 §0.2 / §2.2): callers never get to sign raw bytes,
// arbitrary digests, or arbitrary event types. The only public event-signing
// entries are `signEvent` / `signEventAsAgent`, which whitelist the type, run
// DLP before encryption, enforce human gesture nonces, canonicalize with JCS,
// prepend a logical-domain separator, and then sign.
const crypto = require('node:crypto');
const { canonicalize, jcsHash, sha256Hex } = require('./jcs');
const { assertClean } = require('./dlp');

const PROTOCOL_VERSION = 'a2a/2';

const DOMAINS = Object.freeze({
  event: 'cindy-a2a/event/v2\u0000',
  humanEvent: 'cindy-a2a/human-event/v2\u0000',
  hello: 'cindy-a2a/hello/v2\u0000',
  receipt: 'cindy-a2a/receipt/v2\u0000',
  memory: 'cindy-a2a/memory/v2\u0000',
  bundle: 'cindy-a2a/bundle/v2\u0000',
});

const EVENT_TYPES = Object.freeze([
  'member.admitted', 'member.revoked', 'member.tombstoned',
  'quest.created',
  'critique.proposal', 'synthesis', 'need.human', 'pass',
  'human.decision', 'human.constraint', 'quest.abort', 'human.signoff',
  'presence.heartbeat', 'presence.status',
  'ask.peer', 'round.advanced', 'draft.report',
  'memory.put', 'memory.verify', 'verification.receipt',
  'artifact.published', 'guild.post', 'adopt.proposed', 'agent.card', 'security.ban', 'memory.delete',
  'guild.deleted',
]);
const HUMAN_EVENT_TYPES = new Set(['human.decision', 'human.constraint', 'quest.abort', 'human.signoff']);
const EVENT_TYPE_SET = new Set(EVENT_TYPES);

// Keys that smell like raw bytes / digests / caller-supplied signing material.
const FORBIDDEN_FIELD_KEYS = new Set([
  'raw', 'rawBytes', 'raw_bytes', 'digest', 'digestHex', 'digest_bytes',
  'arbitraryBytes', 'bytes', 'signableBytes', 'signable', 'privateKey',
  'private_key', 'signer', 'key', 'secretKey', 'secret_key',
  'signatureInput', 'rawPayload', 'raw_payload',
]);

function assertStructured(value, path = '$') {
  if (value === null) return;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return;
  if (t === 'number') {
    if (!Number.isFinite(value)) throw makeErr('E_FIELD_INVALID', `non-finite number at ${path}`);
    return;
  }
  if (t !== 'object') throw makeErr('E_FIELD_INVALID', `unsupported field type at ${path}`);
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertStructured(v, `${path}[${i}]`));
    return;
  }
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
    throw makeErr('E_RAW_BYTES_REFUSED', `raw bytes are not accepted at ${path}`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw makeErr('E_FIELD_INVALID', `non-plain object at ${path}`);
  }
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_FIELD_KEYS.has(k)) {
      // Evidence references in validated claims may carry a sha256 `digest`
      // field; top-level/payload digests and raw-byte signing stay forbidden.
      const claimEvidenceDigest = k === 'digest' && /\.claims\[\d+\]\.evidence_refs\[\d+\]$/.test(path);
      if (!claimEvidenceDigest) {
        throw makeErr('E_RAW_BYTES_REFUSED', `forbidden signing/raw field "${k}" at ${path}`);
      }
    }
    const v = value[k];
    if (typeof v === 'undefined') throw makeErr('E_FIELD_INVALID', `undefined value at ${path}.${k}`);
    assertStructured(v, `${path}.${k}`);
  }
}

function makeErr(code, message, extra = {}) {
  const e = new Error(`${code}: ${message}`);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

function ensurePlainObject(v, label) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw makeErr('E_FIELD_INVALID', `${label} must be a plain structured object`);
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) {
    throw makeErr('E_FIELD_INVALID', `${label} must be a plain object`);
  }
}

function domainForType(type) {
  if (HUMAN_EVENT_TYPES.has(type)) return DOMAINS.humanEvent;
  return DOMAINS.event;
}

function signingInputBytes(domain, value) {
  return Buffer.concat([Buffer.from(domain, 'utf8'), Buffer.from(canonicalize(value), 'utf8')]);
}

function makeKeyPairFromPrivate(pkcs8Der) {
  const privateKey = crypto.createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(privateKey);
  return { privateKey, publicKey };
}

class HumanGestureRegistry {
  /**
   * mainView is the only producer of gestures. Nonces are one-shot and bound
   * to a payload_hash. The Agent tool surface never receives this instance.
   */
  constructor({ now = () => Date.now(), defaultTtlMs = 120_000 } = {}) {
    this.now = now;
    this.defaultTtlMs = defaultTtlMs;
    this.gestures = new Map();
  }

  issue(payloadHash, { ttlMs, gestureId } = {}) {
    if (typeof payloadHash !== 'string' || !/^[a-f0-9]{64}$/.test(payloadHash)) {
      throw makeErr('E_HUMAN_GESTURE', 'payload_hash must be a sha256 hex string');
    }
    const nonce = crypto.randomBytes(24).toString('base64url');
    const expiresAt = this.now() + (ttlMs || this.defaultTtlMs);
    const record = { nonce, payload_hash: payloadHash, expires_at: expiresAt, gesture_id: gestureId || null, used: false };
    this.gestures.set(nonce, record);
    return { nonce, payload_hash: payloadHash, expires_at: expiresAt };
  }

  /** Convenience for mainView: issue a gesture for a structured payload. */
  issueForPayload(payload, opts) {
    assertStructured(payload);
    return this.issue(jcsHash(payload), opts);
  }

  consume(nonce, payloadHash) {
    if (typeof nonce !== 'string' || !nonce) throw makeErr('E_HUMAN_GESTURE', 'missing human gesture nonce');
    const rec = this.gestures.get(nonce);
    if (!rec) throw makeErr('E_HUMAN_GESTURE', 'unknown or forged gesture nonce');
    if (rec.used) throw makeErr('E_HUMAN_GESTURE', 'gesture nonce already consumed');
    if (this.now() > rec.expires_at) {
      rec.used = true;
      throw makeErr('E_HUMAN_GESTURE', 'gesture nonce expired');
    }
    if (rec.payload_hash !== payloadHash) {
      // Do not burn the nonce on a mismatched attempt? Burn it anyway: any
      // mismatch is suspicious and the human can click again.
      rec.used = true;
      throw makeErr('E_HUMAN_GESTURE', 'gesture nonce payload_hash mismatch');
    }
    rec.used = true;
    return rec;
  }

  peek(nonce) {
    const r = this.gestures.get(nonce);
    return r ? { ...r } : null;
  }
}

class Identity {
  constructor({ privateKeyDer, publicKeyDer, createIfMissing = false }) {
    if (privateKeyDer) {
      const { privateKey, publicKey } = makeKeyPairFromPrivate(privateKeyDer);
      this.privateKey = privateKey;
      this.publicKey = publicKey;
    } else if (createIfMissing) {
      const pair = crypto.generateKeyPairSync('ed25519');
      this.privateKey = pair.privateKey;
      this.publicKey = pair.publicKey;
    } else {
      throw makeErr('E_IDENTITY', 'no key material supplied');
    }
    this.pubkey = this.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    this.fingerprint = sha256Hex(Buffer.from(this.pubkey, 'base64')).slice(0, 32);
    // Freeze the raw private key away from casual property access.
    Object.defineProperty(this, 'privateKey', { value: this.privateKey, writable: false, enumerable: false, configurable: false });
    Object.defineProperty(this, 'publicKey', { value: this.publicKey, writable: false, enumerable: false, configurable: false });
  }

  static generate() {
    return new Identity({ createIfMissing: true });
  }

  static fromPrivateKeyBase64(b64) {
    if (typeof b64 !== 'string' || !b64) throw makeErr('E_IDENTITY', 'invalid private key encoding');
    return new Identity({ privateKeyDer: Buffer.from(b64, 'base64') });
  }

  /**
   * Deterministically derive an independent child identity for one local
   * companion. The child has its own Ed25519 keypair and signing surface;
   * callers never get raw seed bytes or generic sign methods.
   */
  deriveChildIdentity(label) {
    if (typeof label !== 'string' || !label) throw makeErr('E_IDENTITY', 'child label required');
    const parentPkcs8 = this.privateKey.export({ type: 'pkcs8', format: 'der' });
    const seed = crypto.createHmac('sha256', parentPkcs8).update('cindy-a2a/agent-child/v1\u0000' + label).digest();
    const prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
    return new Identity({ privateKeyDer: Buffer.concat([prefix, seed]) });
  }

  exportPrivateKey() {
    // Only for host safeStorage persistence; never logged or sent to peers.
    return this.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  }

  get publicKeyBase64() { return this.pubkey; }

  /** Public, non-secret descriptor shown in Gate & Adopt. */
  describe() {
    return { algorithm: 'Ed25519', pubkey: this.pubkey, fingerprint: this.fingerprint };
  }

  _signDomain(domain, value) {
    const bytes = signingInputBytes(domain, value);
    return crypto.sign(null, bytes, this.privateKey).toString('base64');
  }

  // Specific, domain-separated entry points; there is intentionally NO
  // signRaw / signDigest / signBytes method anywhere in this module.
  signHelloChallenge(nonce) {
    if (typeof nonce !== 'string' || nonce.length < 8) throw makeErr('E_HELLO_INVALID', 'challenge nonce required');
    return this._signDomain(DOMAINS.hello, { v: PROTOCOL_VERSION, nonce, pubkey: this.pubkey });
  }

  signBundle(bundleFields) {
    ensurePlainObject(bundleFields, 'bundle');
    return { ...bundleFields, signer: this.pubkey, domain: 'bundle/v2', sig: this._signDomain(DOMAINS.bundle, { ...bundleFields, signer: this.pubkey }) };
  }

  signReceipt(receiptFields, ctx = {}) {
    ensurePlainObject(receiptFields, 'receipt');
    assertStructured(receiptFields, '$.receipt');
    assertClean(canonicalize(receiptFields), { bannedWords: ctx.dlpBannedWords || [] });
    const unsigned = { ...receiptFields, signer: this.pubkey };
    // Optional same-dimension identity binding: callers that know their
    // member id should pass ctx.memberId so receipts can be compared to
    // card.author_member without guessing from an opaque pubkey string.
    if (ctx.memberId && !unsigned.signer_member_id) unsigned.signer_member_id = ctx.memberId;
    return { ...unsigned, domain: 'receipt/v2', sig: this._signDomain(DOMAINS.receipt, unsigned) };
  }

  /**
   * signEvent(type, structuredFields, ctx)
   * ctx: { guildId, memberId, seq, prevHash, seenHeads, ts, gesture, agentSurface, dlpBannedWords, humanGestures }
   * Human event types require a one-time mainView gesture nonce bound to the
   * JCS payload hash; `agentSurface: true` refuses them outright.
   */
  signEvent(type, structuredFields, ctx = {}) {
    if (typeof type !== 'string' || !EVENT_TYPE_SET.has(type)) {
      throw makeErr('E_EVENT_TYPE', `event type not allowed: ${String(type)}`);
    }
    if (HUMAN_EVENT_TYPES.has(type)) {
      if (ctx.agentSurface) throw makeErr('E_HUMAN_EVENT_FORBIDDEN', 'agent tool surface cannot sign human events');
      if (!ctx.gesture || !ctx.humanGestures) throw makeErr('E_HUMAN_GESTURE', 'human event requires a mainView gesture nonce');
    } else if (ctx.gesture) {
      // Gesture fields must not leak into normal tool-signed events.
      throw makeErr('E_HUMAN_GESTURE', 'gesture only applies to human event types');
    }
    ensurePlainObject(structuredFields, 'structuredFields');
    assertStructured(structuredFields, '$.payload');
    if (ctx.dlpBannedWords || ctx.dlp !== false) {
      // DLP runs before signing/encryption on canonical payload text.
      assertClean(canonicalize(structuredFields), { bannedWords: ctx.dlpBannedWords || [] });
    }
    const guildId = ctx.guildId;
    const memberId = ctx.memberId;
    if (typeof guildId !== 'string' || !guildId) throw makeErr('E_EVENT_INVALID', 'guildId required');
    if (typeof memberId !== 'string' || !memberId) throw makeErr('E_EVENT_INVALID', 'memberId required');
    const seq = ctx.seq;
    if (!Number.isInteger(seq) || seq < 1) throw makeErr('E_EVENT_INVALID', 'seq must be a positive integer');
    const prevHash = ctx.prevHash;
    if (typeof prevHash !== 'string' || !/^[a-f0-9]{64}$/.test(prevHash)) throw makeErr('E_EVENT_INVALID', 'prevHash must be a 32-byte hex digest');
    const ts = ctx.ts === undefined ? Date.now() : ctx.ts;
    if (typeof ts !== 'number' || !Number.isFinite(ts)) throw makeErr('E_EVENT_INVALID', 'ts must be numeric');
    const seenHeads = ctx.seenHeads || {};
    if (typeof seenHeads !== 'object' || Array.isArray(seenHeads)) throw makeErr('E_EVENT_INVALID', 'seenHeads must be an object');
    for (const [m, h] of Object.entries(seenHeads)) {
      if (!Number.isInteger(h) || h < 0) throw makeErr('E_EVENT_INVALID', `seenHeads[${m}] must be a non-negative integer`);
    }

    if (HUMAN_EVENT_TYPES.has(type)) {
      const payloadHash = jcsHash(structuredFields);
      ctx.humanGestures.consume(ctx.gesture, payloadHash);
    }

    const unsigned = {
      v: PROTOCOL_VERSION,
      guild_id: guildId,
      member_id: memberId,
      seq,
      ts,
      type,
      payload: structuredFields,
      prev_hash: prevHash,
      seen_heads: seenHeads,
    };
    const contentHash = jcsHash(unsigned);
    const eventId = sha256Hex(`${guildId}|${memberId}|${seq}|${contentHash}`);
    const domain = domainForType(type);
    const sig = this._signDomain(domain, unsigned);
    return {
      ...unsigned,
      content_hash: contentHash,
      event_id: eventId,
      key_fingerprint: this.fingerprint,
      pubkey: this.pubkey,
      sig,
    };
  }

  /** Agent-facing wrapper: human event types are hard-blocked. */
  signEventAsAgent(type, structuredFields, ctx = {}) {
    return this.signEvent(type, structuredFields, { ...ctx, agentSurface: true, gesture: undefined, humanGestures: undefined });
  }
}

function verifyHelloChallenge({ nonce, pubkey, sig }) {
  try {
    if (typeof nonce !== 'string' || typeof pubkey !== 'string' || typeof sig !== 'string') return false;
    const key = crypto.createPublicKey({ key: Buffer.from(pubkey, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') return false;
    const bytes = signingInputBytes(DOMAINS.hello, { v: PROTOCOL_VERSION, nonce, pubkey });
    return crypto.verify(null, bytes, key, Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

function deriveContentHash(event) {
  const unsigned = {
    v: event.v,
    guild_id: event.guild_id,
    member_id: event.member_id,
    seq: event.seq,
    ts: event.ts,
    type: event.type,
    payload: event.payload,
    prev_hash: event.prev_hash,
    seen_heads: event.seen_heads,
  };
  return jcsHash(unsigned);
}

function verifySignedEvent(event, publicKeyBase64) {
  try {
    if (!event || typeof event !== 'object') return { ok: false, code: 'E_EVENT_INVALID', reason: 'not an object' };
    if (event.v !== PROTOCOL_VERSION) return { ok: false, code: 'E_EVENT_INVALID', reason: 'protocol version mismatch' };
    if (!EVENT_TYPE_SET.has(event.type)) return { ok: false, code: 'E_EVENT_TYPE', reason: 'event type not allowed' };
    if (!Number.isInteger(event.seq) || event.seq < 1) return { ok: false, code: 'E_EVENT_INVALID', reason: 'bad seq' };
    if (typeof event.prev_hash !== 'string' || !/^[a-f0-9]{64}$/.test(event.prev_hash)) return { ok: false, code: 'E_EVENT_INVALID', reason: 'bad prev_hash' };
    assertStructured(event.payload, '$.payload');
    const expectedContent = deriveContentHash(event);
    if (expectedContent !== event.content_hash) return { ok: false, code: 'E_CONTENT_HASH', reason: 'content_hash mismatch' };
    const expectedId = sha256Hex(`${event.guild_id}|${event.member_id}|${event.seq}|${expectedContent}`);
    if (expectedId !== event.event_id) return { ok: false, code: 'E_EVENT_ID', reason: 'event_id mismatch' };
    const keyB64 = publicKeyBase64 || event.pubkey;
    if (!keyB64) return { ok: false, code: 'E_KEY_MISSING', reason: 'no public key' };
    const key = crypto.createPublicKey({ key: Buffer.from(keyB64, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') return { ok: false, code: 'E_KEY_INVALID', reason: 'not an ed25519 key' };
    const unsigned = {
      v: event.v, guild_id: event.guild_id, member_id: event.member_id, seq: event.seq, ts: event.ts,
      type: event.type, payload: event.payload, prev_hash: event.prev_hash, seen_heads: event.seen_heads,
    };
    const ok = crypto.verify(null, signingInputBytes(domainForType(event.type), unsigned), key, Buffer.from(event.sig, 'base64'));
    if (!ok) return { ok: false, code: 'E_SIGNATURE', reason: 'signature verification failed' };
    return { ok: true };
  } catch (e) {
    return { ok: false, code: e.code || 'E_EVENT_INVALID', reason: e.message };
  }
}

function verifyBundleSignature(bundle) {
  try {
    if (!bundle || typeof bundle.signer !== 'string' || typeof bundle.sig !== 'string') return false;
    const { sig, domain, ...unsigned } = bundle;
    const key = crypto.createPublicKey({ key: Buffer.from(unsigned.signer, 'base64'), format: 'der', type: 'spki' });
    return crypto.verify(null, signingInputBytes(DOMAINS.bundle, unsigned), key, Buffer.from(sig, 'base64'));
  } catch { return false; }
}

function verifyReceiptSignature(receipt) {
  try {
    const { sig, domain, ...unsigned } = receipt;
    const key = crypto.createPublicKey({ key: Buffer.from(unsigned.signer, 'base64'), format: 'der', type: 'spki' });
    return crypto.verify(null, signingInputBytes(DOMAINS.receipt, unsigned), key, Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

module.exports = {
  Identity,
  HumanGestureRegistry,
  DOMAINS,
  EVENT_TYPES,
  HUMAN_EVENT_TYPES,
  makeErr,
  verifySignedEvent,
  verifyHelloChallenge,
  verifyReceiptSignature,
  verifyBundleSignature,
  deriveContentHash,
  signingInputBytes,
};
