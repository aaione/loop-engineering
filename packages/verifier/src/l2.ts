/**
 * L2JudgeVerifier — the heterogeneous LLM judge verifier.
 *
 * Trust gradient: L1 (exit code) > L2 (this judge) > maker. The judge is an independent
 * optimist that sees only the diff + acceptance criteria — it never sees the maker's
 * self-report (Invariant 2). Its verdict is the second signal `decide()` merges with L1.
 *
 * This class deliberately does NOT implement the (sync) `Verifier` interface. That interface is
 * frozen, sync, and shared with the deterministic L1. A live judge calls an async checker
 * (HTTP), so `evaluate` here is `async` returning `Promise<VerifierVerdict>`. `decide()` only
 * cares about the `VerifierVerdict` value, which this class still produces — keeping the frozen
 * `Verifier` interface and `L1CmdVerifier` untouched.
 *
 * Checker output is UNTRUSTED (Invariant 3): Governor parses it into a `VerifierVerdict` and
 * computes `reasoning_hash` itself; the hash is never taken from the checker verbatim.
 *
 * Evidence policy: like L1, `evaluate()` returns a bare `VerifierVerdict` — it does NOT mint
 * `VerifierEvidence`. Only `decide()` mints evidence.
 */
import { createHash } from 'node:crypto';

import type { CheckerRunner } from './checker.js';
import type { VerifierContext, VerifierVerdict } from './index.js';

/** Configuration for an L2 judge verifier. */
export interface L2JudgeConfig {
  /** Stable identifier for this judge (used in provenance). */
  id: string;
  /** Model specifier passed to the checker (e.g. 'claude-opus-4-1'). */
  model: string;
  /**
   * The independent context the judge evaluates against — the acceptance criteria from the
   * contract, NOT the maker's self-report. This is the L2 equivalent of the L1 frozen command.
   */
  acceptanceCriteria: string;
  /** The heterogeneous transport that actually calls the model. UNTRUSTED output. */
  runner: CheckerRunner;
}

/**
 * L2 judge verifier. Parses the (untrusted) checker verdict into a `VerifierVerdict` and
 * records a governor-computed `reasoning_hash` for tamper-evidence.
 */
export class L2JudgeVerifier {
  readonly level = 'L2_llm_judge' as const;
  readonly id: string;
  /** Most recent governor-computed reasoning hash; read by the deterministic shell for stop_proof. */
  lastReasoningHash: string | undefined;

  constructor(private readonly cfg: L2JudgeConfig) {
    this.id = cfg.id;
  }

  async evaluate(ctx: VerifierContext): Promise<VerifierVerdict> {
    const v = await this.cfg.runner.judge({
      model: this.cfg.model,
      diff: ctx.diff,
      acceptanceCriteria: this.cfg.acceptanceCriteria,
    });

    // inconclusive — narrow on the unique 'inconclusive' discriminant first. TS narrows
    // single-valued discriminants reliably; the shared 'pass' | 'fail' discriminant does not
    // fully narrow, so checking it last leaves a cleanly-typed remainder.
    if (v.verdict === 'inconclusive') {
      return { kind: 'inconclusive', reason: v.reason, message: v.message };
    }

    // Remaining: { verdict: 'pass' | 'fail'; reasoning: string }. Both carry `reasoning`.
    if (v.verdict === 'pass') {
      // Governor computes the hash — never trusts a checker-supplied one.
      this.lastReasoningHash = hash(v.reasoning);
      return { kind: 'pass' };
    }

    // verdict === 'fail'
    this.lastReasoningHash = hash(v.reasoning);
    return { kind: 'fail', reason: v.reasoning, category: 'judge' };
  }
}

/**
 * Governor-computed SHA-256 of the judge reasoning, truncated for tamper-evidence without
 * storing raw text. Never accepts a checker-supplied hash (Invariant 3).
 */
function hash(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
}
