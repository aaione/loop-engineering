/**
 * parse.ts — load a `loop-contract.yaml` from disk into a validated LoopContract.
 *
 * Trust boundary note: the contract is the design-time, pin-to-commit agreement.
 * Parsing is a pure data-in/data-out transform; the only side effect is reading a
 * file off disk. We never `eval`, never shell out — `js-yaml.safeLoad` is the
 * only unsafe-looking surface and it is the safe (non-default-`load`) variant by
 * construction (no `!!js/` tags, no arbitrary object instantiation).
 */
import { readFileSync } from 'node:fs';
import * as yaml from 'js-yaml';

import { LoopContractSchema } from './index.js';
import type { LoopContract } from './index.js';

// js-yaml v4: `load()` is safe by default (it no longer parses arbitrary `!!js/`
// objects). `safeLoad` was REMOVED in v4, so we call `load` directly.

/**
 * Read a YAML contract file and validate it against LoopContractSchema.
 *
 * On any failure (file missing, YAML syntax error, schema mismatch) this throws
 * an Error whose message embeds the originating path so callers can surface
 * actionable diagnostics.
 */
export function parseContractFile(path: string): LoopContract {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`parseContractFile: failed to read ${path}: ${detail}`);
  }

  let parsed: unknown;
  try {
    // load() is safe by default in js-yaml v4 (safeLoad was removed).
    parsed = yaml.load(raw, { filename: path });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`parseContractFile: invalid YAML in ${path}: ${detail}`);
  }

  const result = LoopContractSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  at ${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('\n');
    throw new Error(
      `parseContractFile: ${path} failed schema validation:\n${issues}`,
    );
  }

  return result.data;
}
