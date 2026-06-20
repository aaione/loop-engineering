/**
 * Price-table billing ESTIMATE layer.
 *
 * These are PUBLIC LIST prices (USD per 1_000_000 tokens) — NOT invoiced true-bill. They are a
 * cheap, deterministic estimate produced by token arithmetic against a static table. They will
 * drift the moment a vendor changes pricing, and they conflate tiers/discounts; treat them as a
 * rough signal only. The true-bill is `Usage.cost_usd` (runtime-reported); these two fields MUST
 * stay separate and clearly labeled (see Governor invariant #4 — never conflate estimate with
 * true-bill, never fabricate).
 *
 * Keys are model PREFIXES, matched longest-prefix-first via startsWith. cache_read is priced
 * ~0.10x input (cache-hit reads are cheap); cache_creation is ~1.25x input (writing a cache
 * entry costs a premium over a plain input token).
 */

export interface ModelPricing {
  /** USD per 1_000_000 input tokens. */
  input_per_1m: number;
  /** USD per 1_000_000 output tokens. */
  output_per_1m: number;
  /** USD per 1_000_000 cache-read tokens (~0.10x input when omitted). */
  cache_read_per_1m?: number;
  /** USD per 1_000_000 cache-creation tokens (~1.25x input when omitted). */
  cache_creation_per_1m?: number;
}

/**
 * Public list prices (USD / 1M tokens), approximate as of mid-2025. WILL DRIFT — re-check before
 * any billing-adjacent decision. These are estimates, not the invoiced true-bill.
 */
export const PRICE_TABLE: Record<string, ModelPricing> = {
  'claude-opus-4': { input_per_1m: 15, output_per_1m: 75, cache_read_per_1m: 1.5, cache_creation_per_1m: 18.75 },
  'claude-sonnet-4': { input_per_1m: 3, output_per_1m: 15, cache_read_per_1m: 0.3, cache_creation_per_1m: 3.75 },
  'claude-haiku-4': { input_per_1m: 1, output_per_1m: 5, cache_read_per_1m: 0.1, cache_creation_per_1m: 1.25 },
  'gpt-5': { input_per_1m: 1.25, output_per_1m: 10, cache_read_per_1m: 0.125 },
  'gpt-4.1': { input_per_1m: 2, output_per_1m: 8, cache_read_per_1m: 0.5 },
  'gpt-4o': { input_per_1m: 2.5, output_per_1m: 10, cache_read_per_1m: 1.25 },
  'o3': { input_per_1m: 2, output_per_1m: 8, cache_read_per_1m: 0.5 },
  'codex': { input_per_1m: 1.25, output_per_1m: 10, cache_read_per_1m: 0.125 },
};

export interface UsageEstimate {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
}

/**
 * Estimate the USD cost of a token usage against the price table.
 *
 * Longest-prefix match on PRICE_TABLE (so 'claude-opus-4-1' resolves to 'claude-opus-4', and
 * 'gpt-5-mini' would resolve to 'gpt-5' before any shorter key). Returns undefined when no prefix
 * matches — Governor then leaves `estimated_cost_usd` absent rather than fabricating a number
 * (invariant #4 — never fabricate billing).
 */
export function estimateCost(t: UsageEstimate, model: string): number | undefined {
  const prefix = matchPrefix(model);
  if (prefix === undefined) return undefined;
  const p = PRICE_TABLE[prefix];
  if (p === undefined) return undefined;

  const input = (t.input_tokens / 1e6) * p.input_per_1m;
  const output = (t.output_tokens / 1e6) * p.output_per_1m;
  const cacheRead = t.cache_read_tokens !== undefined && p.cache_read_per_1m !== undefined
    ? (t.cache_read_tokens / 1e6) * p.cache_read_per_1m
    : 0;
  const cacheCreation = t.cache_creation_tokens !== undefined && p.cache_creation_per_1m !== undefined
    ? (t.cache_creation_tokens / 1e6) * p.cache_creation_per_1m
    : 0;
  return input + output + cacheRead + cacheCreation;
}

/**
 * Longest-prefix match against PRICE_TABLE keys. Returns the matched key, or undefined if none.
 * Sorted by descending length so 'claude-opus-4' wins over a hypothetical shorter overlap.
 */
function matchPrefix(model: string): string | undefined {
  const keys = Object.keys(PRICE_TABLE).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    if (model.startsWith(k)) return k;
  }
  return undefined;
}
