/**
 * @governor/verifier — the trust-gradient verification layer.
 *
 * The defining surface of Governor: turning `done` from a *claim* into a *proof*.
 *
 * Load-bearing guarantees:
 *  1. `VerifierEvidence` can ONLY be minted inside this package (by `decide()`). A `MakerClaim`
 *     is structurally incompatible with `canStop(ev)` — the maker cannot mint its own proof.
 *     (TS brands are a compile-time first line; the runtime backstop is the L1 exit code.)
 *  2. Verifiers never receive the maker's self-report (anti-pollution): `VerifierContext`
 *     carries the diff and worktree, never the maker's narration.
 *  3. A single `VerifierVerdict.pass` carries NO evidence — evidence is minted only after the
 *     Aggregator (`decide()`) merges L1 (and optionally L2). A lone L1 pass cannot stop a loop.
 *
 * `stop_proof` v1 is the standard surface — frozen here so latecomers must conform.
 */
import { z } from 'zod';
import type { HaltReason } from '@governor/contract';

// ===========================================================================
// Trust-gradient branded types.
// ===========================================================================
declare const __maker: unique symbol;
declare const __verifier: unique symbol;

/** The maker's self-report. Untrusted. Cannot satisfy any Verifier-typed parameter. */
export type MakerClaim = { readonly [__maker]: never; claim: string };

/**
 * Evidence that can only be minted inside this package. Required input to `canStop`.
 * A MakerClaim is structurally incompatible with it.
 */
export type VerifierEvidence = {
  readonly [__verifier]: never;
  l1_pass: boolean;
  l2_pass: boolean;
};

/**
 * PRIVATE minter — the load-bearing brand defense. Only `decide()` (this module) calls it.
 * Never exported cross-package, so the maker cannot mint its own stop proof.
 */
function mintEvidence(l1_pass: boolean, l2_pass: boolean): VerifierEvidence {
  return { l1_pass, l2_pass } as VerifierEvidence;
}

/**
 * Stop gate. The ONLY value a caller can pass here is `VerifierEvidence` minted by `decide()`.
 * `canStop(makerClaim)` fails to type-check — the maker cannot stop itself.
 */
export function canStop(ev: VerifierEvidence): boolean {
  return ev.l1_pass && ev.l2_pass;
}

// ===========================================================================
// Verifier interface + verdict union.
// ===========================================================================
export interface VerifierContext {
  /** The diff the maker produced. */
  diff: string;
  /** Path to the isolated worktree. */
  worktree: string;
  /** Pinned contract commit; mismatch => halt. */
  contract_ref: string;
  // NOTE: deliberately no `makerSelfReport` field — verifiers never receive it.
}

/**
 * A verifier's verdict. NOTE: `pass` carries NO evidence — evidence is minted only by
 * `decide()` after merging L1 + L2. This is why a lone L1 pass can never stop the loop.
 */
export type VerifierVerdict =
  | { kind: 'pass' }
  | { kind: 'fail'; reason: string; category: 'assertion' | 'compile' | 'lint' | 'judge' }
  /**
   * Environment is broken (compiler missing, test DB down, worktree create failed, timeout).
   * MUST NOT be retried — the root cause is the environment, not the diff. Halts, no retry.
   */
  | { kind: 'inconclusive'; reason: 'env_broken' | 'transient'; message: string };

export interface Verifier {
  readonly level: 'L1_deterministic' | 'L2_llm_judge';
  readonly id: string;
  evaluate(ctx: VerifierContext): VerifierVerdict;
}

// ===========================================================================
// Aggregator — the deterministic stop decider. Pure function. The model never calls it.
// ===========================================================================
export type StopMode = 'L1_AND_L2' | 'L1_ONLY';

export type Decision = {
  can_stop: boolean;
  /** L1 fail ∧ L2 pass — the "second optimist" warning signal (only when L2 is required). */
  suspicious: boolean;
  halt?: HaltReason;
  /** Minted only when can_stop — branded proof that the stop came from verifiers, not the maker. */
  evidence?: VerifierEvidence;
};

/**
 * Combine L1 (deterministic) and optionally L2 (heterogeneous judge) verdicts into a stop
 * decision, minting the branded evidence when (and only when) the loop may stop.
 *
 * Trust gradient: L1 > L2 > maker (maker is not an input here at all).
 *
 * - `mode='L1_AND_L2'` (default, conservative): stop requires BOTH to pass.
 * - `mode='L1_ONLY'` (dogfood / contracts that disable L2): stop requires only L1; L2 is
 *   treated as exempt (evidence.l2_pass = true), since the contract opted out of L2.
 *
 * env_broken on EITHER side halts immediately and is never retried (Noor-case defense),
 * symmetric across L1 and L2.
 */
export function decide(
  l1: VerifierVerdict,
  l2: VerifierVerdict | null,
  mode: StopMode = 'L1_AND_L2',
): Decision {
  // env_broken on either side halts immediately, never retried. Symmetric (Noor defense).
  const l1EnvBroken = l1.kind === 'inconclusive' && l1.reason === 'env_broken';
  const l2EnvBroken = l2?.kind === 'inconclusive' && l2.reason === 'env_broken';
  if (l1EnvBroken || l2EnvBroken) {
    return { can_stop: false, suspicious: false, halt: 'env_broken' };
  }
  // Any remaining inconclusive (transient) blocks stopping but does not halt.
  if (l1.kind === 'inconclusive' || l2?.kind === 'inconclusive') {
    return { can_stop: false, suspicious: false };
  }

  const l1Pass = l1.kind === 'pass';
  const l2Pass = l2?.kind === 'pass';

  // "Second optimist": L1 fails but L2 passes — only meaningful when L2 is required. NOT a halt:
  // the deterministic shell pauses for human review (AwaitingHuman) rather than auto-halting, so
  // the operator can ack (reject/approve). Halting here would make pause-and-review a dead end.
  if (mode === 'L1_AND_L2' && !l1Pass && l2Pass) {
    return { can_stop: false, suspicious: true };
  }

  const can_stop = mode === 'L1_ONLY' ? l1Pass : l1Pass && l2Pass;
  const decision: Decision = { can_stop, suspicious: false };
  if (can_stop) {
    // L1_ONLY: L2 is opted out, so evidence.l2_pass is satisfied by exemption, not by a judge.
    decision.evidence = mintEvidence(l1Pass, mode === 'L1_ONLY' ? true : l2Pass);
  }
  return decision;
}

// ===========================================================================
// stop_proof v1 — the standard, frozen surface. Latecomers must conform to this shape.
// ===========================================================================
export const StopProofSchema = z.object({
  schema_version: z.literal(1),
  can_stop: z.boolean(),
  l1: z.object({
    verifier_id: z.string(),
    exit_code: z.number().int(),
    cmd: z.string(),
    /** ISO timestamp injected by the deterministic shell, never by the model. */
    ran_at: z.string(),
  }),
  l2: z.object({
    judge_model: z.string(),
    verdict: z.enum(['pass', 'fail', 'inconclusive']),
    /** Hash of the judge's reasoning, for tamper-evidence without storing raw text. */
    reasoning_hash: z.string(),
  }),
  suspicious_count: z.number().int().min(0),
  progress_unchanged_rounds: z.number().int().min(0),
  dollar_spent: z.number().min(0),
  /**
   * Provenance of `dollar_spent` (Invariant 4 — estimate vs true-bill: clearly labeled, never
   * conflated). Worst-case basis across the run:
   *   true_bill — runtime reported a cost_usd field (most credible available signal; still NOT
   *               invoice-reconciled until GATE-B — a relay's self-reported total_cost_usd counts)
   *   estimate  — price-table estimated_cost_usd (public list prices, NOT an invoice)
   *   none      — no cost signal (the budget dollar-breaker was a no-op)
   * Optional, added after the v1 freeze, so pre-field proofs stay valid.
   */
  cost_basis: z.enum(['true_bill', 'estimate', 'none']).optional(),
  evidence_bundle_path: z.string(),
});
export type StopProof = z.infer<typeof StopProofSchema>;

// ===========================================================================
// stop_proof producer — assembles the standard proof. Deterministic shell only.
// ===========================================================================
export interface StopProofInput {
  l1: {
    verifier_id: string;
    exit_code: number;
    cmd: string;
    ran_at: string;
  };
  l2: { judge_model: string; verdict: 'pass' | 'fail' | 'inconclusive'; reasoning_hash: string } | null;
  decision: Decision;
  suspicious_count: number;
  progress_unchanged_rounds: number;
  dollar_spent: number;
  /** Cost provenance for dollar_spent. Optional — omitted proofs predate the field. */
  cost_basis?: 'true_bill' | 'estimate' | 'none';
  evidence_bundle_path: string;
}

/**
 * Assemble a stop_proof v1. Called by the deterministic shell; the model never calls it.
 * In L1_ONLY mode, `l2` may be null → emitted as a placeholder (`judge_model: 'none'`).
 */
export function buildStopProof(input: StopProofInput): StopProof {
  const proof: StopProof = {
    schema_version: 1,
    can_stop: input.decision.can_stop,
    l1: input.l1,
    l2: input.l2 ?? { judge_model: 'none', verdict: 'inconclusive', reasoning_hash: '' },
    suspicious_count: input.suspicious_count,
    progress_unchanged_rounds: input.progress_unchanged_rounds,
    dollar_spent: input.dollar_spent,
    evidence_bundle_path: input.evidence_bundle_path,
  };
  // exactOptionalPropertyTypes: assign conditionally so we never write `cost_basis: undefined`.
  if (input.cost_basis !== undefined) proof.cost_basis = input.cost_basis;
  return proof;
}

// ===========================================================================
// L1 deterministic verifier — re-exported so the CLI/FSM can construct it. The evidence
// minter stays private to this package (above), preserving the brand defense.
// ===========================================================================
export { L1CmdVerifier } from './l1.js';
export type { L1CmdVerifierConfig, L1RunRecord } from './l1.js';
export { L2JudgeVerifier } from './l2.js';
export type { L2JudgeConfig } from './l2.js';
export { StubCheckerRunner } from './checker.js';
export type { CheckerRunner, CheckerVerdict } from './checker.js';
