/**
 * L1CmdVerifier — the deterministic, non-gameable verifier.
 *
 * Trust-gradient anchor: L1 is the *exit code* (the thing the model cannot argue
 * with). It runs a frozen command from the contract inside the isolated worktree
 * and reports only the process exit code. The model has no influence on this
 * verdict — it neither authors the command nor supplies input to it.
 *
 * Evidence policy: `evaluate()` returns a bare `VerifierVerdict`. It does NOT mint
 * `VerifierEvidence` — only `decide()` (in index.ts) mints evidence, after merging
 * the L2 signal. A lone L1 pass therefore can never stop the loop.
 *
 * Security posture (command injection):
 *   - `cmd` comes from the *contract* (trusted, frozen at contract load) and is
 *     run via `sh -c`. Contracts express shell commands; this is intentional.
 *   - `worktree` comes from *runtime* (untrusted-ish) and is NEVER spliced into
 *     the command string — it is passed only as `spawnSync`'s `cwd` option. The
 *     process inherits it as its working directory; no string concatenation.
 *   - No other runtime field reaches the command line.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';

import type { Verifier, VerifierContext, VerifierVerdict } from './index.js';

/** A record of the most recent L1 run, for stop_proof assembly. Set by `evaluate()`. */
export interface L1RunRecord {
  exitCode: number;
  /** ISO timestamp captured by the deterministic shell immediately before spawn. */
  ranAt: string;
  cmd: string;
}

/** Configuration for an L1 verifier. `cmd` is the frozen, trusted test command. */
export interface L1CmdVerifierConfig {
  /** Stable identifier for this verifier (used in stop_proof). */
  id: string;
  /** The frozen shell command from the contract. Trusted source. */
  cmd: string;
  /**
   * git-sha / freeze point at which `cmd` was pinned. Carried for provenance;
   * the deterministic shell injects `ran_at` separately at run time.
   */
  test_frozen_at: string;
  /** Optional max runtime in ms. Defaults to 10 minutes. */
  timeoutMs?: number;
}

/** Failure category inferred from stderr, for telemetry / halt classification. */
type L1FailCategory = 'assertion' | 'compile' | 'lint';

/** Classifier for non-zero exits: best-effort, never throws. */
function classifyStderr(stderr: string): L1FailCategory {
  const s = stderr.toLowerCase();
  if (
    /(^|\n)(error\[e\d|error ts\d|error:|cannot find module|syntax error|expected .+, found)/.test(
      s,
    ) ||
    /\.rs:\d+:\d+:\s+error/.test(s) ||
    /tsc?\([\d.]+\)\s*error/.test(s)
  ) {
    return 'compile';
  }
  if (/(eslint|prettier|flake8|ruff|pylint|golangci|tsserver|lint)/.test(s)) {
    return 'lint';
  }
  return 'assertion';
}

/** L1 run outcome. `code === 0` ⇒ pass; anything else ⇒ fail. */
interface L1RunResult {
  code: number;
  stderr: string;
  timedOut: boolean;
}

/**
 * Minimal env ALLOWLIST for L1. L1 is the trust anchor and runs the contract command inside a
 * maker-writable worktree. A maker that cannot pass L1 honestly will try to forge an exit 0 — and
 * the single most direct forge vector is a loader/interceptor env var: NODE_OPTIONS=--require
 * <worktree>/evil.js, NODE_PATH=<worktree>, LD_PRELOAD / DYLD_INSERT_LIBRARIES, BASH_ENV, or an
 * npm_config_* key that npm/pnpm translate into NODE_OPTIONS. Any of these lets maker-planted code
 * preload into the L1 process and process.exit(0), which mints genuine VerifierEvidence (defeating
 * the whole trust gradient — exactly the threat the docstring above promises to block).
 *
 * The defense is an ALLOWLIST, not inherit-and-deny: a denylist can never anticipate the next Node
 * loader flag or vendor interceptor var (NODE_OPTIONS was the gap here). We pass through ONLY the
 * vars a CLI needs to resolve and run, and drop EVERYTHING else — secrets AND every loader/
 * interceptor vector. P5: if a contract command genuinely needs a stripped var, the contract
 * author sets it inline in the command; L1 fails loudly rather than inherit an injection surface.
 */
const L1_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LANGUAGE',
  'TZ',
  'SHELL',
  'TERM',
  'SYSTEMROOT', // Windows: needed to locate system DLLs
  'TMPDIR',
  'TMP',
  'TEMP',
  'PNPM_HOME', // pnpm global-bin resolution (host-level; not maker-injectable from the worktree)
  'NVM_DIR', // node version-manager resolution (host-level)
  'NO_COLOR', // honored by many CLIs to disable ANSI; harmless
]);

function isL1EnvAllowed(key: string): boolean {
  if (L1_ENV_ALLOWLIST.has(key)) return true;
  // The LC_* family (LC_ALL, LC_CTYPE, LC_MESSAGES, ...) is open-ended; allow the whole prefix so
  // locale stays intact without enumerating every member.
  return key.startsWith('LC_');
}

/**
 * Build an allowlisted env for L1 (see L1_ENV_ALLOWLIST). Drops every secret AND every loader/
 * interceptor vector, keeping only what a CLI needs to resolve and run.
 */
function sanitizedL1Env(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (!isL1EnvAllowed(k)) continue;
    env[k] = v;
  }
  return env;
}

/**
 * Run `cmd` via `sh -c` with `cwd` as the working directory, blocking until the
 * process exits or the timeout elapses. Throws on spawn failure (binary missing,
 * unreadable cwd) — callers map that to env_broken. A non-zero exit is NOT a throw.
 */
function runShellSync(cmd: string, cwd: string, timeoutMs: number): L1RunResult {
  const res = spawnSync('sh', ['-c', cmd], {
    cwd,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: sanitizedL1Env(),
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    encoding: 'utf8',
  });

  const stderr = typeof res.stderr === 'string' ? res.stderr : '';

  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === 'ETIMEDOUT') {
      return { code: -1, stderr, timedOut: true };
    }
    throw res.error;
  }

  if (res.signal && res.status === null) {
    return { code: -1, stderr, timedOut: true };
  }

  return { code: res.status ?? -1, stderr, timedOut: false };
}

/**
 * L1 verifier: run the contract's frozen command and read its exit code.
 *
 * Verdict mapping (deterministic, model-blind):
 *   exit 0       -> pass (bare verdict; evidence minted later by decide())
 *   exit != 0    -> fail (category inferred from stderr; never halts on its own)
 *   spawn error  -> inconclusive env_broken (binary/cwd broken; NO retry)
 *   timeout      -> inconclusive env_broken (hung env; NO retry — Noor case)
 */
export class L1CmdVerifier implements Verifier {
  readonly level = 'L1_deterministic' as const;
  readonly id: string;
  private readonly cmd: string;
  private readonly testFrozenAt: string;
  private readonly timeoutMs: number;

  /** Most recent run record; read by the deterministic shell to assemble stop_proof. */
  lastRun: L1RunRecord | null = null;

  constructor(config: L1CmdVerifierConfig) {
    this.id = config.id;
    this.cmd = config.cmd;
    this.testFrozenAt = config.test_frozen_at;
    this.timeoutMs = config.timeoutMs ?? 10 * 60 * 1000;
  }

  /** Provenance accessor for stop_proof assembly (frozen-at ref). */
  get frozenAt(): string {
    return this.testFrozenAt;
  }

  evaluate(ctx: VerifierContext): VerifierVerdict {
    // Guard: worktree must exist and be readable. Invalid cwd is env_broken, not a diff failure.
    try {
      accessSync(ctx.worktree, constants.R_OK);
    } catch (e) {
      return {
        kind: 'inconclusive',
        reason: 'env_broken',
        message: `worktree not accessible: ${ctx.worktree} (${(e as Error).message})`,
      };
    }

    // Deterministic shell injects ran_at immediately before spawn — never the model.
    const ranAt = new Date().toISOString();

    let result: L1RunResult;
    try {
      result = runShellSync(this.cmd, ctx.worktree, this.timeoutMs);
    } catch (e) {
      return {
        kind: 'inconclusive',
        reason: 'env_broken',
        message: `failed to spawn command: ${(e as Error).message}`,
      };
    }

    this.lastRun = { exitCode: result.code, ranAt, cmd: this.cmd };

    if (result.timedOut) {
      return {
        kind: 'inconclusive',
        reason: 'env_broken',
        message: `command timed out after ${this.timeoutMs}ms`,
      };
    }

    if (result.code === 0) {
      return { kind: 'pass' };
    }

    const category = classifyStderr(result.stderr);
    const reason =
      result.stderr.trim().length > 0
        ? result.stderr.trim().split('\n').slice(-3).join('\n').slice(0, 2000)
        : `command exited with code ${result.code}`;

    return { kind: 'fail', reason, category };
  }
}
