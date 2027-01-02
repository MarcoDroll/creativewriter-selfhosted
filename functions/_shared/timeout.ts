/**
 * Fetch wrapper with a connection/headers timeout via AbortController.
 * The timeout applies to the initial connection + headers only (not body streaming),
 * which is correct for SSE/streaming proxies. A caller that reads the whole body itself wants
 * {@link fetchBodyWithTimeout}: here a body that stalls after its headers has no deadline.
 *
 * A caller's `signal` aborts the request whether it aborted before the call or during it: either
 * way `fetch` rejects with an `AbortError` (#2036). An already-aborted signal never fires
 * `abort` again, so it is checked first; a request started after the phase watchdog fired would
 * otherwise go out and run to this helper's own timeout. The listener is never removed: the
 * timeout covers headers only, and an abort while the body streams must still cancel the body.
 */
export async function fetchWithTimeout(
  url: string | URL,
  init: RequestInit & { timeout?: number } = {},
): Promise<Response> {
  const { timeout = 120_000, ...fetchInit } = init;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  // Merge caller's signal if present. No reason is passed on, so the rejection is the same
  // `AbortError` (`isTimeoutError`) whenever the caller aborted.
  if (fetchInit.signal?.aborted) {
    controller.abort();
  } else if (fetchInit.signal) {
    fetchInit.signal.addEventListener('abort', () => controller.abort());
  }

  try {
    const response = await fetch(url, {
      ...fetchInit,
      signal: controller.signal,
    });
    return response;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch and read the body under one deadline (#2356): `timeout` covers the connection, the headers
 * AND whatever `read` awaits. For a caller that wants the whole answer; a streaming proxy, whose body
 * may rightly outlast any deadline, stays on {@link fetchWithTimeout}.
 *
 * When the time is up, or the caller's `signal` aborts, this rejects with an `AbortError`
 * (`isTimeoutError`) and the request is cancelled. `read` is raced against the abort rather than
 * trusted to notice it. An error `read` throws itself is passed on as it is.
 *
 * `read` must take what it needs from the response: the signal is let go once it settles.
 */
export async function fetchBodyWithTimeout<T>(
  url: string | URL,
  init: RequestInit & { timeout?: number },
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const { timeout = 120_000, signal: callerSignal, ...fetchInit } = init;

  const controller = new AbortController();
  // No reason is passed on, as in `fetchWithTimeout`, so every abort is the same `AbortError`.
  const abort = () => controller.abort();
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  const timer = setTimeout(abort, timeout);
  // An already-aborted signal never fires `abort` again, so it is checked first (#2036).
  if (callerSignal?.aborted) abort();
  else callerSignal?.addEventListener('abort', abort);

  try {
    return await Promise.race([
      aborted,
      fetch(url, { ...fetchInit, signal: controller.signal }).then(read),
    ]);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', abort);
  }
}

/** Type guard: true when an error is an AbortError (timeout fired). */
export function isTimeoutError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}
