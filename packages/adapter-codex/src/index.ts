/**
 * @governor/adapter-codex — Codex CLI adapter.
 *
 * Integration targets (verified on Codex 0.140):
 *  - headless: `codex exec --json` (CI-friendly, `--output-schema`)
 *  - sandbox: OS-level (seatbelt/Landlock + seccomp) — strongest of the runtimes
 *  - worktree: built-in ephemeral worktree
 *  - subagents: `~/.codex/agents/` (this machine has verifier.toml model=gpt-5.5 + critic.toml
 *    read-only) — the heterogeneous L2 verifier is already partly covered by the Codex ecosystem,
 *    which thins Governor's differentiation here.
 *  - automations: `~/.codex/automations/automation.toml` = RRULE cron, NO verify/budget/progress.
 *
 * headless contract (verified on `codex exec --json` 0.140):
 *  - `--json` streams JSONL events to stdout; the prompt is read from stdin (passing the prompt
 *    via argv would be a command-injection vector, so we never do that — stdin only).
 *  - `turn.completed` carries the canonical usage object:
 *      { input_tokens, output_tokens, cached_input_tokens, reasoning_output_tokens }
 *    There is NO cost_usd in the event stream — `cost_usd` is left undefined rather than
 *    fabricated (the trust boundary forbids inventing billing data; see Governor P-trust).
 *    `cached_input_tokens` maps to Usage.cache_read_tokens (same semantics: cache-hit reads).
 *  - `--skip-git-repo-check` keeps us runnable from Governor's scratch/worktree dirs.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { RuntimeAdapter, RunResult, CapabilityDescriptor, Usage } from '@governor/adapter';
import { estimateCost } from '@governor/adapter';

export const CODEX_CAPABILITIES: CapabilityDescriptor = {
  headlessMode: 'full',
  hooks: ['PreToolUse', 'PostToolUse', 'Stop'],
  nativeScheduler: 'cron',
  sandbox: 'os_level',
  worktree: 'builtin',
  subagent: 'native',
  memoryFile: 'AGENTS.md',
  billingSignal: 'token',
};

/** Hard ceiling on a single headless run. Codex CLI itself can loop forever in agentic mode. */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Parse a Codex `--json` JSONL stream into the last `turn.completed` usage we saw.
 * Codex emits one `turn.completed` per agent turn; we take the most recent (final totals).
 * Returns undefined if no usage-bearing event was found — we never fabricate numbers.
 */
function extractUsage(jsonl: string): Usage | undefined {
  let last: Usage | undefined;
  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let evt: unknown;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      continue; // a malformed line never aborts the whole parse
    }
    if (typeof evt !== 'object' || evt === null) continue;
    const e = evt as { type?: string; model?: string; usage?: Record<string, unknown> };
    if (e.type === 'turn.completed' && e.usage && typeof e.usage === 'object') {
      const u = e.usage;
      const input_tokens = num(u.input_tokens);
      const output_tokens = num(u.output_tokens);
      if (input_tokens === undefined || output_tokens === undefined) continue;
      const usage: Usage = { input_tokens, output_tokens };
      // Codex/gpt-5 reasoning_output_tokens are billable at the OUTPUT rate and are NOT folded
      // into output_tokens by the runtime — without this every codex run undercounts spend and
      // the budget breaker trips late (runaway-cost risk on unattended codex runs).
      const reasoning = num(u.reasoning_output_tokens);
      if (reasoning !== undefined) usage.output_tokens = output_tokens + reasoning;
      // Codex reports cache-hit reads as cached_input_tokens.
      const cached = num(u.cached_input_tokens);
      if (cached !== undefined) usage.cache_read_tokens = cached;
      // Price-table estimate (public list prices) — distinct from any true-bill; absent when the
      // table has no entry for the model rather than fabricated. Use the REAL model the event
      // reports (longest-prefix match resolves a gpt-5-* id correctly) rather than a hardcoded
      // 'codex', which would always collapse to the coarse codex entry and ignore cache pricing.
      const model = typeof e.model === 'string' && e.model.length > 0 ? e.model : 'codex';
      const est = estimateCost(usage, model);
      if (est !== undefined) usage.estimated_cost_usd = est;
      last = usage;
    }
  }
  return last;
}

function num(v: unknown): number | undefined {
  // Tokens and cost are never negative; a relay/proxy emitting bogus negative usage must not
  // perturb the cost math (would roll back spent_usd). Reject negatives outright.
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

export class CodexAdapter implements RuntimeAdapter {
  readonly id = 'codex';
  capabilities(): CapabilityDescriptor {
    return CODEX_CAPABILITIES;
  }

  async headless(prompt: string, worktree: string): Promise<RunResult> {
    // shell:false + argv array => the worktree path and prompt never touch a shell, so no
    // command injection is possible. The prompt goes through stdin, not argv.
    const child: ChildProcess = spawn(
      'codex',
      ['exec', '--json', '--skip-git-repo-check', '-'],
      { cwd: worktree, shell: false, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    return new Promise<RunResult>((resolve) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        // Hard stop: SIGKILL the whole tree so an agentic Codex can't outrun the budget.
        try {
          child.kill('SIGKILL');
        } catch {
          /* already dead */
        }
        settle({
          exit_code: 124, // conventional timeout exit (matches `timeout(1)`)
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8') + '\n[governor] codex headless timed out',
        });
      }, DEFAULT_TIMEOUT_MS);

      function settle(result: RunResult): void {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      }

      child.stdout?.on('data', (c: Buffer) => stdoutChunks.push(c));
      child.stderr?.on('data', (c: Buffer) => stderrChunks.push(c));

      child.on('error', (err: Error) => {
        // spawn failure (e.g. codex not on PATH) — deterministic, non-fatal to the loop.
        settle({
          exit_code: 127,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr:
            Buffer.concat(stderrChunks).toString('utf8') +
            '\n' +
            String(err?.message ?? err),
        });
      });

      child.on('close', (code: number | null) => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        // Parse usage from the JSONL event stream. Failure to parse => no usage field set; we
        // still report the real exit code (maker self-report never suffices to stop anyway,
        // so an absent usage cannot fool the trust ladder — it just costs Governor a signal).
        const usage = extractUsage(stdout);
        // exactOptionalPropertyTypes: build the object conditionally so we never assign
        // `usage: undefined` to an optional field.
        const result: RunResult = {
          exit_code: code ?? 1,
          stdout,
          stderr,
        };
        if (usage) result.usage = usage;
        settle(result);
      });

      // Feed the prompt and close stdin so Codex knows the turn is complete.
      child.stdin?.on('error', () => {
        /* ignore broken pipe — the close handler still fires */
      });
      try {
        child.stdin?.end(prompt);
      } catch {
        /* if stdin already gone, close handler will resolve */
      }
    });
  }
}
