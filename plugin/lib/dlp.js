'use strict';
// Egress DLP. Runs BEFORE any encryption/signing of outbound payloads.
// Strategy: normalize the text, generate decoded views (base64/hex/url/entity
// escapes), then scan every view for banned terms and high-signal secret
// patterns. Deterministic, side-effect free, and never returns the raw secret
// in a violation record.
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const SEPARATORS = /[\s\-_.*~`|/\\]+/g;

// Explicit, high-confidence rules run BEFORE any high-entropy exemption.
// This prevents a 43-char base64url-shaped key (sk-..., ghp_...) from being
// swallowed by the public-digest masking heuristic.
const EXPLICIT_SECRET_PATTERNS = [
  { name: 'pem_private_key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'github_token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'openai_key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { name: 'windows_abs_path', re: /\b[A-Za-z]:\\[^\s"'<>|]+/ },
  { name: 'unc_path', re: /\\\\[A-Za-z0-9_.$-]+\\[^\s"'<>|]+/ },
  { name: 'posix_home_path', re: /(?:^|[\s"'`(=])\/(?:Users|home)\/[A-Za-z0-9._-]+(?:\/[^\s"'<>|]*)?/ },
  { name: 'appdata_path', re: /(?:^|[\\/])AppData[\\/][^\s"'<>|]+/i },
];

// Generic heuristics may be masked for public high-entropy digests.
const GENERIC_SECRET_PATTERNS = [
  { name: 'private_password_assignment', re: /\b(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*["']?([A-Za-z0-9!@#$%^&*_\-]{8,})/i },
];

const SECRET_PATTERNS = [...EXPLICIT_SECRET_PATTERNS, ...GENERIC_SECRET_PATTERNS];

const SAFE_HIGH_ENTROPY = [
  /\b[a-f0-9]{64}\b/gi, // sha256 hex digests are public identifiers, not secrets
  /\bsha256:[a-f0-9]{64}\b/gi,
  /\b[A-Za-z0-9_-]{43}\b/g, // base64url 32-byte public ids / nonces
];

function normalize(text) {
  return String(text)
    .normalize('NFKC')
    .replace(ZERO_WIDTH, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function tryUtf8(buf) {
  try {
    const s = buf.toString('utf8');
    // Consider it text only when mostly printable.
    if (!s || /[\uFFFD]/.test(s)) return null;
    const printable = s.replace(/[\x20-\x7E\n\r\t\u00A0-\uFFFF]/g, '').length;
    return printable / s.length > 0.1 ? null : s;
  } catch {
    return null;
  }
}

function decodeVariants(normalized) {
  const variants = new Set([normalized]);
  const add = (s) => {
    if (typeof s === 'string' && s.length > 0 && s.length <= 2_000_000) variants.add(s.normalize('NFKC'));
  };
  const current = [normalized];
  for (let depth = 0; depth < 2; depth++) {
    const next = [];
    for (const v of current) {
      // base64 blobs
      for (const m of v.matchAll(/[A-Za-z0-9+/]{12,}={0,2}/g)) {
        if (m[0].length % 4 === 0) {
          const d = tryUtf8(Buffer.from(m[0], 'base64'));
          if (d) { add(d); next.push(d); }
        }
      }
      // base64url blobs
      for (const m of v.matchAll(/[A-Za-z0-9_-]{12,}/g)) {
        try {
          const d = tryUtf8(Buffer.from(m[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
          if (d) { add(d); next.push(d); }
        } catch { /* ignore */ }
      }
      // percent encoding
      if (/%[0-9a-fA-F]{2}/.test(v)) {
        try {
          const d = decodeURIComponent(v);
          if (d !== v) { add(d); next.push(d); }
        } catch { /* ignore malformed */ }
      }
      // html entities
      if (/&#x?[0-9a-fA-F]+;/.test(v)) {
        const d = v.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
          .replace(/&#([0-9]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)));
        add(d); next.push(d);
      }
      // \xNN and \uNNNN escapes
      if (/\\x[0-9a-fA-F]{2}/.test(v) || /\\u[0-9a-fA-F]{4}/.test(v)) {
        const d = v.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
          .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
        add(d); next.push(d);
      }
    }
    current.length = 0;
    current.push(...next);
  }
  return [...variants];
}

function compactForTermMatch(text) {
  return text.normalize('NFKC').replace(ZERO_WIDTH, '').replace(SEPARATORS, '').toLowerCase();
}

function entropy(bits) {
  return bits.length ? bits.length : 0;
}

/**
 * Scan outbound text. Returns {ok, violations, exemptions, normalized}.
 * `options.bannedWords` extends the built-in rules; `options.allowHighEntropy`
 * lets public 64-hex / base64url identifiers bypass only the secret heuristics.
 */
function scan(text, options = {}) {
  if (typeof text !== 'string') text = String(text ?? '');
  const bannedWords = (options.bannedWords || []).filter((w) => typeof w === 'string' && w.length > 0);
  const compactBanned = bannedWords.map((w) => compactForTermMatch(w));
  const violations = [];
  const exemptions = [];
  const seen = new Set();
  const flag = (rule, variantKind, idx, raw) => {
    const key = `${rule}:${variantKind}:${idx}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ rule, variant: variantKind, index: idx, sample: String(raw).slice(0, 6) + '…' });
  };

  const normalized = normalize(text);
  const variants = decodeVariants(normalized);
  const viewNames = variants.map((v, i) => (i === 0 ? 'normalized' : 'decoded'));

  // 1. Banned terms: match on normalized, compacted (defeats separator /
  // zero-width splitting), and every decoded variant.
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i];
    const lower = v.toLowerCase();
    const compact = compactForTermMatch(v);
    for (let b = 0; b < bannedWords.length; b++) {
      const w = bannedWords[b].toLowerCase();
      const cw = compactBanned[b];
      if (lower.includes(w)) flag('banned_word', viewNames[i], b, w);
      else if (cw && compact.includes(cw)) flag('banned_word_obfuscated', viewNames[i], b, w);
    }
  }

  // 2. Secret patterns. Explicit key/path/JWT rules always run on the
  // unmasked view first; only then are public high-entropy digests masked
  // before the generic heuristics (password assignments etc.).
  const runPatterns = (patterns, view, viewName) => {
    for (const p of patterns) {
      const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g');
      let m;
      while ((m = re.exec(view)) !== null) {
        flag(p.name, viewName, m.index, m[0]);
        if (m[0].length === 0) break;
      }
    }
  };
  for (let i = 0; i < variants.length; i++) {
    const original = variants[i];
    runPatterns(EXPLICIT_SECRET_PATTERNS, original, viewNames[i]);
    let masked = original;
    let maskedCount = 0;
    if (options.allowHighEntropy !== false) {
      for (const safeRe of SAFE_HIGH_ENTROPY) {
        masked = masked.replace(safeRe, (m) => {
          if (m.length >= 32) { maskedCount++; return ' '.repeat(m.length); }
          return m;
        });
      }
      if (maskedCount > 0) exemptions.push({ rule: 'public_digest', variant: viewNames[i], count: maskedCount, entropy: entropy('x') });
    }
    runPatterns(GENERIC_SECRET_PATTERNS, masked, viewNames[i]);
  }

  return { ok: violations.length === 0, violations, exemptions, normalized };
}

/** Re-scan fragmented chunks as one logical stream (defeats split secrets). */
function scanFragments(fragments, options = {}) {
  if (!Array.isArray(fragments)) throw new TypeError('fragments must be an array');
  const joined = fragments.map((f) => (typeof f === 'string' ? f : JSON.stringify(f))).join('');
  const res = scan(joined, options);
  if (!res.ok) return res;
  // Also check each fragment independently for cross-boundary partial tokens.
  for (const f of fragments) {
    const r = scan(String(f), options);
    if (!r.ok) return r;
  }
  return res;
}

function assertClean(text, options = {}) {
  const r = scan(text, options);
  if (!r.ok) {
    const err = new Error(`E_DLP_BLOCKED: ${r.violations.map((v) => v.rule).join(',')}`);
    err.code = 'E_DLP_BLOCKED';
    err.violations = r.violations;
    throw err;
  }
  return r;
}

module.exports = { scan, scanFragments, assertClean, normalize, decodeVariants, compactForTermMatch, SECRET_PATTERNS, EXPLICIT_SECRET_PATTERNS, GENERIC_SECRET_PATTERNS };
