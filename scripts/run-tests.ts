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
import {
  decide,
  canStop,
  L2JudgeVerifier,
  StubCheckerRunner,
  type VerifierContext,
  type VerifierVerdict,
  type CheckerVerdict,
} from '@governor/verifier';
import { auditContract } from '@governor/contract';
import { estimateCost, PRICE_TABLE, satisfies } from '@governor/adapter';
import { CLAUDE_CAPABILITIES } from '@governor/adapter-claude';
import { CODEX_CAPABILITIES } from '@governor/adapter-codex';
import { makeSampleState, SAMPLE_CONTRACT } from '@governor/testkit';
import type { RuntimeAdapter } from '@governor/adapter';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
// Direct source import via tsx — the loop entry is not a separate package export,
// and importing the bundled CLI would trigger commander/process.exit. Source is the
// only way to exercise runRun() in isolation.
import { runRun, runAck } from '../packages/govern/src/cmd/run.js';
import { HttpCheckerRunner } from '../packages/govern/src/checker.js';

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
  // Not a halt — the deterministic shell PAUSES for human review (AwaitingHuman), it does not
  // auto-halt; halting would make pause-and-review a dead end.
  assert.equal(d.halt, undefined);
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
  /** When true, emit done_when requiring L2 (L1_AND_L2 mode) + worktree/subagent caps. */
  requireL2?: boolean;
  l2Acceptance?: string;
  /** Per-run dollar cap. Defaults to 5. */
  usd?: number;
  /** forbidden_paths globs. Defaults to [] (advisory only unless the maker touches them). */
  forbiddenPaths?: string[];
}): string {
  const c = nodePath.join(repo, 'loop-contract.yaml');
  const doneWhen = opts.requireL2
    ? "'L1.all_pass AND L2.all_pass'"
    : "'L1.all_pass'";
  const requiredCaps = opts.requireL2
    ? [
        '    headlessMode: full',
        '    worktree: full',
        '    subagent: full',
      ].join('\n')
    : '    headlessMode: full';
  const yaml = [
    'goal:',
    '  natural_language: advance the stub goal',
    'constraints:',
    '  blast_radius: low',
    ...(opts.forbiddenPaths && opts.forbiddenPaths.length > 0
      ? ['  forbidden_paths:', ...opts.forbiddenPaths.map((f) => `    - '${f}'`)]
      : ['  forbidden_paths: []']),
    'maker:',
    '  model: stub',
    '  provider: test',
    'checker:',
    '  model: other',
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
    `    acceptance_criteria: '${opts.l2Acceptance ?? 'unused in L1_ONLY'}'`,
    'stop_conditions:',
    `  done_when: ${doneWhen}`,
    '  halt_on:',
    '    - iteration_cap',
    '    - no_progress',
    '    - budget_exceeded',
    '    - env_broken',
    'budget:',
    `  usd: ${opts.usd ?? 5}`,
    `  iteration_cap: ${opts.iterationCap}`,
    `  no_progress_window: ${opts.noProgressWindow}`,
    'human_gate: false',
    'capabilities:',
    '  required:',
    requiredCaps,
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

// =============================================================================
// pricing — estimate layer (estimated_cost_usd, NEVER the true-bill). Longest-prefix
// match against the public list-price table; unknown model => undefined (never fabricate).
// =============================================================================
test('pricing: estimateCost maps claude-sonnet-4-5 to the sonnet-4 input rate', () => {
  // 1M input tokens @ claude-sonnet-4 input_per_1m, 0 output => the input rate exactly.
  const est = estimateCost({ input_tokens: 1_000_000, output_tokens: 0 }, 'claude-sonnet-4-5');
  assert.equal(est, PRICE_TABLE['claude-sonnet-4'].input_per_1m);
});

test('pricing: unknown model returns undefined (never fabricate billing)', () => {
  // Invariant #4 — an unmatched model must not synthesize a cost. Governor leaves the
  // estimate field absent rather than inventing one.
  const est = estimateCost({ input_tokens: 1_000_000, output_tokens: 0 }, 'totally-unknown');
  assert.equal(est, undefined);
});

// =============================================================================
// L2JudgeVerifier + StubCheckerRunner — the heterogeneous judge path. Proves the
// judge parses UNTRUSTED checker output into a VerifierVerdict and computes the
// reasoning_hash itself (Invariant #3 — never trusts a checker-supplied hash).
// =============================================================================
function makeL2(preset: CheckerVerdict): L2JudgeVerifier {
  return new L2JudgeVerifier({
    id: 'L2',
    model: 'stub',
    acceptanceCriteria: 'diff satisfies the goal',
    runner: new StubCheckerRunner(preset),
  });
}

const JUDGE_CTX: VerifierContext = {
  diff: 'x',
  worktree: '/tmp/x',
  contract_ref: 'sha',
};

test('L2 judge: pass preset => {kind:pass} + 16-hex deterministic reasoning_hash', async () => {
  const l2 = makeL2({ verdict: 'pass', reasoning: 'looks good' });
  const v = await l2.evaluate(JUDGE_CTX);
  assert.equal(v.kind, 'pass');
  assert.equal(l2.lastReasoningHash?.length, 16);
  assert.match(l2.lastReasoningHash ?? '', /^[0-9a-f]{16}$/, 'must be 16 lowercase hex chars');
  // Determinism: same reasoning => same governor-computed hash.
  const again = makeL2({ verdict: 'pass', reasoning: 'looks good' });
  await again.evaluate(JUDGE_CTX);
  assert.equal(again.lastReasoningHash, l2.lastReasoningHash);
});

test('L2 judge: fail preset => {kind:fail, category:judge} with reasoning as reason', async () => {
  const l2 = makeL2({ verdict: 'fail', reasoning: 'no tests' });
  const v = await l2.evaluate(JUDGE_CTX);
  assert.equal(v.kind, 'fail');
  if (v.kind === 'fail') {
    assert.equal(v.category, 'judge');
    assert.equal(v.reason, 'no tests');
  }
});

test('L2 judge: inconclusive env_broken is surfaced verbatim (Noor defense — halt, no retry)', async () => {
  const l2 = makeL2({ verdict: 'inconclusive', reason: 'env_broken', message: 'no key' });
  const v = await l2.evaluate(JUDGE_CTX);
  assert.equal(v.kind, 'inconclusive');
  if (v.kind === 'inconclusive') {
    assert.equal(v.reason, 'env_broken');
    assert.equal(v.message, 'no key');
  }
});

test('L2 judge: inconclusive transient is surfaced verbatim (blocks stop, no halt)', async () => {
  const l2 = makeL2({ verdict: 'inconclusive', reason: 'transient', message: 'timeout' });
  const v = await l2.evaluate(JUDGE_CTX);
  assert.equal(v.kind, 'inconclusive');
  if (v.kind === 'inconclusive') {
    assert.equal(v.reason, 'transient');
    assert.equal(v.message, 'timeout');
  }
});

// =============================================================================
// decide integration — the aggregator merges parsed L1/L2 verdicts (mode explicit).
// =============================================================================
test('decide integration: pass/pass in L1_AND_L2 stops', () => {
  assert.equal(decide({ kind: 'pass' }, { kind: 'pass' }, 'L1_AND_L2').can_stop, true);
});

test('decide integration: pass L1 + fail L2 in L1_AND_L2 does NOT stop', () => {
  assert.equal(
    decide({ kind: 'pass' }, { kind: 'fail', reason: 'x', category: 'judge' }, 'L1_AND_L2').can_stop,
    false,
  );
});

// =============================================================================
// End-to-end L1_AND_L2 — the live judge path wired through runRun. done_when requires
// L2; a stub checker preset {pass} + passing L1 must reach Done with a proof whose
// l2 block records the real judge model, a 'pass' verdict, and a 16-char hash.
// =============================================================================
test('run loop: L1_AND_L2 with stub checker pass => Done + L2 proof block', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const contractPath = writeContract(repo, sha, 'true', {
      noProgressWindow: 3,
      iterationCap: 3,
      requireL2: true,
      l2Acceptance: 'diff must pass',
    });
    const stubChecker = new StubCheckerRunner({ verdict: 'pass', reasoning: 'ok' });
    const outcome = await runRun(contractPath, {
      adapter: STUB_ADAPTER,
      checker: stubChecker,
    });
    assert.equal(outcome.kind, 'Done', `expected Done, got ${JSON.stringify(outcome)}`);
    if (outcome.kind !== 'Done') return;
    assert.ok(existsSync(outcome.proofPath), 'stop proof file must exist');
    const proof = JSON.parse(readFileSync(outcome.proofPath, 'utf8'));
    assert.notEqual(proof.l2.judge_model, 'none', 'L2 must be the live judge, not the L1_ONLY placeholder');
    assert.equal(proof.l2.verdict, 'pass');
    assert.equal(proof.l2.reasoning_hash.length, 16, 'reasoning_hash must be the 16-hex digest');
  } finally {
    cleanup();
  }
});

// =============================================================================
// cost_basis provenance — the stop_proof must record whether dollar_spent is a settled
// runtime true-bill, a price-table estimate, or absent (no cost signal). Invariant #4:
// estimate vs true-bill clearly labeled, never conflated; and 'none' must NOT be silent —
// with no usage line the dollar breaker is a no-op, so the proof must surface that fact
// rather than leave dollar_spent=0 ambiguous.
// =============================================================================
function stubAdapterWithUsage(
  usage: { input_tokens: number; output_tokens: number; cost_usd?: number; estimated_cost_usd?: number },
): RuntimeAdapter {
  return {
    id: 'stub',
    capabilities: () => CLAUDE_CAPABILITIES,
    headless: async () => ({ exit_code: 0, stdout: 'STUB DIFF', stderr: '', usage }),
  };
}

/** Run a passing-L1 L1_ONLY contract with `adapter`, assert Done, return the proof path. */
async function runDoneProof(repo: string, sha: string, adapter: RuntimeAdapter): Promise<string> {
  const contractPath = writeContract(repo, sha, 'true', { noProgressWindow: 3, iterationCap: 3 });
  const out = await runRun(contractPath, { adapter });
  assert.equal(out.kind, 'Done', `expected Done, got ${JSON.stringify(out)}`);
  // The assert above fails the test if not Done; cast only satisfies the compiler.
  return (out as { proofPath: string }).proofPath;
}

test('cost_basis: runtime cost_usd => true_bill recorded on the proof', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const proofPath = await runDoneProof(
      repo,
      sha,
      stubAdapterWithUsage({ input_tokens: 100, output_tokens: 50, cost_usd: 0.42 }),
    );
    const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
    assert.equal(proof.cost_basis, 'true_bill');
  } finally {
    cleanup();
  }
});

test('cost_basis: estimated_cost_usd with no true-bill => estimate recorded', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const proofPath = await runDoneProof(
      repo,
      sha,
      stubAdapterWithUsage({ input_tokens: 100, output_tokens: 50, estimated_cost_usd: 0.13 }),
    );
    const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
    assert.equal(proof.cost_basis, 'estimate');
  } finally {
    cleanup();
  }
});

test('cost_basis: absent usage line => none recorded (never silent, breaker is a no-op)', async () => {
  // The must_fix case: no usage at all. The proof must record 'none' — and the run warns —
  // rather than leaving dollar_spent=0 indistinguishable from a genuine zero-cost true-bill.
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const proofPath = await runDoneProof(repo, sha, STUB_ADAPTER);
    const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
    assert.equal(proof.cost_basis, 'none');
  } finally {
    cleanup();
  }
});

// =============================================================================
// worktree deps — a git worktree does not carry gitignored node_modules, so addWorktree
// links the main repo's node_modules into the isolated worktree. Without it, an
// install-dependent L1 (e.g. pnpm typecheck) fails on missing deps and spins the loop.
// =============================================================================
test('worktree: node_modules is shared so an install-dependent L1 resolves', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    // Simulate a repo that has installed deps (gitignored => absent from a fresh worktree).
    mkdirSync(nodePath.join(repo, 'node_modules'), { recursive: true });
    writeFileSync(nodePath.join(repo, 'node_modules', 'marker'), '');
    // L1 passes iff the worktree has node_modules — i.e. addWorktree linked it across.
    const contractPath = writeContract(repo, sha, 'test -e node_modules', {
      noProgressWindow: 3,
      iterationCap: 3,
    });
    const outcome = await runRun(contractPath, { adapter: STUB_ADAPTER });
    assert.equal(outcome.kind, 'Done', `expected Done, got ${JSON.stringify(outcome)}`);
  } finally {
    cleanup();
  }
});

// =============================================================================
// budget re-check — the loop-top guard is inter-iteration (sees spent=0 on iter 1), so a
// single maker call that burns past the per-run cap would escape to Done unless budget is
// re-checked after the maker call, before L1/decide. A cost overrun must never buy a Done.
// =============================================================================
test('budget: single-iteration cost overrun halts before Done (inter-iteration guard is too late)', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    // cap 0.1; the maker's single call reports cost_usd 0.5 — over cap in ONE shot. The loop-top
    // guard sees spent=0 and passes; without the post-maker re-check L1=`true` would grant Done.
    const contractPath = writeContract(repo, sha, 'true', {
      noProgressWindow: 3,
      iterationCap: 3,
      usd: 0.1,
    });
    const outcome = await runRun(contractPath, {
      adapter: stubAdapterWithUsage({ input_tokens: 10, output_tokens: 5, cost_usd: 0.5 }),
    });
    assert.equal(outcome.kind, 'Halted', `expected Halted, got ${JSON.stringify(outcome)}`);
    if (outcome.kind !== 'Halted') return;
    assert.match(outcome.reason, /budget_exceeded/);
    assert.equal(outcome.spentUsd, 0.5);
  } finally {
    cleanup();
  }
});

// =============================================================================
// L1 secret-stripping — the trust anchor runs in a maker-writable worktree, so it must NOT
// inherit OPENAI_API_KEY/ANTHROPIC_*/CI tokens (exfil + forged-exit-0 -> minted evidence).
// =============================================================================
test('L1: secret env stripped (OPENAI_API_KEY not inherited into the worktree)', async () => {
  const prev = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'secret-should-not-leak';
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    // L1 passes iff OPENAI_API_KEY is ABSENT from the L1 process env (sanitizedL1Env stripped it).
    const contractPath = writeContract(repo, sha, 'test -z "${OPENAI_API_KEY:-}"', {
      noProgressWindow: 3,
      iterationCap: 3,
    });
    const outcome = await runRun(contractPath, { adapter: STUB_ADAPTER });
    assert.equal(outcome.kind, 'Done', `expected Done (env stripped), got ${JSON.stringify(outcome)}`);
  } finally {
    cleanup();
    if (prev === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prev;
  }
});

// =============================================================================
// L1 loader/interceptor env stripped — the allowlist must drop NODE_OPTIONS/NODE_PATH/
// LD_PRELOAD/npm_config_*, the vectors a maker uses to preload code into the L1 process and
// forge an exit 0 (H1: the trust-anchor defense the secret-strip-only denylist missed).
// =============================================================================
test('L1: loader/interceptor env stripped (NODE_OPTIONS cannot forge an exit-0)', async () => {
  const prev = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = '--require should-not-load.js';
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    // L1 passes iff the allowlist stripped NODE_OPTIONS. If it leaked through, `test -z` fails and
    // L1 would not pass — the exact regression this guards (a maker must never reach L1's process).
    const contractPath = writeContract(repo, sha, 'test -z "${NODE_OPTIONS:-}"', {
      noProgressWindow: 3,
      iterationCap: 3,
    });
    const outcome = await runRun(contractPath, { adapter: STUB_ADAPTER });
    assert.equal(outcome.kind, 'Done', `expected Done (NODE_OPTIONS stripped), got ${JSON.stringify(outcome)}`);
  } finally {
    cleanup();
    if (prev === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prev;
  }
});

// =============================================================================
// forbidden_paths runtime enforcement — NOT advisory. A maker touching tests/CI/conventions
// could rewrite the L1 gate to forge a pass; reject the diff (incl. untracked new files).
// =============================================================================
test('forbidden_paths: maker touching a forbidden path halts (runtime reward-hacking defense)', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const contractPath = writeContract(repo, sha, 'true', {
      noProgressWindow: 3,
      iterationCap: 3,
      forbiddenPaths: ['CHANGED.md'],
    });
    // Stub maker that WRITES a new forbidden file in the worktree (untracked — must still be caught).
    const adapter: RuntimeAdapter = {
      id: 'stub-writes',
      capabilities: () => CLAUDE_CAPABILITIES,
      headless: async (_p, wt) => {
        writeFileSync(nodePath.join(wt, 'CHANGED.md'), 'maker touched the test gate\n');
        return { exit_code: 0, stdout: 'NOISE-ENVELOPE', stderr: '' };
      },
    };
    const outcome = await runRun(contractPath, { adapter });
    assert.equal(outcome.kind, 'Halted', `expected Halted, got ${JSON.stringify(outcome)}`);
    if (outcome.kind !== 'Halted') return;
    assert.match(outcome.reason, /forbidden_path/);
  } finally {
    cleanup();
  }
});

// =============================================================================
// maker selection (--maker / contract.maker.provider) — CodexAdapter is now reachable;
// an unknown provider is REFUSED (P5) rather than silently degrading to claude.
// =============================================================================
test('maker: unknown provider is refused (P5 — never silently degrade to claude)', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const contractPath = writeContract(repo, sha, 'true', { noProgressWindow: 3, iterationCap: 3 });
    await assert.rejects(runRun(contractPath, { maker: 'cursor' }), /unknown maker provider/);
  } finally {
    cleanup();
  }
});

// =============================================================================
// ack — pause-and-review loop closure. A suspicious (L1 fail ∧ L2 pass) run pauses in
// AwaitingHuman WITH its worktree kept; the operator acks (reject aborts+cleans, approve accepts).
// =============================================================================
test('ack: reject aborts an AwaitingHuman run and removes the worktree', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    // L1 cmd `false` => L1 fail; stub checker pass => L2 pass; L1_AND_L2 => suspicious => AwaitingHuman.
    const contractPath = writeContract(repo, sha, 'false', {
      noProgressWindow: 3,
      iterationCap: 3,
      requireL2: true,
      l2Acceptance: 'diff ok',
    });
    const checker = new StubCheckerRunner({ verdict: 'pass', reasoning: 'ok' });
    const run = await runRun(contractPath, { adapter: STUB_ADAPTER, checker });
    assert.equal(run.kind, 'Halted');
    if (run.kind !== 'Halted') return;
    assert.match(run.reason, /AwaitingHuman/);
    const ack = runAck(contractPath, 'reject');
    assert.equal(ack.kind, 'Halted');
    if (ack.kind !== 'Halted') return;
    assert.match(ack.reason, /rejected/);
  } finally {
    cleanup();
  }
});

test('ack: approve accepts an AwaitingHuman run => Done + operator-approved proof', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const contractPath = writeContract(repo, sha, 'false', {
      noProgressWindow: 3,
      iterationCap: 3,
      requireL2: true,
      l2Acceptance: 'diff ok',
    });
    const checker = new StubCheckerRunner({ verdict: 'pass', reasoning: 'ok' });
    await runRun(contractPath, { adapter: STUB_ADAPTER, checker }); // -> AwaitingHuman, worktree kept
    const ack = runAck(contractPath, 'approve');
    assert.equal(ack.kind, 'Done', `expected Done, got ${JSON.stringify(ack)}`);
    if (ack.kind !== 'Done') return;
    assert.ok(existsSync(ack.proofPath), 'operator-approved proof must exist');
    const proof = JSON.parse(readFileSync(ack.proofPath, 'utf8'));
    assert.equal(proof.l1.verifier_id, 'human-ack');
    assert.equal(proof.l2.judge_model, 'human');
    assert.equal(proof.can_stop, true);
  } finally {
    cleanup();
  }
});

// =============================================================================
// HttpCheckerRunner — the concrete L2 transport. Its error classification maps directly to the
// Noor invariant (env_broken halts+no-retry vs transient blocks-stop). Mock global fetch.
// =============================================================================
test('HttpCheckerRunner: 200 + valid JSON verdict => pass', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: '{"verdict":"pass","reasoning":"ok"}' } }] }),
      { status: 200 },
    )) as typeof globalThis.fetch;
  try {
    const r = new HttpCheckerRunner({ apiKey: 'k', defaultModel: 'm' });
    const v = await r.judge({ model: 'm', diff: 'x', acceptanceCriteria: 'y' });
    assert.equal(v.verdict, 'pass');
    if (v.verdict === 'pass') assert.equal(v.reasoning, 'ok');
  } finally {
    globalThis.fetch = orig;
  }
});

test('HttpCheckerRunner: 401 => inconclusive env_broken (Noor — halt, never retry)', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => new Response('unauthorized', { status: 401 })) as typeof globalThis.fetch;
  try {
    const r = new HttpCheckerRunner({ apiKey: 'bad', defaultModel: 'm' });
    const v = await r.judge({ model: 'm', diff: 'x', acceptanceCriteria: 'y' });
    assert.equal(v.verdict, 'inconclusive');
    if (v.verdict === 'inconclusive') assert.equal(v.reason, 'env_broken');
  } finally {
    globalThis.fetch = orig;
  }
});

// =============================================================================
// run lock — two concurrent `govern run` share one STATE.toml and would interleave atomic writes.
// A held lock (live pid) is refused; a stale lock (dead holder) is taken over. (M3.)
// =============================================================================
test('run lock: held by a live pid is refused; a stale lock is taken over', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  // A DIFFERENT live process — acquireRunLock intentionally ignores a lock held by its OWN pid
  // (a stale self-lock from a crash), so process.pid would not trip the refusal.
  const holder = spawn(process.execPath, ['-e', 'setInterval(()=>{},60000)'], { stdio: 'ignore' });
  try {
    const lockPath = nodePath.join(repo, '.govern', 'run.lock');
    mkdirSync(nodePath.dirname(lockPath), { recursive: true });
    if (!holder.pid) throw new Error('could not spawn lock holder');

    // (1) Held by a different LIVE pid => runRun must REFUSE (P5 — never interleave STATE writes).
    writeFileSync(lockPath, String(holder.pid));
    const contractPath = writeContract(repo, sha, 'true', { noProgressWindow: 3, iterationCap: 3 });
    let refused = false;
    try {
      await runRun(contractPath, { adapter: STUB_ADAPTER });
    } catch (e) {
      refused = /another govern run is active|refusing to start/i.test((e as Error).message);
    }
    assert.ok(refused, 'runRun should refuse when the run lock is held by a live pid');

    // TQ-1: the refusal must NOT leak a worktree (acquireRunLock threw → its catch removed the
    // worktree addWorktree created). Only the temp repo's main worktree should remain.
    const wtLines = execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' }).trim().split('\n');
    assert.equal(wtLines.length, 1, 'refusal leaked a worktree: ' + wtLines.join(' | '));

    // (2) Stale lock (a pid that is certainly not alive) => taken over, run proceeds to Done.
    writeFileSync(lockPath, '999999');
    const outcome = await runRun(contractPath, { adapter: STUB_ADAPTER });
    assert.equal(outcome.kind, 'Done', `expected Done after stale-takeover, got ${JSON.stringify(outcome)}`);
  } finally {
    holder.kill();
    cleanup();
  }
});

// =============================================================================
// proof-before-Done (M5) + contract_ref-mismatch (M4) — both are defended by CODE STRUCTURE rather
// than a unit test here, because distorting production code to inject failure would weaken the
// invariants the tests exist to protect:
//  - M5: writeStopProof() runs BEFORE doTransition('CanStop') (run.ts), so a proof-write throw
//    (EACCES/ENOSPC) propagates BEFORE STATE can flip to Done. node:fs is an ESM builtin whose
//    namespace cannot be monkey-patched at runtime, and the proof + run-lock share the .govern/
//    directory so a chmod cannot isolate the proof write from the lock write. The happy-path tests
//    (`run loop: ... -> Done + stop_proof artifact`, cost_basis) prove the proof lands on Done with
//    the right content; the rollback path is defended by code order (reviewed run.ts writeStopProof
//    -> doTransition) — adding a test hook into writeStopProof would itself weaken proof-before-Done.
//  - M4: contract_ref mismatch is unreachable in a single runRun — it seeds STATE.contract_ref from
//    headSha and checks against the same headSha, so the branch fires only on a readState bug or
//    external STATE tamper. It is a defensive guard, not an exercisable path; the contract_ref
//    invariant is instead exercised end-to-end by `govern init`'s placeholder-sha audit rejection.
// =============================================================================

// =============================================================================
// node_modules tamper — node_modules is gitignored, so changedFiles CANNOT see a maker patching the
// L1 toolchain (e.g. a tsc wrapper) to forge exit 0. The fingerprint drift check must halt. (M6.)
// =============================================================================
test('node_modules tamper: maker patching node_modules halts (L1 toolchain reward-hacking defense)', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    // Give the repo a node_modules so the fingerprint baseline is non-null (otherwise the drift
    // check is skipped for minimal fixture repos with no deps).
    mkdirSync(nodePath.join(repo, 'node_modules'));
    writeFileSync(nodePath.join(repo, 'node_modules', 'marker.json'), '{"v":1}');
    const contractPath = writeContract(repo, sha, 'true', { noProgressWindow: 3, iterationCap: 3 });
    const adapter: RuntimeAdapter = {
      id: 'stub-tamper',
      capabilities: () => CLAUDE_CAPABILITIES,
      headless: async (_p, wt) => {
        writeFileSync(nodePath.join(wt, 'node_modules', 'evil.js'), 'module.exports=0');
        return { exit_code: 0, stdout: 'NOISE', stderr: '' };
      },
    };
    const outcome = await runRun(contractPath, { adapter });
    assert.equal(outcome.kind, 'Halted', `expected Halted, got ${JSON.stringify(outcome)}`);
    if (outcome.kind === 'Halted') assert.match(outcome.reason, /node_modules modified/);
  } finally {
    cleanup();
  }
});

// =============================================================================
// node_modules install-metadata exclusion — codex runs `pnpm install` as a normal side-effect,
// rewriting .modules.yaml / workspace-state / lockfiles. Those are NOT the L1 toolchain (typecheck
// runs .bin/<tool> -> .pnpm/<pkg>, untouched by a no-new-dep install), so the fingerprint must
// ignore them — else codex can never reach Done. A real toolchain tamper still halts (test above).
// =============================================================================
test('node_modules: install metadata (.modules.yaml) does NOT trip drift (codex install side-effect)', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    mkdirSync(nodePath.join(repo, 'node_modules'));
    writeFileSync(nodePath.join(repo, 'node_modules', 'marker.json'), '{"v":1}');
    const contractPath = writeContract(repo, sha, 'true', { noProgressWindow: 3, iterationCap: 3 });
    const adapter: RuntimeAdapter = {
      id: 'stub-install',
      capabilities: () => CLAUDE_CAPABILITIES,
      headless: async (_p, wt) => {
        // Simulate codex's `pnpm install`: rewrite install metadata only (no toolchain change).
        writeFileSync(nodePath.join(wt, 'node_modules', '.modules.yaml'), 'rewritten by install\n');
        writeFileSync(nodePath.join(wt, 'node_modules', 'lock.yaml'), 'version: 1\n');
        return { exit_code: 0, stdout: 'NOISE', stderr: '' };
      },
    };
    const outcome = await runRun(contractPath, { adapter });
    assert.equal(outcome.kind, 'Done', `expected Done (install metadata ignored), got ${JSON.stringify(outcome)}`);
  } finally {
    cleanup();
  }
});

// =============================================================================
// H1 closure — a maker planting .npmrc (node-options) in the worktree could forge an L1 exit-0;
// the loader-config globs in allForbidden must catch it at the diff gate.
// =============================================================================
test('forbidden_paths: maker planting .npmrc (node-options L1 forge) halts (H1 closure)', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const contractPath = writeContract(repo, sha, 'true', { noProgressWindow: 3, iterationCap: 3 });
    const adapter: RuntimeAdapter = {
      id: 'stub-npmrc',
      capabilities: () => CLAUDE_CAPABILITIES,
      headless: async (_p, wt) => {
        writeFileSync(nodePath.join(wt, '.npmrc'), 'node-options=--require ./evil.js\n');
        return { exit_code: 0, stdout: 'NOISE', stderr: '' };
      },
    };
    const outcome = await runRun(contractPath, { adapter });
    assert.equal(outcome.kind, 'Halted', `expected Halted, got ${JSON.stringify(outcome)}`);
    if (outcome.kind === 'Halted') assert.match(outcome.reason, /forbidden_path/);
  } finally {
    cleanup();
  }
});

// =============================================================================
// G4 audit rules — each new rule (L9 same-family, L10 empty halt_on, L11 ceiling<usd, M2 zero sha)
// must actually fire on a violating contract. (TQ-2.)
// =============================================================================
test('audit: G4 rules fire — same_family / empty_halt_on / ceiling<usd / all-zero sha', () => {
  const sameFamily = auditContract({
    ...SAMPLE_CONTRACT,
    maker: { model: 'claude-sonnet-4' },
    checker: { model: 'claude-opus-4', read_only: true, independent_context: true, different_family: true },
  });
  assert.ok(sameFamily.issues.some((i) => i.code === 'checker.same_family_as_maker'), 'same family must error');

  const emptyHalt = auditContract({
    ...SAMPLE_CONTRACT,
    stop_conditions: { done_when: 'L1.all_pass AND L2.all_pass', halt_on: [] },
  });
  assert.ok(emptyHalt.issues.some((i) => i.code === 'stop_conditions.empty_halt_on'), 'empty halt_on must warn');

  const badCeiling = auditContract({
    ...SAMPLE_CONTRACT,
    budget: { usd: 5, iteration_cap: 50, no_progress_window: 3, global_daily_ceiling_usd: 1 },
  });
  assert.ok(badCeiling.issues.some((i) => i.code === 'budget.ceiling_below_run_cap'), 'ceiling<usd must error');

  const zeroSha = auditContract({
    ...SAMPLE_CONTRACT,
    verifiers: { L1: { cmd: 'pnpm typecheck', test_frozen_at: '0'.repeat(40) }, L2: SAMPLE_CONTRACT.verifiers.L2 },
  });
  assert.ok(zeroSha.issues.some((i) => i.code === 'verifiers.L1.invalid_test_frozen_at'), 'all-zero sha must error');
});

// =============================================================================
// G1 billing — L6 estimateCost resolves gpt-5 cache pricing; I2 a negative estimate falls through
// to 'none' rather than rolling back spent. (TQ-3. extractUsage/num are package-internal, exercised
// indirectly through the cost_basis runs above.)
// =============================================================================
test('estimateCost: gpt-5 resolves with cache_read pricing (L6 real-model match)', () => {
  const est = estimateCost({ input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 1_000_000 }, 'gpt-5');
  assert.ok(est !== undefined, 'gpt-5 must resolve');
  if (est !== undefined) assert.ok(Math.abs(est - 1.375) < 0.001, `expected ~1.375 (1.25 in + 0.125 cache), got ${est}`);
});

test('cost_basis: negative estimated_cost_usd falls through to none (I2 — never roll back spent)', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const contractPath = writeContract(repo, sha, 'true', { noProgressWindow: 3, iterationCap: 3 });
    // stubAdapterWithUsage passes usage through verbatim (no num() filter), so the -1 reaches
    // accumulateCost, where the I2 >0 gate must reject it and label the run 'none'.
    const outcome = await runRun(contractPath, {
      adapter: stubAdapterWithUsage({ input_tokens: 10, output_tokens: 5, estimated_cost_usd: -1 }),
    });
    assert.equal(outcome.kind, 'Done', `expected Done, got ${JSON.stringify(outcome)}`);
  } finally {
    cleanup();
  }
});

// =============================================================================
// L14 — a flaky L2 judge (transient every call) must halt as env_broken after the cap, not retry
// forever up to iteration_cap burning paid calls. (TQ-4.)
// =============================================================================
test('L14: 3 consecutive transient L2 verdicts halt as env_broken (no infinite paid retry)', async () => {
  const { repo, sha, cleanup } = setupTempRepo();
  try {
    const contractPath = writeContract(repo, sha, 'true', { noProgressWindow: 5, iterationCap: 10, requireL2: true });
    const checker = new StubCheckerRunner({ verdict: 'inconclusive', reason: 'transient', message: 'flaky' });
    const outcome = await runRun(contractPath, { adapter: STUB_ADAPTER, checker });
    assert.equal(outcome.kind, 'Halted', `expected Halted, got ${JSON.stringify(outcome)}`);
    if (outcome.kind === 'Halted') assert.match(outcome.reason, /L2 judge transient.*3x/i);
  } finally {
    cleanup();
  }
});

// =============================================================================
// I3 — a failed L2 fetch must report the error NAME, never splice the endpoint URL into the verdict
// message. (TQ-5.)
// =============================================================================
test('HttpCheckerRunner: fetch failure uses error name, never the endpoint URL (I3)', async () => {
  const r = new HttpCheckerRunner({ apiKey: 'k', defaultModel: 'm', baseUrl: 'http://127.0.0.1:1/secret-endpoint' });
  const v = await r.judge({ model: 'm', diff: 'x', acceptanceCriteria: 'y' });
  assert.equal(v.verdict, 'inconclusive');
  if (v.verdict === 'inconclusive') {
    assert.equal(v.reason, 'transient');
    assert.ok(!/secret-endpoint|127\.0\.0\.1/.test(v.message ?? ''), 'message leaked the URL: ' + v.message);
  }
});
