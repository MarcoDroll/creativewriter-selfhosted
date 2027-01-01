/**
 * Asking a provider and reading its whole answer under one deadline, for every provider call the premium
 * function makes except the picture's download (`image-download.ts`, same clock).
 *
 * `fetchWithTimeout` stops counting at the headers, so a body that stalled after them used to run until
 * the platform cut the author's request off, uncoded (#2451). And the stages of one request, 120 s each,
 * could add up past that cut-off. So here every call's time also comes out of what the author's request has
 * left ({@link ANSWER_WITHIN_MS}), and running out is always the `AbortError` (`isTimeoutError`) each route
 * answers as `provider-timeout` 504.
 *
 * | Call | Time |
 * |---|---|
 * | `/ai/chat` | 120 s to the headers, the whole answer within 140 s of the request; a stream has no limit once it has started |
 * | `/ai/image`, `/generate-portrait`: prompt build, then render | 120 s each, and no later than 140 s after the request |
 * | the picture's download | what is left of the 140 s, at least 5 s |
 *
 * This file charges nothing. A caller meters after the answer is in its hands, so a deadline can never
 * cut in between a charge and its answer.
 */

import { fetchBodyWithTimeout } from '../_shared/timeout.ts';

/**
 * How long after the author's request came in the last provider call is given up, so that the coded 504 is
 * still sent. A request that has sent nothing for 150 s is cut off uncoded: hosted Supabase's gateway
 * answers its own 504, and self-hosted Kong stops reading (`read_timeout`). The 10 s left over are for
 * sending the answer. `render-relay` holds its connection as long for the same reason
 * (`DEFAULT_HOLD_MS`, not exported).
 *
 * An aim, not a guarantee: the sign-in, Stripe and database calls around the provider's count towards it
 * but have no deadline of their own, and a warm self-hosted worker may be near the end of its own 150 s.
 *
 * MIRRORED as `INCLUDED_ANSWER_WITHIN_MS`, and {@link PROVIDER_CALL_MS} as `INCLUDED_HEADERS_WITHIN_MS`, in
 * `src/app/core/services/included-ai-api.service.ts`, which reads the budget again once nothing can be charged any more;
 * `npm run check:shared-constants` holds both pairs equal.
 */
export const ANSWER_WITHIN_MS = 140_000;

/** The most one provider call gets. For the chat, whose answer may take longer, the most its headers get. */
export const PROVIDER_CALL_MS = 120_000;

/** What is left of {@link ANSWER_WITHIN_MS}, in ms, for a request that came in at `startedAt` (`Date.now()`). */
export function timeLeftMs(startedAt: number, now = Date.now()): number {
  return startedAt + ANSWER_WITHIN_MS - now;
}

/** The deadline of a prompt build or a render. */
export function providerCallMs(startedAt: number): number {
  return Math.min(PROVIDER_CALL_MS, timeLeftMs(startedAt));
}

/** Stands in for a refusal's body that never arrived. No classifier may take it for a moderation or a throttle. */
const NO_REFUSAL_BODY = 'the provider sent no details';

export type ProviderAnswer<T> =
  | { ok: true; headers: Headers; data: T }
  | { ok: false; status: number; body: string };

/**
 * Fetch `url` and `read` its 2xx answer, or its refusal's text, within `timeout` ms. `headersTimeout`
 * limits the wait for the headers on its own. The time running out rejects with an `AbortError` and cancels
 * the request; with none left (`timeout` ≤ 0) nothing is sent.
 *
 * A refusal whose body stalls or breaks off is answered from its status, unless `bodyDecides(status)` says
 * that the caller's error depends on the body. Then the failure is passed on.
 */
export async function fetchProviderAnswer<T>(
  url: string,
  init: RequestInit & { timeout: number; headersTimeout?: number },
  read: (response: Response) => T | Promise<T>,
  bodyDecides: (status: number) => boolean,
): Promise<ProviderAnswer<T>> {
  const { headersTimeout, ...fetchInit } = init;
  if (fetchInit.timeout <= 0) throw new DOMException('No time left to ask the provider', 'AbortError');

  const headersLate = new AbortController();
  const headersTimer = headersTimeout === undefined
    ? undefined
    : setTimeout(() => headersLate.abort(), headersTimeout);
  let refusal: number | undefined;
  try {
    return await fetchBodyWithTimeout<ProviderAnswer<T>>(
      url,
      { ...fetchInit, signal: headersLate.signal },
      async (response) => {
        clearTimeout(headersTimer);
        if (response.ok) return { ok: true, headers: response.headers, data: await read(response) };
        refusal = response.status;
        return { ok: false, status: response.status, body: await response.text() };
      },
    );
  } catch (err) {
    if (refusal === undefined || bodyDecides(refusal)) throw err;
    console.warn(`Provider refusal ${refusal} came without its body:`, err);
    return { ok: false, status: refusal, body: NO_REFUSAL_BODY };
  } finally {
    clearTimeout(headersTimer);
  }
}
