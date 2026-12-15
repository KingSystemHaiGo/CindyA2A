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
  const joinToken = u.hash.startsWith('#') ? u.hash.slice(1) : '';
  if (!joinToken) throw makeErr('E_INVITE_INVALID', 'invite fragment must carry a one-time join token');
  const origin = `${scheme}//${u.host}`;
  const check = validateRelayOrigin(origin, { spkiFingerprint: opts.spkiFingerprint || null });
  if (!check.ok) throw makeErr(check.code, check.reason);
  return {
    origin: check.origin,
    guildFingerprint: decodeURIComponent(pathMatch[1]),
    guildId: opts.guildId || decodeURIComponent(pathMatch[1]),
    joinToken,
    spkiFingerprint: check.spki ? check.spki.canonical : null,
    warning: check.warning || null,
  };
}

module.exports = { parseInvite };
