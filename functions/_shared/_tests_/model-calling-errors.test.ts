/**
 * Deno tests for the ERROR paths of `callModel` / `streamToClient` (model-calling.ts).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/_shared/_tests_/model-calling-errors.test.ts
 *
 * The first tests either function has: `model-calling-upstream.test.ts` covers
 * `resolveUpstream` and `toChatCompletionsUrl` only, so until now nothing pinned what a
 * non-2xx upstream response actually becomes. It used to become a bare `Error` whose
 * message had the status baked into English prose; it is now an `UpstreamError` carrying
 * a code, which is the whole point of this change and is trivially re-flattenable.
 *
 * `globalThis.fetch` is ASSIGNED, never spied — jasmine's double-spy throw is a frontend
 * rule, but the same reasoning holds here and assignment restores cleanly in a `finally`.
 *
 * FOOTGUN, same as its neighbour: `deno test … supabase/functions/` runs every test in
 * ONE process and `stripe/_tests_/self-hosted-lockdown.test.ts` sets `SELF_HOSTED=true`
 * at module scope. These use an `openrouter:` slot, which reads no env at all, and the
 * env is still saved and restored so a future local-provider case here cannot leak.
 */

import { assert, assertEquals, assertRejects, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { callModel, streamToClient } from '../model-calling.ts';
import { UpstreamError } from '../api-errors.ts';

const SLOT = 'openrouter:anthropic/claude-3.5-sonnet';
const CONFIG = { maxTokens: 100, temperature: 0.7 };

/** Run `fn` with `fetch` answering `response`, restoring the real one afterwards. */
async function withFetch(response: Response, fn: () => Promise<void>): Promise<void> {
  const realFetch = globalThis.fetch;
  const savedSelfHosted = Deno.env.get('SELF_HOSTED');
  globalThis.fetch = () => Promise.resolve(response);
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
    if (savedSelfHosted === undefined) Deno.env.delete('SELF_HOSTED');
    else Deno.env.set('SELF_HOSTED', savedSelfHosted);
  }
}

/** A writer that swallows everything — streamToClient needs one to exist. */
function nullWriter(): WritableStreamDefaultWriter {
  return new WritableStream<Uint8Array>().getWriter();
}

Deno.test('callModel and streamToClient send a Venice slot the configured effort (#107)', async () => {
  // Not an error path, but the only file that drives both callers directly: each builds its own
  // body and has to hand `config.reasoningEffort` to `resolveUpstream`. The 401 just ends the
  // call once the body has been seen.
  const sent: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    sent.push((JSON.parse(String(init?.body ?? '{}')) as { reasoning_effort?: unknown }).reasoning_effort);
    return Promise.resolve(new Response('invalid api key', { status: 401 }));
  };
  try {
    const config = { ...CONFIG, reasoningEffort: 'low' as const };
    await assertRejects(() => callModel('venice:m', 'sys', 'user', config, 'vk'), UpstreamError);
    const writer = nullWriter();
    await assertRejects(() => streamToClient(writer, 'venice:m', 'sys', 'user', null, config, 'vk'), UpstreamError);
    await writer.close().catch(() => { /* nothing read it */ });
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(sent, ['low', 'low']);
});

Deno.test('callModel and streamToClient send a NanoGPT slot its effort and clamp max_tokens to its ceiling', async () => {
  const sent: { reasoning_effort?: unknown; max_tokens?: number }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body ?? '{}')));
    return Promise.resolve(new Response('invalid api key', { status: 401 }));
  };
  try {
    const tuned = { maxTokens: 1500, temperature: 0.5, reasoningEffort: 'low' as const, maxOutput: 2000 };
    await assertRejects(() => callModel('nanogpt:m', 'sys', 'user', tuned, 'nk'), UpstreamError);
    const writer = nullWriter();
    await assertRejects(() => streamToClient(writer, 'nanogpt:m', 'sys', 'user', null, tuned, 'nk'), UpstreamError);
    await writer.close().catch(() => { /* nothing read it */ });
    // A model that lists no levels: no effort is sent, not a server-chosen one.
    await assertRejects(() => callModel('nanogpt:m', 'sys', 'user', { maxTokens: 1500, temperature: 0.5 }, 'nk'), UpstreamError);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(sent.map(b => b.reasoning_effort), ['low', 'low', undefined]);
  assertEquals(sent.map(b => b.max_tokens), [2000, 2000, 3000]);
});

Deno.test('callModel and streamToClient send no temperature to a slot marked omitTemperature', async () => {
  const sent: { temperature?: unknown }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body ?? '{}')));
    return Promise.resolve(new Response('invalid api key', { status: 401 }));
  };
  try {
    // Kimi K3 on NanoGPT answers 400 `param: temperature` to any value but 1 (probed 2026-12-13).
    const omitted = { maxTokens: 1500, temperature: 0.5, omitTemperature: true };
    await assertRejects(() => callModel('nanogpt:moonshotai/kimi-k3', 'sys', 'user', omitted, 'nk'), UpstreamError);
    const writer = nullWriter();
    await assertRejects(() => streamToClient(writer, 'nanogpt:moonshotai/kimi-k3', 'sys', 'user', null, omitted, 'nk'), UpstreamError);
    await writer.close().catch(() => { /* nothing read it */ });
    await assertRejects(() => callModel('nanogpt:m', 'sys', 'user', { maxTokens: 1500, temperature: 0.5 }, 'nk'), UpstreamError);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(sent.map(b => 'temperature' in b), [false, false, true]);
  assertEquals(sent[2].temperature, 0.5);
});

Deno.test('callModel codes a NanoGPT 402 as provider-balance-low', async () => {
  await withFetch(new Response('{"error":{"message":"Insufficient balance"}}', { status: 402 }), async () => {
    const err = await assertRejects(() => callModel('nanogpt:m', 'sys', 'user', CONFIG, 'nk'), UpstreamError);
    assertEquals(err.code, 'provider-balance-low');
    assertEquals(err.status, 502);
  });
});

Deno.test('callModel throws a coded UpstreamError on a rejected key', async () => {
  await withFetch(new Response('invalid api key', { status: 401 }), async () => {
    const err = await assertRejects(
      () => callModel(SLOT, 'sys', 'user', CONFIG, 'sk-bad'),
      UpstreamError,
    );
    assertEquals(err.code, 'api-key-invalid');
    assertEquals(err.status, 502);
    assertStringIncludes(err.message, 'Model API error (401)');
  });
});

Deno.test('callModel throws rate-limited on a 429', async () => {
  await withFetch(new Response('{"error":"too many"}', { status: 429 }), async () => {
    const err = await assertRejects(() => callModel(SLOT, 'sys', 'user', CONFIG, 'sk-x'), UpstreamError);
    assertEquals(err.code, 'rate-limited');
    assertEquals(err.status, 429);
  });
});

Deno.test('callModel relays an unclassifiable body as provider-message', async () => {
  await withFetch(new Response('upstream exploded', { status: 500 }), async () => {
    const err = await assertRejects(() => callModel(SLOT, 'sys', 'user', CONFIG, 'sk-x'), UpstreamError);
    assertEquals(err.code, 'provider-message');
    assertEquals(err.status, 502);
    assertStringIncludes(err.message, 'upstream exploded');
  });
});

Deno.test('streamToClient throws a coded UpstreamError on a non-2xx', async () => {
  await withFetch(new Response('rate limit exceeded', { status: 500 }), async () => {
    const writer = nullWriter();
    const err = await assertRejects(
      () => streamToClient(writer, SLOT, 'sys', 'user', null, CONFIG, 'sk-x'),
      UpstreamError,
    );
    assertEquals(err.code, 'rate-limited');
    assertEquals(err.status, 429);
    await writer.close().catch(() => { /* nothing read it */ });
  });
});

Deno.test('streamToClient answers provider-unavailable for a 200 with no body', async () => {
  // A 204 is the only way to build a bodyless Response; what matters is that the OK
  // branch with `!response.body` no longer throws an uncoded bare Error.
  await withFetch(new Response(null, { status: 204 }), async () => {
    const writer = nullWriter();
    const err = await assertRejects(
      () => streamToClient(writer, SLOT, 'sys', 'user', null, CONFIG, 'sk-x'),
      UpstreamError,
    );
    assertEquals(err.code, 'provider-unavailable');
    assertEquals(err.status, 502);
    assert(err.message.includes('Empty response body'));
    await writer.close().catch(() => { /* nothing read it */ });
  });
});
