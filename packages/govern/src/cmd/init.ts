/**
 * `govern init` — scaffold a governed loop in a target directory.
 *
 * Trust boundary: this is a deterministic bootstrap. The generated contract is a
 * TEMPLATE full of placeholder values that the operator MUST fill in before a real
 * run (the 40-char sha, the maker model, the forbidden_paths, etc.). `init` is
 * idempotent-by-refusal: it REFUSES to overwrite an existing contract/state, so a
 * re-run can never silently clobber a loop that is mid-flight.
 *
 * Side effects (all under the target dir):
 *   - loop-contract.yaml  (template)
 *   - STATE.toml          (initial status: Init, iteration.current: 0)
 *   - .govern/            (workspace dir for state/proofs/logs)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as yaml from 'js-yaml';
import { stringify as stringifyToml, type JsonMap } from '@iarna/toml';

export interface InitOptions {
  /** Target directory for the scaffold. Defaults to the current working dir. */
  path?: string;
}

// ---------------------------------------------------------------------------
// Template contract. It MUST validate against LoopContractSchema so the freshly
// scaffolded repo passes `govern audit` on the warning-only path. Required fields
// get real-ish placeholder shapes; comments call out the human edits needed.
//
// test_frozen_at requires a 40-char lowercase hex git sha per the schema + audit
// rule. We use a placeholder sha and the operator re-pins via `govern audit`'s
// ERROR before any real run (CI gate catches it). We surface this loudly below.
// ---------------------------------------------------------------------------
const PLACEHOLDER_SHA = '0000000000000000000000000000000000000000';

const TEMPLATE_CONTRACT = {
  goal: {
    // TODO(operator): replace with the loop's actual goal prose. HINT ONLY — never a stop signal.
    natural_language:
      '<TODO: describe the goal in natural language. This is a hint for the maker ONLY.>',
  },
  constraints: {
    blast_radius: 'low' as const,
    // TODO(operator): list paths the maker is forbidden to touch (tests, CI, conventions).
    // Empty here would only WARN; fill it to harden against reward-hacking.
    forbidden_paths: ['tests/', '.github/workflows/', 'CONVENTIONS.md'],
  },
  maker: {
    model: 'claude-sonnet-4-7',
    provider: 'anthropic',
  },
  checker: {
    model: 'gpt-5.5',
    provider: 'openai',
    read_only: true as const,
    independent_context: true as const,
    // Must be a different model FAMILY than the maker — the "second optimist" defense.
    different_family: true as const,
  },
  verifiers: {
    L1: {
      // TODO(operator): the frozen command whose exit code is the ONLY un-gameable stop signal.
      cmd: 'echo "TODO: replace with real test command, e.g. pnpm test" && exit 1',
      // Placeholder 40-char sha. `govern audit` will ERROR until you `govern re-pin`
      // against the real commit where this passing test suite is frozen.
      test_frozen_at: PLACEHOLDER_SHA,
    },
    L2: {
      model: 'gpt-5.5',
      // TODO(operator): the acceptance criteria the heterogeneous judge enforces.
      acceptance_criteria: '<TODO: replace with the L2 acceptance criteria>',
    },
  },
  stop_conditions: {
    done_when: 'L1.all_pass AND L2.all_pass',
    halt_on: [
      'iteration_cap',
      'no_progress',
      'budget_exceeded',
      'l1_l2_disagree',
      'env_broken',
      'contract_ref_mismatch',
    ],
  },
  budget: {
    usd: 5,
    iteration_cap: 10,
    no_progress_window: 3,
  },
  human_gate: false,
  capabilities: {
    required: {
      headlessMode: 'full',
      worktree: 'full',
    },
  },
};

// ---------------------------------------------------------------------------
// Initial STATE.toml. Mirrors StateSchema's required shape with a fresh run_id,
// status Init, iteration.current 0. The contract_ref is set to the SAME
// placeholder sha as the template's test_frozen_at; a real run pins it to the
// current git HEAD at startup (see `govern run`).
// ---------------------------------------------------------------------------

/** Fresh run id. Prefers node:crypto.randomUUID; falls back to a timestamp+rand slug. */
function newRunId(): string {
  try {
    return randomUUID();
  } catch {
    return `run-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }
}

function buildInitialStateToml(): string {
  const runId = newRunId();
  // Seed a StateSchema-shaped object. @iarna/toml drops null-valued keys on
  // stringify (TOML has no null); the deterministic shell's read path (see
  // `govern run`) tolerates those absences when reconstructing state.
  const initial = {
    version: 1,
    run_id: runId,
    // Pinned at startup to the current git HEAD sha (see govern run). Placeholder until then.
    contract_ref: PLACEHOLDER_SHA,
    status: 'Init',
    halt_reason: null,
    worktree: '',
    iteration: { current: 0, cap: 10 },
    budget: {
      spent_usd: 0,
      cap_usd: 5,
      spent_tokens: 0,
      last_billing_sync_at: null,
    },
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
  const header =
    '# STATE.toml — the single source of truth for this loop run.\n' +
    '# Written atomically by the deterministic shell; the model may READ but never WRITE.\n' +
    '# run_id is fresh per `govern init`; contract_ref is re-pinned to git HEAD on `govern run`.\n\n';
  return header + stringifyToml(initial as unknown as JsonMap);
}

export interface InitResult {
  dir: string;
  contractPath: string;
  statePath: string;
  governDir: string;
}

/**
 * Scaffold loop-contract.yaml + STATE.toml + .govern/ in `opts.path`.
 *
 * Refuses (throws) if the contract or state file already exist — re-running
 * `govern init` must never silently overwrite a loop that is mid-flight.
 */
export function runInit(opts: InitOptions): InitResult {
  const dir = path.resolve(opts.path ?? process.cwd());
  const contractPath = path.join(dir, 'loop-contract.yaml');
  const statePath = path.join(dir, 'STATE.toml');
  const governDir = path.join(dir, '.govern');

  // Refuse to overwrite — idempotent-by-refusal, not idempotent-by-clobber.
  if (fs.existsSync(contractPath)) {
    throw new Error(
      `refusing to overwrite existing contract: ${contractPath} (govern init is not destructive)`,
    );
  }
  if (fs.existsSync(statePath)) {
    throw new Error(
      `refusing to overwrite existing state: ${statePath} (a loop may be in flight)`,
    );
  }

  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(governDir, { recursive: true });

  // js-yaml.dump of the validated-shape template. noRefs keeps object identity
  // from leaking anchors; lineWidth 100 keeps the file readable.
  const contractYaml = yaml.dump(TEMPLATE_CONTRACT, {
    noRefs: true,
    lineWidth: 100,
    quotingType: '"',
  });

  // Prepend a header explaining the placeholders the operator must edit.
  const header =
    '# loop-contract.yaml — generated by `govern init`. Edit the TODOs before running.\n' +
    '# This is the design-time, pin-to-commit agreement. The maker reads goal intent from it;\n' +
    '# STOP decisions never rely on it (only on verifiers). Pin via `govern audit` / `govern run`.\n\n';

  fs.writeFileSync(contractPath, header + contractYaml, 'utf8');
  fs.writeFileSync(statePath, buildInitialStateToml(), 'utf8');

  return { dir, contractPath, statePath, governDir };
}
