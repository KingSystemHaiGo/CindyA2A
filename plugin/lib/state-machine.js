'use strict';
// P2 quest governance reducer (pure function, no UI). Implements the quest
// lifecycle, hourglass round budgets (divergence/falsification/convergence),
// hard rejection of new proposals in convergence, pass not consuming budget,
// and human interventions. Signature + human-gesture enforcement happens
// before reduce() (see identity.signEvent).
const crypto = require('node:crypto');
const { canonicalize, sha256Hex } = require('./jcs');

const PHASES = Object.freeze([
  'anchor_draft', 'anchor_locked', 'blind_commit', 'blind_reveal', 'critique',
  'draft_report', 'awaiting_human', 'ready_for_adopt', 'closed', 'aborted', 'frozen',
]);

function makeErr(code, message) {
  const e = new Error(`${code}: ${message}`);
  e.code = code;
  return e;
}

function validateAnchor(anchor) {
  if (!anchor || typeof anchor !== 'object') return 'anchor object required';
  for (const k of ['goal', 'in_scope', 'out_of_scope', 'done_criteria']) {
    const v = anchor[k];
    if (typeof v !== 'string' || !v.trim()) return `anchor.${k} must be non-empty`;
  }
  return null;
}

/** Deterministic hourglass segments for a round budget R. */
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

function initialState({ guildId = 'guild_local', questId = 'q1', roundBudget = 12, now = Date.now() } = {}) {
  if (!Number.isInteger(roundBudget) || roundBudget < 3 || roundBudget > 24) {
    throw makeErr('E_INVALID_BUDGET', 'roundBudget must be an integer between 3 and 24');
  }
  return {
    guild_id: guildId,
    quest_id: questId,
    phase: 'anchor_draft',
    anchor_draft: null,
    anchor: null,
    round_budget: roundBudget,
    added_rounds: 0,
    round: 0,
    rounds_used: 0,
    stage: null,
    commits: {},
    reveals: {},
    assertions: [],
    constraints: [],
    needs_human: [],
    draft_report: null,
    frozen: false,
    aborted: false,
    created_at: now,
    head_hash: '0'.repeat(64),
    head_seq: 0,
  };
}

function withHead(state, event) {
  const nextSeq = state.head_seq + 1;
  const eventPart = event && (event.event_id || event.content_hash) ? (event.event_id || event.content_hash) : sha256Hex(canonicalize(event?.payload ?? {}));
  const head = sha256Hex(`${state.head_hash}|${event?.type || 'event'}|${eventPart}|${nextSeq}`);
  return { ...state, head_hash: head, head_seq: nextSeq };
}

function fail(inputState, code, message, extra = {}) {
  return { ok: false, code, message, state: inputState, ...extra };
}

function commitHashFor(nonce, content) {
  return sha256Hex(`${nonce}:${typeof content === 'string' ? content : canonicalize(content)}`);
}

/**
 * Pure reducer. callers MUST pass an already verified event envelope
 * {type, payload, member_id, event_id, content_hash}. Returns
 * {ok:true, state, effects} or {ok:false, code, message}.
 */
function reduce(state, event) {
  if (!state || !event || typeof event.type !== 'string') return fail(state, 'E_EVENT_INVALID', 'event required');
  if (state.phase === 'aborted' && event.type !== 'human.decision') {
    return fail(state, 'E_STATE_TRANSITION', 'quest aborted');
  }
  const p = event.payload || {};
  if (p.quest_id && p.quest_id !== state.quest_id) return fail(state, 'E_QUEST_MISMATCH', 'quest_id mismatch');
  // Optimistic concurrency: if caller supplies quest_head_hash it must match.
  if (p.quest_head_hash !== undefined && p.quest_head_hash !== state.head_hash) {
    return fail(state, 'E_STALE_HEAD', 'quest_head_hash does not match current head');
  }
  const effects = [];
  const advance = (s) => withHead(s, event);
  const maybeFinishRound = (s) => {
    if (s.phase !== 'critique') return s;
    if (s.rounds_used >= s.round_budget) {
      const draft = {
        quest_id: s.quest_id, rounds_used: s.rounds_used, round_budget: s.round_budget,
        unresolved: true, generated_at: event.ts || null,
        need_human: s.needs_human.slice(),
      };
      return { ...s, phase: 'draft_report', draft_report: draft };
    }
    return s;
  };

  switch (event.type) {
    case 'anchor.draft': {
      if (state.phase !== 'anchor_draft') return fail(state, 'E_STATE_TRANSITION', 'anchor draft only allowed before lock');
      return { ok: true, state: advance({ ...state, anchor_draft: p.anchor || p }), effects };
    }
    case 'anchor.locked': {
      if (state.phase !== 'anchor_draft') return fail(state, 'E_STATE_TRANSITION', 'anchor already locked or quest moved on');
      const anchor = p.anchor || p;
      const err = validateAnchor(anchor);
      if (err) return fail(state, 'E_ANCHOR_INVALID', err);
      const nextBudget = p.round_budget === undefined ? state.round_budget : p.round_budget;
      if (!Number.isInteger(nextBudget) || nextBudget < 3 || nextBudget > 24) {
        return fail(state, 'E_INVALID_BUDGET', 'roundBudget must be an integer between 3 and 24');
      }
      return {
        ok: true,
        state: advance({ ...state, anchor, anchor_draft: null, anchor_locked_at: event.ts || null, round_budget: nextBudget, phase: 'anchor_locked' }),
        effects,
      };
    }
    case 'quest.created': {
      if (state.phase !== 'anchor_locked') return fail(state, 'E_STATE_TRANSITION', 'quest.created requires locked anchor');
      return { ok: true, state: advance({ ...state, phase: 'blind_commit', blind_opened_at: event.ts || null }), effects };
    }
    case 'blind.commit': {
      if (state.phase !== 'blind_commit' && state.phase !== 'blind_reveal') return fail(state, 'E_STATE_TRANSITION', 'not in blind commit phase');
      const member = event.member_id || p.member_id;
      if (!member) return fail(state, 'E_EVENT_INVALID', 'member_id required');
      const commitment = p.commitment || p.commit_hash;
      if (typeof commitment !== 'string' || !/^[a-f0-9]{64}$/.test(commitment)) return fail(state, 'E_COMMIT_INVALID', 'commitment must be sha256 hex');
      const commits = { ...state.commits, [member]: { commitment, submitted_at: event.ts || null } };
      return { ok: true, state: advance({ ...state, commits }), effects };
    }
    case 'blind.reveal': {
      if (state.phase !== 'blind_commit' && state.phase !== 'blind_reveal') return fail(state, 'E_STATE_TRANSITION', 'not in blind phase');
      const member = event.member_id || p.member_id;
      const commit = state.commits[member];
      if (!commit) return fail(state, 'E_REVEAL_NO_COMMIT', 'no commitment found for member');
      if (typeof p.nonce !== 'string' || p.nonce.length < 8) return fail(state, 'E_REVEAL_INVALID', 'nonce required');
      if (p.content === undefined) return fail(state, 'E_REVEAL_INVALID', 'content required');
      const expect = commitHashFor(p.nonce, p.content);
      if (expect !== commit.commitment) return fail(state, 'E_REVEAL_MISMATCH', 'reveal does not match commitment');
      const reveals = { ...state.reveals, [member]: { content: p.content, revealed_at: event.ts || null } };
      return { ok: true, state: advance({ ...state, reveals, phase: 'blind_reveal' }), effects };
    }
    case 'blind.unlocked': {
      if (state.phase !== 'blind_commit' && state.phase !== 'blind_reveal') return fail(state, 'E_STATE_TRANSITION', 'blind phase not active');
      const seg = stageSegments(state.round_budget);
      return {
        ok: true,
        state: advance({ ...state, phase: 'critique', round: 1, rounds_used: 0, stage: phaseForRound(1, state.round_budget), segments: seg }),
        effects: [{ type: 'critique_started', round_budget: state.round_budget }],
      };
    }
    case 'critique.proposal': {
      if (state.phase !== 'critique') return fail(state, 'E_STATE_TRANSITION', 'not in critique phase');
      const round = state.rounds_used + 1;
      const stage = phaseForRound(round, state.round_budget);
      if (stage === 'convergence') {
        return fail(state, 'E_PHASE_CLOSED', 'new proposals are closed in convergence; use synthesis / need_human / pass');
      }
      let s = { ...state, rounds_used: round, round };
      s = { ...s, stage: phaseForRound(Math.min(s.round, s.round_budget), s.round_budget) };
      effects.push({ type: 'proposal_recorded', round });
      s = maybeFinishRound(s);
      return { ok: true, state: advance(s), effects };
    }
    case 'synthesis': {
      if (state.phase !== 'critique' && state.phase !== 'draft_report' && state.phase !== 'awaiting_human') {
        return fail(state, 'E_STATE_TRANSITION', 'synthesis not allowed in this phase');
      }
      if (state.phase === 'draft_report' || state.phase === 'awaiting_human') {
        // Human-facing draft report can be synthesized without consuming rounds.
        return { ok: true, state: advance({ ...state, draft_report: { ...(state.draft_report || {}), summary: p.summary || p.text || null } }), effects };
      }
      const round = state.rounds_used + 1;
      let s = { ...state, rounds_used: round, round, stage: phaseForRound(Math.min(round, state.round_budget), state.round_budget) };
      s = maybeFinishRound(s);
      return { ok: true, state: advance(s), effects };
    }
    case 'pass': {
      // pass never consumes round budget and never triggers a follow-up wake.
      if (state.phase !== 'critique') return fail(state, 'E_STATE_TRANSITION', 'pass only in critique');
      return { ok: true, state: advance(state), effects: [], consumed: false };
    }
    case 'ask.peer': {
      if (state.phase !== 'critique') return fail(state, 'E_STATE_TRANSITION', 'ask.peer only in critique');
      return { ok: true, state: advance(state), effects: [{ type: 'ask_peer', to: p.to_member_id || null }], consumed: false };
    }
    case 'need.human': {
      if (state.phase !== 'critique') return fail(state, 'E_STATE_TRANSITION', 'need.human only in critique');
      const need = { id: p.need_id || `${state.quest_id}:need:${state.needs_human.length + 1}`, target: p.target || null, question: p.question || null, requested_by: event.member_id || null, created_at: event.ts || null };
      const needs = [...state.needs_human, need];
      return { ok: true, state: advance({ ...state, needs_human: needs, phase: 'awaiting_human', frozen: true }), effects: [{ type: 'human_needed', need }] };
    }
    case 'human.decision': {
      // Reaching here implies signature+gesture verified. Allows resolving a
      // frozen/awaiting quest, optional one-time extra rounds <=12.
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
      if (state.phase === 'awaiting_human' || state.phase === 'frozen' || state.phase === 'draft_report') {
        const wasDraft = state.phase === 'draft_report';
        next.phase = wasDraft && next.rounds_used >= next.round_budget ? 'ready_for_adopt' : 'critique';
        if (next.phase === 'critique') {
          next.round = Math.min(next.rounds_used + 1, next.round_budget);
          next.stage = phaseForRound(Math.max(1, next.round), next.round_budget);
        }
        next.needs_human = state.needs_human.map((n) => (p.target && n.id === p.target) || !p.target ? { ...n, resolved: resolution, resolved_at: event.ts || null } : n);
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
      return { ok: true, state: advance({ ...state, phase: 'aborted', aborted: true, frozen: false }), effects: [{ type: 'quest_aborted' }] };
    }
    case 'draft.report': {
      if (state.phase !== 'draft_report' && state.phase !== 'critique') return fail(state, 'E_STATE_TRANSITION', 'no draft report phase');
      const unresolved = p.unresolved === true || (state.needs_human || []).some((n) => !n.resolved);
      const nextPhase = unresolved ? 'awaiting_human' : 'ready_for_adopt';
      return {
        ok: true,
        state: advance({ ...state, phase: nextPhase, draft_report: { ...(state.draft_report || {}), summary: p.summary || p.text || null, unresolved, ready_at: event.ts || null } }),
        effects: unresolved ? [{ type: 'human_needed', unresolved: true }] : [{ type: 'ready_for_adopt' }],
      };
    }
    default:
      return fail(state, 'E_STATE_TRANSITION', `event type ${event.type} is not a quest transition`);
  }
}

module.exports = { PHASES, reduce, initialState, phaseForRound, stageSegments, validateAnchor, commitHashFor, makeErr };
