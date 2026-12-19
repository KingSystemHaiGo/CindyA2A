'use strict';
// Invite link parser. Pure local parsing: never opens the relay webpage, and
// the join token lives in the URL fragment (not sent by HTTP).
const { validateRelayOrigin } = require('./origin-validator');

function makeErr(code, message) {
  const e = new Error(`${code}: ${message}`);
  e.code = code;
  return e;
}

/**
 * Accepts `https://relay/j/<guild_fp>#<join_token>` (and http/ws/wss forms).
 * Returns {origin, guildId, joinToken, spkiFingerprint?}.
 */
function normalizeFragmentEntities(rawFrag) {
  // Chat/group message renderers may HTML-escape ampersands once (&amp;) or twice (&amp;amp;).
  // Restore escaped separators before splitting key=value pairs.
  return String(rawFrag || '')
    .replace(/&(?:amp;)+/gi, '&')
    .replace(/&#0*38;|&#x0*26;/gi, '&');
}

function parseFragment(rawFrag) {
  rawFrag = normalizeFragmentEntities(rawFrag);
  const fragParts = rawFrag.split('&');
  const joinToken = fragParts[0] || '';
  if (!joinToken) throw makeErr('E_INVITE_INVALID', 'invite fragment must carry a one-time join token');
  let inviteGuildName = null;
  let inviteFingerprint = null;
  let inviteId = null;
  let inviteNonce = null;
  let hostFingerprint = null;
  let hostPubkey = null;
  let expiresAt = null;
  let topic = null;
  let maxUses = 1;
  for (const part of fragParts.slice(1)) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx);
    let v = '';
    try { v = decodeURIComponent(part.slice(idx + 1)); } catch { v = ''; }
    if (k === 'g') inviteGuildName = v.slice(0, 80) || null;
    else if (k === 'fp') inviteFingerprint = v.slice(0, 160) || null;
    else if (k === 'iv') inviteId = v.slice(0, 120) || null;
    else if (k === 'in') inviteNonce = v.slice(0, 200) || null;
    else if (k === 'hf') hostFingerprint = /^[a-f0-9]{8,64}$/i.test(v) ? v.toLowerCase() : null;
    else if (k === 'hk') {
      try {
        const decoded = Buffer.from(v, 'base64url').toString('utf8');
        if (/^[A-Za-z0-9+/=]{20,}$/.test(decoded)) hostPubkey = decoded;
      } catch { hostPubkey = null; }
    }
    else if (k === 'ex') { const n = Number(v); if (Number.isFinite(n) && n > 0) expiresAt = n; }
    else if (k === 'pt') topic = /^[A-Za-z0-9_-]{43}$/.test(v) ? v : null;
    else if (k === 'mu') { const n = Number(v); if (Number.isInteger(n) && n >= 1 && n <= 5) maxUses = n; }
  }
  return { joinToken, inviteGuildName, inviteFingerprint, inviteId, inviteNonce, hostFingerprint, hostPubkey, expiresAt, topic, maxUses };
}

function parseP2PInvite(link, opts = {}) {
  let u;
  try { u = new URL(link.trim()); } catch { throw makeErr('E_INVITE_INVALID', 'P2P invite link is not a valid URL'); }
  if (u.protocol !== 'cindy-a2a:') throw makeErr('E_INVITE_INVALID', 'P2P invite must use cindy-a2a://');
  if (u.hostname !== 'p2p') throw makeErr('E_INVITE_INVALID', 'P2P invite host must be p2p');
  if (u.username || u.password) throw makeErr('E_INVITE_INVALID', 'credentials in invite are forbidden');
  if (u.search) throw makeErr('E_INVITE_INVALID', 'invite must not contain a query string');
  const pathMatch = u.pathname.match(/^\/([^/]+)\/?$/);
  if (!pathMatch) throw makeErr('E_INVITE_INVALID', 'P2P invite path must be /<guild_id>');
  const frag = parseFragment(u.hash.startsWith('#') ? u.hash.slice(1) : '');
  if (!frag.topic) throw makeErr('E_INVITE_INVALID', 'P2P invite fragment must carry a 32-byte topic');
  if (!frag.hostFingerprint || !frag.hostPubkey) throw makeErr('E_INVITE_INVALID', 'P2P invite must pin host fingerprint and host pubkey');
  if (!/^[0-9a-f]{16,64}$/i.test(frag.hostFingerprint)) throw makeErr('E_INVITE_INVALID', 'P2P invite host fingerprint must be 16-64 hex chars');
  const guildId = decodeURIComponent(pathMatch[1]);
  if (!guildId) throw makeErr('E_INVITE_INVALID', 'P2P invite is missing guild id');
  const topicBytes = Buffer.from(frag.topic, 'base64url');
  if (topicBytes.length !== 32) throw makeErr('E_INVITE_INVALID', 'P2P invite topic must be 32 bytes');
  return {
    mode: 'p2p',
    p2p: true,
    origin: `p2p://${guildId}`,
    guildFingerprint: frag.inviteFingerprint || guildId,
    guildId: opts.guildId || guildId,
    guildName: frag.inviteGuildName,
    inviteId: frag.inviteId,
    inviteNonce: frag.inviteNonce,
    hostFingerprint: frag.hostFingerprint,
    hostPubkey: frag.hostPubkey,
    expiresAt: frag.expiresAt,
    joinToken: frag.joinToken,
    spkiFingerprint: null,
    warning: null,
    encrypted: true,
    plaintext_lan: false,
    topic: frag.topic,
    maxUses: frag.maxUses || 1,
  };
}

function parseInvite(link, opts = {}) {
  if (typeof link !== 'string' || !link.trim()) throw makeErr('E_INVITE_INVALID', 'invite link must be a string');
  if (link.trim().toLowerCase().startsWith('cindy-a2a://')) return parseP2PInvite(link, opts);
  let u;
  try { u = new URL(link.trim()); } catch { throw makeErr('E_INVITE_INVALID', 'invite link is not a valid URL'); }
  let scheme;
  if (u.protocol === 'https:') scheme = 'wss:';
  else if (u.protocol === 'http:') scheme = 'ws:';
  else if (u.protocol === 'wss:' || u.protocol === 'ws:') scheme = u.protocol;
  else throw makeErr('E_INVITE_INVALID', 'invite must use http(s) or ws(s)');
  if (u.username || u.password) throw makeErr('E_INVITE_INVALID', 'credentials in invite are forbidden');
  if (u.search) throw makeErr('E_INVITE_INVALID', 'invite must not contain a query string');
  const pathMatch = u.pathname.match(/^\/j\/([^/]+)\/?$/);
  if (!pathMatch) throw makeErr('E_INVITE_INVALID', 'invite path must be /j/<guild_fp>');
  const rawFrag = u.hash.startsWith('#') ? u.hash.slice(1) : '';
  const frag = parseFragment(rawFrag);
  const { joinToken, inviteGuildName, inviteFingerprint, inviteId, inviteNonce, hostFingerprint, hostPubkey, expiresAt, maxUses } = frag;
  const origin = `${scheme}//${u.host}`;
  const check = validateRelayOrigin(origin, { spkiFingerprint: opts.spkiFingerprint || null });
  if (!check.ok) throw makeErr(check.code, check.reason);
  const pathGuild = decodeURIComponent(pathMatch[1]);
  return {
    mode: 'relay',
    p2p: false,
    origin: check.origin,
    guildFingerprint: inviteFingerprint || pathGuild,
    guildId: opts.guildId || pathGuild,
    guildName: inviteGuildName,
    inviteId,
    inviteNonce,
    hostFingerprint,
    hostPubkey,
    expiresAt,
    joinToken,
    maxUses: maxUses || 1,
    spkiFingerprint: check.spki ? check.spki.canonical : null,
    warning: check.warning || null,
  };
}

module.exports = { parseInvite, parseP2PInvite };
