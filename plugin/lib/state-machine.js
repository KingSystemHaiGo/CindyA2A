'use strict';
// Quest governance reducer (v3.0 streamlined flow: no blind/commit-reveal gate).
// Lifecycle: active (auto-collaboration) -> awaiting_human (hard blockers only)
// -> resolved (tail-round / wall-clock auto convergence) | aborted.
// Keeps the hourglass round budget, pass-not-consuming, claim/human constraints.
const crypto = require('node:crypto');
const { canonicalize, sha256Hex } = require('./jcs');

const PHASES = Object.freeze(['active', 'awaiting_human', 'resolved', 'aborted', 'frozen']);

function makeErr(code, message) {
  const e = new Error(`${code}: ${message}`);
  e.code = code;
  return e;
}

function phaseForRound(round, budget) {
  const div = Math.max(1, Math.floor(budget * 0.3));
  const fals = Math.max(1, Math.floor(budget * 0.5));
  if (round <= div) return 'divergence';
  if (round <= div + fals) return 'falsification';
  return 'convergence';
}

function stageSegments(budget) {
  const div = Math.max(1, Math.floor(budget * 0.3));
  const fals = Math.max(1, Math.floor(budget * 0.5));
  const conv = Math.max(1, budget - div - fals);
  return {
    divergence: [1, div],
    falsification: [div + 1, div + fals],
    convergence: [div + fals + 1, div + fals + conv],
    effectiveBudget: div + fals + conv,
  };
}

function initialState({ guildId = 'guild_local', questId = 'q1', roundBudget = 6, now = Date.now(), topic = '' } = {}) {
  if (!Number.isInteger(roundBudget) || roundBudget < 3 || roundBudget > 24) {
    throw makeErr('E_INVALID_BUDGET', 'roundBudget must be an integer between 3 and 24');
  }
  return {
    guild_id: guildId,
    quest_id: questId,
    phase: 'active',
    topic,
    round_budget: roundBudget,
    added_rounds: 0,
    round: 1,
    rounds_used: 0,
    stage: phaseForRound(1, roundBudget),
    assertions: [],
    constraints: [],
    needs_human: [],
    draft_report: null,
    decisions: [],
    frozen: false,
    aborted: false,
    created_at: now,
    resolved_at: null,
    head_hash: '0'.repeat(64),
    head_seq: 0,
  };
}

function withHead(state, event) {
  const logicalSeq = state.head_seq + 1;
  const streamSeq = Number.isInteger(event && event.seq) && event.seq > 0 ? event.seq : 0;
  // Keep head_seq aligned with the actual quest event seq on a single stream,
  // while remaining monotonic across multi-member streams.
  const nextSeq = Math.max(logicalSeq, streamSeq);
  const eventPart = event && (event.event_id || event.content_hash) ? (event.event_id || event.content_hash) : sha256Hex(canonicalize(event?.payload ?? {}));
  const head = sha256Hex(`${state.head_hash}|${event?.type || 'event'}|${eventPart}|${nextSeq}`);
  return { ...state, head_hash: head, head_seq: nextSeq };
}

function fail(inputState, code, message, extra = {}) {
  return { ok: false, code, message, state: inputState, ...extra };
}

/**
 * Pure reducer. callers MUST pass an already verified event envelope
 * {type, payload, member_id, event_id, content_hash}.
 */
function reduce(state, event) {
  if (!state || !event || typeof event.type !== 'string') return fail(state, 'E_EVENT_INVALID', 'event required');
  if (state.phase === 'aborted' && event.type !== 'human.decision') {
    return fail(state, 'E_STATE_TRANSITION', 'quest aborted');
  }
  const p = event.payload || {};
  if (p.quest_id && p.quest_id !== state.quest_id) return fail(state, 'E_QUEST_MISMATCH', 'quest_id mismatch');
  if (p.quest_head_hash !== undefined && p.quest_head_hash !== state.head_hash) {
    return fail(state, 'E_STALE_HEAD', 'quest_head_hash does not match current head');
  }
  const effects = [];
  const advance = (s) => withHead(s, event);

  const finish = (s, payload, reason) => {
    const summary = payload.summary || payload.text || payload.note || null;
    const draft = {
      quest_id: s.quest_id, rounds_used: s.rounds_used, round_budget: s.round_budget,
      unresolved: false, reason: reason || (s.rounds_used >= s.round_budget ? 'budget' : 'resolved'),
      summary, generated_at: event.ts || null, auto: payload.auto === true,
    };
    return { ...s, phase: 'resolved', frozen: false, draft_report: draft, resolved_at: event.ts || null };
  };
  const maybeFinishRound = (s, payload) => {
    if (s.phase !== 'active') return s;
    if (s.rounds_used >= s.round_budget) {
      effects.push({ type: 'auto_converged', reason: 'budget' });
      return finish(s, payload, 'budget');
    }
    return s;
  };

  switch (event.type) {
    case 'quest.created': {
      if (state.phase !== 'active') return fail(state, 'E_STATE_TRANSITION', 'quest already started or closed');
      return {
        ok: true,
        state: advance({ ...state, topic: p.topic || p.text || state.topic || '', phase: 'active' }),
        effects: [{ type: 'quest_started', topic: p.topic || p.text || '' }],
      };
    }
    case 'critique.proposal': {
      if (state.phase !== 'active') return fail(state, 'E_STATE_TRANSITION', `quest is ${state.phase}`);
      const round = state.rounds_used + 1;
      const stage = phaseForRound(round, state.round_budget);
      if (stage === 'convergence') {
        return fail(state, 'E_PHASE_CLOSED', 'new proposals are closed in the convergence tail; use synthesis, pass or need_human');
      }
      let s = { ...state, rounds_used: round, round, stage };
      effects.push({ type: 'proposal_recorded', round });
      s = maybeFinishRound(s, p);
      return { ok: true, state: advance(s), effects };
    }
    case 'synthesis': {
      if (state.phase !== 'active') return fail(state, 'E_STATE_TRANSITION', `quest is ${state.phase}`);
      const round = state.rounds_used + 1;
      let s = { ...state, rounds_used: round, round, stage: phaseForRound(Math.min(round, state.round_budget), state.round_budget) };
      s = maybeFinishRound(s, { ...p, summary: p.summary || p.text || null });
      if (s.phase === 'active' && (p.converge === true || p.no_new_evidence === true)) {
        effects.push({ type: 'auto_converged', reason: 'no_new_evidence' });
        s = finish(s, { ...p, summary: p.summary || p.text || null, auto: true }, 'no_new_evidence');
      }
      return { ok: true, state: advance(s), effects };
    }
    case 'pass': {
      if (state.phase !== 'active') return fail(state, 'E_STATE_TRANSITION', 'pass only in active collaboration');
      return { ok: true, state: advance(state), effects: [], consumed: false };
    }
    case 'ask.peer': {
      if (state.phase !== 'active' && state.phase !== 'awaiting_human') return fail(state, 'E_STATE_TRANSITION', 'ask.peer not allowed in this phase');
      return { ok: true, state: advance(state), effects: [{ type: 'ask_peer', to: p.to_member_id || null }], consumed: false };
    }
    case 'need.human': {
      if (state.phase !== 'active') return fail(state, 'E_STATE_TRANSITION', 'need.human only from active state');
      const options = Array.isArray(p.options) ? p.options.filter((x) => typeof x === 'string' && x.trim()).slice(0, 4) : [];
      const need = {
        id: p.need_id || `${state.quest_id}:need:${state.needs_human.length + 1}`,
        target: p.target || null, question: p.question || null,
        options, requested_by: event.member_id || null, created_at: event.ts || null, resolved: false,
      };
      const needs = [...state.needs_human, need];
      return { ok: true, state: advance({ ...state, needs_human: needs, phase: 'awaiting_human', frozen: true }), effects: [{ type: 'human_needed', need }] };
    }
    case 'human.decision': {
      if (state.phase !== 'awaiting_human' && state.phase !== 'active' && state.phase !== 'frozen') {
        return fail(state, 'E_STATE_TRANSITION', `human.decision not allowed from ${state.phase}`);
      }
      const resolution = p.resolution || p.decision || null;
      if (!resolution) return fail(state, 'E_DECISION_INVALID', 'resolution required');
      let next = { ...state, frozen: false };
      if (p.add_rounds !== undefined) {
        if (state.added_rounds > 0) return fail(state, 'E_ROUND_BUDGET_LOCKED', 'human may add rounds only once');
        if (!Number.isInteger(p.add_rounds) || p.add_rounds < 1 || p.add_rounds > 12) {
          return fail(state, 'E_INVALID_BUDGET', 'add_rounds must be 1..12');
        }
        next.round_budget = state.round_budget + p.add_rounds;
        next.added_rounds = state.added_rounds + 1;
      }
      if (state.phase === 'awaiting_human' || state.phase === 'frozen') {
        next.phase = p.final === true ? 'resolved' : 'active';
        if (next.phase === 'resolved') next.resolved_at = event.ts || null;
        else {
          next.round = Math.min(state.rounds_used + 1, next.round_budget);
          next.stage = phaseForRound(Math.max(1, next.round), next.round_budget);
        }
        next.needs_human = state.needs_human.map((n) => ((p.target && n.id === p.target) || !p.target ? { ...n, resolved: resolution, resolved_at: event.ts || null } : n));
      }
      next.decisions = [...(state.decisions || []), { target: p.target || null, resolution, ts: event.ts || null }];
      return { ok: true, state: advance(next), effects: [{ type: 'human_decision_applied', resolution }] };
    }
    case 'human.constraint': {
      const seq = (state.constraints.length || 0) + 1;
      const constraints = [...state.constraints, { seq, constraint: p.constraint || p.value || null, ts: event.ts || null }];
      return { ok: true, state: advance({ ...state, constraints }), effects: [{ type: 'constraint_added', seq }] };
    }
    case 'quest.abort': {
      return { ok: true, state: advance({ ...state, phase: 'aborted', aborted: true, frozen: false, resolved_at: event.ts || null }), effects: [{ type: 'quest_aborted' }] };
    }
    case 'draft.report': {
      if (state.phase === 'aborted' || state.phase === 'resolved') return fail(state, 'E_STATE_TRANSITION', 'quest already closed');
      const unresolved = p.unresolved === true || (state.needs_human || []).some((n) => !n.resolved);
      if (unresolved) {
        const needId = p.need_id || `deadline:${state.quest_id}`;
        const needs = state.needs_human.some((n) => n.id === needId) ? state.needs_human : [...state.needs_human, {
          id: needId, target: null, question: p.summary || '需要一个决定以继续', options: Array.isArray(p.options) ? p.options : [], requested_by: 'system', created_at: event.ts || null, resolved: false,
        }];
        return {
          ok: true,
          state: advance({ ...state, phase: 'awaiting_human', frozen: true, needs_human: needs, draft_report: { quest_id: state.quest_id, rounds_used: state.rounds_used, round_budget: state.round_budget, unresolved: true, summary: p.summary || null, generated_at: event.ts || null } }),
          effects: [{ type: 'human_needed', unresolved: true }],
        };
      }
      const s = finish({ ...state, needs_human: state.needs_human.map((n) => (n.resolved ? n : { ...n, resolved: '按当前最佳方案收敛', resolved_at: event.ts || null })) }, p, p.reason || 'deadline');
      return { ok: true, state: advance(s), effects: [{ type: 'resolved', reason: s.draft_report.reason }] };
    }
    default:
      return fail(state, 'E_STATE_TRANSITION', `event type ${event.type} is not a quest transition`);
  }
}

const A2A_STATES = Object.freeze([
  'unspecified', 'submitted', 'working', 'completed', 'failed', 'canceled',
  'input_required', 'rejected', 'auth_required',
]);

/** Map internal v3 phase fields to the 9 A2A v1.0 TaskState values. */
function a2aStateFor(state = {}, extras = {}) {
  if (extras.unauthorized === true) return 'auth_required';
  if (extras.failed === true) return 'failed';
  const phase = state.phase || 'active';
  if (phase === 'awaiting_human') return 'input_required';
  if (phase === 'resolved') return extras.accepted === false ? 'rejected' : 'completed';
  if (phase === 'aborted') return 'canceled';
  if (phase === 'active') return (state.rounds_used || 0) === 0 && extras.submitted === true ? 'submitted' : 'working';
  return 'unspecified';
}

module.exports = { PHASES, A2A_STATES, reduce, initialState, phaseForRound, stageSegments, a2aStateFor, makeErr };
