/**
 * Checker — the heterogeneous LLM judge transport.
 *
 * The Checker is UNTRUSTED. Governor never trusts a checker-supplied verdict/hash verbatim;
 * the L2 judge (`l2.ts`) parses the checker's output into a `VerifierVerdict` and computes the
 * `reasoning_hash` itself. This is the trust-gradient L2 surface: a different model family behind
 * the same interface, isolated from the L1 exit-code signal.
 *
 * Security posture:
 *   - The HTTP checker (future concrete implementation) does fetch only — no shell. (P5: refuse,
 *     never silently degrade; an unreachable/failed checker surfaces as `inconclusive`.)
 *   - `acceptanceCriteria` is the *independent context* the judge sees alongside the diff — never
 *     the maker's self-report. (Invariant 2: VerifierContext is diff/worktree/contract_ref only.)
 */
export type CheckerVerdict =
  | { verdict: 'pass' | 'fail'; reasoning: string }
  | { verdict: 'inconclusive'; reason: 'transient' | 'env_broken'; message: string };

/**
 * Transport for invoking a heterogeneous LLM judge. `family` distinguishes the model family
 * (e.g. 'anthropic', 'openai', 'stub') so callers can record provenance without coupling to it.
 */
export interface CheckerRunner {
  readonly family: string;
  judge(input: {
    model: string;
    diff: string;
    acceptanceCriteria: string;
  }): Promise<CheckerVerdict>;
}

/**
 * Deterministic, in-process checker for tests/dogfood. Returns a preset verdict every call,
 * so the L2 judge path can be exercised without a live model — and so the suite asserts that
 * the judge parses the checker output (not that the checker itself is "correct").
 */
export class StubCheckerRunner implements CheckerRunner {
  readonly family = 'stub';
  constructor(private readonly preset: CheckerVerdict) {}
  async judge(): Promise<CheckerVerdict> {
    return this.preset;
  }
}
