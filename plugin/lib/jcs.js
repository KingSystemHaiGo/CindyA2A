'use strict';
// Deterministic JSON canonicalization (RFC 8785 style, restricted to the
// JSON subset used by A2A events). Keeping this local avoids a runtime dep;
// unsupported values (NaN, bigint, Buffer, functions) are rejected loudly so
// signatures can never cover ambiguous bytes.
const crypto = require('node:crypto');

function assertSupported(v, path) {
  const t = typeof v;
  if (v === null) return;
  if (t === 'string' || t === 'boolean') return;
  if (t === 'number') {
    if (!Number.isFinite(v)) throw new TypeError(`jcs: non-finite number at ${path}`);
    return;
  }
  if (t !== 'object') throw new TypeError(`jcs: unsupported type ${t} at ${path}`);
  if (Array.isArray(v)) {
    v.forEach((x, i) => assertSupported(x, `${path}[${i}]`));
    return;
  }
  if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) {
    throw new TypeError(`jcs: binary values are not canonicalizable at ${path}`);
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(`jcs: non-plain object at ${path}`);
  }
  for (const k of Object.keys(v)) {
    if (typeof v[k] === 'undefined') throw new TypeError(`jcs: undefined value at ${path}.${k}`);
    assertSupported(v[k], `${path}.${k}`);
  }
}

function canonicalize(value) {
  assertSupported(value, '$');
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function jcsHash(value) {
  return sha256Hex(Buffer.from(canonicalize(value), 'utf8'));
}

function deepEqual(a, b) {
  return canonicalize(a) === canonicalize(b);
}

module.exports = { canonicalize, jcsHash, sha256Hex, deepEqual };
