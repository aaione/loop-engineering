/**
 * @governor/adapter-claude — Claude Code adapter.
 *
 * Integration targets (verified present on Claude Code 2.x):
 *  - headless: `claude -p --output-format json --input-format text` — stdout is a single JSON
 *    object carrying `usage` (input/output/cache tokens) and `total_cost_usd`.
 *  - Stop hook: can BLOCK a stop (Ralph Loop's dependency).
 *  - worktree: `git worktree` via `-w/--worktree` + subagent `isolation: worktree`.
 *  - subagents: `.claude/agents/` + `--agents` JSON injection.
 *
 * Security: `shell:false` + argv array; the prompt goes through stdin (never argv), and
 * `worktree` is only the `cwd` option — neither is spliced into a command string, so there
 * is no command-injection surface. `cost_usd` is taken from the runtime's `total_cost_usd`
 * verbatim; if absent it is left undefined (never fabricated — trust boundary).
 */
import { spawn } from 'node:child_process';
import type { RuntimeAdapter, RunResult, CapabilityDescriptor, Usage } from '@governor/adapter';

export const CLAUDE_CAPABILITIES: CapabilityDescriptor = {
  headlessMode: 'full',
  hooks: ['PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop', 'SessionStart', 'UserPromptSubmit'],
  nativeScheduler: 'cron',
  sandbox: 'permission',
  worktree: 'git',
  subagent: 'native',
  memoryFile: 'CLAUDE.md',
  billingSignal: 'token',
};

/** Hard ceiling on a single headless run. */
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

function num(v: unknown): number | undefined {
  // Tokens and cost are never negative; a relay/proxy emitting bogus negative usage must not
  // perturb the cost math (would roll back spent_usd). Reject negatives outright.
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** Shape of `claude -p --output-format json`'s stdout (only the fields we read). */
interface RawClaudeOutput {
  total_cost_usd?: unknown;
  cost_usd?: unknown;
  usage?: Record<string, unknown> | null;
  result?: { usage?: Record<string, unknown> | null } | null;
}

/** Extract token usage + true cost from a parsed claude JSON object. Never fabricates. */
function extractUsage(obj: RawClaudeOutput): { usage: Usage | undefined; costUsd: number | undefined } {
  const rawUsage = obj.usage ?? obj.result?.usage;
  let usage: Usage | undefined;
  if (rawUsage && typeof rawUsage === 'object') {
    const input_tokens = num(rawUsage.input_tokens);
    const output_tokens = num(rawUsage.output_tokens);
    if (input_tokens !== undefined && output_tokens !== undefined) {
      usage = { input_tokens, output_tokens };
      const cr = num(rawUsage.cache_read_input_tokens ?? rawUsage.cache_read_tokens);
      if (cr !== undefined) usage.cache_read_tokens = cr;
      const cc = num(rawUsage.cache_creation_input_tokens ?? rawUsage.cache_creation_tokens);
      if (cc !== undefined) usage.cache_creation_tokens = cc;
    }
  }
  const costUsd = num(obj.total_cost_usd ?? obj.cost_usd);
  return { usage, costUsd };
}

export class ClaudeAdapter implements RuntimeAdapter {
  readonly id = 'claude';
  capabilities(): CapabilityDescriptor {
    return CLAUDE_CAPABILITIES;
  }

  async headless(prompt: string, worktree: string): Promise<RunResult> {
    const child = spawn(
      'claude',
      ['-p', '--output-format', 'json', '--input-format', 'text'],
      { cwd: worktree, shell: false, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    return new Promise<RunResult>((resolve) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill('SIGKILL');
        } catch {
          /* already dead */
        }
        settle({
          exit_code: 124,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr:
            Buffer.concat(stderrChunks).toString('utf8') + '\n[governor] claude headless timed out',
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
        settle({
          exit_code: 127,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8') + '\n' + String(err?.message ?? err),
        });
      });

      child.on('close', (code: number | null) => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        // Best-effort JSON parse. Failure => no usage/cost; the real exit code is still
        // reported (an absent usage cannot fool the trust ladder — L1 exit code governs).
        let parsed: RawClaudeOutput | undefined;
        try {
          parsed = JSON.parse(stdout) as RawClaudeOutput;
        } catch {
          parsed = undefined;
        }
        const { usage, costUsd } = parsed
          ? extractUsage(parsed)
          : { usage: undefined, costUsd: undefined };

        const result: RunResult = { exit_code: code ?? 1, stdout, stderr };
        if (usage) {
          if (costUsd !== undefined) usage.cost_usd = costUsd;
          result.usage = usage;
        } else if (costUsd !== undefined) {
          result.usage = { input_tokens: 0, output_tokens: 0, cost_usd: costUsd };
        }
        settle(result);
      });

      child.stdin?.on('error', () => {
        /* ignore broken pipe — close handler still fires */
      });
      try {
        child.stdin?.end(prompt);
      } catch {
        /* if stdin already gone, close handler resolves */
      }
    });
  }
}
