/**
 * Deno tests for Deep Writer's retry of an OpenRouter phase refused for credit (#1856), through
 * `callModel` and `streamToClient` (model-calling.ts).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/_shared/_tests_/openrouter-credit-fallback.test.ts
 *
 * A plain OpenRouter slot whose model thinks unasked is sent only `{ allowanceRatio, maxOutput? }`
 * (#106, #1847), and `maxTokensForSlot` pads its phase by that ratio: a 1500-token phase at ratio
 * 19 goes out as 30000. OpenRouter prices a request at its `max_tokens` before running it, so a
 * low balance answers 402. The browser sends such a request once more without the room
 * (`sendWithCreditFallback`, #1844); these pin that the server now does the same, and only there.
 *
 * `globalThis.fetch` is ASSIGNED and restored in a `finally`, like its neighbours. The slots are
 * `openrouter:`, which reads no env, and `SELF_HOSTED` is saved and restored all the same.
 */

import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { callModel, streamToClient, type SlotTuning } from '../model-calling.ts';
import { UpstreamError } from '../api-errors.ts';

const SLOT = 'openrouter:moonshotai/kimi-k3.1-pro';
/** A plan phase (1500) on a model that thinks unasked at max: 1500 + min(1500 × 19, 32000) = 30000. */
const PLAIN = { maxTokens: 1500, temperature: 0.7, allowanceRatio: 19, fromSlotMap: true } satisfies SlotTuning & { maxTokens: number; temperature: number };

function refusal(metadata: Record<string, unknown> | undefined, message = 'This request requires more credits, or fewer max_tokens. You requested up to 30000 tokens, but can only afford 900.'): Response {
  return new Response(JSON.stringify({ error: { code: 402, message, ...(metadata ? { metadata } : {}) } }), { status: 402 });
}

const CREDITS = { limit_source: 'openrouter_credits' };

function answer(content: string): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function stream(content: string): Response {
  const frames = [
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n`,
    'data: [DONE]\n',
  ];
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(new TextEncoder().encode(f));
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/**
 * Answer each request with the next of `responses`, recording every `max_tokens` sent. Returns them.
 * Running out of answers is a failure of the test, not a hang: a third request gets a 500.
 */
async function withFetch(responses: Response[], fn: () => Promise<void>): Promise<number[]> {
  const realFetch = globalThis.fetch;
  const savedSelfHosted = Deno.env.get('SELF_HOSTED');
  const sent: number[] = [];
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    sent.push((JSON.parse(String(init?.body ?? '{}')) as { max_tokens: number }).max_tokens);
    return Promise.resolve(responses.shift() ?? new Response('no more answers', { status: 500 }));
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
    if (savedSelfHosted === undefined) Deno.env.delete('SELF_HOSTED');
    else Deno.env.set('SELF_HOSTED', savedSelfHosted);
  }
  return sent;
}

async function balanceLow(promise: Promise<unknown>): Promise<void> {
  const err = await assertRejects(() => promise, UpstreamError);
  assertEquals(err.code, 'provider-balance-low');
}

Deno.test('callModel: a plain thinks-unasked slot refused for credit is sent again at the unpadded budget, and succeeds', async () => {
  let content = '';
  const sent = await withFetch([refusal(CREDITS), answer('the plan')], async () => {
    content = (await callModel(SLOT, 'sys', 'user', PLAIN, 'sk-or')).content;
  });
  assertEquals(sent, [30000, 1500]);
  assertEquals(content, 'the plan');
});

Deno.test('callModel: the size OpenRouter says it can afford is used when it is above the unpadded budget', async () => {
  // No `limit_source`: the older body shape, read by its wording, as the browser does.
  const words = 'This request requires more credits, or fewer max_tokens. You requested up to 30000 tokens, but can only afford 4100.';
  const sent = await withFetch([refusal(undefined, words), answer('the plan')], async () => {
    await callModel(SLOT, 'sys', 'user', PLAIN, 'sk-or');
  });
  assertEquals(sent, [30000, 4100]);
});

Deno.test('callModel: an in-flight budget 402 is not retried, and stays provider-balance-low', async () => {
  const sent = await withFetch([refusal({ limit_source: 'openrouter_in_flight_budget' }), answer('never read')], async () => {
    await balanceLow(callModel(SLOT, 'sys', 'user', PLAIN, 'sk-or'));
  });
  assertEquals(sent, [30000]);
});

/** A `:reasoning` slot as the browser sends it: the real id, the effort, and the room that effort gets. */
const asked = (reasoning: NonNullable<SlotTuning['reasoning']>, allowanceRatio: number) =>
  ({ ...PLAIN, upstreamModel: 'openai/gpt-5.5-pro', reasoning, allowanceRatio }) satisfies SlotTuning;
const REASONING_SLOT = 'openrouter:openai/gpt-5.5-pro:reasoning';

Deno.test('callModel: a :reasoning slot at high with the full room goes again at the room it had before, still thinking (#2900)', async () => {
  const sent = await withFetch([refusal(CREDITS), answer('the plan')], async () => {
    assertEquals((await callModel(REASONING_SLOT, 'sys', 'user', asked({ effort: 'high' }, 19), 'sk-or')).content, 'the plan');
  });
  // 1500 + 1500 × 4: high's own share, 80%.
  assertEquals(sent, [30000, 7500]);
});

Deno.test('streamToClient: and the same for a streamed phase, held to the model ceiling (#2900)', async () => {
  const writer = new WritableStream<Uint8Array>().getWriter();
  const sent = await withFetch([refusal(CREDITS), stream('the draft')], async () => {
    await streamToClient(writer, REASONING_SLOT, 'sys', 'user', null, { ...asked({ effort: 'high' }, 19), maxOutput: 16000 }, 'sk-or');
  });
  await writer.close().catch(() => { /* nothing read it */ });
  assertEquals(sent, [16000, 7500]);
});

Deno.test('callModel: a :reasoning slot at high from a client that sends the smaller room is not retried, as before (#2900)', async () => {
  const sent = await withFetch([refusal(CREDITS), answer('never read')], async () => {
    await balanceLow(callModel(REASONING_SLOT, 'sys', 'user', asked({ effort: 'high' }, 4), 'sk-or'));
  });
  assertEquals(sent, [7500]);
});

Deno.test('callModel: a :reasoning slot whose room never was smaller is not retried', async () => {
  for (const reasoning of [{ effort: 'max' as const }, { effort: 'xhigh' as const }, { enabled: true as const }]) {
    const sent = await withFetch([refusal(CREDITS), answer('never read')], async () => {
      await balanceLow(callModel(REASONING_SLOT, 'sys', 'user', asked(reasoning, 19), 'sk-or'));
    });
    assertEquals(sent, [30000], JSON.stringify(reasoning));
  }
});

Deno.test('callModel: a second refusal is not retried again, and stays provider-balance-low', async () => {
  const sent = await withFetch([refusal(CREDITS), refusal(CREDITS), answer('never read')], async () => {
    await balanceLow(callModel(SLOT, 'sys', 'user', PLAIN, 'sk-or'));
  });
  assertEquals(sent, [30000, 1500]);
});

Deno.test('callModel: a flat OpenRouter slot (no ratio) refused for credit is not retried', async () => {
  const sent = await withFetch([refusal(CREDITS), answer('never read')], async () => {
    await balanceLow(callModel(SLOT, 'sys', 'user', { maxTokens: 1500, temperature: 0.7 }, 'sk-or'));
  });
  assertEquals(sent, [1500]);
});

Deno.test('callModel: another provider\'s padded slot is not retried, whatever its 402 says', async () => {
  // NanoGPT pads its phases too (1500 → 3000), and answers a spent balance with a 402: that one
  // is the author's balance, not a price OpenRouter put on this one request.
  const sent = await withFetch([refusal(CREDITS), answer('never read')], async () => {
    await balanceLow(callModel('nanogpt:moonshotai/kimi-k3', 'sys', 'user', { maxTokens: 1500, temperature: 0.7, fromSlotMap: true }, 'nk'));
  });
  assertEquals(sent, [3000]);
});

Deno.test('streamToClient: a plain thinks-unasked slot refused for credit streams the retry at the unpadded budget', async () => {
  let content = '';
  const writer = new WritableStream<Uint8Array>().getWriter();
  const sent = await withFetch([refusal(CREDITS), stream('the draft')], async () => {
    content = (await streamToClient(writer, SLOT, 'sys', 'user', null, PLAIN, 'sk-or')).content;
  });
  await writer.close().catch(() => { /* nothing read it */ });
  assertEquals(sent, [30000, 1500]);
  assertEquals(content, 'the draft');
});

Deno.test('callModel: no retry where the model ceiling left the phase no room to take back', async () => {
  // Held to a listed `max_completion_tokens` of 1500, the padded total is the budget itself.
  const sent = await withFetch([refusal(CREDITS), answer('never read')], async () => {
    await balanceLow(callModel(SLOT, 'sys', 'user', { ...PLAIN, maxOutput: 1500 }, 'sk-or'));
  });
  assertEquals(sent, [1500]);
});

Deno.test('callModel: a phase aborted while the refusal came back sends no retry', async () => {
  // The watchdog fires between the 402 and the retry, which must not be sent. (`fetchWithTimeout`
  // would now abort it too (#2036), but this stub ignores the signal, so it pins the guard itself.)
  const watchdog = new AbortController();
  const refused = refusal(CREDITS);
  const sent = await withFetch([refused, answer('never read')], async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
      const response = realFetch(input, init);
      watchdog.abort();
      return response;
    };
    const err = await callModel(SLOT, 'sys', 'user', PLAIN, 'sk-or', undefined, 30_000, watchdog.signal)
      .then(() => null, (e: unknown) => e);
    assertEquals(err instanceof DOMException && err.name, 'AbortError');
  });
  assertEquals(sent, [30000]);
});

// The size that was sent, for the phases' truncation warnings (#2035). The router used to recompute
// the padded budget, so a phase retried at 1500 logged `maxTokens=30000`.

Deno.test('callModel: returns the max_tokens its credit retry was sent (#2035)', async () => {
  let sentMaxTokens: number | undefined;
  await withFetch([refusal(CREDITS), answer('the plan')], async () => {
    sentMaxTokens = (await callModel(SLOT, 'sys', 'user', PLAIN, 'sk-or')).sentMaxTokens;
  });
  assertEquals(sentMaxTokens, 1500);
});

Deno.test('callModel: returns the affordable size when the retry went out at it (#2035)', async () => {
  const words = 'This request requires more credits, or fewer max_tokens. You requested up to 30000 tokens, but can only afford 4100.';
  let sentMaxTokens: number | undefined;
  await withFetch([refusal(undefined, words), answer('the plan')], async () => {
    sentMaxTokens = (await callModel(SLOT, 'sys', 'user', PLAIN, 'sk-or')).sentMaxTokens;
  });
  assertEquals(sentMaxTokens, 4100);
});

Deno.test('callModel: returns the padded size when the first request went through (#2035)', async () => {
  let sentMaxTokens: number | undefined;
  await withFetch([answer('the plan')], async () => {
    sentMaxTokens = (await callModel(SLOT, 'sys', 'user', PLAIN, 'sk-or')).sentMaxTokens;
  });
  assertEquals(sentMaxTokens, 30000);
});

Deno.test('streamToClient: returns the max_tokens its credit retry was sent (#2035)', async () => {
  let sentMaxTokens: number | undefined;
  const writer = new WritableStream<Uint8Array>().getWriter();
  await withFetch([refusal(CREDITS), stream('the draft')], async () => {
    sentMaxTokens = (await streamToClient(writer, SLOT, 'sys', 'user', null, PLAIN, 'sk-or')).sentMaxTokens;
  });
  await writer.close().catch(() => { /* nothing read it */ });
  assertEquals(sentMaxTokens, 1500);
});
