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
function parseInvite(link, opts = {}) {
  if (typeof link !== 'string' || !link.trim()) throw makeErr('E_INVITE_INVALID', 'invite link must be a string');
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
  }
  const origin = `${scheme}//${u.host}`;
  const check = validateRelayOrigin(origin, { spkiFingerprint: opts.spkiFingerprint || null });
  if (!check.ok) throw makeErr(check.code, check.reason);
  const pathGuild = decodeURIComponent(pathMatch[1]);
  return {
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
    spkiFingerprint: check.spki ? check.spki.canonical : null,
    warning: check.warning || null,
  };
}

module.exports = { parseInvite };
