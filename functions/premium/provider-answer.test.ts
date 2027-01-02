/**
 * Deno tests for `fetchProviderAnswer`'s own rules, with real timers. What each route makes of them is in
 * `provider-answer-route.test.ts`.
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/premium/provider-answer.test.ts
 *
 * Run in CI via the "Test (Edge Functions / Deno)" step in ci.yml's lint-and-test job.
 */

import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { ANSWER_WITHIN_MS, fetchProviderAnswer, PROVIDER_CALL_MS, providerCallMs } from './provider-answer.ts';

const URL = 'https://provider.example/answer';
const text = (response: Response) => response.text();
const never = () => false;

/** Runs `ask` against a provider that answers `respond(signal)`. Says how often it was asked. */
async function withProvider(respond: (signal: AbortSignal) => Promise<Response>, ask: () => Promise<void>): Promise<number> {
  const realFetch = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = ((_: string, init: RequestInit) => {
    asked++;
    return respond(init.signal!);
  }) as typeof fetch;
  try {
    await ask();
    return asked;
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** A body that says `done` after `ms`. */
const slowBody = (ms: number) =>
  new ReadableStream({
    start(controller) {
      setTimeout(() => {
        controller.enqueue(new TextEncoder().encode('done'));
        controller.close();
      }, ms);
    },
  });

Deno.test('fetchProviderAnswer: headers that are late end the call before its whole deadline', async () => {
  await withProvider(
    (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    async () => {
      const startedAt = Date.now();
      await assertRejects(
        () => fetchProviderAnswer(URL, { timeout: 5_000, headersTimeout: 20 }, text, never),
        DOMException,
      );
      assertEquals(Date.now() - startedAt < 2_000, true);
    },
  );
});

Deno.test('fetchProviderAnswer: the headers\' own limit does not cut a body that is still coming', async () => {
  await withProvider(() => Promise.resolve(new Response(slowBody(120))), async () => {
    const answer = await fetchProviderAnswer(URL, { timeout: 5_000, headersTimeout: 40 }, text, never);
    assertEquals(answer.ok && answer.data, 'done');
  });
});

Deno.test('fetchProviderAnswer: with no time left nothing is sent', async () => {
  const asked = await withProvider(() => Promise.resolve(new Response('ok')), async () => {
    await assertRejects(() => fetchProviderAnswer(URL, { timeout: 0 }, text, never), DOMException);
  });
  assertEquals(asked, 0);
});

Deno.test('fetchProviderAnswer: a refusal whose body breaks off is answered from its status, if that decides', async () => {
  const broken = () => new ReadableStream({ start: (controller) => controller.error(new TypeError('reset')) });
  await withProvider(() => Promise.resolve(new Response(broken(), { status: 429 })), async () => {
    const answer = await fetchProviderAnswer(URL, { timeout: 5_000 }, text, never);
    assertEquals(!answer.ok && answer.status, 429);
    await assertRejects(() => fetchProviderAnswer(URL, { timeout: 5_000 }, text, () => true), TypeError, 'reset');
  });
});

Deno.test('providerCallMs: at most the call\'s own limit, and never past the author\'s request', () => {
  assertEquals(providerCallMs(Date.now()), PROVIDER_CALL_MS);
  assertEquals(providerCallMs(Date.now() - ANSWER_WITHIN_MS) <= 0, true);
});
