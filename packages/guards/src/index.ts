/**
 * @governor/guards — the three deterministic circuit breakers. The governor's namesake.
 *
 * Pure functions. No IO. No model. They read state + contract and return a verdict.
 * First trip wins, in fixed order (iteration → no-progress → budget) for determinism.
 */
import type { State } from '@governor/state';
import type { HaltReason, LoopContract } from '@governor/contract';

export type GuardVerdict =
  | { tripped: false }
  | { tripped: true; reason: HaltReason; detail: string };

export type GuardId = 'iteration' | 'no_progress' | 'budget' | 'global_daily_ceiling';

export interface Guard {
  readonly id: GuardId;
  check(state: State, contract: LoopContract): GuardVerdict;
}

export function checkIteration(state: State, _contract: LoopContract): GuardVerdict {
  if (state.iteration.current >= state.iteration.cap) {
    return {
      tripped: true,
      reason: 'iteration_cap',
      detail: `current ${state.iteration.current} >= cap ${state.iteration.cap}`,
    };
  }
  return { tripped: false };
}

export function checkNoProgress(state: State, contract: LoopContract): GuardVerdict {
  const window = contract.budget.no_progress_window;
  if (state.work_state.no_progress_streak >= window) {
    return {
      tripped: true,
      reason: 'no_progress',
      detail: `streak ${state.work_state.no_progress_streak} >= window ${window}`,
    };
  }
  return { tripped: false };
}

export function checkBudget(state: State, _contract: LoopContract): GuardVerdict {
  if (state.budget.spent_usd >= state.budget.cap_usd) {
    return {
      tripped: true,
      reason: 'budget_exceeded',
      detail: `spent $${state.budget.spent_usd.toFixed(2)} >= cap $${state.budget.cap_usd.toFixed(2)}`,
    };
  }
  return { tripped: false };
}

export function checkGlobalDailyCeiling(state: State, contract: LoopContract): GuardVerdict {
  const ceiling = contract.budget.global_daily_ceiling_usd;
  // ADVISORY / STRUCTURAL (C1): within a single run this guard is unreachable in practice — audit
  // (L11) rejects global_daily_ceiling_usd < budget.usd, so ceiling >= cap_usd, and checkBudget
  // (which runs first in ALL_GUARDS) halts at spent >= cap_usd before spent can reach the ceiling.
  // It is kept as the cross-run defense's seam: true account-level enforcement (summing spend across
  // concurrent runs against one daily ceiling) needs a shared, date-stamped store that a single
  // run-scoped STATE.toml cannot provide. Until that exists this is a per-run cap, not a daily one.
  if (ceiling !== undefined && state.budget.spent_usd >= ceiling) {
    return {
      tripped: true,
      reason: 'global_daily_ceiling',
      detail: `spent $${state.budget.spent_usd.toFixed(2)} >= daily ceiling $${ceiling.toFixed(2)}`,
    };
  }
  return { tripped: false };
}

export const ALL_GUARDS: Guard[] = [
  { id: 'iteration', check: checkIteration },
  { id: 'no_progress', check: checkNoProgress },
  { id: 'budget', check: checkBudget },
  { id: 'global_daily_ceiling', check: checkGlobalDailyCeiling },
];

/** Run all guards; the first trip wins in deterministic order. */
export function runGuards(state: State, contract: LoopContract): GuardVerdict {
  for (const g of ALL_GUARDS) {
    const v = g.check(state, contract);
    if (v.tripped) return v;
  }
  return { tripped: false };
}
