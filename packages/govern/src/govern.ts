#!/usr/bin/env node
/**
 * govern — a governor for autonomous coding loops.
 *
 * The CLI is a thin deterministic shell. Every model-influenceable artifact is
 * filtered through deterministic gates (guards + verifiers) before it can move
 * state. The three subcommands:
 *
 *   init   scaffold loop-contract.yaml + STATE.toml + .govern/ (refuses overwrite)
 *   audit  static governance gate — exit 2 on errors (CI), 0 on warnings/no issues
 *   run    execute a loop under guards + verifiers (worktree-isolated, atomically persisted)
 */
import { program } from 'commander';

import { runInit } from './cmd/init.js';
import { runAudit } from './cmd/audit.js';
import { runRun, runAck, type RunOutcome } from './cmd/run.js';

program
  .name('govern')
  .description('A governor for autonomous coding loops — speed limiter, circuit breaker, done-as-proof.')
  .version('0.0.0');

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------
program
  .command('init')
  .description('Scaffold loop-contract.yaml + STATE.toml + .govern/ in the target repo.')
  .option('-p, --path <dir>', 'target directory', '.')
  .action((opts: { path?: string }) => {
    try {
      const res = runInit({ path: opts.path ?? '.' });
      console.log(`govern init: scaffolded loop in ${res.dir}`);
      console.log(`  contract: ${res.contractPath}`);
      console.log(`  state:    ${res.statePath}`);
      console.log(`  govern:   ${res.governDir}`);
      console.log(
        '\nNext: edit the TODOs in loop-contract.yaml, then `govern audit` then `govern run`.',
      );
      process.exit(0);
    } catch (err) {
      console.error(`govern init: ${(err as Error).message}`);
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------
program
  .command('audit <contract-path>')
  .description('Static governance audit of a loop-contract. Exit 2 = errors (CI gate).')
  .action((contractPath: string) => {
    let result;
    try {
      result = runAudit(contractPath);
    } catch (err) {
      // Parse / schema failure is a hard gate failure.
      console.error(`govern audit: failed to parse ${contractPath}: ${(err as Error).message}`);
      process.exit(2);
    }

    for (const issue of result.issues) {
      const tag = issue.severity === 'error' ? 'ERROR' : 'WARN ';
      const at = issue.path ? ` (${issue.path})` : '';
      const line = `[${tag}] ${issue.code}${at}: ${issue.message}`;
      if (issue.severity === 'error') {
        console.error(line);
      } else {
        console.error(line);
      }
    }

    if (result.hadErrors) {
      console.error(
        `govern audit: ${result.issues.filter((i) => i.severity === 'error').length} error(s) — CI gate FAILED.`,
      );
      process.exit(2);
    }
    if (result.hadWarnings) {
      console.error(
        `govern audit: passed with ${result.issues.filter((i) => i.severity === 'warning').length} warning(s).`,
      );
      process.exit(0);
    }
    console.log('govern audit: no issues.');
    process.exit(0);
  });

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------
program
  .command('run <contract-path>')
  .description('Execute a loop under guards + verifiers (worktree-isolated).')
  .option('-m, --maker <provider>', 'maker adapter: claude | codex (defaults to contract.maker.provider)')
  .action(async (contractPath: string, opts: { maker?: string }) => {
    let outcome: RunOutcome;
    try {
      outcome = await runRun(contractPath, opts.maker !== undefined ? { maker: opts.maker } : {});
    } catch (err) {
      console.error(`govern run: aborted — ${(err as Error).message}`);
      process.exit(1);
    }

    switch (outcome.kind) {
      case 'Done':
        console.log(
          `govern run: DONE — proof at ${outcome.proofPath} (${outcome.iterations} iteration(s), $${outcome.spentUsd.toFixed(4)} spent).`,
        );
        process.exit(0);
      case 'Halted':
        console.error(
          `govern run: HALTED — ${outcome.reason} (${outcome.iterations} iteration(s), $${outcome.spentUsd.toFixed(4)} spent).`,
        );
        process.exit(3);
      case 'Failed':
        console.error(
          `govern run: FAILED — ${outcome.reason} (${outcome.iterations} iteration(s), $${outcome.spentUsd.toFixed(4)} spent).`,
        );
        process.exit(1);
      default: {
        // Exhaustiveness guard — every RunOutcome kind is handled above.
        const _exhaustive: never = outcome;
        void _exhaustive;
        process.exit(1);
      }
    }
  });

// ---------------------------------------------------------------------------
// ack — human-ack a paused (AwaitingHuman) run.
// ---------------------------------------------------------------------------
program
  .command('ack <contract-path> <decision>')
  .description('Human-ack a paused run: reject (abort + clean worktree) | approve (accept diff).')
  .action((contractPath: string, decision: string) => {
    if (decision !== 'reject' && decision !== 'approve') {
      console.error(
        `govern ack: decision must be 'reject' or 'approve' (got '${decision}'); resume is not supported`,
      );
      process.exit(1);
    }
    let outcome: RunOutcome;
    try {
      outcome = runAck(contractPath, decision);
    } catch (err) {
      console.error(`govern ack: aborted — ${(err as Error).message}`);
      process.exit(1);
    }
    switch (outcome.kind) {
      case 'Done':
        console.log(
          `govern ack: APPROVED — proof at ${outcome.proofPath} (${outcome.iterations} iteration(s), $${outcome.spentUsd.toFixed(4)} spent).`,
        );
        process.exit(0);
      case 'Halted':
        console.error(
          `govern ack: ${outcome.reason} (${outcome.iterations} iteration(s), $${outcome.spentUsd.toFixed(4)} spent).`,
        );
        process.exit(3);
      case 'Failed':
        console.error(`govern ack: FAILED — ${outcome.reason}`);
        process.exit(1);
      default: {
        const _exhaustive: never = outcome;
        void _exhaustive;
        process.exit(1);
      }
    }
  });

program.parse();
