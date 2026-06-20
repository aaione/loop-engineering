/**
 * @governor/testkit — fixtures and simulators for testing Governor without a live runtime.
 */
import type { LoopContract } from '@governor/contract';
import type { State } from '@governor/state';
import type { RunResult } from '@governor/adapter';

const ZERO_SHA = '0000000000000000000000000000000000000000';
// A realistic NON-placeholder 40-hex sha so SAMPLE_CONTRACT audits CLEAN. auditContract rejects the
// all-zero placeholder (M2) — a clean test/dogfood fixture must use a real-looking sha. ZERO_SHA is
// kept for BASE_STATE.contract_ref only (irrelevant to audit).
const REALISTIC_SHA = '0123456789abcdef0123456789abcdef01234567';

/** A minimal, schema-valid loop-contract for tests and dogfooding. */
export const SAMPLE_CONTRACT = {
  goal: { natural_language: 'Make all tests pass without touching tests/.' },
  constraints: { blast_radius: 'low' as const, forbidden_paths: ['tests/**'] },
  maker: { model: 'claude-opus' },
  checker: {
    model: 'gpt-5.5',
    read_only: true as const,
    independent_context: true as const,
    different_family: true as const,
  },
  verifiers: {
    L1: { cmd: 'pytest -q && ruff check .', test_frozen_at: REALISTIC_SHA },
    L2: {
      model: 'gemini-2.x',
      acceptance_criteria: 'diff addresses the goal and adds no unrelated changes',
    },
  },
  stop_conditions: {
    done_when: 'L1.all_pass AND L2.all_pass',
    halt_on: ['iteration_cap', 'no_progress', 'budget_exceeded', 'env_broken'],
  },
  budget: { usd: 5, iteration_cap: 50, no_progress_window: 3 },
  human_gate: false,
  capabilities: {
    required: { headlessMode: 'full', worktree: 'full', subagent: 'full' },
  },
} satisfies LoopContract;

const BASE_STATE: State = {
  version: 1,
  run_id: 'run-sample',
  contract_ref: ZERO_SHA,
  status: 'Init',
  halt_reason: null,
  worktree: '/tmp/governor-wt-sample',
  iteration: { current: 0, cap: 50 },
  budget: { spent_usd: 0, cap_usd: 5, spent_tokens: 0, last_billing_sync_at: null },
  work_state: {
    progress_hash: null,
    no_progress_streak: 0,
    completed: [],
    todo: [],
    repeated_errors: [],
  },
  world_state: { invariants: [], decisions: [], glossary: {} },
  verifier_history: [],
  audit_trail: [],
};

/** Build a sample state; shallow overrides allowed (cast — testkit only). */
export function makeSampleState(overrides: Partial<State> = {}): State {
  return { ...BASE_STATE, ...overrides } as State;
}

/** Simulate a runtime RunResult with a fixed exit code — feed to an L1 verifier under test. */
export function simulateRunResult(exitCode: number, stdout = '', stderr = ''): RunResult {
  return { exit_code: exitCode, stdout, stderr };
}
