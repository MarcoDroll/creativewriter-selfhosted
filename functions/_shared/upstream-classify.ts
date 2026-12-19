/**
 * How a Deep Writer upstream failure becomes an {@link UpstreamError}.
 *
 * The sibling of `premium/portrait-upstream.ts`, and deliberately a different ladder.
 * That one classifies **OpenRouter** and can read OpenRouter's own body shape
 * (`error.metadata.raw`, `error.code`). This one serves **four** providers —
 * `openrouter:`, `included:` (DeepSeek), and the operator's own `ollama:` /
 * `openaiCompatible:` servers — which agree on almost nothing about their error
 * bodies. The one thing they do agree on is the HTTP status, so this keys on status
 * first and on text only where a status cannot say it.
 *
 * The line it replaces existed four times, spelled identically:
 *
 *     throw new Error(`Model API error (${status}): ${text.substring(0, 200)}`);
 *
 * That flattens the status into an English sentence at the throw site, so no catch
 * downstream can see it. Every `/plan`, `/research` and `/analyze` failure reached the
 * author as a raw `HTTP 500: {"error":"Planning error"}` blob, and every `/draft`
 * failure as the literal string `Draft error`.
 *
 * The ladder, in order:
 *
 *   1. 429, or a body saying "rate limit"        → `rate-limited`,     429
 *   2. 401 / 402 / 403 on an `included:` slot    → `provider-unavailable`, 502 (the app's key or balance;
 *                                                  DeepSeek's body is not relayed)
 *   2b. 401 / 403                                → `api-key-invalid`, **502**
 *   3. 402 (an own-key balance ran out)          → `provider-balance-low`, 502
 *   4. Google's usage policy named in the body   → `policy-blocked`,   400
 *   5. moderation / flagged / content filter     → `moderation`,       400
 *   6. otherwise                                 → `provider-message`, 502
 *
 * Rung 1 reads the body's first 200 chars, the relayed text. Rungs 4 and 5 read a wider window,
 * {@link REFUSAL_SCAN_LIMIT} chars — rung 5 only on a 4xx (see below).
 *
 * **Rung 2 answers 502 on purpose, never 401/403.** The client's
 * `providerCodeFromStatus` maps 401 → `auth-required` and 403 →
 * `subscription-required`, and both of those mean *this app's* session. Answering 401
 * for a rejected **OpenRouter** key would tell the author to sign in — advice that is
 * wrong and unactionable. 502 degrades to `provider-unavailable` on a client too old to
 * know `api-key-invalid`, which is merely vague rather than misleading.
 *
 * **The 200-char body cap is load-bearing, not a copy of premium's 500.**
 * `model-calling.ts` names the echoed upstream body an accepted SSRF residual for local
 * providers — "a debugging aid rather than a scanning primitive". It stays a debugging
 * aid only while it is short.
 *
 * **Rungs 4 and 5 read a wider window — still bounded, and never relayed** (#466, #1120).
 * OpenRouter wraps a provider's error: `{"error":{"message":"Provider returned error",…,
 * "metadata":{"raw":"<the provider's body, pretty-printed>"}}}`. That pushes the provider's
 * own words past char 200 — Google's policy name lands around char 256, an Azure-style
 * `content_filter` code later still — so a 200-char window never sees them. Both rungs look at
 * {@link REFUSAL_SCAN_LIMIT} chars and relay nothing extra: the message stays capped at 200, so
 * the SSRF note above holds.
 *
 * Rung 5 reads the wide window on a **4xx only**: a refusal is the provider declining a request,
 * and a 5xx is an outage. Its words are short and common ("flagged"), and the Deep Writer's own
 * refiner prompt says "flagged" (`agentic-writer/pipeline-prompts.ts`), so a server that echoed
 * the request into a 5xx body would otherwise read as a refusal and tell the author to rephrase.
 * The first 200 chars are still read at any status, as before.
 *
 * The accepted false positive: a provider that echoes the request into a **4xx** error body (a
 * FastAPI-style 422 does), with a prompt that uses a moderation word or quotes the policy's name
 * inside the window, reads as a refusal — and fiction says "flagged" ("she flagged down a cab")
 * often enough that this is plausible, not theoretical. The author is then told to rephrase
 * instead of reading the server's validation message. Only an operator's own `ollama:` /
 * `openaiCompatible:` server could do it; none in use is known to.
 *
 * **Rung 1 keeps the 200-char head on purpose.** It outranks the 401/402/403 rungs, so a
 * "rate limit" deep in a key or balance failure's body would override what the status already
 * says; and a throttle OpenRouter wraps arrives as HTTP 429 (`error_type` `rate_limit_exceeded`,
 * per its error docs), which rung 1 reads from the status.
 * A late "rate limit" on a 500 is not seen — the same trade premium makes.
 *
 * **OpenRouter answers its content refusals with a 403** (`error_type` `content_policy_violation`
 * or `refusal`, per its docs), which rung 2b reads as a refused key before rungs 4 and 5 run.
 * That order is pinned by the test "the status rungs still come first"; changing it is #1921.
 */

import { UpstreamError } from './api-errors.ts';

/** See the SSRF residual note above before raising this. */
const MAX_RELAYED_BODY = 200;

/**
 * How far rungs 4 (the policy's name) and 5 (moderation wording, on a 4xx) look. A bounded scan,
 * never relayed. Callers must hand the classifier the body uncut for it to matter
 * (`model-calling.ts` and `research-agent.ts` do).
 */
const REFUSAL_SCAN_LIMIT = 4000;

/**
 * Google's own usage-policy refusal — the one no `safetySettings` value relaxes — by the policy's
 * NAME, lower-cased (#340, #466). **Mirrors `PROVIDER_POLICY_PHRASES` in
 * `src/app/shared/data/provider-errors.ts`**, which codes the same sentence on the browser's own
 * transports; `npm run check:shared-constants` fails the build when the two lists differ.
 */
export const PROVIDER_POLICY_PHRASES = ['prohibited use polic', 'responsible ai practices'];

const RATE_LIMIT_RE = /rate.?limit/i;
/** The three spellings providers use for "refused on content grounds". */
const MODERATION_RE = /moderation|flagged|content.?filter/i;

/**
 * Classify a non-2xx response from a Deep Writer model call.
 *
 * `label` names the call that failed ('Model API error', 'Research agent API error',
 * 'Analyzer model error') and is what the relayed sentence is prefixed with. `rawBody`
 * is the response text, JSON or not — a body that will not parse is not an error here,
 * it just becomes the relayed text.
 *
 * The English `message` is built the same way on every rung: it is the log line, and for
 * `provider-message` it is the only information there is. The `code` is what the client
 * translates.
 *
 * `modelSlot` is the slot that failed. Only one rung reads it: a 402 on an `included:` slot is
 * the APP's balance running out, which the author can do nothing about, so it must not reach them
 * as "top up at your provider".
 */
export function classifyUpstreamFailure(
  status: number,
  rawBody: string,
  label: string,
  modelSlot = '',
): UpstreamError {
  const body = (rawBody || '').substring(0, MAX_RELAYED_BODY);
  const message = `${label} (${status}): ${body}`;

  if (status === 429 || RATE_LIMIT_RE.test(body)) {
    return new UpstreamError('rate-limited', message, 429);
  }

  // On an `included:` slot the key and the balance are the APP's, not the author's: "check it in Settings" or
  // "top up at your provider" would send them after something they do not have, and DeepSeek's sentence ("Insufficient
  // Balance") names the app's account. Case-folded, as `slotProvider` (model-calling.ts) does: `Included:x` is
  // served too. Not imported from there, because model-calling.ts imports this file.
  const included = modelSlot.toLowerCase().startsWith('included:');
  if (included && (status === 401 || status === 402 || status === 403)) {
    return new UpstreamError('provider-unavailable', `${label} (${status})`, 502);
  }

  if (status === 401 || status === 403) {
    return new UpstreamError('api-key-invalid', message, 502);
  }

  // 402: the author's prepaid balance at the provider ran out (NanoGPT answers this). 502 for the
  // same reason as the rung above — a client too old for the code reads a 402 as nothing useful.
  if (status === 402) {
    return new UpstreamError('provider-balance-low', message, 502);
  }

  // Before moderation: a body that names the policy is the refusal no setting turns off, and the
  // author resending it — or hunting for a filter setting — is exactly what #340 wasted time on.
  const scanned = (rawBody || '').substring(0, REFUSAL_SCAN_LIMIT).toLowerCase();
  if (PROVIDER_POLICY_PHRASES.some(phrase => scanned.includes(phrase))) {
    return new UpstreamError('policy-blocked', message, 400);
  }

  // The wide window on a 4xx only — see the header: a 5xx is an outage, not a refusal.
  const refusalStatus = status >= 400 && status < 500;
  if (MODERATION_RE.test(body) || (refusalStatus && MODERATION_RE.test(scanned))) {
    return new UpstreamError('moderation', message, 400);
  }

  return new UpstreamError('provider-message', message, 502);
}
