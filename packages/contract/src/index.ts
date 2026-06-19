/**
 * @governor/contract — the `loop-contract.yaml` schema and static validation.
 *
 * The contract is the design-time, immutable (pin-to-commit) agreement that drives a loop.
 * It is the ONLY thing the maker reads for goal intent. **Stop decisions never rely on the
 * natural-language goal** — they rely on verifiers. Pinning the contract to a commit prevents
 * a maker from quietly rewriting its own rules mid-run (contract_ref invariant).
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Capability vocabulary — shared with @governor/adapter (adapter depends on
// contract, never the reverse, so the vocabulary lives here).
// ---------------------------------------------------------------------------
export const CapabilityKeySchema = z.enum([
  'headlessMode',
  'hooks',
  'nativeScheduler',
  'sandbox',
  'worktree',
  'subagent',
  'memoryFile',
  'billingSignal',
]);
export type CapabilityKey = z.infer<typeof CapabilityKeySchema>;

export const CapabilityLevelSchema = z.enum(['full', 'partial', 'none']);
export type CapabilityLevel = z.infer<typeof CapabilityLevelSchema>;

/** none < partial < full — used to compare required vs actual capabilities. */
export const CAPABILITY_LEVEL_RANK: Record<CapabilityLevel, number> = {
  none: 0,
  partial: 1,
  full: 2,
};

// ---------------------------------------------------------------------------
// Blast radius — drives human_gate requirements.
// ---------------------------------------------------------------------------
export const BlastRadiusSchema = z.enum(['low', 'medium', 'high']);
export type BlastRadius = z.infer<typeof BlastRadiusSchema>;

// ---------------------------------------------------------------------------
// Halt reasons — shared with the state machine in @governor/state.
// ---------------------------------------------------------------------------
export const HaltReasonSchema = z.enum([
  'iteration_cap',
  'no_progress',
  'budget_exceeded',
  'global_daily_ceiling',
  'l1_l2_disagree',
  'oscillation',
  'env_broken',
  'contract_ref_mismatch',
  'forbidden_path',
]);
export type HaltReason = z.infer<typeof HaltReasonSchema>;

// ---------------------------------------------------------------------------
// Maker / Checker — the checker must be heterogeneous and read-only.
// ---------------------------------------------------------------------------
export const MakerSchema = z.object({
  model: z.string().min(1),
  provider: z.string().optional(),
});
export type Maker = z.infer<typeof MakerSchema>;

export const CheckerSchema = MakerSchema.extend({
  /** The checker may never write. */
  read_only: z.literal(true),
  /** The checker must not inherit the maker's accumulated context (anti context-bleed). */
  independent_context: z.literal(true),
  /** The checker MUST be a different model family than the maker — "second optimist" defense. */
  different_family: z.literal(true),
});
export type Checker = z.infer<typeof CheckerSchema>;

// ---------------------------------------------------------------------------
// Verifiers — L1 deterministic, L2 heterogeneous LLM judge.
// ---------------------------------------------------------------------------
export const L1VerifierSchema = z.object({
  /** Shell command whose exit code is the only un-gameable stop signal. e.g. "pytest && ruff check ." */
  cmd: z.string().min(1),
  /** git-sha the passing test suite is pinned to; mutating tests requires `govern re-pin`. */
  test_frozen_at: z.string().min(1),
});
export type L1Verifier = z.infer<typeof L1VerifierSchema>;

export const L2VerifierSchema = z.object({
  model: z.string().min(1),
  acceptance_criteria: z.string().min(1),
});
export type L2Verifier = z.infer<typeof L2VerifierSchema>;

export const VerifiersSchema = z.object({
  L1: L1VerifierSchema,
  L2: L2VerifierSchema,
});

// ---------------------------------------------------------------------------
// Budget — three circuit breakers, the governor's namesake.
// ---------------------------------------------------------------------------
export const BudgetSchema = z.object({
  /** Per-run dollar cap, summed from true billing (usage line), never estimates. */
  usd: z.number().positive(),
  iteration_cap: z.number().int().positive(),
  /** Consecutive no-progress rounds (progress_hash unchanged) before halt. */
  no_progress_window: z.number().int().positive(),
  /** Account-level daily ceiling; breaches kill all active runs. */
  global_daily_ceiling_usd: z.number().positive().optional(),
});
export type Budget = z.infer<typeof BudgetSchema>;

// ---------------------------------------------------------------------------
// Required capabilities — per-key minimum level the runtime must provide.
// ---------------------------------------------------------------------------
export const CapabilitiesRequiredSchema = z.record(
  CapabilityKeySchema,
  z.enum(['partial', 'full']),
);

// ---------------------------------------------------------------------------
// The contract itself.
// ---------------------------------------------------------------------------
export const LoopContractSchema = z.object({
  goal: z.object({
    /** Hint for the maker ONLY. Never a stop signal. */
    natural_language: z.string().min(1),
  }),
  constraints: z.object({
    blast_radius: BlastRadiusSchema,
    /** Anti-reward-hacking: paths the maker is forbidden to touch (tests, CI, conventions). */
    forbidden_paths: z.array(z.string()).default([]),
  }),
  maker: MakerSchema,
  checker: CheckerSchema,
  verifiers: VerifiersSchema,
  stop_conditions: z.object({
    /**
     * Legal stop predicates (fail-closed — anything else fails the schema):
     *  - 'L1.all_pass AND L2.all_pass' (default, conservative): both verifiers must pass.
     *  - 'L1.all_pass': L2 disabled — for dogfood / the strongest un-gameable signal only.
     */
    done_when: z.enum(['L1.all_pass AND L2.all_pass', 'L1.all_pass']),
    halt_on: z.array(HaltReasonSchema),
  }),
  budget: BudgetSchema,
  /** Set automatically to true at audit time when blast_radius === 'high'. */
  human_gate: z.boolean().default(false),
  capabilities: z.object({
    required: CapabilitiesRequiredSchema,
  }),
});
export type LoopContract = z.infer<typeof LoopContractSchema>;

// ---------------------------------------------------------------------------
// Static validation (the substance of `govern audit`).
// ---------------------------------------------------------------------------
export type StaticIssue = {
  code: string;
  message: string;
  path?: string;
  severity: 'error' | 'warning';
};

/** 40-char lowercase hex git sha matcher. */
const GIT_SHA_RE = /^[0-9a-f]{40}$/;

/** Capability keys whose absence is commonly a misconfig worth flagging. */
const RECOMMENDED_CAPABILITIES: CapabilityKey[] = ['worktree', 'headlessMode'];

/**
 * The ONLY legal stop predicate the FSM will act on. The schema already enforces
 * this via z.literal; this is the fail-closed backup for the rare path where a
 * caller hand-constructs a contract object bypassing the schema.
 */
const LEGAL_DONE_WHEN = new Set(['L1.all_pass AND L2.all_pass', 'L1.all_pass']);

/**
 * Semantically validate a contract — the rules zod cannot express:
 *  - human_gate MUST be true when blast_radius === 'high'
 *  - forbidden_paths should be non-empty (anti reward-hacking)
 *  - verifiers.L1.test_frozen_at must be a real pinned 40-char git sha
 *  - stop_conditions.done_when must be the canonical literal
 *  - recommended capabilities (worktree, headlessMode) should be present
 *
 * Accepts an unvalidated input so callers can lint a parsed-but-not-yet-
 * schema-validated object; access is defensively guarded. Returns issues
 * (never throws) so `govern audit` can collect and report them all at once.
 */
export function auditContract(contract: unknown): { issues: StaticIssue[] } {
  const issues: StaticIssue[] = [];

  const c = contract as Partial<LoopContract> | null | undefined;
  if (c == null || typeof c !== 'object') {
    issues.push({
      code: 'contract.not_object',
      message: 'contract must be an object',
      severity: 'error',
    });
    return { issues };
  }

  // (a) high blast radius REQUIRES human_gate.
  const blast = c.constraints?.blast_radius;
  const humanGate = c.human_gate;
  if (blast === 'high' && humanGate !== true) {
    issues.push({
      code: 'constraints.high_blast_radius_requires_human_gate',
      message: 'high blast radius requires human_gate',
      path: 'human_gate',
      severity: 'error',
    });
  }

  // (a2) high blast radius ALSO requires forbidden_paths to actually cover tests/CI/migrations
  //      or CONVENTIONS. human_gate alone is not enough — the maker must be blocked from
  //      rewriting the L1 gate to fake a pass (reward-hacking defense).
  if (blast === 'high') {
    const forbiddenPaths = c.constraints?.forbidden_paths ?? [];
    const covers = (needle: string) => forbiddenPaths.some((p) => p.includes(needle));
    if (
      !covers('test') &&
      !covers('.github/workflows') &&
      !covers('migrations') &&
      !covers('CONVENTIONS')
    ) {
      issues.push({
        code: 'constraints.high_blast_radius_uncovered_forbidden_paths',
        message:
          'high blast radius requires forbidden_paths to cover tests/CI/migrations/CONVENTIONS',
        path: 'constraints.forbidden_paths',
        severity: 'error',
      });
    }
  }

  // (b) forbidden_paths must be non-empty — otherwise tests/CI may be reward-hacked.
  const forbidden = c.constraints?.forbidden_paths;
  if (forbidden === undefined || forbidden.length === 0) {
    issues.push({
      code: 'constraints.empty_forbidden_paths',
      message: 'no forbidden_paths; tests/CI may be reward-hacked',
      path: 'constraints.forbidden_paths',
      severity: 'warning',
    });
  }

  // (c) verifiers.L1.test_frozen_at must be a 40-char lowercase hex git sha.
  const frozenAt = c.verifiers?.L1?.test_frozen_at;
  if (typeof frozenAt !== 'string' || !GIT_SHA_RE.test(frozenAt)) {
    issues.push({
      code: 'verifiers.L1.invalid_test_frozen_at',
      message: 'test_frozen_at must be a 40-char git sha',
      path: 'verifiers.L1.test_frozen_at',
      severity: 'error',
    });
  }

  // (d) stop_conditions.done_when must be one of the legal predicates (schema-level backup).
  const doneWhen = c.stop_conditions?.done_when;
  if (typeof doneWhen !== 'string' || !LEGAL_DONE_WHEN.has(doneWhen)) {
    issues.push({
      code: 'stop_conditions.illegal_done_when',
      message: `done_when must be one of: ${[...LEGAL_DONE_WHEN].join(' | ')}`,
      path: 'stop_conditions.done_when',
      severity: 'error',
    });
  }

  // (e) recommended capabilities present (worktree, headlessMode).
  const required = c.capabilities?.required;
  if (required && typeof required === 'object') {
    for (const key of RECOMMENDED_CAPABILITIES) {
      if (!(key in required)) {
        issues.push({
          code: 'capabilities.missing_recommended',
          message: `recommended capability "${key}" is not declared in capabilities.required`,
          path: 'capabilities.required',
          severity: 'warning',
        });
      }
    }
  }

  return { issues };
}

// Re-export the file-based loader so consumers can `import { parseContractFile }`.
export { parseContractFile } from './parse.js';
