/**
 * Governor — trust-boundary core test suite (node:test, no framework deps).
 *
 * One entry point, one tsx loader. Covers every deterministic decision the model
 * is forbidden from touching: FSM transitions, the three circuit breakers, the
 * decide() trust-gradient aggregator, capability satisfaction, static audit, and
 * the progress hash. If any of these regresses, the deterministic shell is broken.
 *
 * Run: pnpm test  (builds packages first, then `node --test --import tsx`)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  transition,
  assertFsmInvariants,
  progressHash,
  type State,
} from '@governor/state';
import { runGuards, checkIteration, checkNoProgress, checkBudget } from '@governor/guards';
import { decide, canStop, type VerifierVerdict } from '@governor/verifier';
import { auditContract } from '@governor/contract';
import { satisfies } from '@governor/adapter';
import { CLAUDE_CAPABILITIES } from '@governor/adapter-claude';
import { CODEX_CAPABILITIES } from '@governor/adapter-codex';
import { makeSampleState, SAMPLE_CONTRACT } from '@governor/testkit';
import type { RuntimeAdapter } from '@governor/adapter';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
// Direct source import via tsx — the loop entry is not a separate package export,
// and importing the bundled CLI would trigger commander/process.exit. Source is the
// only way to exercise runRun() in isolation.
import { runRun } from '../packages/govern/src/cmd/run.js';

// --- fixtures ---------------------------------------------------------------
const PASS: VerifierVerdict = { kind: 'pass' };
const FAIL: VerifierVerdict = { kind: 'fail', reason: 'assert', category: 'assertion' };
const ENV_BROKEN: VerifierVerdict = {
  kind: 'inconclusive',
  reason: 'env_broken',
  message: 'x',
};
const TRANSIENT: VerifierVerdict = { kind: 'inconclusive', reason: 'transient', message: 'x' };

// =============================================================================
// FSM — the state machine is the spine of the deterministic shell.
// =============================================================================
test('FSM: Init -> Running is the only legal start', () => {
  const r = transition('Init', 'StartRun');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.next, 'Running');
});

test('FSM: terminals (Done/Failed) have no exits', () => {
  assert.equal(transition('Done', 'CanStop').ok, false);
  assert.equal(transition('Done', 'IterDone').ok, false);
  assert.equal(transition('Failed', 'StartRun').ok, false);
});

test('FSM: halted cannot auto-resume (must pass through human ack)', () => {
  // The Noor/determinism invariant: a guard-killed run never silently restarts.
  assert.equal(transition('Halted', 'StartRun').ok, false);
  assert.equal(transition('Halted', 'HumanAckResume').ok, false); // Halted has no exits at all
  // Resume is only legal from AwaitingHuman.
  assert.equal(transition('AwaitingHuman', 'HumanAckResume').ok, true);
});

test('FSM: full happy-path Init -> ... -> Done', () => {
  let s: State['status'] = 'Init';
  for (const [evt, want] of [
    ['StartRun', 'Running'],
    ['EnterVerifyL1', 'VerifyL1'],
    ['EnterVerifyL2', 'VerifyL2'],
    ['CanStop', 'Done'],
  ] as const) {
    const r = transition(s, evt);
    assert.equal(r.ok, true, `${s} -${evt}-> should be legal`);
    if (r.ok) s = r.next;
    assert.equal(s, want);
  }
});

test('FSM: no "MakerClaimsDone" event can exist anywhere', () => {
  // The brand defense at the FSM layer: the maker's self-report is not an event.
  // assertFsmInvariants throws if any status lists such an event.
  assertFsmInvariants();
});

// =============================================================================
// Guards — the three circuit breakers (iteration / no-progress / budget).
// =============================================================================
test('guards: iteration cap trips when current >= cap', () => {
  const s = makeSampleState({ iteration: { current: 50, cap: 50 } });
  assert.equal(checkIteration(s, SAMPLE_CONTRACT).tripped, true);
  assert.equal(
    (checkIteration(s, SAMPLE_CONTRACT) as { reason: string }).reason,
    'iteration_cap',
  );
});

test('guards: no-progress trips when streak >= window', () => {
  const s = makeSampleState({
    work_state: {
      progress_hash: null,
      no_progress_streak: 3, // SAMPLE_CONTRACT.budget.no_progress_window === 3
      completed: [],
      todo: [],
      repeated_errors: [],
    },
  });
  assert.equal(checkNoProgress(s, SAMPLE_CONTRACT).tripped, true);
});

test('guards: budget trips when spent >= cap', () => {
  const s = makeSampleState({ budget: { spent_usd: 5, cap_usd: 5, spent_tokens: 0, last_billing_sync_at: null } });
  assert.equal(checkBudget(s, SAMPLE_CONTRACT).tripped, true);
});

test('guards: runGuards returns first trip in deterministic order (iteration first)', () => {
  const s = makeSampleState({
    iteration: { current: 99, cap: 50 }, // iteration trips
    budget: { spent_usd: 99, cap_usd: 5, spent_tokens: 0, last_billing_sync_at: null }, // budget would too
  });
  const v = runGuards(s, SAMPLE_CONTRACT);
  assert.equal(v.tripped, true);
  if (v.tripped) assert.equal(v.reason, 'iteration_cap');
});

test('guards: nothing trips on a fresh state', () => {
  assert.equal(runGuards(makeSampleState(), SAMPLE_CONTRACT).tripped, false);
});

// =============================================================================
// decide() — the trust-gradient aggregator and ONLY evidence minter.
// =============================================================================
test('decide: L1_AND_L2 both pass -> can_stop + branded evidence', () => {
  const d = decide(PASS, PASS, 'L1_AND_L2');
  assert.equal(d.can_stop, true);
  assert.ok(d.evidence, 'evidence must be minted when can_stop');
  assert.equal(canStop(d.evidence!), true);
});

test('decide: L1_ONLY passes with l1 alone (dogfood path)', () => {
  const d = decide(PASS, null, 'L1_ONLY');
  assert.equal(d.can_stop, true);
  assert.ok(d.evidence);
});

test('decide: env_broken on EITHER side halts symmetrically (Noor defense)', () => {
  assert.equal(decide(ENV_BROKEN, PASS).halt, 'env_broken');
  assert.equal(decide(PASS, ENV_BROKEN).halt, 'env_broken');
});

test('decide: transient blocks stopping but does NOT halt', () => {
  const d = decide(TRANSIENT, PASS);
  assert.equal(d.can_stop, false);
  assert.equal(d.halt, undefined);
});

test('decide: suspicious when L1 fails but L2 passes (second-optimist)', () => {
  const d = decide(FAIL, PASS, 'L1_AND_L2');
  assert.equal(d.suspicious, true);
  assert.equal(d.halt, 'l1_l2_disagree');
});

test('decide: a lone L1 pass does NOT stop in L1_AND_L2 mode', () => {
  // This is the whole point: L1 alone can't mint a stop. Evidence requires both.
  const d = decide(PASS, FAIL, 'L1_AND_L2');
  assert.equal(d.can_stop, false);
  assert.equal(d.evidence, undefined);
});

// =============================================================================
// satisfies() — capability gate (refuse, never silently degrade).
// =============================================================================
test('satisfies: claude meets headlessMode:full it declares', () => {
  assert.equal(satisfies(CLAUDE_CAPABILITIES, { headlessMode: 'full' }), true);
});

test('satisfies: codex sandbox os_level meets full', () => {
  assert.equal(satisfies(CODEX_CAPABILITIES, { sandbox: 'full' }), true);
});

// =============================================================================
// auditContract — static governance gate (CI exit 2 semantics).
// =============================================================================
test('audit: SAMPLE_CONTRACT is clean (0 errors)', () => {
  const { issues } = auditContract(SAMPLE_CONTRACT);
  const errors = issues.filter((i) => i.severity === 'error');
  assert.equal(errors.length, 0, `unexpected errors: ${JSON.stringify(errors)}`);
});

test('audit: high blast radius with no human_gate is an error', () => {
  const bad = {
    ...SAMPLE_CONTRACT,
    constraints: { ...SAMPLE_CONTRACT.constraints, blast_radius: 'high' as const },
    human_gate: false,
  };
  const { issues } = auditContract(bad);
  assert.ok(
    issues.some((i) => i.code === 'constraints.high_blast_radius_requires_human_gate'),
  );
});

test('audit: high blast radius with uncovered forbidden_paths is an error', () => {
  const bad = {
    ...SAMPLE_CONTRACT,
    constraints: {
      ...SAMPLE_CONTRACT.constraints,
      blast_radius: 'high' as const,
      forbidden_paths: ['docs/**'], // no tests/CI/migrations/CONVENTIONS
    },
    human_gate: true,
  };
  const { issues } = auditContract(bad);
  assert.ok(
    issues.some((i) => i.code === 'constraints.high_blast_radius_uncovered_forbidden_paths'),
  );
});

test('audit: L1_ONLY done_when is legal', () => {
  const ok = { ...SAMPLE_CONTRACT, stop_conditions: { ...SAMPLE_CONTRACT.stop_conditions, done_when: 'L1.all_pass' as const } };
  const { issues } = auditContract(ok);
  assert.ok(!issues.some((i) => i.code === 'stop_conditions.illegal_done_when'));
});

// =============================================================================
// progressHash — governor-computed, must be stable + diff-sensitive.
// =============================================================================
test('progressHash: deterministic for identical input', () => {
  const ws = makeSampleState().work_state;
  assert.equal(progressHash(ws, 'diff-aaa'), progressHash(ws, 'diff-aaa'));
});

test('progressHash: changes when the diff changes (no-progress signal integrity)', () => {
  const ws = makeSampleState().work_state;
  assert.notEqual(progressHash(ws, 'diff-aaa'), progressHash(ws, 'diff-bbb'));
});

// =============================================================================
// run loop — end-to-end orchestration (the one runnable check the ponytail rule
// demands for non-trivial logic). Proves guards -> maker -> L1 -> decide -> proof ->
// transition actually wire together, with a stub adapter + a real isolated git repo.
// =============================================================================
function setupTempRepo(): { repo: string; sha: string; cleanup: () => void } {
  const repo = mkdtempSync(nodePath.join(os.tmpdir(), 'govern-it-'));
  const g = (args: string[]): void => {
    execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'ignore', 'ignore'] });
  };
  g(['init', '-q']);
  g(['config', 'user.email', 'it@test.local']);
  g(['config', 'user.name', 'IT']);
  writeFileSync(nodePath.join(repo, 'README.md'), 'seed\n');
  g(['add', '-A']);
  g(['commit', '-q', '-m', 'seed']);
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repo,
    encoding: 'utf8',
  }).trim();
  return { repo, sha, cleanup: () => rmSync(repo, { recursive: true, force: true }) };
}

/** Stub maker: returns a constant diff, never costs. Satisfies headlessMode:full. */
const STUB_ADAPTER: RuntimeAdapter = {
  id: 'stub',
  capabilities: () => CLAUDE_CAPABILITIES,
  headless: async () => ({ exit_code: 0, stdout: 'STUB DIFF', stderr: '' }),
};

function writeContract(repo: string, sha: string, l1Cmd: string, opts: {
  noProgressWindow: number;
  iterationCap: number;
}): string {
  const c = nodePath.join(repo, 'loop-contract.yaml');
  const yaml = [
    'goal:',
    '  natural_language: advance the stub goal',
    'constraints:',
    '  blast_radius: low',
    '  forbidden_paths: []',
    'maker:',
    '  model: stub',
    '  provider: test',
    'checker:',
    '  model: stub',
    '  provider: test',
    '  read_only: true',
    '  independent_context: true',
    '  different_family: true',
    'verifiers:',
    '  L1:',
    `    cmd: ${JSON.stringify(l1Cmd)}`,
    `    test_frozen_at: '${sha}'`,
    '  L2:',
    '    model: stub',
    '    acceptance_criteria: unused in L1_ONLY',
    'stop_conditions:',
    "  done_when: 'L1.all_pass'",
    '  halt_on:',
    '    - iteration_cap',
    '    - no_progress',
    '    - budget_exceeded',
    '    - env_broken',
    'budget:',
    '  usd: 5',
    `  iteration_cap: ${opts.iterationCap}`,
    `  no_progress_window: ${opts.noProgressWindow}`,
    'human_gate: false',
    'capabilities:',
    '  required:',
    '    headlessMode: full',
    '',
  ].join('\n');
  writeFileSync(c, yaml, 'utf8');
  return c;
}

test('run loop: stub maker + passing L1 -> Done + stop_proof artifact', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const contractPath = writeContract(repo, sha, 'true', {
      noProgressWindow: 3,
      iterationCap: 3,
    });
    const outcome = await runRun(contractPath, { adapter: STUB_ADAPTER });
    assert.equal(outcome.kind, 'Done', `expected Done, got ${JSON.stringify(outcome)}`);
    if (outcome.kind !== 'Done') return;
    assert.ok(existsSync(outcome.proofPath), 'stop proof file must exist');
    const proof = JSON.parse(readFileSync(outcome.proofPath, 'utf8'));
    assert.equal(proof.schema_version, 1);
    assert.equal(proof.can_stop, true);
    assert.equal(proof.l1.exit_code, 0, 'proof must carry the real L1 exit code');
    assert.equal(proof.l1.cmd, 'true');
    assert.equal(proof.l2.judge_model, 'none', 'M0 placeholder for L2');
  } finally {
    cleanup();
  }
});

test('run loop: constant diff + failing L1 -> Halted on no_progress', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const contractPath = writeContract(repo, sha, 'false', {
      noProgressWindow: 2,
      iterationCap: 9,
    });
    const outcome = await runRun(contractPath, { adapter: STUB_ADAPTER });
    assert.equal(outcome.kind, 'Halted', `expected Halted, got ${JSON.stringify(outcome)}`);
    if (outcome.kind !== 'Halted') return;
    assert.match(outcome.reason, /no_progress/);
  } finally {
    cleanup();
  }
});
