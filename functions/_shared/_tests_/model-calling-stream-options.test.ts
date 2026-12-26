/**
 * Deno tests: `streamToClient` asks a strict server once more without `stream_options` when it
 * refuses the field, and remembers that server for the isolate (#2260, the server twin of #108).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/_shared/_tests_/model-calling-stream-options.test.ts
 *
 * The memory is a module-level `Set` that outlives a test in one `deno test` process, so every
 * test points `OPENAI_COMPATIBLE_BASE_URL` at a host of its own. The env and `fetch` are restored
 * in a `finally`: `deno test … supabase/functions/` runs every test file in one process.
 */

import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { streamToClient, type SlotTuning } from '../model-calling.ts';
import { UpstreamError } from '../api-errors.ts';

const SLOT = 'openaiCompatible:local-model';
const CONFIG = { maxTokens: 100, temperature: 0.7 };

const SSE = [
  `data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' } }] })}`,
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
  'data: [DONE]',
  '',
].join('\n');

const REFUSAL = '{"error":{"message":"Unrecognized request argument supplied: stream_options"}}';

type Answer = () => Response;
const ok: Answer = () => new Response(SSE, { headers: { 'Content-Type': 'text/event-stream' } });
const status = (code: number, body: string): Answer => () => new Response(body, { status: code });

/**
 * Run `fn` against a self-hosted OpenAI-compatible server at `host`, which answers each request
 * with the next of `answers` (the last one repeats). Returns every request body sent.
 */
async function withServer(
  host: string,
  answers: Answer[],
  fn: (bodies: Record<string, unknown>[]) => Promise<void>,
  env: Record<string, string> = {},
): Promise<Record<string, unknown>[]> {
  const vars = { SELF_HOSTED: 'true', OPENAI_COMPATIBLE_BASE_URL: `http://${host}:1234`, ...env };
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, Deno.env.get(k)]));
  for (const [k, v] of Object.entries(vars)) Deno.env.set(k, v);
  const realFetch = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')));
    return Promise.resolve(answers[Math.min(bodies.length, answers.length) - 1]());
  };
  try {
    await fn(bodies);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
  return bodies;
}

function stream(slot = SLOT, signal?: AbortSignal, config: typeof CONFIG & SlotTuning = CONFIG) {
  const writer = new WritableStream<Uint8Array>().getWriter();
  return streamToClient(writer, slot, 'sys', 'user', null, config, null, undefined, 120_000, signal);
}

Deno.test('a 400 naming stream_options is sent once more without it, and the server is remembered', async () => {
  const host = 'refuses-once.test';
  const first = await withServer(host, [status(400, REFUSAL), ok], async () => {
    const result = await stream();
    assertEquals(result.content, 'hello');
  });
  assertEquals(first.length, 2);
  assert('stream_options' in first[0], 'the first request asks for usage');
  assert(!('stream_options' in first[1]), 'the retry does not');

  // A later call (another phase, or another invocation on this isolate) skips the field at once.
  const later = await withServer(host, [ok], async () => {
    assertEquals((await stream()).content, 'hello');
  });
  assertEquals(later.length, 1);
  assert(!('stream_options' in later[0]));
});

Deno.test('an ollama: server is remembered too', async () => {
  const env = { OLLAMA_BASE_URL: 'http://ollama-refuses.test:11434' };
  const first = await withServer('unused-ollama.test', [status(400, REFUSAL), ok], async () => {
    assertEquals((await stream('ollama:llama3')).content, 'hello');
  }, env);
  assertEquals(first.length, 2);
  const later = await withServer('unused-ollama.test', [ok], async () => {
    await stream('ollama:llama3');
  }, env);
  assertEquals(later.length, 1);
  assert(!('stream_options' in later[0]));
});

Deno.test('a refusal naming only include_usage is retried too', async () => {
  const bodies = await withServer('leaf-only.test', [status(422, 'unknown field `include_usage`'), ok], async () => {
    assertEquals((await stream()).content, 'hello');
  });
  assertEquals(bodies.length, 2);
  assert(!('stream_options' in bodies[1]));
});

for (const [name, code, body] of [
  ['a 400 that does not name the field', 400, '{"error":"model not found"}'],
  ['a 429 that echoes the request', 429, `rate limited: ${REFUSAL}`],
  ['a 408 that echoes the request', 408, `timeout: ${REFUSAL}`],
  ['a 5xx that names the field', 500, REFUSAL],
] as const) {
  Deno.test(`${name} is not retried`, async () => {
    const host = `no-retry-${code}-${name.length}.test`;
    const bodies = await withServer(host, [status(code, body), ok], async () => {
      await assertRejects(() => stream(), UpstreamError);
    });
    assertEquals(bodies.length, 1);
    assert('stream_options' in bodies[0]);
  });
}

Deno.test('a retry that fails is not remembered', async () => {
  const host = 'retry-fails.test';
  const bodies = await withServer(host, [status(400, REFUSAL), status(400, 'bad request')], async () => {
    await assertRejects(() => stream(), UpstreamError);
  });
  assertEquals(bodies.length, 2);

  const later = await withServer(host, [ok], async () => {
    await stream();
  });
  assert('stream_options' in later[0], 'a server the retry did not prove keeps being asked for usage');
});

Deno.test('an included: slot is never retried without stream_options (its usage is billed)', async () => {
  // Capital I: `ModelService` mints it so, and the check must read the provider, not the prefix.
  const bodies = await withServer('included.test', [status(400, REFUSAL), ok], async () => {
    await assertRejects(() => stream('Included:deepseek-chat'), UpstreamError);
  }, { DEEPSEEK_API_KEY: 'sk-test' });
  assertEquals(bodies.length, 1);
  assert('stream_options' in bodies[0]);
});

Deno.test('a hosted provider is retried without stream_options but never remembered', async () => {
  // OpenRouter's URL is shared by every author on a hosted isolate: one odd answer must not turn
  // usage off for all of them.
  const answers = [status(400, REFUSAL), ok];
  const first = await withServer('hosted.test', answers, async () => {
    assertEquals((await stream('openrouter:some/model')).content, 'hello');
  });
  assertEquals(first.length, 2);
  assert(!('stream_options' in first[1]));

  const later = await withServer('hosted.test', [ok], async () => {
    await stream('openrouter:some/model');
  });
  assertEquals(later.length, 1);
  assert('stream_options' in later[0], 'a hosted URL keeps being asked for usage');
});

Deno.test('the usage retry and the credit retry stay independent', async () => {
  // A plain OpenRouter slot that thinks unasked is padded to 30000 (#1856). Refused for the field,
  // then for credit: the credit retry goes out at the unpadded budget and, the URL being a hosted
  // one that is never remembered, asks for usage again — which this time streams.
  const plain = { maxTokens: 1500, temperature: 0.7, allowanceRatio: 19, fromSlotMap: true };
  const credit = JSON.stringify({ error: { code: 402, message: 'requires more credits', metadata: { limit_source: 'openrouter_credits' } } });
  const bodies = await withServer('credit.test', [status(400, REFUSAL), status(402, credit), ok], async () => {
    assertEquals((await stream('openrouter:some/thinker', undefined, plain)).content, 'hello');
  });
  assertEquals(bodies.map(b => b.max_tokens), [30000, 30000, 1500]);
  assertEquals(bodies.map(b => 'stream_options' in b), [true, false, true]);
});

Deno.test('a phase aborted while the refusal was read sends no retry', async () => {
  const controller = new AbortController();
  const refuseAndAbort: Answer = () => {
    controller.abort();
    return new Response(REFUSAL, { status: 400 });
  };
  const bodies = await withServer('aborted.test', [refuseAndAbort, ok], async () => {
    const err = await assertRejects(() => stream(SLOT, controller.signal));
    assertEquals((err as Error).name, 'AbortError');
  });
  assertEquals(bodies.length, 1);
});
