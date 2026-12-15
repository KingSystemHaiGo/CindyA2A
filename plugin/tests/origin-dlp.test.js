'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateRelayOrigin, validateResolvedAddress, parseInvite, scan, scanFragments, normalize,
} = require('./helpers');

test('origin validator: public plaintext ws://, link-local, multicast and cloud metadata IPs are all rejected', () => {
  const rejected = [
    ['ws://8.8.8.8:8787', 'E_PLAINTEXT_PUBLIC'],
    ['ws://relay.example.com', 'E_PLAINTEXT_PUBLIC'],
    ['ws://169.254.169.254/latest/meta-data', 'E_ORIGIN_PATH'],
    ['ws://169.254.169.254', 'E_ADDRESS_FORBIDDEN'],
    ['ws://169.254.0.23', 'E_ADDRESS_FORBIDDEN'],
    ['ws://100.100.100.200', 'E_ADDRESS_FORBIDDEN'],
    ['ws://[fd00:ec2::254]', 'E_ADDRESS_FORBIDDEN'],
    ['ws://[::ffff:169.254.169.254]', 'E_ADDRESS_FORBIDDEN'],
    ['ws://[::ffff:100.100.100.200]', 'E_ADDRESS_FORBIDDEN'],
    ['ws://[fe80::1]', 'E_ADDRESS_FORBIDDEN'],
    ['ws://224.0.0.1', 'E_ADDRESS_FORBIDDEN'],
    ['ws://0.0.0.0:8787', 'E_ADDRESS_FORBIDDEN'],
    ['wss://relay.example.com', 'E_SPKI_REQUIRED'],
    ['ws://user:pass@127.0.0.1:8787', 'E_ORIGIN_CREDENTIALS'],
    ['https://relay.example.com', 'E_ORIGIN_PROTOCOL'],
  ];
  for (const [origin, code] of rejected) {
    const r = validateRelayOrigin(origin, { spkiFingerprint: origin.startsWith('wss') ? undefined : null });
    assert.equal(r.ok, false, `${origin} should be rejected`);
    assert.equal(r.code, code, `${origin}: got ${r.code} (${r.reason})`);
  }
});

test('origin validator: plaintext ws:// allowed only for literal private/loopback IPs', () => {
  for (const origin of ['ws://127.0.0.1:8787', 'ws://10.1.2.3:8787', 'ws://172.16.5.6:8787', 'ws://192.168.1.9:8787', 'ws://[::1]:8787', 'ws://[::ffff:127.0.0.1]:8787']) {
    const r = validateRelayOrigin(origin);
    assert.equal(r.ok, true, `${origin} should be allowed`);
    assert.equal(r.transport, 'ws');
    assert.equal(r.warning, 'PLAINTEXT_LAN_ONLY');
  }
});

test('origin validator: wss requires a valid SPKI pin and rejects forbidden addresses even when pinned', () => {
  const fp = 'A'.repeat(43) + '='; // valid 32-byte base64 pin shape
  const missing = validateRelayOrigin('wss://relay.example.com');
  assert.equal(missing.code, 'E_SPKI_REQUIRED');
  const bad = validateRelayOrigin('wss://relay.example.com', { spkiFingerprint: 'not-a-pin' });
  assert.equal(bad.code, 'E_SPKI_INVALID');
  const ok = validateRelayOrigin('wss://relay.example.com', { spkiFingerprint: fp });
  assert.equal(ok.ok, true);
  assert.equal(ok.transport, 'wss');
  const meta = validateRelayOrigin('wss://169.254.169.254', { spkiFingerprint: fp });
  assert.equal(meta.ok, false);
  assert.equal(meta.code, 'E_ADDRESS_FORBIDDEN');
  // Resolved DNS answers are re-checked right before connect (rebinding guard).
  assert.equal(validateResolvedAddress('169.254.169.254').ok, false);
  assert.equal(validateResolvedAddress('::ffff:169.254.169.254').ok, false);
  assert.equal(validateResolvedAddress('93.184.216.34').ok, true);
});

test('invite link parsing is local-only; token stays in fragment', () => {
  const inv = parseInvite('http://192.168.1.20:8787/j/guild_fp_1#tok_secret');
  assert.equal(inv.origin, 'ws://192.168.1.20:8787');
  assert.equal(inv.guildFingerprint, 'guild_fp_1');
  assert.equal(inv.joinToken, 'tok_secret');
  assert.equal(inv.warning, 'PLAINTEXT_LAN_ONLY');
  const fp = 'B'.repeat(43) + '=';
  const tlsInv = parseInvite('https://relay.example.com/j/g1#tok2', { spkiFingerprint: fp });
  assert.equal(tlsInv.origin, 'wss://relay.example.com:443');
  assert.equal(tlsInv.joinToken, 'tok2');
  assert.throws(() => parseInvite('http://8.8.8.8/j/g1#tok'), /E_PLAINTEXT_PUBLIC/);
  assert.throws(() => parseInvite('http://127.0.0.1:8787/j/g1'), /join token/);
  assert.throws(() => parseInvite('http://127.0.0.1:8787/other/g1#tok'), /E_INVITE_INVALID/);
});

test('Egress DLP: detects direct/obfuscated/encoded banned terms and secrets, allows public high-entropy digests', () => {
  const banned = ['forbiddenword', 'coefficient-x'];
  // Direct
  assert.equal(scan('this has forbiddenword inside', { bannedWords: banned }).ok, false);
  // Zero-width + full-width + separator obfuscation via NFKC/normalize/compact
  const obf = 'for\u200Bbidden\u200Dword';
  assert.equal(scan(obf, { bannedWords: banned }).ok, false);
  assert.equal(scan('ｆｏｒｂｉｄｄｅｎｗｏｒｄ', { bannedWords: banned }).ok, false);
  assert.equal(scan('f o r b i d d e n - w o r d', { bannedWords: banned }).ok, false);
  // Base64 encoding
  const b64 = Buffer.from('this mentions forbiddenword').toString('base64');
  assert.equal(scan(b64, { bannedWords: banned }).ok, false);
  // Percent encoding
  assert.equal(scan('for%62iddenword', { bannedWords: banned }).ok, false);
  // Hex escape
  assert.equal(scan('\\x66\\x6f\\x72\\x62\\x69\\x64\\x64\\x65\\x6e\\x77\\x6f\\x72\\x64', { bannedWords: banned }).ok, false);
  // Secret patterns
  assert.equal(scan('AKIAABCDEFGHIJKLMNOP').ok, false);
  assert.equal(scan('password = "hunter2hunter2"').ok, false);
  assert.equal(scan('-----BEGIN PRIVATE KEY-----').ok, false);
  // Clean text
  const clean = scan('The boss has 30% crit resist, capped at 2 stacks.', { bannedWords: banned });
  assert.equal(clean.ok, true, JSON.stringify(clean.violations));
  // High-entropy public digest exemption (sha256 hex) must not trip secret rules.
  const digest = 'a'.repeat(64);
  const dres = scan(`sha ${digest}`, { bannedWords: banned });
  assert.equal(dres.ok, true, JSON.stringify(dres.violations));
  assert.ok(dres.exemptions.length >= 1);
  // But an explicit secret next to a digest is still caught.
  assert.equal(scan(`${digest} AKIAABCDEFGHIJKLMNOP`, { bannedWords: banned }).ok, false);
  // Fragment re-check catches a banned word split across chunks.
  const frag = scanFragments(['xxx forbid', 'denword yyy'], { bannedWords: banned });
  assert.equal(frag.ok, false);
  assert.equal(frag.violations.some((v) => v.rule.startsWith('banned_word')), true);
  // Normalization is idempotent
  assert.equal(normalize('  a\u200Bb  '), 'ab');
});
