/**
 * HttpCheckerRunner — the concrete heterogeneous LLM judge transport for `govern run`.
 *
 * Trust-gradient L2 surface: an independent model family behind the `CheckerRunner` interface,
 * isolated from the L1 exit-code signal. The checker is UNTRUSTED — `L2JudgeVerifier` parses its
 * output into a `VerifierVerdict` and computes `reasoning_hash` itself; this runner never returns
 * a governor-computed hash, only the raw verdict + reasoning text.
 *
 * Security posture (P5: refuse, never silently degrade):
 *   - fetch ONLY — no shell, no `exec`. Runtime inputs (diff, acceptance criteria) travel via the
 *     request body, never spliced into a command string or URL.
 *   - Anything ambiguous (network/timeout/AbortError/JSON-parse-failure) => transient inconclusive,
 *     which blocks stopping but lets the loop iterate. HTTP 401/403 => env_broken (misconfig, not
 *     a transient blip). HTTP 4xx otherwise is conservatively treated as transient.
 */
import type { CheckerRunner, CheckerVerdict } from '@governor/verifier';

/** Hard ceiling on a single L2 judge HTTP call. A hung endpoint (TCP connected, no response)
 * would otherwise block fetch() forever — stranding the FSM in VerifyL2 with no liveness and no
 * auto-recovery (Noor case: a broken/hung env must not loop OR hang). */
const CHECKER_TIMEOUT_MS = 60_000;

export interface HttpCheckerOptions {
  /** OpenAI-compatible base URL. Defaults to the public OpenAI endpoint. */
  baseUrl?: string;
  /** Bearer token. Required. */
  apiKey: string;
  /** Model to request when the caller does not pass one (the contract's checker.model is preferred). */
  defaultModel: string;
}

export class HttpCheckerRunner implements CheckerRunner {
  readonly family = 'openai';

  constructor(private readonly opts: HttpCheckerOptions) {}

  async judge(input: {
    model: string;
    diff: string;
    acceptanceCriteria: string;
  }): Promise<CheckerVerdict> {
    const base = this.opts.baseUrl ?? 'https://api.openai.com/v1';
    const url = `${base.replace(/\/+$/, '')}/chat/completions`;

    const system =
      'You are a STRICT read-only code reviewer acting as an independent verification judge. ' +
      'You evaluate the provided diff ONLY against the stated acceptance criteria. ' +
      'You must NOT execute, modify, or assume anything beyond the diff text. ' +
      'Reply with compact JSON and NOTHING else, in exactly this shape: ' +
      '{"verdict":"pass"|"fail","reasoning":"<=280 chars"}. ' +
      'Do not wrap the JSON in markdown fences or add prose.';

    const user =
      `Acceptance criteria:\n${input.acceptanceCriteria}\n\n` +
      `Diff to evaluate:\n${input.diff}`;

    const body = JSON.stringify({
      model: input.model || this.opts.defaultModel,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0,
    });

    let resp: Response;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.opts.apiKey}`,
        },
        body,
        // No timeout => a hung L2 endpoint blocks fetch() forever, stranding the FSM. Abort
        // after CHECKER_TIMEOUT_MS; the catch below maps the AbortError to transient inconclusive.
        signal: AbortSignal.timeout(CHECKER_TIMEOUT_MS),
      });
    } catch (e) {
      // Network/timeout/abort — transient. Do not halt the loop on a flaky network. I3: use e.name,
      // not e.message — Node's fetch error.message frequently embeds the request URL (e.g. an
      // internal gateway), which would be carried verbatim into the VerifierVerdict and leak the
      // endpoint. e.name keeps the diagnostic useful without splicing the URL.
      return { verdict: 'inconclusive', reason: 'transient', message: `checker fetch failed (${(e as Error).name})` };
    }

    // 401/403 is a misconfig (bad/missing key), not a transient blip — env_broken halts and is not retried.
    if (resp.status === 401 || resp.status === 403) {
      return { verdict: 'inconclusive', reason: 'env_broken', message: `checker auth failed (HTTP ${resp.status})` };
    }
    // Any other non-2xx: conservatively transient (rate limits, 5xx, malformed upstream). Loop may retry.
    if (!resp.ok) {
      return { verdict: 'inconclusive', reason: 'transient', message: `checker HTTP ${resp.status}` };
    }

    let payload: unknown;
    try {
      payload = await resp.json();
    } catch (e) {
      return { verdict: 'inconclusive', reason: 'transient', message: `checker response not JSON: ${(e as Error).message}` };
    }

    const content = extractAssistantContent(payload);
    if (content == null) {
      return { verdict: 'inconclusive', reason: 'transient', message: 'checker response had no assistant content' };
    }

    const parsed = parseJsonLenient(content);
    if (parsed == null) {
      return { verdict: 'inconclusive', reason: 'transient', message: 'checker did not return parseable JSON verdict' };
    }

    // Conservative mapping: anything other than an explicit 'fail' => 'pass' is rejected below.
    // Only an unambiguous parsed verdict counts; a missing/odd verdict stays transient.
    const verdict = (parsed as { verdict?: unknown }).verdict;
    if (verdict !== 'pass' && verdict !== 'fail') {
      return { verdict: 'inconclusive', reason: 'transient', message: 'checker verdict field was neither pass nor fail' };
    }
    const reasoning =
      typeof (parsed as { reasoning?: unknown }).reasoning === 'string'
        ? ((parsed as { reasoning: string }).reasoning)
        : '';

    return { verdict, reasoning };
  }
}

/**
 * Build the default checker from the environment, or undefined when no key is configured.
 * `govern run` uses this to satisfy the L2 requirement without forcing callers to wire a runner.
 */
export function defaultCheckerFromEnv(): CheckerRunner | undefined {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return undefined;
  const defaultModel = process.env.OPENAI_CHECKER_MODEL ?? 'gpt-4.1';
  // L5: route the L2 judge through a self-hosted / air-gapped / proxy endpoint when set; omitted
  // when unset so HttpCheckerRunner falls back to the public OpenAI default. (exactOptionalPropertyTypes:
  // build opts conditionally so baseUrl is never assigned undefined.)
  const baseUrl = process.env.OPENAI_BASE_URL;
  const opts =
    baseUrl !== undefined ? { apiKey: key, defaultModel, baseUrl } : { apiKey: key, defaultModel };
  return new HttpCheckerRunner(opts);
}

// ---------------------------------------------------------------------------
// Helpers — defensive parsing. The checker is UNTRUSTED; we never assume its shape.
// ---------------------------------------------------------------------------

/** Pull the assistant message content out of a chat-completion response. */
function extractAssistantContent(payload: unknown): string | null {
  const obj = payload as { choices?: unknown };
  if (!obj || typeof obj !== 'object') return null;
  const choices = obj.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  const content = first?.message?.content;
  return typeof content === 'string' ? content : null;
}

/**
 * Leniently extract the first JSON object from a model reply. Models often wrap output in
 * markdown fences or prepend prose despite instructions; strip all of that, then find the
 * first balanced `{...}`. Returns the parsed object or null on any failure.
 */
function parseJsonLenient(text: string): Record<string, unknown> | null {
  // Strip markdown code fences if present.
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const fencedBody = fenced ? fenced[1] : undefined;
  const candidate: string = fencedBody ?? text;

  // Find the first '{' and the matching close via brace counting.
  const start = candidate.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (ch === undefined) break;
    if (inStr) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const slice = candidate.slice(start, i + 1);
        try {
          const parsed = JSON.parse(slice);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
          return null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}
