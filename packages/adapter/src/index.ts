/**
 * @governor/adapter — the runtime abstraction.
 *
 * Goal: portability (one loop-contract + per-runtime adapter), NOT uniformity. Each adapter
 * declares a CapabilityDescriptor; a contract declares required capabilities; if the runtime
 * does not satisfy them, Governor REFUSES to run rather than silently degrading (P5 — silent
 * degradation is the deepest trap, it makes the strongest runtime converge on the weakest).
 */
import { z } from 'zod';
import { CapabilityKeySchema, CapabilityLevelSchema, CAPABILITY_LEVEL_RANK } from '@governor/contract';

export { estimateCost, PRICE_TABLE } from './pricing.js';
export type { ModelPricing } from './pricing.js';

export const CapabilityDescriptorSchema = z.object({
  headlessMode: CapabilityLevelSchema,
  /** Hook event names the runtime can intercept (Claude has 6, Cursor/Aider have none). */
  hooks: z.array(z.string()).default([]),
  nativeScheduler: z.enum(['cron', 'goal', 'event', 'none']),
  sandbox: z.enum(['os_level', 'permission', 'none']),
  worktree: z.enum(['builtin', 'git', 'none']),
  subagent: z.enum(['native', 'simulated', 'none']),
  memoryFile: z.string(),
  billingSignal: z.enum(['token', 'request', 'subscription', 'self_managed']),
});
export type CapabilityDescriptor = z.infer<typeof CapabilityDescriptorSchema>;

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  /** True-bill cost; absent if the runtime only offers estimates. */
  cost_usd?: number;
  /** Price-table estimate (public list prices), NOT invoiced true-bill — distinct from cost_usd; absent when unknown, never fabricated. */
  estimated_cost_usd?: number;
}

export interface RunResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  usage?: Usage;
}

export interface RuntimeAdapter {
  readonly id: string;
  capabilities(): CapabilityDescriptor;
  /** Headless one-shot execution — the portable lowest common subset. */
  headless(prompt: string, worktree: string): Promise<RunResult>;
  /** Optional: spawn a heterogeneous read-only checker. Absent => simulated checker. */
  spawnChecker?(model: string, diff: string): Promise<RunResult>;
}

export type CapabilityKey = z.infer<typeof CapabilityKeySchema>;
export type CapabilityRequirement = Partial<Record<CapabilityKey, 'partial' | 'full'>>;

/**
 * Does the runtime satisfy the contract's required capabilities?
 * Refuses (returns false), never silently degrades — see P5.
 *
 * Each required key is checked independently; the FIRST unmet requirement short-circuits to
 * false (no silent degradation, no partial compliance).
 */
export function satisfies(actual: CapabilityDescriptor, required: CapabilityRequirement): boolean {
  for (const key of Object.keys(required) as CapabilityKey[]) {
    const level = required[key];
    if (level !== 'partial' && level !== 'full') {
      // Unknown required level — treat as unsatisfiable rather than guess.
      return false;
    }
    const ok = checkKey(actual, key, level);
    if (!ok) return false;
  }
  return true;
}

/**
 * Per-key comparison. headlessMode/subagent use the capability-level rank; the remaining
 * keys are heterogeneous (enums) and each carries its own satisfiability rule.
 *
 * Returns true iff `actual` meets or exceeds the `level` bar for `key`.
 */
function checkKey(actual: CapabilityDescriptor, key: CapabilityKey, level: 'partial' | 'full'): boolean {
  switch (key) {
    case 'headlessMode': {
      // actual.headlessMode is a CapabilityLevel (full|partial|none) — direct rank compare.
      return CAPABILITY_LEVEL_RANK[actual.headlessMode] >= CAPABILITY_LEVEL_RANK[level];
    }
    case 'subagent': {
      // native > simulated > none; map onto the level rank for comparison.
      const subagentRank =
        actual.subagent === 'native' ? 2 : actual.subagent === 'simulated' ? 1 : 0;
      return subagentRank >= CAPABILITY_LEVEL_RANK[level];
    }
    case 'worktree': {
      // full => builtin|git; partial => builtin|git|none. builtin|git always satisfies full.
      if (actual.worktree === 'builtin' || actual.worktree === 'git') return true;
      // remaining 'none' only satisfies a partial requirement (callers may warn; we accept).
      return level === 'partial';
    }
    case 'sandbox': {
      // full => os_level; partial => os_level|permission.
      if (level === 'full') return actual.sandbox === 'os_level';
      return actual.sandbox === 'os_level' || actual.sandbox === 'permission';
    }
    case 'nativeScheduler': {
      // full => cron|goal|event; partial => at least cron.
      if (level === 'full') {
        return actual.nativeScheduler === 'cron' || actual.nativeScheduler === 'goal' || actual.nativeScheduler === 'event';
      }
      return actual.nativeScheduler === 'cron';
    }
    case 'hooks': {
      // required => actual.hooks non-empty (simplified: presence, not event-set match).
      return Array.isArray(actual.hooks) && actual.hooks.length > 0;
    }
    case 'memoryFile': {
      // required => a memory file exists (non-empty path). Simplified: non-empty string.
      return typeof actual.memoryFile === 'string' && actual.memoryFile.length > 0;
    }
    case 'billingSignal': {
      // required => the runtime exposes a real billing signal (not self_managed).
      return actual.billingSignal !== 'self_managed';
    }
    default: {
      // Exhaustiveness guard — unknown key is unsatisfiable.
      return false;
    }
  }
}
