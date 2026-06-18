/**
 * `govern run` — execute a loop under guards + verifiers. The governor's runtime.
 *
 * Deterministic shell around the model core. Every model-influenceable artifact
 * (the maker's diff, the L2 judge's reasoning) is filtered through deterministic
 * gates before it can move state:
 *
 *   LOOP:
 *     1. runGuards(state, contract)        — 3 circuit breakers; trip => Halted
 *     2. maker: ClaudeAdapter.headless()   — produces a diff (untrusted)
 *     3. L1:  L1CmdVerifier.evaluate()     — exit code (un-gameable)
 *     4. L2:  heterogeneous judge (M0: inconclusive placeholder, or null in L1_ONLY)
 *     5. decide(l1, l2, mode)              — trust-gradient aggregator + ONLY evidence minter
 *     6. canStop(decision.evidence) && ok  => Done
 *        else applyTransition(IterDone)    — iteration/progress advanced, loop
 *
 * Trust gradient is absolute: L1 exit code > L2 judge > maker (the maker is not
 * even an input to `decide`). Cost is summed from the adapter's usage line and is
 * flagged UNCALIBRATED on stderr until GATE-B (true-bill) passes.
 */
import { execFileSync, type SpawnSyncReturns } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { stringify as stringifyToml, parse as parseToml, type JsonMap } from '@iarna/toml';

import { parseContractFile, type LoopContract } from '@governor/contract';
import {
  progressHash,
  transition,
  type State,
  type Status,
  type Event,
  type TransitionResult,
} from '@governor/state';
import { runGuards } from '@governor/guards';
import {
  L1CmdVerifier,
  buildStopProof,
  canStop,
  decide,
  type Decision,
  type L1RunRecord,
  type StopMode,
  type VerifierContext,
  type VerifierVerdict,
} from '@governor/verifier';
import { satisfies, type RuntimeAdapter } from '@governor/adapter';
import { ClaudeAdapter } from '@governor/adapter-claude';

// ===========================================================================
// git helpers — argv only, never shell string interpolation.
// ===========================================================================

/** Run `git` with argv, returning stdout (trimmed). Throws on non-zero exit. */
function git(args: string[], opts: { cwd?: string } = {}): string {
  try {
    const out = execFileSync('git', args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    return out.trim();
  } catch (err) {
    const e = err as SpawnSyncReturns<string>;
    const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : '';
    throw new Error(
      `git ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''} (${(err as Error).message})`,
    );
  }
}

/** Resolve the current git HEAD sha for the repo at `repoRoot`. */
function headSha(repoRoot: string): string {
  return git(['rev-parse', 'HEAD'], { cwd: repoRoot });
}

/**
 * Create an isolated git worktree at a fresh branch off HEAD.
 * Returns the worktree path. Caller MUST remove it in `finally`.
 */
function addWorktree(repoRoot: string): { worktree: string; branch: string } {
  const branch = `govern/run-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const worktree = path.join(repoRoot, '.govern', 'worktrees', branch);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git(['worktree', 'add', '-b', branch, worktree, 'HEAD'], { cwd: repoRoot });
  return { worktree, branch };
}

/** Remove a worktree and delete its branch. Best-effort; never throws. */
function removeWorktree(repoRoot: string, worktree: string, branch: string): void {
  try {
    git(['worktree', 'remove', '--force', worktree], { cwd: repoRoot });
  } catch {
    /* swallow — cleanup must not mask the real exit reason */
  }
  try {
    git(['branch', '-D', branch], { cwd: repoRoot });
  } catch {
    /* swallow */
  }
}

// ===========================================================================
// State persistence — atomic write + tolerant read.
// ===========================================================================

/**
 * Atomic write: temp + fsync + rename (POSIX same-filesystem rename is atomic).
 * Shared by STATE.toml and stop_proof — both are artifacts where a half-written file
 * on crash would corrupt the loop's truth. A proof-of-Done must never be partial.
 */
function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function writeStateAtomic(statePath: string, st: State): void {
  writeFileAtomic(statePath, stringifyToml(st as unknown as JsonMap));
}

/** Read STATE.toml; reconstruct null semantics for keys TOML dropped. */
function readState(statePath: string, fallback: State): State {
  if (!fs.existsSync(statePath)) return fallback;
  const raw = fs.readFileSync(statePath, 'utf8');
  return normalizeState(parseToml(raw), fallback);
}

function normalizeState(raw: unknown, fallback: State): State {
  const o = (raw ?? {}) as Record<string, unknown>;
  const obj = o as Partial<State> & {
    budget?: Partial<State['budget']>;
    work_state?: Partial<State['work_state']>;
    iteration?: Partial<State['iteration']>;
    world_state?: Partial<State['world_state']>;
  };
  return {
    version: (obj.version ?? 1) as State['version'],
    run_id: obj.run_id ?? fallback.run_id,
    contract_ref: obj.contract_ref ?? fallback.contract_ref,
    status: obj.status ?? fallback.status,
    halt_reason: (obj.halt_reason ?? null) as State['halt_reason'],
    worktree: obj.worktree ?? fallback.worktree,
    iteration: {
      current: obj.iteration?.current ?? 0,
      cap: obj.iteration?.cap ?? fallback.iteration.cap,
    },
    budget: {
      spent_usd: obj.budget?.spent_usd ?? 0,
      cap_usd: obj.budget?.cap_usd ?? fallback.budget.cap_usd,
      spent_tokens: obj.budget?.spent_tokens ?? 0,
      last_billing_sync_at:
        (obj.budget?.last_billing_sync_at ?? null) as State['budget']['last_billing_sync_at'],
    },
    work_state: {
      progress_hash:
        (obj.work_state?.progress_hash ?? null) as State['work_state']['progress_hash'],
      no_progress_streak: obj.work_state?.no_progress_streak ?? 0,
      completed: obj.work_state?.completed ?? [],
      todo: obj.work_state?.todo ?? [],
      repeated_errors: obj.work_state?.repeated_errors ?? [],
    },
    world_state: {
      invariants: obj.world_state?.invariants ?? [],
      decisions: obj.world_state?.decisions ?? [],
      glossary: obj.world_state?.glossary ?? {},
    },
    verifier_history: obj.verifier_history ?? [],
    audit_trail: obj.audit_trail ?? [],
  };
}

/**
 * Apply an FSM event to `state`, persist atomically, and return the transition
 * result. Uses the same exhaustive LEGAL table (pure `transition()`), so illegal
 * transitions are rejected and the file is left untouched.
 */
function doTransition(statePath: string, st: State, event: Event): TransitionResult {
  const result = transition(st.status, event);
  if (!result.ok) return result;
  const next: State = { ...st, status: result.next as Status };
  writeStateAtomic(statePath, next);
  return result;
}

// ===========================================================================
// The loop.
// ===========================================================================

export interface RunOptions {
  /**
   * Inject the runtime adapter. Defaults to ClaudeAdapter. Tests pass a stub so the
   * loop can be exercised end-to-end without the real `claude` CLI on PATH.
   */
  adapter?: RuntimeAdapter;
}

export type RunOutcome =
  | { kind: 'Done'; iterations: number; spentUsd: number; proofPath: string }
  | { kind: 'Halted'; reason: string; iterations: number; spentUsd: number }
  | { kind: 'Failed'; reason: string; iterations: number; spentUsd: number };

/**
 * Execute the governed loop described by `contractPath`.
 *
 * Never throws on a governor decision (Done/Halted) — those are normal outcomes
 * surfaced via the return value. Throws only on unrecoverable setup failure.
 */
export async function runRun(
  contractPath: string,
  opts: RunOptions = {},
): Promise<RunOutcome> {
  const adapter: RuntimeAdapter = opts.adapter ?? new ClaudeAdapter();

  // --- (a) parse the contract + establish an isolated worktree off HEAD ---
  const contract: LoopContract = parseContractFile(contractPath);
  const repoRoot = path.resolve(path.dirname(contractPath));

  // P5 — refuse rather than silently degrade. If the runtime can't meet the contract's
  // required capabilities, fail BEFORE touching the worktree. Never run a degraded loop:
  // silent degradation makes the strongest runtime converge on the weakest (the deepest trap).
  if (!satisfies(adapter.capabilities(), contract.capabilities.required)) {
    return fail(`runtime "${adapter.id}" does not satisfy contract capabilities`);
  }

  const sha = headSha(repoRoot);
  const { worktree, branch } = addWorktree(repoRoot);

  let spentUsd = 0;
  let iterations = 0;
  let suspiciousCount = 0;
  const calibrateWarned = { value: false };

  const statePath = path.join(repoRoot, 'STATE.toml');
  let state: State = seedState(contract, sha, worktree);

  // Seed STATE.toml, then re-read through the tolerant path so `state` matches the
  // TOML round-trip (nullable keys reconstructed), then enforce the contract_ref pin.
  writeStateAtomic(statePath, state);
  state = readState(statePath, state);
  if (state.contract_ref !== sha) {
    return fail(`contract_ref mismatch: state pinned to a different commit than HEAD ${sha}`);
  }

  try {
    const started = doTransition(statePath, state, 'StartRun');
    if (!started.ok) {
      return fail(`illegal StartRun transition from ${started.from}`);
    }
    state = { ...state, status: started.next };

    // The contract's done_when decides whether L2 is required (mode).
    const requireL2 = contract.stop_conditions.done_when !== 'L1.all_pass';
    const mode: StopMode = requireL2 ? 'L1_AND_L2' : 'L1_ONLY';

    // eslint-disable-next-line no-constant-condition
    while (true) {
      // 1. Guards first. First trip wins (iteration -> no-progress -> budget).
      const guard = runGuards(state, contract);
      if (guard.tripped) {
        doTransition(statePath, { ...state, halt_reason: guard.reason }, 'GuardTripped');
        return {
          kind: 'Halted',
          reason: `${guard.reason}: ${guard.detail}`,
          iterations,
          spentUsd,
        };
      }

      const enteredL1 = doTransition(statePath, state, 'EnterVerifyL1');
      if (!enteredL1.ok) break;
      state = { ...state, status: enteredL1.next };

      // 2. Maker: headless one-shot. Reads ONLY goal intent; output is untrusted.
      const prompt = buildMakerPrompt(contract);
      let diff = '';
      try {
        const run = await adapter.headless(prompt, worktree);
        diff = run.stdout;
        accumulateCost(run.usage, (usd, tokens) => {
          spentUsd += usd;
          state = {
            ...state,
            budget: {
              ...state.budget,
              spent_usd: state.budget.spent_usd + usd,
              spent_tokens: state.budget.spent_tokens + tokens,
            },
          };
          warnUncalibrated(calibrateWarned);
        });
      } catch (e) {
        doTransition(statePath, state, 'FailFast');
        return {
          kind: 'Failed',
          reason: `maker headless failed: ${(e as Error).message}`,
          iterations,
          spentUsd,
        };
      }

      const enteredL2 = doTransition(statePath, state, 'EnterVerifyL2');
      if (!enteredL2.ok) break;
      state = { ...state, status: enteredL2.next };

      // 3. L1 — deterministic, non-gameable. Exit code is the signal.
      const verifierCtx: VerifierContext = { diff, worktree, contract_ref: sha };
      const l1Verifier = new L1CmdVerifier({
        id: 'L1',
        cmd: contract.verifiers.L1.cmd,
        test_frozen_at: contract.verifiers.L1.test_frozen_at,
      });
      const l1 = l1Verifier.evaluate(verifierCtx);

      // 4. L2 — heterogeneous judge. Null in L1_ONLY mode; otherwise the M0
      //    placeholder (transient inconclusive) blocks stopping on L2's say-so.
      const l2: VerifierVerdict | null = requireL2 ? placeholderL2(contract) : null;

      // 5. decide — the deterministic aggregator AND the ONLY evidence minter.
      const decision = decide(l1, l2, mode);
      if (decision.halt) {
        doTransition(statePath, { ...state, halt_reason: decision.halt }, 'GuardTripped');
        return { kind: 'Halted', reason: decision.halt, iterations, spentUsd };
      }

      // 6. canStop — the ONLY legal stop predicate. Uses branded evidence minted
      //    by decide(); a MakerClaim could never satisfy canStop()'s parameter.
      if (decision.can_stop && decision.evidence && canStop(decision.evidence)) {
        const l1Record = l1Verifier.lastRun;
        if (!l1Record) {
          // Unreachable: evaluate() sets lastRun before returning any verdict, and
          // can_stop requires an L1 pass, which is the last value lastRun holds.
          return fail('internal: stop granted without an L1 run record');
        }
        // Materialize the proof BEFORE flipping STATE to Done. A Done with no/corrupt
        // proof on disk is exactly the "claim, not proof" the thesis forbids — so the
        // proof (atomically written) must land before the terminal CanStop transition.
        // If writeStopProof throws (disk full / EACCES), STATE stays non-terminal.
        const proofPath = writeStopProof(repoRoot, state.run_id, {
          l1Record,
          decision,
          suspiciousCount,
          progressUnchanged: state.work_state.no_progress_streak,
          dollarSpent: spentUsd,
        });
        const stopped = doTransition(statePath, state, 'CanStop');
        if (!stopped.ok) break;
        return { kind: 'Done', iterations: iterations + 1, spentUsd, proofPath };
      }

      // Suspicious (L1 fail ∧ L2 pass) — "second optimist". Only in L1_AND_L2.
      if (decision.suspicious) {
        suspiciousCount += 1;
        const req = doTransition(statePath, state, 'RequestHuman');
        if (req.ok) state = { ...state, status: req.next };
        return {
          kind: 'Halted',
          reason: 'l1_l2_disagree: suspicious (L1 fail ∧ L2 pass); awaiting human',
          iterations,
          spentUsd,
        };
      }

      // Iterate: advance iteration + recompute progress hash (incl. diff_hash).
      iterations += 1;
      const diffHash = crypto.createHash('sha256').update(diff, 'utf8').digest('hex');
      const newHash = progressHash(state.work_state, diffHash);
      const noProgress =
        state.work_state.progress_hash !== null && state.work_state.progress_hash === newHash;
      const advanced: State = {
        ...state,
        work_state: {
          ...state.work_state,
          progress_hash: newHash,
          no_progress_streak: noProgress ? state.work_state.no_progress_streak + 1 : 0,
        },
        iteration: { ...state.iteration, current: state.iteration.current + 1 },
      };
      const iterated = doTransition(statePath, advanced, 'IterDone');
      if (!iterated.ok) break;
      state = { ...advanced, status: iterated.next };
    }

    return { kind: 'Halted', reason: 'loop exited without resolution', iterations, spentUsd };
  } finally {
    removeWorktree(repoRoot, worktree, branch);
  }
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

/** Build the maker prompt from the contract's goal intent ONLY. */
function buildMakerPrompt(contract: LoopContract): string {
  const forbidden =
    contract.constraints.forbidden_paths.length > 0
      ? contract.constraints.forbidden_paths.join(', ')
      : '(none declared)';
  return [
    `Goal: ${contract.goal.natural_language}`,
    `Forbidden paths (do NOT modify): ${forbidden}`,
    `Blast radius: ${contract.constraints.blast_radius}`,
    `Make the smallest change that advances the goal. Do not touch tests or CI.`,
  ].join('\n');
}

/**
 * Materialize the stop_proof v1 artifact. This is the loop's whole point: `done` is a
 * *proof*, not a *claim*. Written by the deterministic shell only — never by the model —
 * so the result is reconstructable and auditable after the run.
 *
 * `l2` is null at M0: the heterogeneous judge is not yet wired, so L1_ONLY is the only
 * path to Done. buildStopProof emits the `none` placeholder for it; wiring a real L2
 * (M1) passes a verdict object here instead.
 */
function writeStopProof(
  repoRoot: string,
  runId: string,
  input: {
    l1Record: L1RunRecord;
    decision: Decision;
    suspiciousCount: number;
    progressUnchanged: number;
    dollarSpent: number;
  },
): string {
  const proofPath = path.join(repoRoot, '.govern', `stop-proof-${runId}.json`);
  const proof = buildStopProof({
    l1: {
      verifier_id: 'L1',
      exit_code: input.l1Record.exitCode,
      cmd: input.l1Record.cmd,
      ran_at: input.l1Record.ranAt,
    },
    l2: null,
    decision: input.decision,
    suspicious_count: input.suspiciousCount,
    progress_unchanged_rounds: input.progressUnchanged,
    dollar_spent: input.dollarSpent,
    evidence_bundle_path: proofPath,
  });
  // Atomic: temp + fsync + rename — a partial proof on crash would be a "Done claim
  // without proof". writeFileAtomic also mkdirs .govern/.
  writeFileAtomic(proofPath, JSON.stringify(proof, null, 2) + '\n');
  return proofPath;
}

/**
 * M0 L2 placeholder. Returns a transient inconclusive so `decide` cannot grant a
 * stop on L2's say-so (L1 must still pass). Used only in L1_AND_L2 mode.
 */
function placeholderL2(_contract: LoopContract): VerifierVerdict {
  return {
    kind: 'inconclusive',
    reason: 'transient',
    message: 'L2 heterogeneous judge not yet implemented (M0 placeholder)',
  };
}

/** Pull cost/tokens out of the adapter usage line; no-op if absent. */
function accumulateCost(
  usage: { cost_usd?: number; input_tokens: number; output_tokens: number } | undefined,
  apply: (usd: number, tokens: number) => void,
): void {
  if (!usage) return;
  const usd = typeof usage.cost_usd === 'number' ? usage.cost_usd : 0;
  const tokens = usage.input_tokens + usage.output_tokens;
  apply(usd, tokens);
}

/** Warn once that cost is uncalibrated (GATE-B pending). */
function warnUncalibrated(warned: { value: boolean }): void {
  if (warned.value) return;
  warned.value = true;
  console.error(
    'govern run: WARNING — cost is uncalibrated (summed from adapter usage, GATE-B true-bill not yet passed).',
  );
}

/** Construct the authoritative in-memory initial State for a run. */
function seedState(contract: LoopContract, sha: string, worktree: string): State {
  return {
    version: 1,
    run_id: `run-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    contract_ref: sha,
    status: 'Init',
    halt_reason: null,
    worktree,
    iteration: { current: 0, cap: contract.budget.iteration_cap },
    budget: {
      spent_usd: 0,
      cap_usd: contract.budget.usd,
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
}

/** Terminal helper for fail-fast outcomes. */
function fail(reason: string): RunOutcome {
  return { kind: 'Failed', reason, iterations: 0, spentUsd: 0 };
}

export type { Event };
