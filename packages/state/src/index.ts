/**
 * @governor/state — the single source of truth for a loop run.
 *
 * `state.toml` is the ONLY memory. It is written atomically (write-temp + fsync + rename);
 * the model may READ it but may NEVER write it. All status writes funnel through
 * `transition()` / `StateStore.applyTransition()` — an exhaustive table that makes illegal
 * transitions a compile-time / runtime impossibility, not a convention.
 */
import { z } from 'zod';
import { HaltReasonSchema, type HaltReason } from '@governor/contract';

// ---------------------------------------------------------------------------
// Status — the finite state machine.
// ---------------------------------------------------------------------------
export const StatusSchema = z.enum([
  'Init',
  'Running',
  'VerifyL1', // sub-phase of Running
  'VerifyL2', // sub-phase of Running
  'Suspicious',
  'Halted', // guard-killed; no automatic resume
  'Done', // idempotent terminal
  'Failed', // fail-fast terminal
  'AwaitingHuman',
]);
export type Status = z.infer<typeof StatusSchema>;

// ---------------------------------------------------------------------------
// Events — the only legal inputs to the FSM.
// Note: there is NO `MakerClaimsDone` event. The maker's self-report can never move state.
// ---------------------------------------------------------------------------
export const EventSchema = z.enum([
  'StartRun', // Init -> Running
  'EnterVerifyL1', // Running -> VerifyL1
  'EnterVerifyL2', // VerifyL1 -> VerifyL2
  'IterDone', // VerifyL2 -> Running (loop again)
  'CanStop', // VerifyL2 -> Done
  'Suspicious', // VerifyL2 -> Suspicious (L1 fail ∧ L2 pass)
  'RequestHuman', // * -> AwaitingHuman
  // Reserved for a future resume-mode / watchdog — currently UNDRIVEN. runAck exposes only
  // approve/reject and there is no wall-clock watchdog, so AwaitingHuman is human-bound. Both stay
  // in the table because they are legal, invariant-safe transitions (neither lets the maker stop).
  'HumanAckResume', // AwaitingHuman -> Running (reserved: future resume mode; undriven today)
  'HumanAckApprove', // AwaitingHuman -> Done
  'HumanAckReject', // AwaitingHuman -> Halted
  'HumanTimeout', // AwaitingHuman -> Halted (reserved: future watchdog; no auto-timeout today)
  'GuardTripped', // * -> Halted
  'FailFast', // * -> Failed (governor panic / schema corrupt / contract_ref mismatch)
]);
export type Event = z.infer<typeof EventSchema>;

// ---------------------------------------------------------------------------
// Legal transition table. Anything not listed is illegal.
// Forbidden transitions (enforced by absence here + assertFsmInvariants):
//   halted -> running   (must pass through AwaitingHuman / human ack)
//   done -> *           (idempotent terminal; new run needs new run_id)
//   failed -> running   (tool/contract corruption is not auto-recoverable)
// ---------------------------------------------------------------------------
const LEGAL: Partial<Record<Status, Partial<Record<Event, Status>>>> = {
  Init: { StartRun: 'Running', FailFast: 'Failed' },
  Running: {
    EnterVerifyL1: 'VerifyL1',
    RequestHuman: 'AwaitingHuman',
    GuardTripped: 'Halted',
    FailFast: 'Failed',
  },
  VerifyL1: {
    EnterVerifyL2: 'VerifyL2',
    GuardTripped: 'Halted',
    FailFast: 'Failed',
  },
  VerifyL2: {
    IterDone: 'Running',
    CanStop: 'Done',
    Suspicious: 'Suspicious',
    RequestHuman: 'AwaitingHuman',
    GuardTripped: 'Halted',
    FailFast: 'Failed',
  },
  Suspicious: {
    RequestHuman: 'AwaitingHuman',
    GuardTripped: 'Halted',
  },
  AwaitingHuman: {
    HumanAckResume: 'Running',
    HumanAckApprove: 'Done',
    HumanAckReject: 'Halted',
    HumanTimeout: 'Halted',
  },
  Halted: {}, // no automatic exit
  Done: {}, // terminal
  Failed: {}, // terminal
};

export type TransitionResult =
  | { ok: true; next: Status }
  | { ok: false; reason: 'illegal_transition'; from: Status; event: Event };

/** Pure function. Deterministic. No IO. The model never calls this. */
export function transition(from: Status, event: Event): TransitionResult {
  const row = LEGAL[from];
  const next = row?.[event];
  if (next === undefined) {
    return { ok: false, reason: 'illegal_transition', from, event };
  }
  return { ok: true, next };
}

/**
 * Self-check: encodes the FSM invariants as runnable assertions. Call from tests / `govern audit`.
 * Throws on violation — a correct build must never throw here.
 */
export function assertFsmInvariants(): void {
  // 1. Terminals have no exits.
  for (const terminal of ['Done', 'Failed'] as Status[]) {
    const exits = LEGAL[terminal] ?? {};
    if (Object.keys(exits).length > 0) {
      throw new Error(`FSM invariant violated: terminal ${terminal} must have no exits`);
    }
  }
  // 2. Halted cannot auto-resume (no StartRun / HumanAckResume directly from Halted).
  const haltedExits = LEGAL['Halted'] ?? {};
  if ('StartRun' in haltedExits || 'HumanAckResume' in haltedExits) {
    throw new Error('FSM invariant violated: halted -> running must pass through human review');
  }
  // 3. No MakerClaimsDone event exists anywhere (maker self-report can never stop the loop).
  for (const s of Object.keys(LEGAL) as Status[]) {
    if ('MakerClaimsDone' in (LEGAL[s] ?? {})) {
      throw new Error('FSM invariant violated: maker self-report must not be a stopping event');
    }
  }
}

// ---------------------------------------------------------------------------
// state.toml schema.
// ---------------------------------------------------------------------------
export const StateSchema = z.object({
  version: z.literal(1),
  run_id: z.string().min(1),
  /** Pinned commit sha of the loop-contract at startup. Mismatch at runtime => halt. */
  contract_ref: z.string().min(1),
  status: StatusSchema,
  halt_reason: HaltReasonSchema.nullable(),
  worktree: z.string().min(1),
  iteration: z.object({
    current: z.number().int().min(0),
    cap: z.number().int().positive(),
  }),
  budget: z.object({
    spent_usd: z.number().min(0),
    cap_usd: z.number().positive(),
    spent_tokens: z.number().int().min(0),
    last_billing_sync_at: z.string().nullable(),
  }),
  work_state: z.object({
    progress_hash: z.string().nullable(),
    no_progress_streak: z.number().int().min(0),
    completed: z.array(z.string()).default([]),
    todo: z.array(z.string()).default([]),
    repeated_errors: z.array(z.string()).default([]),
  }),
  world_state: z.object({
    invariants: z.array(z.string()).default([]),
    decisions: z.array(z.string()).default([]),
    glossary: z.record(z.string(), z.string()).default({}),
  }),
  verifier_history: z.array(z.unknown()).default([]),
  audit_trail: z.array(z.unknown()).default([]),
});
export type State = z.infer<typeof StateSchema>;

// ---------------------------------------------------------------------------
// StateStore — the only writer. The model is never handed a StateStore.
// M0: interface pinned; atomic-write implementation deferred past the gate.
// ---------------------------------------------------------------------------
export interface StateStore {
  read(): State;
  /** Validate the transition against the FSM and persist atomically. */
  applyTransition(event: Event): TransitionResult;
  /** The pinned contract_ref must equal the startup commit sha, else the run halts. */
  verifyContractRef(commitSha: string): boolean;
}

export type { HaltReason };

// ---------------------------------------------------------------------------
// Runtime implementations (atomic-write store + progress hash).
// ---------------------------------------------------------------------------
export { FsStateStore, progressHash } from './store.js';
