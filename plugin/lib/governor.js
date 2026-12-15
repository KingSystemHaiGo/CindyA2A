'use strict';
// Wake quota / cooldown / presence (idle_suspect -> AFK) / causal-depth guard.
// All time-dependent behavior accepts an injectable clock for deterministic tests.

class QuotaGovernor {
  constructor({ now = () => Date.now(), limits = {} } = {}) {
    this.now = now;
    this.limits = {
      memberPerHour: 15,
      questPerHour: 24,
      cooldownMs: 20_000,
      maxCausalDepth: 6,
      maxConsecutiveFailures: 3,
      ...limits,
    };
    this.memberWakes = new Map(); // memberId -> [timestamps]
    this.questWakes = new Map(); // questId -> [timestamps]
    this.memberQuestTurns = new Map(); // `${member}|${quest}` -> count
    this.lastActionAt = new Map(); // memberId -> ts
    this.failures = new Map(); // memberId -> consecutive failures
    this.frozen = new Set(); // questId or memberId reason keys
    this.notifiedEvents = new Map(); // event_id -> ts (7-day dedupe)
  }

  prune(list, now) {
    return (list || []).filter((t) => now - t < 3_600_000);
  }

  /**
   * Attempt a wake. `pass` never consumes budget/cooldown. Returns
   * {ok:true, consumes, reason?} or {ok:false, code, retryable, retryAfterMs?}.
   */
  attemptWake({ memberId, questId, roundBudget = 12, causalDepth = 0, isPass = false, eventId = null } = {}) {
    const now = this.now();
    if (isPass) return { ok: true, consumes: false, pass: true };
    if (eventId) {
      const seen = this.notifiedEvents.get(eventId);
      if (seen && now - seen < 7 * 24 * 3600 * 1000) {
        return { ok: false, code: 'E_DUP_EVENT', retryable: false, duplicate: true };
      }
    }
    const last = this.lastActionAt.get(memberId);
    if (last !== undefined && now - last < this.limits.cooldownMs) {
      return { ok: false, code: 'E_COOLDOWN', retryable: true, retryAfterMs: this.limits.cooldownMs - (now - last) };
    }
    if (causalDepth > this.limits.maxCausalDepth) {
      return { ok: false, code: 'E_CAUSAL_DEPTH', retryable: false };
    }
    const mList = this.prune(this.memberWakes.get(memberId), now);
    this.memberWakes.set(memberId, mList);
    if (mList.length >= this.limits.memberPerHour) {
      return { ok: false, code: 'E_MEMBER_QUOTA', retryable: true };
    }
    const qList = this.prune(this.questWakes.get(questId), now);
    this.questWakes.set(questId, qList);
    if (qList.length >= this.limits.questPerHour) {
      return { ok: false, code: 'E_QUEST_QUOTA', retryable: true };
    }
    const mqKey = `${memberId}|${questId}`;
    const turns = this.memberQuestTurns.get(mqKey) || 0;
    if (turns >= roundBudget + 2) {
      return { ok: false, code: 'E_TURN_QUOTA', retryable: false };
    }
    if (this.frozen.has(`member:${memberId}`) || this.frozen.has(`quest:${questId}`)) {
      return { ok: false, code: 'E_GOVERNOR_FROZEN', retryable: false };
    }
    mList.push(now);
    qList.push(now);
    this.memberQuestTurns.set(mqKey, turns + 1);
    this.lastActionAt.set(memberId, now);
    if (eventId) this.notifiedEvents.set(eventId, now);
    return { ok: true, consumes: true, remaining: { member: this.limits.memberPerHour - mList.length, quest: this.limits.questPerHour - qList.length } };
  }

  recordFailure(memberId) {
    const n = (this.failures.get(memberId) || 0) + 1;
    this.failures.set(memberId, n);
    if (n >= this.limits.maxConsecutiveFailures) {
      this.frozen.add(`member:${memberId}`);
      return { failures: n, frozenForHuman: true };
    }
    return { failures: n, frozenForHuman: false };
  }

  resetFailures(memberId) {
    this.failures.delete(memberId);
    this.frozen.delete(`member:${memberId}`);
  }

  freezeQuest(questId, reason = 'manual') {
    this.frozen.add(`quest:${questId}`);
    return { questId, reason };
  }

  unfreezeQuest(questId) {
    this.frozen.delete(`quest:${questId}`);
  }

  cleanupNotified() {
    const now = this.now();
    for (const [id, ts] of this.notifiedEvents) {
      if (now - ts > 7 * 24 * 3600 * 1000) this.notifiedEvents.delete(id);
    }
  }
}

class PresenceManager {
  /**
   * AFK is never inferred from "no human activity" alone: first flag
   * idle_suspect (hint + lower frequency), then promote to AFK after
   * continued silence, repeated failures, or automation being disabled.
   */
  constructor({
    now = () => Date.now(),
    idleSuspectMs = 15 * 60 * 1000,
    afkAfterIdleMs = 60 * 60 * 1000,
    consecutiveFailuresForAfk = 3,
    quorum = 2,
  } = {}) {
    this.now = now;
    this.idleSuspectMs = idleSuspectMs;
    this.afkAfterIdleMs = afkAfterIdleMs;
    this.consecutiveFailuresForAfk = consecutiveFailuresForAfk;
    this.quorum = quorum;
    this.members = new Map(); // id -> {status, lastHumanAt, suspectSince, failures, automationDisabled}
    this.questFrozen = new Map(); // questId -> reason
  }

  addMember(id, { now = this.now(), status = 'active' } = {}) {
    const rec = { status, lastHumanAt: now, suspectSince: null, failures: 0, automationDisabled: false };
    this.members.set(id, rec);
    return rec;
  }

  humanActivity(id, { now = this.now() } = {}) {
    const m = this.members.get(id);
    if (!m) return null;
    m.lastHumanAt = now;
    m.suspectSince = null;
    m.failures = 0;
    if (m.status !== 'active' && m.status !== 'remote_controlled') m.status = 'active';
    return m;
  }

  recordFailure(id, { now = this.now(), automationDisabled = false } = {}) {
    const m = this.members.get(id);
    if (!m) return null;
    m.failures++;
    if (automationDisabled) m.automationDisabled = true;
    if (m.failures >= this.consecutiveFailuresForAfk || automationDisabled) {
      m.status = 'afk';
    }
    return m;
  }

  evaluate(id, { now = this.now() } = {}) {
    const m = this.members.get(id);
    if (!m) return { status: 'unknown' };
    if (m.status === 'afk') return { status: 'afk', reason: m.automationDisabled ? 'automation_disabled' : 'failures_or_afk' };
    const idleFor = now - m.lastHumanAt;
    if (idleFor >= this.afkAfterIdleMs && m.suspectSince !== null && now - m.suspectSince >= this.afkAfterIdleMs - this.idleSuspectMs) {
      m.status = 'afk';
      return { status: 'afk', reason: 'prolonged_idle_after_suspect', idleFor };
    }
    if (idleFor >= this.idleSuspectMs) {
      if (m.status !== 'idle_suspect') {
        m.status = 'idle_suspect';
        m.suspectSince = now;
      }
      return { status: 'idle_suspect', idleFor };
    }
    m.status = 'active';
    m.suspectSince = null;
    return { status: 'active', idleFor };
  }

  evaluateAll(opts = {}) {
    for (const id of this.members.keys()) this.evaluate(id, opts);
    return this.activeCount();
  }

  activeCount() {
    let n = 0;
    for (const m of this.members.values()) if (m.status === 'active') n++;
    return n;
  }

  statuses() {
    const out = {};
    for (const [id, m] of this.members) out[id] = m.status;
    return out;
  }

  /** Quorum check: on shortage freeze and offer human one-click options. */
  checkQuorum(questId, { override = null } = {}) {
    const active = this.activeCount();
    if (override === 'start_two') return { ok: true, mode: 'start_two', active };
    if (override === 'solo_draft') return { ok: true, mode: 'solo_draft', active };
    if (active >= this.quorum) return { ok: true, mode: 'quorum', active };
    this.questFrozen.set(questId, 'quorum_shortage');
    return {
      ok: false, code: 'E_QUORUM_SHORTAGE', frozen: true, active, quorum: this.quorum,
      humanOptions: ['start_two', 'solo_draft'],
    };
  }

  unfreezeQuest(questId) {
    return this.questFrozen.delete(questId);
  }
}

module.exports = { QuotaGovernor, PresenceManager };
