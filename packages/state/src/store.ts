/**
 * FsStateStore — the ONLY writer of state.toml.
 *
 * Trust boundary: state is the deterministic shell around the model core. The model
 * may READ state.toml but must NEVER write it. Every status mutation funnels through
 * {@link FsStateStore.applyTransition}, which validates the event against the exhaustive
 * FSM table ({@link transition}) before persisting. Illegal transitions are rejected and
 * leave the file untouched.
 *
 * Atomic write discipline (state-atomic-write rule):
 *   1. serialize to a sibling temp file (`<statePath>.tmp`)
 *   2. fsync the temp fd (durability of bytes)
 *   3. `rename` over the target (atomic on POSIX same-filesystem rename)
 *
 * `read()` and `applyTransition()` are synchronous on purpose: they mirror the
 * {@link StateStore} interface and keep the critical section a single, non-reentrant
 * step so no interleaving can observe a half-written status.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { parse as parseToml, stringify as stringifyToml, type JsonMap } from '@iarna/toml';

import {
  StateSchema,
  type State,
  type Event,
  type TransitionResult,
  transition,
  type StateStore,
} from './index.js';

// ---------------------------------------------------------------------------
// progressHash — governor-computed, never the maker's self-report.
//
// Inputs are normalized so reordering a list, or shuffling duplicate error
// entries, does NOT churn the hash (which would defeat no-progress detection):
//   - todo / completed: sorted lexicographically
//   - repeated_errors: de-duplicated then sorted
// Stability: keys are emitted in a fixed source order via a literal object, so
// `JSON.stringify`'s insertion-order key emission is deterministic.
// ---------------------------------------------------------------------------
/**
 * Governor-computed progress hash. Inputs (per docs contract): the previous round's
 * diff_hash + normalized todo + de-duplicated repeated_errors. Including diff_hash is
 * load-bearing for no-progress detection — a maker that repeats the same todo but produces
 * an empty diff (the real "spinning" signal) must still change the hash.
 *
 * The maker never supplies this; the deterministic shell computes diff_hash from the
 * worktree and passes it in.
 */
export function progressHash(work_state: State['work_state'], diffHash: string): string {
  const normalized = {
    diff: diffHash,
    todo: [...work_state.todo].sort(),
    completed: [...work_state.completed].sort(),
    repeated_errors: [...new Set(work_state.repeated_errors)].sort(),
  };
  const payload = JSON.stringify(normalized);
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Atomic write helpers. Synchronous to match the StateStore interface and to
// make the write a single non-interruptible step.
// ---------------------------------------------------------------------------

/**
 * Best-effort fsync of a directory after an atomic rename — durability of the new directory entry
 * across a crash. Swallowed on platforms that can't fsync a directory; the rename stays atomic.
 * (L2; mirrors run.ts's fsyncDir — both atomic-write impls must close this gap.)
 */
function fsyncDir(dir: string): void {
  let dfd: number | undefined;
  try {
    dfd = fs.openSync(dir, 'r');
    fs.fsyncSync(dfd);
  } catch {
    /* best-effort */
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

/** Serialize a State to TOML and durably replace the file at `statePath` via temp + fsync + rename. */
function writeStateAtomic(statePath: string, state: State): void {
  const tmp = `${statePath}.tmp`;
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });

  const fd = fs.openSync(tmp, 'w');
  try {
    // @iarna/toml stringify emits stable TOML for our flat-ish object graph.
    const serialized = stringifyToml(state as unknown as JsonMap);
    fs.writeFileSync(fd, serialized, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  // POSIX rename is atomic when both paths live on the same filesystem; the
  // sibling temp file guarantees this.
  fs.renameSync(tmp, statePath);
  fsyncDir(dir);
}

// ---------------------------------------------------------------------------
// FsStateStore
// ---------------------------------------------------------------------------

/**
 * Persistent, atomically-written store for a single loop run's state.
 *
 * @param statePath Absolute or relative path to the `state.toml` file.
 *
 * File-not-found policy (documented choice): {@link read} throws a Node `ENOENT`
 * error if the file does not exist. The initial state is created out-of-band by
 * the CLI's `init` command (which has the LoopContract in hand and can seed
 * run_id / contract_ref / iteration cap / budget). The store does not fabricate
 * a contract_ref — that would silently break the contract_ref invariant.
 */
export class FsStateStore implements StateStore {
  private readonly statePath: string;

  constructor(statePath: string) {
    this.statePath = statePath;
  }

  read(): State {
    let raw: string;
    try {
      raw = fs.readFileSync(this.statePath, 'utf8');
    } catch (err) {
      // Surface the original ENOENT so callers can distinguish "no run yet"
      // from corruption. We do NOT invent a default contract_ref here.
      throw err;
    }

    const parsed = parseToml(raw);
    // parse() narrows to the schema; throw on corrupt/half-written state.
    return StateSchema.parse(parsed);
  }

  applyTransition(event: Event): TransitionResult {
    const current = this.read();
    const result = transition(current.status, event);
    if (!result.ok) {
      // Illegal transition: do NOT persist. Deterministic rejection, model can't game it.
      return result;
    }

    const next: State = { ...current, status: result.next };

    writeStateAtomic(this.statePath, next);
    return result;
  }

  verifyContractRef(commitSha: string): boolean {
    const current = this.read();
    return current.contract_ref === commitSha;
  }
}
