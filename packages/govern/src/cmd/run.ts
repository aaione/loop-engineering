/**
 * `govern run` — execute a loop under guards + verifiers. The governor's runtime.
 *
 * Deterministic shell around the model core. Every model-influenceable artifact
 * (the maker's diff, the L2 judge's reasoning) is filtered through deterministic
 * gates before it can move state:
 *
 *   LOOP:
 *     1. runGuards(state, contract)        — 3 circuit breakers; trip => Halted
 *     2. maker: adapter.headless()         — produces a diff (untrusted)
 *     3. L1:  L1CmdVerifier.evaluate()     — exit code (un-gameable)
 *     4. L2:  L2JudgeVerifier.evaluate()   — heterogeneous judge (async; null in L1_ONLY)
 *     5. decide(l1, l2, mode)              — trust-gradient aggregator + ONLY evidence minter
 *     6. canStop(decision.evidence) && ok  => Done
 *        else applyTransition(IterDone)    — iteration/progress advanced, loop
 *
 * Trust gradient is absolute: L1 exit code > L2 judge > maker (the maker is not
 * even an input to `decide`). Cost is summed from the adapter usage line, preferring
 * the runtime true-bill (cost_usd) and falling back to a price-table estimate
 * (estimated_cost_usd). Each iteration's cost BASIS (true_bill | estimate | none) is
 * tracked worst-case across the run, recorded as cost_basis on the stop_proof, and an
 * UNCALIBRATED warning fires whenever the run touched any non-true-bill basis (GATE-B:
 * vendor-invoice reconciliation is not yet wired, so even true_bill is runtime-reported,
 * not invoice-settled).
 */
import { execFileSync, type SpawnSyncReturns } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { stringify as stringifyToml, parse as parseToml, type JsonMap } from '@iarna/toml';

import { parseContractFile, auditContract, type LoopContract } from '@governor/contract';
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
  L2JudgeVerifier,
  buildStopProof,
  canStop,
  decide,
  type CheckerRunner,
  type Decision,
  type L1RunRecord,
  type StopMode,
  type VerifierContext,
  type VerifierVerdict,
} from '@governor/verifier';
import { satisfies, type RuntimeAdapter } from '@governor/adapter';
import { ClaudeAdapter } from '@governor/adapter-claude';
import { CodexAdapter } from '@governor/adapter-codex';
import { defaultCheckerFromEnv } from '../checker.js';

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
function addWorktree(repoRoot: string): { worktree: string; branch: string; depsResolved: boolean } {
  const branch = `govern/run-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const worktree = path.join(repoRoot, '.govern', 'worktrees', branch);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git(['worktree', 'add', '-b', branch, worktree, 'HEAD'], { cwd: repoRoot });
  // A git worktree does NOT carry gitignored files, so node_modules is absent — yet an
  // install-dependent L1 (e.g. `pnpm typecheck` in a pnpm monorepo) must run inside the
  // worktree to verify the maker's diff. Without the deps it fails on missing modules,
  // indistinguishable from a real diff failure, and the loop spins forever. Share the main
  // repo's node_modules via a symlink (cheap, same filesystem under .govern/).
  const depsResolved = cloneNodeModules(repoRoot, worktree);
  return { worktree, branch, depsResolved };
}

/**
 * Resolve the worktree's node_modules by CLONING the main repo's. Returns whether deps are
 * RESOLVED (true) or genuinely unresolvable (false):
 *   - main repo has no node_modules (test fixtures) -> true (nothing to clone; not a failure)
 *   - worktree already has node_modules            -> true
 *   - clone created                                -> true
 *   - clone FAILED while the main repo HAS deps    -> false (M8: caller refuses rather than let
 *     install-dependent L1 fail mysteriously)
 *
 * A CLONE, not a symlink: a maker running `pnpm install` (codex does this as a side-effect) writes
 * THROUGH a symlink into the MAIN repo's node_modules — pnpm rewrites hoist symlinks to the
 * worktree's own paths, which then dangle once the worktree is removed, corrupting the main repo
 * (dogfood gap 2). A clone gives the worktree an INDEPENDENT node_modules the maker can mutate.
 * On darwin, APFS copy-on-write (`cp -c`) makes the clone near-instant and storage-shared until
 * written; elsewhere a deep copy (fs.cpSync). pnpm's symlink structure is preserved either way.
 */
function cloneNodeModules(repoRoot: string, worktree: string): boolean {
  const mainNm = path.join(repoRoot, 'node_modules');
  const wtNm = path.join(worktree, 'node_modules');
  if (!fs.existsSync(mainNm)) return true; // no deps to clone (minimal fixtures) — not a failure
  if (fs.existsSync(wtNm)) return true; // already resolved
  try {
    if (process.platform === 'darwin') {
      execFileSync('cp', ['-c', '-R', mainNm, wtNm], { stdio: ['ignore', 'ignore', 'ignore'] });
    } else {
      fs.cpSync(mainNm, wtNm, { recursive: true });
    }
    return true;
  } catch (e) {
    console.error(
      `govern run: node_modules clone into worktree failed (${(e as Error).message}) — refusing the run`,
    );
    return false;
  }
}

/**
 * Fingerprint the worktree's node_modules (path tree + size + mtime). node_modules is gitignored,
 * so changedFiles/gitDiff CANNOT see a maker patching the L1 toolchain to forge exit 0. This
 * snapshot detects that drift. Returns null when there is no node_modules (test fixtures) so the
 * caller skips the check. NB: size+mtime catches non-adversarial tamper; a maker that restores
 * both defeats it (a hermetic/read-only toolchain is the complete fix — documented boundary).
 *
 * Install-METADATA files are EXCLUDED (INSTALL_METADATA_RE): pnpm/npm rewrite .modules.yaml,
 * workspace-state, and lockfiles on every `pnpm install` (codex runs this as a normal side-effect),
 * but those files are NOT the L1 toolchain — typecheck resolves .bin/<tool> -> .pnpm/<pkg>, whose
 * stat is unchanged by an install that adds no deps. Excluding them lets a maker's legitimate
 * install through, while a real toolchain tamper (.bin target rewrite / .pnpm pkg content change)
 * still trips the drift. (dogfood gap 1.)
 */
/** pnpm/npm install-metadata files — excluded from the node_modules fingerprint (see above). */
const INSTALL_METADATA_RE = /(^|\/)(\.modules\.yaml|\.pnpm-workspace-state[^/]*|lock\.yaml|package-lock\.json|yarn\.lock)$/;
function nodeModulesFingerprint(worktree: string): string | null {
  const nm = path.join(worktree, 'node_modules');
  try {
    if (!fs.statSync(nm).isDirectory()) return null;
  } catch {
    return null;
  }
  const h = crypto.createHash('sha256');
  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const childRel = rel + '/' + e.name;
      // Skip install metadata (see INSTALL_METADATA_RE) so a maker's `pnpm install` (codex does
      // this) does not trip the drift halt, while a real toolchain tamper still does.
      if (INSTALL_METADATA_RE.test(childRel)) continue;
      try {
        const st = fs.statSync(path.join(dir, e.name));
        h.update(childRel + '|' + st.size + ':' + st.mtimeMs + ';');
        if (e.isDirectory()) walk(path.join(dir, e.name), childRel);
      } catch {
        /* skip unreadable entry */
      }
    }
  };
  walk(nm, '/node_modules');
  return h.digest('hex');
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

/**
 * The maker's REAL artifact: the code change in the worktree (git diff), NOT the adapter's
 * stdout. claude emits a JSON envelope whose total_cost_usd/session_id churn every call —
 * feeding that to progressHash would make the no-progress (spinning) detector see "progress"
 * every iteration, and would hand the L2 judge the wrong artifact. The diff is the worktree's
 * actual code delta vs HEAD. Empty string if the maker changed nothing.
 */
function gitDiff(worktree: string, baseSha: string): string {
  // Diff vs the worktree's BRANCH BASE (the seed sha), NOT HEAD. An agentic maker can COMMIT
  // its change (both adapters run with a bash tool), which would make `git diff HEAD` empty —
  // blinding the no-progress detector (constant empty-diff hash), handing L2 an empty diff to
  // pass, and emptying changedFiles. vs baseSha every maker change (committed or working) shows.
  return git(['diff', baseSha, '--no-color'], { cwd: worktree });
}

/** Files the maker changed in the worktree vs the BRANCH BASE — committed, working-tree, AND
 * untracked, rename-aware. This is the reward-hacking defense surface, so it must be complete:
 * `git diff HEAD` misses untracked files AND maker commits; porcelain `slice(3)` misses renames
 * (keeps the `old -> new` arrow) and quotes paths with spaces. We diff the base sha with
 * --name-status -z (NUL-delimited, unquoted, rename yields BOTH ends) AND list untracked files. */
function changedFiles(worktree: string, baseSha: string): string[] {
  const files = new Set<string>();
  // (a) tracked changes + commits since base, rename-aware (--name-status -z).
  const diff = git(['diff', baseSha, '--name-status', '-z'], { cwd: worktree });
  const parts = diff.split('\0');
  let i = 0;
  while (i < parts.length) {
    const status = parts[i] ?? '';
    const file = parts[i + 1] ?? '';
    i += 2;
    if (!file) continue;
    files.add(file);
    if (status.length > 0 && (status[0] === 'R' || status[0] === 'C')) {
      // Rename/copy carries a SECOND path (the source) — a maker moving a forbidden file to a
      // clean name is caught on BOTH ends, not just the destination.
      const src = parts[i] ?? '';
      if (src) files.add(src);
      i += 1;
    }
  }
  // (b) UNTRACKED new files (git diff misses these) — a maker adding a brand-new fake test.
  const others = git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: worktree });
  for (const f of others.split('\0')) {
    if (f) files.add(f);
  }
  return [...files];
}

/**
 * Glob match for forbidden_paths enforcement. Implicit contract (I1): a single star matches one
 * path segment (no slash); a double-star IMMEDIATELY followed by a slash matches zero or more
 * leading directories; a bare double-star NOT followed by a slash matches any chars incl a slash
 * (so authors should use the double-star-then-slash form for directory-spanning, not a bare
 * double-star). Everything else is literal. Used to reject a maker diff that touches
 * tests/CI/conventions — the runtime reward-hacking defense audit cannot provide.
 */
function globToRe(glob: string): RegExp {
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? ''; // i < length => defined; '' falls through to the literal branch
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        // **/ = zero or more leading directories (matches 'x' AND 'a/b/x'), so '**/.gitignore'
        // catches a nested .gitignore AND the root one — closing the subdir bypass.
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i++;
      }
    } else if (c === '*') {
      re += '[^/]*';
    } else if ('\\^$.+?()[]{}|'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp(re + '$');
}

// ===========================================================================
// State persistence — atomic write + tolerant read.
// ===========================================================================

/**
 * Atomic write: temp + fsync + rename (POSIX same-filesystem rename is atomic).
 * Shared by STATE.toml and stop_proof — both are artifacts where a half-written file
 * on crash would corrupt the loop's truth. A proof-of-Done must never be partial.
 */
/**
 * Best-effort fsync of a directory after an atomic rename. POSIX guarantees the rename itself is
 * atomic; the DURABILITY of the new directory entry across a crash needs a separate dir fsync.
 * Swallowed on platforms that can't fsync a directory (Windows / some network FS) — atomicity is
 * unaffected, only crash-durability of the entry is best-effort. (L2.)
 */
function fsyncDir(dir: string): void {
  let dfd: number | undefined;
  try {
    dfd = fs.openSync(dir, 'r');
    fs.fsyncSync(dfd);
  } catch {
    /* best-effort: rename is still atomic without dir fsync */
  } finally {
    if (dfd !== undefined) {
      try {
        fs.closeSync(dfd);
      } catch {
        /* ignore */
      }
    }
  }
}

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
  fsyncDir(dir);
}

function writeStateAtomic(statePath: string, st: State): void {
  writeFileAtomic(statePath, stringifyToml(st as unknown as JsonMap));
}

/**
 * Run lock — two concurrent `govern run` on the same repo share one STATE.toml path and would
 * interleave atomic writes (last-writer-wins, silently losing transitions). Acquire an exclusive
 * lock (pidfile under .govern) and REFUSE a second run (P5). A stale lock from a crashed run is
 * detected (holder pid no longer alive) and taken over. Release only our own lock (pid match)
 * so a refused run never deletes the holder's lock.
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireRunLock(repoRoot: string): void {
  const lockPath = path.join(repoRoot, '.govern', 'run.lock');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const pid = String(process.pid);
  try {
    fs.writeFileSync(lockPath, pid, { flag: 'wx' });
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  // Lock exists — held by a live run, or stale from a crash?
  let holderPid = NaN;
  try {
    holderPid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
  } catch {
    /* unreadable — treat as stale */
  }
  if (Number.isFinite(holderPid) && holderPid !== process.pid && isPidAlive(holderPid)) {
    throw new Error(`another govern run is active (pid ${holderPid}); refusing to start`);
  }
  // Stale (holder dead) — take it over. Re-read AFTER writing to close the TOCTOU window: two
  // runs that both saw stale race on the last write; the loser reads the winner's pid and REFUSES
  // (P5 — never let two runs interleave STATE writes, which is exactly what this lock prevents).
  fs.writeFileSync(lockPath, pid);
  const winner = fs.readFileSync(lockPath, 'utf8').trim();
  if (winner !== pid) {
    throw new Error('another govern run took the lock concurrently; refusing to start');
  }
}

function releaseRunLock(repoRoot: string): void {
  const lockPath = path.join(repoRoot, '.govern', 'run.lock');
  try {
    const holderPid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
    // Only release OUR lock — a run that was refused (never acquired) must not delete the holder's.
    if (holderPid === process.pid) fs.unlinkSync(lockPath);
  } catch {
    /* already gone or unreadable — nothing to release */
  }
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

/**
 * Pick the maker adapter by provider. 'codex'/'openai' => CodexAdapter; 'claude'/'anthropic'/
 * undefined => ClaudeAdapter; anything else is refused (P5 — refuse, never silently degrade
 * to claude). Activates contract.maker.provider (previously dead) and makes codex-only machines
 * runnable.
 */
function selectMaker(provider: string | undefined): RuntimeAdapter {
  if (provider === 'codex' || provider === 'openai') return new CodexAdapter();
  if (provider === undefined || provider === 'claude' || provider === 'anthropic') {
    return new ClaudeAdapter();
  }
  throw new Error(`unknown maker provider "${provider}" (expected claude | codex)`);
}

// ===========================================================================
// The loop.
// ===========================================================================

export interface RunOptions {
  /**
   * Inject the runtime adapter. Defaults to selectMaker(maker ?? contract.maker.provider).
   * Tests pass a stub so the loop can be exercised end-to-end without a real CLI on PATH.
   */
  adapter?: RuntimeAdapter;
  /**
   * Maker provider override ('claude' | 'codex'). Defaults to contract.maker.provider, then
   * 'claude'. Activates contract.maker.provider (previously dead config) and lets a codex-only
   * machine point the loop at codex — CodexAdapter was fully implemented but unreachable.
   */
  maker?: string;
  /**
   * Inject the L2 checker transport. When `done_when` requires L2, defaults to
   * `defaultCheckerFromEnv()` (OPENAI_API_KEY). Tests inject a StubCheckerRunner so the
   * L2 path runs deterministically without a live model.
   */
  checker?: CheckerRunner;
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
  // --- (a) parse the contract FIRST — adapter selection needs contract.maker.provider ---
  const contract: LoopContract = parseContractFile(contractPath);
  const repoRoot = path.resolve(path.dirname(contractPath));

  // Static audit too — parseContractFile only checks zod shape. A contract failing audit
  // (placeholder test_frozen_at, uncovered forbidden_paths at high blast radius, illegal
  // done_when) must NOT execute and mint a stop_proof. Refuse (P5).
  const auditErrors = auditContract(contract).issues.filter((i) => i.severity === 'error');
  if (auditErrors.length > 0) {
    return fail(`contract audit failed: ${auditErrors.map((i) => i.code).join(', ')}`);
  }

  // Select the maker adapter from --maker / contract.maker.provider (default claude). This
  // activates contract.maker.provider (previously dead config) and lets codex-only machines
  // run. P5: an unknown provider is refused (selectMaker throws) rather than degrading.
  const adapter: RuntimeAdapter = opts.adapter ?? selectMaker(opts.maker ?? contract.maker.provider);

  // P5 — refuse rather than silently degrade. If the runtime can't meet the contract's
  // required capabilities, fail BEFORE touching the worktree. Never run a degraded loop:
  // silent degradation makes the strongest runtime converge on the weakest (the deepest trap).
  if (!satisfies(adapter.capabilities(), contract.capabilities.required)) {
    return fail(`runtime "${adapter.id}" does not satisfy contract capabilities`);
  }

  const sha = headSha(repoRoot);
  const { worktree, branch, depsResolved } = addWorktree(repoRoot);
  // Acquire the run lock. If it is held by a concurrent run, acquireRunLock throws — but addWorktree
  // already created a worktree+branch, so clean them here rather than leak on the refusal path
  // (TQ-1: the M3 refusal must not leave a dangling worktree). removeWorktree is best-effort;
  // releaseRunLock is NOT called because acquireRunLock threw and we never acquired the lock.
  try {
    acquireRunLock(repoRoot);
  } catch (e) {
    removeWorktree(repoRoot, worktree, branch);
    throw e;
  }
  const statePath = path.join(repoRoot, 'STATE.toml');
  // `state` is declared OUTSIDE `try` so the `finally` below can read state.status to decide
  // whether to keep the worktree (AwaitingHuman) — a try-scoped declaration would hide it.
  let state: State = seedState(contract, sha, worktree);
  try {
    // Refuse before the first iteration if the worktree's deps could not be resolved: a failed
    // node_modules symlink (cross-device / permission) leaves install-dependent L1 commands
    // missing deps, and the loop would spin on L1 failures with no root cause. (M8: previously
    // this only logged and continued.) P5 — refuse, never silently degrade.
    if (!depsResolved) {
      return fail(
        'node_modules could not be resolved for the worktree (symlink failed — cross-device or permission); refusing rather than let install-dependent L1 fail without a root cause',
      );
    }
    // Snapshot node_modules to detect L1-toolchain tampering (gitignored, so changedFiles can't
    // see a maker patching it). null when the worktree has no node_modules (test fixtures) — the
    // drift check is then skipped.
    const nmBaseline = nodeModulesFingerprint(worktree);

    let spentUsd = 0;
    let costBasis: CostBasis | null = null;
    let iterations = 0;
    let suspiciousCount = 0;
    // L14: consecutive transient-L2 backstop. A flaky judge (network/5xx/parse) does not halt
    // (only env_broken does), so without this cap the loop re-calls the PAID L2 endpoint every
    // iteration up to iteration_cap. Halt as env_broken after N in a row — a judge that never
    // resolves is a broken env, not a passing diff.
    const MAX_CONSECUTIVE_TRANSIENT_L2 = 3;
    let consecutiveTransientL2 = 0;
    const calibrateWarned = { value: false };

    // Seed STATE.toml, then re-read through the tolerant path so `state` matches the
    // TOML round-trip (nullable keys reconstructed), then enforce the contract_ref pin.
    writeStateAtomic(statePath, state);
    state = readState(statePath, state);
    if (state.contract_ref !== sha) {
      return fail(`contract_ref mismatch: state pinned to a different commit than HEAD ${sha}`);
    }

    const started = doTransition(statePath, state, 'StartRun');
    if (!started.ok) {
      return fail(`illegal StartRun transition from ${started.from}`);
    }
    state = { ...state, status: started.next };

    // The contract's done_when decides whether L2 is required (mode).
    const requireL2 = contract.stop_conditions.done_when !== 'L1.all_pass';
    const mode: StopMode = requireL2 ? 'L1_AND_L2' : 'L1_ONLY';

    // L2 judge (heterogeneous, async). Built once before the loop. P5 — refuse, never silently
    // degrade: a contract that requires L2 must not run without a checker, or the strongest
    // signal (L1) would silently converge on no L2 signal at all. Surface the misconfig loudly.
    let l2Verifier: L2JudgeVerifier | undefined;
    if (requireL2) {
      const runner = opts.checker ?? defaultCheckerFromEnv();
      if (!runner) {
        return fail(
          'L2 required by done_when but no checker configured (set OPENAI_API_KEY or inject opts.checker)',
        );
      }
      l2Verifier = new L2JudgeVerifier({
        id: 'L2',
        model: contract.checker.model,
        acceptanceCriteria: contract.verifiers.L2.acceptance_criteria,
        runner,
      });
    }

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
        // The maker's artifact is the WORKTREE CODE CHANGE, not adapter stdout. For claude the
        // stdout is a JSON envelope whose cost/session fields churn every call; using it as the
        // diff would fool the no-progress detector and hand L2 the wrong artifact. Use git diff.
        diff = gitDiff(worktree, sha);
        accumulateCost(run.usage, (usd, tokens, basis) => {
          spentUsd += usd;
          // First observation seeds the basis; later ones merge worst-case. (Seeding from
          // 'none' would be wrong — 'none' as an INITIAL value means "unobserved", not "a run
          // that saw no cost signal", so it must not pollute the first real basis.)
          costBasis = costBasis === null ? basis : worseBasis(costBasis, basis);
          state = {
            ...state,
            budget: {
              ...state.budget,
              spent_usd: state.budget.spent_usd + usd,
              spent_tokens: state.budget.spent_tokens + tokens,
            },
          };
          // Warn whenever this iteration was NOT a settled true-bill. 'none' (no cost signal
          // at all) is the loudest case: the dollar breaker cannot fire, so silence is a trap.
          if (basis !== 'true_bill') warnUncalibrated(calibrateWarned, basis);
        });
        // Reward-hacking defense (P5): forbidden_paths is NOT advisory at runtime. A maker that
        // touched tests/CI/conventions could rewrite the L1 gate to forge a pass. Reject the run
        // if any changed file matches a forbidden glob — refuse, never silently degrade.
        // Implicit forbidden (always enforced, beyond contract.constraints.forbidden_paths):
        // the contract file itself (a maker must not rewrite its own rules mid-run) and .gitignore
        // (a maker must not hide future additions from THIS very check). STATE.toml + .govern/ are
        // gitignored and absent from the worktree so the maker cannot reach them, but the contract
        // file and .gitignore are tracked and reachable.
        const allForbidden = [
          ...contract.constraints.forbidden_paths,
          '**/.gitignore', // a nested .gitignore hides future additions too
          '**/' + path.basename(contractPath), // contract in any subdir, not just repo root
          // Loader/interceptor config a maker can plant in the worktree to forge an L1 exit-0 (H1
          // closure): .npmrc/.pnpmrc/.yarnrc carry a `node-options` key that npm/pnpm/yarn translate
          // into NODE_OPTIONS for the spawned node child (empirically verified to force exit 0 past a
          // FAILING L1); .env can inject the same plus secrets. The L1 env allowlist cannot see
          // file-based config, so block these at the diff gate. (Setting NODE_OPTIONS='' in the spawn
          // env does NOT help — pnpm re-reads .npmrc and applies node-options itself; only the file
          // block closes it. Same allowlist-not-denylist argument as L1_ENV_ALLOWLIST.)
          '**/.npmrc',
          '**/.pnpmrc',
          '**/.yarnrc',
          '**/.env',
        ];
        const forbiddenHit = changedFiles(worktree, sha).find((p) =>
          allForbidden.some((pat) => globToRe(pat).test(p)),
        );
        if (forbiddenHit) {
          doTransition(statePath, { ...state, halt_reason: 'forbidden_path' }, 'GuardTripped');
          return {
            kind: 'Halted',
            reason: `forbidden_path: maker touched "${forbiddenHit}" (reward-hacking defense)`,
            iterations,
            spentUsd,
          };
        }
        // node_modules is gitignored => changedFiles CANNOT see a maker patching the L1 toolchain
        // (e.g. a tsc wrapper) to forge exit 0 — the sharpest trust-anchor reward-hack. Snapshot-
        // detect drift and halt BEFORE L1 runs the forgery. (An adversarial maker that restores
        // size+mtime still slips; fully closing that needs a hermetic/read-only toolchain — a
        // documented boundary. This catches every non-adversarial tamper.)
        if (nmBaseline !== null && nodeModulesFingerprint(worktree) !== nmBaseline) {
          doTransition(statePath, { ...state, halt_reason: 'forbidden_path' }, 'GuardTripped');
          return {
            kind: 'Halted',
            reason: 'node_modules modified mid-run (L1 toolchain tampering — reward-hacking defense)',
            iterations,
            spentUsd,
          };
        }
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

      // Budget re-check AFTER the maker call. The loop-top runGuards check is inter-iteration:
      // it sees spent=0 on iteration 1 and passes, but a single headless call can burn past
      // the per-run cap (a claude maker run is ~$3 in one shot). Without this, that single-call
      // overrun would escape to Done (L1 pass) before the next iteration's guard could trip.
      // Halt here, before L1/decide can mint a stop — a cost overrun must never buy a Done.
      // Cap OR global-daily-ceiling: a single headless call can overrun either. The loop-top
      // runGuards re-checks both inter-iteration, but on iteration 1 spent=0 passes; without this
      // post-maker check a one-shot call could buy a Done past EITHER limit. (L4: previously only
      // cap_usd was tested here, so a single call could overrun the daily ceiling to Done.)
      const dailyCeiling = contract.budget.global_daily_ceiling_usd;
      const overCap = state.budget.spent_usd >= state.budget.cap_usd;
      const overDaily = dailyCeiling !== undefined && state.budget.spent_usd >= dailyCeiling;
      if (overCap || overDaily) {
        const reason = overCap ? 'budget_exceeded' : 'global_daily_ceiling';
        doTransition(statePath, { ...state, halt_reason: reason }, 'GuardTripped');
        return {
          kind: 'Halted',
          reason: `${reason}: single-iteration cost overrun`,
          iterations,
          spentUsd,
        };
      }

      // 3. L1 — deterministic, non-gameable. Exit code is the signal.
      const verifierCtx: VerifierContext = { diff, worktree, contract_ref: sha };
      const l1Verifier = new L1CmdVerifier({
        id: 'L1',
        cmd: contract.verifiers.L1.cmd,
        test_frozen_at: contract.verifiers.L1.test_frozen_at,
      });
      const l1 = l1Verifier.evaluate(verifierCtx);

      // 4. L2 — heterogeneous judge. Null in L1_ONLY mode; otherwise the live judge
      //    evaluates the diff against the acceptance criteria (independent context).
      //    Checker output is UNTRUSTED: L2JudgeVerifier parses it + computes reasoning_hash.
      const l2: VerifierVerdict | null = requireL2 ? await l2Verifier!.evaluate(verifierCtx) : null;

      // L14: cap consecutive transient L2 verdicts (see MAX_CONSECUTIVE_TRANSIENT_L2). The L2 call's
      // own token cost is NOT yet summed into spent_usd (the checker uses a raw fetch with no cost
      // tracking — a documented gap); this bounded-retry halt is the backstop against burning the
      // whole iteration_cap re-calling a flaky judge.
      if (l2 !== null && l2.kind === 'inconclusive' && l2.reason === 'transient') {
        consecutiveTransientL2 += 1;
        if (consecutiveTransientL2 >= MAX_CONSECUTIVE_TRANSIENT_L2) {
          doTransition(statePath, { ...state, halt_reason: 'env_broken' }, 'GuardTripped');
          return {
            kind: 'Halted',
            reason: `env_broken: L2 judge transient ${consecutiveTransientL2}x in a row (flaky/broken endpoint, not a passing diff)`,
            iterations,
            spentUsd,
          };
        }
      } else {
        consecutiveTransientL2 = 0;
      }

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
        // Build the L2 summary for the proof. In L1_ONLY there is no judge; null => the
        // 'none' placeholder. Otherwise record the model, the mapped verdict, and the
        // governor-computed reasoning hash (lastReasoningHash is undefined only on inconclusive).
        const l2Proof = requireL2
          ? {
              judge_model: contract.checker.model,
              verdict:
                l2!.kind === 'pass'
                  ? ('pass' as const)
                  : l2!.kind === 'fail'
                    ? ('fail' as const)
                    : ('inconclusive' as const),
              reasoning_hash: l2Verifier!.lastReasoningHash ?? '',
            }
          : null;
        const proofPath = writeStopProof(repoRoot, state.run_id, {
          l1Record,
          l2: l2Proof,
          decision,
          suspiciousCount,
          progressUnchanged: state.work_state.no_progress_streak,
          dollarSpent: spentUsd,
          costBasis: costBasis ?? 'none',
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
          reason:
            'l1_l2_disagree: suspicious (L1 fail ∧ L2 pass); paused AwaitingHuman — review the worktree, then `govern ack <contract> reject|approve`',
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
    // A run paused for human review (AwaitingHuman) KEEPS its worktree so the operator can inspect
    // the diff and `govern ack`. Every other outcome cleans up. (Release the run lock either way —
    // the ack is a separate invocation.)
    if (state.status !== 'AwaitingHuman') {
      removeWorktree(repoRoot, worktree, branch);
    }
    releaseRunLock(repoRoot);
  }
}

// pause-and-review decisions an operator can take on an AwaitingHuman run. 'resume' (re-enter the
// loop on the kept worktree) is intentionally NOT here: it is not implemented, and a typed entry
// point that always fails is a false promise. HumanAckResume stays in the FSM as a reserved,
// currently-undriven transition for a future resume mode.
export type AckDecision = 'reject' | 'approve';

/**
 * Human-ack a paused (AwaitingHuman) run — closes the pause-and-review loop.
 *   reject  -> HumanAckReject -> Halted, worktree removed (operator aborts).
 *   approve -> HumanAckApprove -> Done, with an operator-approved proof (human-gate override of
 *             the L1/L2 disagreement; the maker still never mints evidence — this is an operator
 *             decision, recorded as such on the proof). Proof-before-Done preserved.
 * The worktree is preserved on AwaitingHuman (run.ts finally) so either ack is usable. Re-entering
 * the loop on the kept worktree ('resume') is NOT supported — the operator re-runs instead.
 */
export function runAck(contractPath: string, decision: AckDecision): RunOutcome {
  const repoRoot = path.resolve(path.dirname(contractPath));
  const statePath = path.join(repoRoot, 'STATE.toml');
  if (!fs.existsSync(statePath)) {
    return fail('cannot ack: no STATE.toml (no run to ack)');
  }
  // Tolerant read: TOML drops null keys on stringify, so a strict StateSchema.parse (FsStateStore)
  // fails on the round-tripped STATE. Use the same normalize path `govern run` uses, with a dummy
  // fallback (real values come from STATE; the fallback only reconstructs dropped null fields).
  const contract = parseContractFile(contractPath);
  const fallback = seedState(contract, '0000000000000000000000000000000000000000', '/dummy');
  let state: State;
  try {
    state = readState(statePath, fallback);
  } catch (e) {
    return fail(`cannot ack: STATE unreadable (${(e as Error).message})`);
  }
  if (state.status !== 'AwaitingHuman') {
    return fail(`cannot ack: run status is ${state.status}, not AwaitingHuman`);
  }

  if (decision === 'reject') {
    const r = doTransition(statePath, state, 'HumanAckReject');
    if (!r.ok) return fail(`ack reject illegal transition from ${r.from}`);
    removeWorktree(repoRoot, state.worktree, path.basename(state.worktree));
    return {
      kind: 'Halted',
      reason: 'human rejected the run; worktree removed',
      iterations: state.iteration.current,
      spentUsd: state.budget.spent_usd,
    };
  }

  if (decision === 'approve') {
    // Operator override (human gate) — materialize the proof BEFORE the terminal Done transition.
    const proofPath = path.join(repoRoot, '.govern', `stop-proof-${state.run_id}.json`);
    const proof = buildStopProof({
      l1: {
        verifier_id: 'human-ack',
        exit_code: 0,
        cmd: 'operator-approve (override of L1/L2 disagree)',
        ran_at: new Date().toISOString(),
      },
      l2: { judge_model: 'human', verdict: 'pass', reasoning_hash: '' },
      decision: { can_stop: true, suspicious: false },
      suspicious_count: 0,
      progress_unchanged_rounds: state.work_state.no_progress_streak,
      dollar_spent: state.budget.spent_usd,
      // ack does not add cost (no maker call); the prior run's basis is not tracked on STATE, so
      // record 'none' for provenance rather than leaving dollar_spent unlabeled.
      cost_basis: 'none',
      evidence_bundle_path: proofPath,
    });
    writeFileAtomic(proofPath, JSON.stringify(proof, null, 2) + '\n');
    const r = doTransition(statePath, state, 'HumanAckApprove');
    if (!r.ok) return fail(`ack approve illegal transition from ${r.from}`);
    return {
      kind: 'Done',
      iterations: state.iteration.current,
      spentUsd: state.budget.spent_usd,
      proofPath,
    };
  }

  // AckDecision is 'reject' | 'approve' (both handled above); unreachable, but keeps the control-
  // flow analyzer satisfied without exposing a 'resume' entry point we do not implement.
  return fail(`internal: unhandled ack decision '${decision}'`);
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
    `Dependencies are PRE-INSTALLED in node_modules — do NOT run pnpm install, npm install, yarn, or any package manager; the L1 verifier runs against THIS exact toolchain and a drift detector guards it.`,
    `Make the smallest change that advances the goal. Do not touch tests or CI.`,
  ].join('\n');
}

/**
 * Materialize the stop_proof v1 artifact. This is the loop's whole point: `done` is a
 * *proof*, not a *claim*. Written by the deterministic shell only — never by the model —
 * so the result is reconstructable and auditable after the run.
 *
 * `l2` is null in L1_ONLY mode (buildStopProof emits the 'none' placeholder); otherwise it
 * carries the live judge model + mapped verdict + governor-computed reasoning_hash.
 */
function writeStopProof(
  repoRoot: string,
  runId: string,
  input: {
    l1Record: L1RunRecord;
    l2: { judge_model: string; verdict: 'pass' | 'fail' | 'inconclusive'; reasoning_hash: string } | null;
    decision: Decision;
    suspiciousCount: number;
    progressUnchanged: number;
    dollarSpent: number;
    costBasis: CostBasis;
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
    l2: input.l2,
    decision: input.decision,
    suspicious_count: input.suspiciousCount,
    progress_unchanged_rounds: input.progressUnchanged,
    dollar_spent: input.dollarSpent,
    cost_basis: input.costBasis,
    evidence_bundle_path: proofPath,
  });
  // Atomic: temp + fsync + rename — a partial proof on crash would be a "Done claim
  // without proof". writeFileAtomic also mkdirs .govern/.
  writeFileAtomic(proofPath, JSON.stringify(proof, null, 2) + '\n');
  return proofPath;
}

/**
 * Cost-basis provenance — Invariant 4 (estimate vs true-bill: clearly labeled, never
 * conflated). Ranks least-trustworthy-wins, so a run mixing sources is reported at the
 * weakest basis it touched:
 *   true_bill (0) — runtime reported a cost_usd field (most credible available signal; still
 *                   NOT invoice-reconciled until GATE-B — e.g. a relay's total_cost_usd counts)
 *   estimate  (1) — price-table estimated_cost_usd (public list prices, not an invoice)
 *   none      (2) — no cost signal at all (usage absent, or present with neither cost field)
 */
type CostBasis = 'true_bill' | 'estimate' | 'none';
const BASIS_RANK: Record<CostBasis, number> = { true_bill: 0, estimate: 1, none: 2 };
function worseBasis(a: CostBasis, b: CostBasis): CostBasis {
  return BASIS_RANK[a] >= BASIS_RANK[b] ? a : b;
}

/**
 * Pull cost/tokens out of the adapter usage line. ALWAYS invokes `apply` — even when the
 * usage line is entirely absent (basis 'none') — so the caller can record that the budget
 * breaker is uninstrumented. Returning silently on absent usage would leave spent_usd at 0
 * forever and the dollar breaker would never trip: that silence is the exact trap this must
 * surface. Basis: true-bill (cost_usd) preferred; else the estimate (estimated_cost_usd, a
 * SEPARATE field, never conflated with the true-bill); else 'none'.
 */
function accumulateCost(
  usage:
    | {
        cost_usd?: number;
        estimated_cost_usd?: number;
        input_tokens: number;
        output_tokens: number;
      }
    | undefined,
  apply: (usd: number, tokens: number, basis: CostBasis) => void,
): void {
  const tokens = usage ? usage.input_tokens + usage.output_tokens : 0;
  if (usage && typeof usage.cost_usd === 'number' && usage.cost_usd > 0) {
    // > 0 only: a runtime reporting cost_usd:0 (a relay self-report, or a genuine cache-hit
    // zero) is indistinguishable, and trusting 0 as true_bill would silently disable the budget
    // breaker. Fall through to estimate/none instead.
    apply(usage.cost_usd, tokens, 'true_bill');
    return;
  }
  // > 0 only, matching the true-bill branch above: a negative estimate (corrupt relay self-report)
  // must not roll back spent_usd via the apply callback. Fall through to 'none' instead.
  if (usage && typeof usage.estimated_cost_usd === 'number' && usage.estimated_cost_usd > 0) {
    apply(usage.estimated_cost_usd, tokens, 'estimate');
    return;
  }
  // No cost signal at all. Surface it — do NOT return silently. apply(0, ...) lets the
  // caller record a 'none' basis and warn that the dollar breaker is a no-op this run.
  apply(0, tokens, 'none');
}

/**
 * Warn once that cost is uncalibrated (GATE-B pending). Fired the first time an iteration's
 * cost basis is not a settled true-bill — either an estimate (price-table) or 'none' (no cost
 * signal, so the dollar breaker is a no-op). The caveat is also recorded durably as
 * cost_basis on the stop_proof; this stderr line is the live signal.
 */
function warnUncalibrated(warned: { value: boolean }, basis: CostBasis): void {
  if (warned.value) return;
  warned.value = true;
  const detail =
    basis === 'none'
      ? 'no cost signal at all (budget dollar-breaker is a no-op)'
      : 'no runtime true-bill; summed from estimated_cost_usd (public list prices)';
  console.error(
    `govern run: WARNING — cost is uncalibrated (${detail}). Recorded as cost_basis on the stop_proof; GATE-B (invoice reconciliation) not yet passed.`,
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
