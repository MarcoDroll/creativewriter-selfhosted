/**
 * OpenRouter's refusal for credit, and the one smaller retry it earns (#1856).
 *
 * **A deliberate second copy** of `src/app/core/services/openrouter-credit-fallback.util.ts`
 * (`isOpenRouterCreditRefusal`, `creditRetryMaxTokens`, `sendWithCreditFallback`, #1844): an Edge
 * Function cannot import from `src/`. Change one and change the other, or a Deep Writer phase and a
 * beat on the same model answer a low balance differently, which is the asymmetry this closes.
 * There is no constant here for `check:shared-constants` to compare, so these comments are the link.
 *
 * What it is for: a plain OpenRouter slot whose model thinks unasked is sent only an allowance
 * ratio (#106, #1847), and `maxTokensForSlot` pads each phase by it — a 1500-token plan goes out as
 * 30000. OpenRouter prices a request at its `max_tokens` before running it, so that room can tip a
 * low balance into a 402. Sent once more without the room, the request is exactly what it was
 * before the room existed, so an author with little credit is never worse off for it.
 * A `:reasoning` slot at `high` on a model with no thinking budget falls back to the room it had before (#2900).
 * `creditFallbackMaxTokens` (`model-calling.ts`) decides which slots get a fallback at all.
 */

/**
 * Whether an OpenRouter error body is its refusal for credit: the account's balance cannot cover
 * what this one request might cost.
 *
 * Branches on `error.metadata.limit_source`, as OpenRouter's limits guide asks: only
 * `openrouter_credits`. `openrouter_in_flight_budget` is other requests still settling, cured by
 * waiting, and a key's own limit is a 403. A body with no `limit_source` falls back to the wording
 * OpenRouter's 402 has long carried ("requires more credits, or fewer max_tokens … can only afford").
 */
export function isOpenRouterCreditRefusal(body: unknown): boolean {
  let parsed = body;
  if (typeof body === 'string') {
    try { parsed = JSON.parse(body); } catch { parsed = undefined; }
  }
  const error = (parsed as { error?: { message?: unknown; metadata?: { limit_source?: unknown } } } | undefined)?.error;
  const source = error?.metadata?.limit_source;
  if (typeof source === 'string') return source === 'openrouter_credits';
  const message = typeof error?.message === 'string' ? error.message : typeof body === 'string' ? body : '';
  return /fewer max_tokens|can only afford/i.test(message);
}

/** The `max_tokens` OpenRouter's refusal says the account can afford ("… but can only afford 4100"), if it says. */
function affordableTokens(body: unknown): number | undefined {
  let parsed = body;
  if (typeof body === 'string') {
    try { parsed = JSON.parse(body); } catch { parsed = undefined; }
  }
  const message = (parsed as { error?: { message?: unknown } } | undefined)?.error?.message;
  const text = typeof message === 'string' ? message : typeof body === 'string' ? body : '';
  const match = /can only afford (\d+)/i.exec(text);
  return match ? Number(match[1]) : undefined;
}

/**
 * The `max_tokens` to send again after a refusal for credit at `maxTokens`, or `undefined` when the
 * body is not one, or there is nothing smaller to try. The size OpenRouter says the account can
 * afford, where it says and that is more than `fallbackMaxTokens` (it keeps some room to think),
 * else the fallback.
 */
export function creditRetryMaxTokens(body: unknown, maxTokens: number, fallbackMaxTokens: number | undefined): number | undefined {
  if (fallbackMaxTokens === undefined || fallbackMaxTokens >= maxTokens || !isOpenRouterCreditRefusal(body)) return undefined;
  const affordable = affordableTokens(body);
  return affordable !== undefined && affordable > fallbackMaxTokens && affordable < maxTokens ? affordable : fallbackMaxTokens;
}

/**
 * Send an OpenRouter request, and once more, smaller, when the first is refused for credit: at
 * what the refusal says the account can afford, or at `fallbackMaxTokens`
 * ({@link creditRetryMaxTokens}). When there is no fallback, or it is no smaller, or the 402 is not
 * a refusal for credit, the first response is returned as it came, still unread, for the caller to
 * classify as before. Returns the size that was sent last.
 *
 * `send` must build a fresh request each call: a request body can be read once. The retry is a
 * second upstream request inside the same invocation, made only after OpenRouter refused the
 * first; a refused request is not charged.
 *
 * `signal` is the caller's (the phase watchdog's): aborted while the refusal was read, the retry is
 * not sent and an `AbortError` is thrown, as the aborted fetch would have. `fetchWithTimeout` would
 * refuse it too (#2036), but only after `send` had built the request; this stops it before.
 *
 * **One difference from the browser, on purpose (the issue keeps the server's classification):** a
 * refusal still standing after the retry reaches the author as `provider-balance-low` through
 * `classifyUpstreamFailure`, even where it names what the account can afford. The browser's
 * `openRouterHttpFailure` leaves that one uncoded, so its card keeps OpenRouter's own sentence.
 */
export async function sendWithCreditFallback(
  send: (maxTokens: number) => Promise<Response>,
  maxTokens: number,
  fallbackMaxTokens: number | undefined,
  signal?: AbortSignal,
): Promise<{ response: Response; maxTokens: number }> {
  const response = await send(maxTokens);
  if (response.status !== 402 || fallbackMaxTokens === undefined || fallbackMaxTokens >= maxTokens) {
    return { response, maxTokens };
  }
  // A clone, so the caller can still read the first response's body if it is not a credit refusal.
  const retryAt = creditRetryMaxTokens(await response.clone().text(), maxTokens, fallbackMaxTokens);
  if (retryAt === undefined) return { response, maxTokens };
  // The first response is spent: release its body before the retry.
  await response.body?.cancel().catch(() => { /* already read */ });
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  console.warn(`[OpenRouter] Refused for credit at max_tokens ${maxTokens}; retrying once at ${retryAt}`);
  return { response: await send(retryAt), maxTokens: retryAt };
}
