/**
 * Deno tests for timeout.ts: how `fetchWithTimeout` handles the caller's signal (#2036), and how
 * `fetchBodyWithTimeout` bounds the body read (#2356, at the end of the file).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/_shared/_tests_/timeout.test.ts
 *
 * The helper hands `fetch` its own controller's signal and forwards the caller's abort to it. A
 * listener alone misses a signal that is ALREADY aborted, since `abort` never fires again. A
 * request started after the phase watchdog fired then went out anyway and ran to the helper's own
 * timeout. These pin that it is refused at once, like a later abort.
 *
 * `globalThis.fetch` is ASSIGNED and restored in a `finally`, like the neighbouring tests.
 */

import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { fetchBodyWithTimeout, fetchWithTimeout, isTimeoutError } from '../timeout.ts';

/** What a stubbed `fetch` saw: how many calls, and whether each call's signal was aborted then. */
interface Seen {
  calls: number;
  abortedAtCall: boolean[];
}

/**
 * Stand in for `fetch` while `fn` runs. Like the real one, the stub rejects with an `AbortError`
 * when its signal is aborted at the call or later, and otherwise answers once `answer` resolves.
 */
async function withFetch(
  fn: (seen: Seen) => Promise<void>,
  answer: () => Promise<Response> = () => Promise.resolve(new Response('ok', { status: 200 })),
): Promise<void> {
  const realFetch = globalThis.fetch;
  const seen: Seen = { calls: 0, abortedAtCall: [] };
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    seen.calls++;
    const signal = init?.signal ?? undefined;
    seen.abortedAtCall.push(signal?.aborted ?? false);
    const aborted = () => new DOMException('The signal has been aborted', 'AbortError');
    if (signal?.aborted) return Promise.reject(aborted());
    return new Promise<Response>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(aborted()), { once: true });
      answer().then(resolve, reject);
    });
  }) as typeof fetch;
  try {
    await fn(seen);
  } finally {
    globalThis.fetch = realFetch;
  }
}

Deno.test('fetchWithTimeout: a signal aborted before the call aborts the request', async () => {
  await withFetch(async (seen) => {
    const caller = new AbortController();
    caller.abort();
    const err = await assertRejects(
      () => fetchWithTimeout('https://upstream.example/v1/chat', { signal: caller.signal }),
      DOMException,
    );
    assertEquals((err as DOMException).name, 'AbortError');
    assert(isTimeoutError(err), 'the rejection reads as the abort a later one would be');
    // Not sent, or sent already aborted: either way no request leaves unaborted.
    assert(seen.abortedAtCall.every((aborted) => aborted), `fetch saw ${JSON.stringify(seen.abortedAtCall)}`);
  });
});

Deno.test('fetchWithTimeout: with the real fetch, a signal aborted before the call never connects', async () => {
  // Unaborted, this request is really made: refused when nothing listens on the port, answered when
  // something does, and neither is an AbortError. Aborted, fetch rejects before connecting. (Not port
  // 1 or 9: fetch refuses those "bad ports" itself, before any abort is looked at.)
  const caller = new AbortController();
  caller.abort();
  const err = await assertRejects(
    () => fetchWithTimeout('http://127.0.0.1:39999/', { signal: caller.signal }),
  );
  assert(isTimeoutError(err), `expected an AbortError, got ${err}`);
});

Deno.test('fetchWithTimeout: a signal aborted during the call still aborts the request', async () => {
  // The upstream never answers, and the helper's own timeout is far off: only the caller's abort can
  // end this request inside the deadline below. (The helper's timeout rejects with an AbortError too,
  // so a test that waited for it would pass with the listener gone.)
  let release: (r: Response) => void = () => {};
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  const caller = new AbortController();
  try {
    await withFetch(async (seen) => {
      const request = fetchWithTimeout('https://upstream.example/v1/chat', { signal: caller.signal, timeout: 60_000 });
      caller.abort();
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        request.then(() => 'answered', (err: unknown) => err),
        new Promise<string>((resolve) => { deadline = setTimeout(() => resolve('still pending'), 1_000); }),
      ]);
      clearTimeout(deadline);
      assert(isTimeoutError(outcome), `expected an AbortError at once, got ${outcome}`);
      assertEquals(seen.abortedAtCall, [false]);
    }, () => pending);
  } finally {
    // Even when the test fails, settle the stub's answer, so the helper returns and clears its 60 s timer.
    release(new Response('late', { status: 200 }));
  }
});

// ---- fetchBodyWithTimeout (#2356): the deadline covers the body read as well as the headers ----

/** Run `request` against a bound well past its own deadline, so a hang is a failure and not a hung suite. */
async function settledWithin(ms: number, request: Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request.catch((err: unknown) => err),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve('still pending'), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A real server that answers 200, sends one chunk, and never sends another. */
async function withStallingServer(fn: (url: string) => Promise<void>): Promise<void> {
  let stalled: ReadableStreamDefaultController<Uint8Array> | undefined;
  const server = Deno.serve({ port: 0, hostname: '127.0.0.1', onListen: () => {} }, () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          stalled = controller;
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
      }),
      { status: 200 },
    ));
  try {
    await fn(`http://127.0.0.1:${server.addr.port}/`);
  } finally {
    // Let the body end, so a test that failed to abort it does not hang the shutdown.
    try { stalled?.close(); } catch { /* the client is already gone */ }
    await server.shutdown();
  }
}

Deno.test('fetchBodyWithTimeout: with the real fetch, a body that stalls after its headers ends as a timeout', async () => {
  await withStallingServer(async (url) => {
    let headersArrived = false;
    const outcome = await settledWithin(3_000, fetchBodyWithTimeout(url, { timeout: 200 }, (response) => {
      headersArrived = true;
      return response.arrayBuffer();
    }));
    assert(headersArrived, 'the body phase was reached, so this is not the headers timeout');
    assert(isTimeoutError(outcome), `expected an AbortError, got ${outcome}`);
  });
});

Deno.test('fetchBodyWithTimeout: a read that never looks at the signal still ends at the deadline', async () => {
  await withFetch(async () => {
    const outcome = await settledWithin(3_000, fetchBodyWithTimeout(
      'https://cdn.example/picture.jpg',
      { timeout: 50 },
      () => new Promise<never>(() => {}),
    ));
    assert(isTimeoutError(outcome), `expected an AbortError, got ${outcome}`);
  });
});

Deno.test('fetchBodyWithTimeout: headers that never arrive end as a timeout too', async () => {
  await withFetch(async () => {
    const outcome = await settledWithin(3_000, fetchBodyWithTimeout(
      'https://cdn.example/picture.jpg',
      { timeout: 50 },
      (response) => response.text(),
    ));
    assert(isTimeoutError(outcome), `expected an AbortError, got ${outcome}`);
  }, () => new Promise<Response>(() => {}));
});

Deno.test("fetchBodyWithTimeout: a caller's abort during the body read ends it at once", async () => {
  await withFetch(async () => {
    const caller = new AbortController();
    const outcome = await settledWithin(1_000, fetchBodyWithTimeout(
      'https://cdn.example/picture.jpg',
      { signal: caller.signal, timeout: 60_000 },
      () => {
        caller.abort();
        return new Promise<never>(() => {});
      },
    ));
    assert(isTimeoutError(outcome), `expected an AbortError at once, got ${outcome}`);
  });
});

Deno.test('fetchBodyWithTimeout: a signal aborted before the call aborts the request', async () => {
  await withFetch(async (seen) => {
    const caller = new AbortController();
    caller.abort();
    const outcome = await settledWithin(1_000, fetchBodyWithTimeout(
      'https://cdn.example/picture.jpg',
      { signal: caller.signal, timeout: 60_000 },
      (response) => response.text(),
    ));
    assert(isTimeoutError(outcome), `expected an AbortError at once, got ${outcome}`);
    assert(seen.abortedAtCall.every((aborted) => aborted), `fetch saw ${JSON.stringify(seen.abortedAtCall)}`);
  });
});

Deno.test('fetchBodyWithTimeout: a read that finishes returns its value', async () => {
  await withFetch(async () => {
    const text = await fetchBodyWithTimeout(
      'https://cdn.example/picture.jpg',
      { timeout: 60_000 },
      (response) => response.text(),
    );
    assertEquals(text, 'ok');
  });
});

Deno.test("fetchBodyWithTimeout: a finished read lets go of the caller's signal and of its own timer", async () => {
  // The caller's signal may outlive many requests; each must not leave a listener on it.
  const realFetch = globalThis.fetch;
  let sent: AbortSignal | null | undefined;
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    sent = init?.signal;
    return Promise.resolve(new Response('ok'));
  }) as typeof fetch;
  try {
    const caller = new AbortController();
    await fetchBodyWithTimeout('https://cdn.example/picture.jpg', { signal: caller.signal, timeout: 30 }, (r) => r.text());
    await new Promise((resolve) => setTimeout(resolve, 60));
    assertEquals(sent?.aborted, false, 'the deadline still ran after the read had finished');
    caller.abort();
    assertEquals(sent?.aborted, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test('fetchBodyWithTimeout: an error the read throws reaches the caller as itself', async () => {
  await withFetch(async () => {
    const own = new TypeError('body broke off');
    const outcome = await settledWithin(1_000, fetchBodyWithTimeout(
      'https://cdn.example/picture.jpg',
      { timeout: 60_000 },
      () => Promise.reject(own),
    ));
    assert(outcome === own, `expected the read's own error, got ${outcome}`);
  });
});
