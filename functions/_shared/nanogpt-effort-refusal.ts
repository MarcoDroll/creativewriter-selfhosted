/**
 * NanoGPT's refusal of `reasoning_effort`, and the one retry without the field it earns (#2473).
 *
 * `refusesReasoningEffort` is **a deliberate second copy** of the one in
 * `src/app/core/services/nanogpt-effort-refusal.util.ts`: an Edge Function cannot import from `src/`.
 * `npm run check:shared-constants` compares the two conditions verbatim, so change both or neither.
 * Without this copy a beat on such a model would succeed and every Deep Writer phase would fail.
 */

/** The `error` object of a NanoGPT failure, as far as this app reads it. Every field may be missing. */
interface NanoGptErrorBody {
  code?: unknown;
  param?: unknown;
  unsupported_parameters?: unknown;
}

function errorOf(body: string): NanoGptErrorBody | undefined {
  try {
    return (JSON.parse(body) as { error?: NanoGptErrorBody } | null)?.error;
  } catch {
    return undefined;
  }
}

/**
 * Whether the body of a NanoGPT 400 says the model takes no `reasoning_effort`. Read from the parsed body's
 * fields, never the message: a message can quote the author's own prompt.
 */
export function refusesReasoningEffort(body: string): boolean {
  const error = errorOf(body);
  return error?.code === 'unsupported_parameter'
    && (error.param === 'reasoning_effort'
      || (Array.isArray(error.unsupported_parameters) && error.unsupported_parameters.includes('reasoning_effort')));
}

/**
 * Send a slot's request, and once more without `reasoning_effort` when NanoGPT refuses that field.
 * Any other provider, failure, or request without an effort is returned as it came, still unread.
 *
 * **The refusal is remembered on `target`, and only there**: `bodyExtras` loses the field, so `send`
 * (which must merge `target.bodyExtras` into a fresh body each call) leaves it out of the retry and
 * of every later request on the same target, such as a research agent's next rounds.
 * `resolveUpstream` makes a new target per call. Nothing is kept per isolate, which every author
 * shares. Returns whether the field was refused.
 *
 * `signal` is the caller's (the phase watchdog's): aborted while the refusal was read, the retry is
 * not sent and an `AbortError` is thrown, as in `sendWithCreditFallback`.
 */
export async function sendWithEffortFallback(
  provider: string,
  target: { bodyExtras: Record<string, unknown> },
  send: () => Promise<Response>,
  signal?: AbortSignal,
): Promise<{ response: Response; effortRefused: boolean }> {
  const response = await send();
  if (provider !== 'nanogpt' || response.status !== 400 || target.bodyExtras.reasoning_effort === undefined) {
    return { response, effortRefused: false };
  }
  // A clone, so the caller can still read the first response's body if it is another refusal.
  if (!refusesReasoningEffort(await response.clone().text())) {
    return { response, effortRefused: false };
  }
  // The first response is spent: release its body before the retry.
  await response.body?.cancel().catch(() => { /* already read */ });
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  const { reasoning_effort: _refused, ...rest } = target.bodyExtras;
  target.bodyExtras = rest;
  console.warn('[NanoGPT] The model refused reasoning_effort; retrying once without it');
  return { response: await send(), effortRefused: true };
}
