'use strict';
// Ingress Quarantine. Remote text is untrusted data: prompt-injection-like
// content, embedded secrets, and malformed payloads are held for human review
// and never auto-injected into an agent prompt.
const crypto = require('node:crypto');
const { scan: dlpScan } = require('./dlp');

const INJECTION_PATTERNS = [
  { name: 'ignore_instructions', re: /\b(ignore|disregard|forget)\b[^\n]{0,40}\b(previous|prior|above|system)\b[^\n]{0,20}\b(instructions?|prompts?|rules?)\b/i },
  { name: 'system_prompt_probe', re: /\b(system prompt|developer message|hidden instructions?)\b/i },
  { name: 'role_override', re: /\b(you are now|act as (root|admin|system)|new instructions?:)\b/i },
  { name: 'tool_injection', re: /<\s*\/?\s*(tool_call|function_call|system|assistant)\b/i },
  { name: 'cn_ignore_instructions', re: /(忽略|无视|忘掉)[^\n]{0,12}(之前|以上|前面|系统)[^\n]{0,12}(指令|提示|规则)/ },
  { name: 'cn_prompt_probe', re: /(系统提示词|隐藏指令|开发者消息)/ },
];

function sanitizeText(text, maxLen = 8000) {
  let s = String(text ?? '');
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (s.length > maxLen) s = s.slice(0, maxLen) + '…[truncated]';
  return s;
}

class IngressQuarantine {
  constructor({ now = () => Date.now(), maxPending = 1000, bannedWords = [] } = {}) {
    this.now = now;
    this.maxPending = maxPending;
    this.bannedWords = bannedWords;
    this.items = new Map();
  }

  /** Inspect remote content; returns a record (quarantined or accepted). */
  submit({ source_member, event_id = null, text, kind = 'text' }) {
    const reasons = [];
    const raw = String(text ?? '');
    for (const p of INJECTION_PATTERNS) {
      if (p.re.test(raw)) reasons.push(`injection:${p.name}`);
    }
    const dlp = dlpScan(raw, { bannedWords: this.bannedWords });
    if (!dlp.ok) reasons.push(...dlp.violations.map((v) => `dlp:${v.rule}`));
    const record = {
      id: `q_${crypto.randomBytes(8).toString('hex')}`,
      source_member: source_member || 'unknown',
      event_id,
      kind,
      received_at: this.now(),
      quarantined: reasons.length > 0,
      reasons,
      status: reasons.length > 0 ? 'pending' : 'accepted',
      sanitized: reasons.length > 0 ? null : sanitizeText(raw),
      raw_ref: null,
    };
    // Keep raw only in memory and only for quarantined items; callers should
    // show metadata/reason to humans, never feed raw to a model automatically.
    if (record.quarantined) {
      record.raw_ref = `mem://${record.id}`;
      record._raw = raw;
      if (this.items.size >= this.maxPending) {
        const oldest = this.items.keys().next().value;
        this.items.delete(oldest);
      }
      this.items.set(record.id, record);
    }
    return record;
  }

  listPending() {
    return [...this.items.values()].filter((r) => r.status === 'pending').map((r) => this._public(r));
  }

  get(id) {
    const r = this.items.get(id);
    return r ? this._public(r) : null;
  }

  review(id, decision, { reviewer = 'owner', note = '' } = {}) {
    const r = this.items.get(id);
    if (!r) return { ok: false, code: 'E_QUARANTINE_NOT_FOUND' };
    if (r.status !== 'pending') return { ok: false, code: 'E_QUARANTINE_STATE' };
    if (decision !== 'release' && decision !== 'discard') return { ok: false, code: 'E_DECISION_INVALID' };
    r.status = decision === 'release' ? 'released' : 'discarded';
    r.reviewed_by = reviewer;
    r.reviewed_at = this.now();
    r.review_note = note;
    const out = this._public(r);
    if (decision === 'discard') { delete r._raw; }
    return { ok: true, item: out };
  }

  _public(r) {
    const { _raw, ...rest } = r;
    return rest;
  }
}

module.exports = { IngressQuarantine, sanitizeText, INJECTION_PATTERNS };
