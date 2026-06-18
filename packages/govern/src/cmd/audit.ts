/**
 * `govern audit` — static governance audit of a loop-contract.
 *
 * Two-phase gate:
 *   1. parseContractFile — schema validation (throws on malformed YAML / schema mismatch)
 *   2. auditContract     — semantic rules zod cannot express (returns issues)
 *
 * Exit code contract (usable as a CI gate):
 *   - parse failure or any severity === 'error' issue -> exit 2
 *   - only severity === 'warning' issues              -> exit 0 (stderr note)
 *   - no issues                                       -> exit 0
 *
 * The CI gate is the error path: a contract with an unpinned L1 (bad test_frozen_at)
 * or a high-blast-radius goal without a human gate MUST block. Warnings are advisory.
 */
import { parseContractFile, auditContract, type StaticIssue } from '@governor/contract';

export interface AuditOptions {
  /** Positional: path to loop-contract.yaml. */
}

export interface AuditResult {
  issues: StaticIssue[];
  hadErrors: boolean;
  hadWarnings: boolean;
}

/**
 * Parse + statically audit a contract file. Throws on parse failure so the CLI
 * action can map it to a non-zero exit. Returns the semantic issues otherwise.
 */
export function runAudit(contractPath: string): AuditResult {
  // Phase 1: parse + schema validate. Throws on failure — the CLI maps that to exit 2.
  const contract = parseContractFile(contractPath);

  // Phase 2: semantic audit. Never throws; collects every issue so the operator
  // sees the full repair list in one pass.
  const { issues } = auditContract(contract);

  const hadErrors = issues.some((i) => i.severity === 'error');
  const hadWarnings = issues.some((i) => i.severity === 'warning');

  return { issues, hadErrors, hadWarnings };
}
