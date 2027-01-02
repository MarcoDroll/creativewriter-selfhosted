/**
 * Deno tests for a streamed Included answer (#2512), asked of the premium function's real handler: what the author's
 * app gets, when it gets it, and what the Included budget is charged. The rewriting itself is tested in
 * `included-chat-stream.test.ts`, a stream's deadline in `provider-answer-route.test.ts`.
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/premium/included-chat-stream-route.test.ts
 */

import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { type AskOptions, askPremium, jsonAnswer } from './premium-route-harness.ts';
import { deepseekFrame, DONE, KEEP_ALIVE } from './included-chat-stream.cases.ts';

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

const MESSAGES = [{ role: 'user', content: 'Hello' }];
const USAGE = { prompt_tokens: 120_000, completion_tokens: 900, total_tokens: 120_900, prompt_cache_hit_tokens: 100_000, prompt_cache_miss_tokens: 20_000 };
const END = deepseekFrame({ content: '' }, 'stop', USAGE);
const SMALL_END = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: USAGE })}\n\n`;

const prose = (content: string) => deepseekFrame({ content });
const small = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

/** DeepSeek's side of a stream, sent by the test: each `send` is one read of the function's. */
function deepseekBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let letGo = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    cancel() { letGo = true; },
  });
  return {
    answer: () => new Response(body),
    send: (...reads: (string | Uint8Array)[]) =>
      reads.forEach((read) => controller.enqueue(typeof read === 'string' ? new TextEncoder().encode(read) : read)),
    /** Once the function has read all that was sent. */
    taken: async () => {
      while ((controller.desiredSize ?? 1) < 1) await pause();
    },
    end: () => controller.close(),
    breakOff: () => controller.error(new Error('connection reset')),
    letGo: () => letGo,
  };
}

const askStream = (answer: () => Response, options?: AskOptions) =>
  askPremium('/ai/chat', { stream: true, messages: MESSAGES }, answer, options);

/** The answer's text a read at a time. */
function reads(response: Response): { next: () => Promise<string>; leave: () => Promise<void> } {
  const reader = response.body!.getReader();
  return {
    next: async () => new TextDecoder().decode((await reader.read()).value),
    leave: () => reader.cancel(),
  };
}

/** The Supabase client the module opens is not closed; see cors-preflight-every-function.test.ts. */
function routeTest(name: string, fn: () => Promise<void>): void {
  Deno.test({ name: `premium /ai/chat streamed: ${name}`, sanitizeOps: false, sanitizeResources: false, fn });
}

routeTest('the envelope is gone, and the charge is the one of the same answer in one body', async () => {
  const deepseek = deepseekBody();
  deepseek.send(prose('Once'), prose(' upon') + prose(' a'), prose(' time'), END, DONE);
  deepseek.end();

  const streamed = await askStream(deepseek.answer);
  const whole = await askPremium('/ai/chat', { stream: false, messages: MESSAGES }, () => jsonAnswer({ choices: [], usage: USAGE }));

  assertEquals(streamed.answer, small('Once') + small(' upon a') + small(' time') + SMALL_END + DONE);
  assertEquals(streamed.headers.get('Content-Type'), 'text/event-stream');
  assertEquals(streamed.charges.length, 1);
  assertEquals(streamed.charges, whole.charges);
});

routeTest('a keep-alive and each word go out before DeepSeek sends anything more', async () => {
  const deepseek = deepseekBody();

  await askStream(deepseek.answer, {
    read: async (response) => {
      const { next } = reads(response);
      for (const [sent, got] of [[KEEP_ALIVE, KEEP_ALIVE], [KEEP_ALIVE, KEEP_ALIVE], [prose('Once'), small('Once')], [prose(' upon'), small(' upon')]]) {
        deepseek.send(sent);
        assertEquals(await next(), got);
      }
      deepseek.end();
      return '';
    },
  });
});

routeTest('a character split across two reads arrives whole, and the first of them sends nothing', async () => {
  const deepseek = deepseekBody();
  const bytes = new TextEncoder().encode(prose('🚪'));
  const inside = bytes.indexOf(0xf0) + 2;
  deepseek.send(bytes.slice(0, inside), bytes.slice(inside));
  deepseek.end();

  await askStream(deepseek.answer, {
    read: async (response) => {
      const { next } = reads(response);
      assertEquals([await next(), await next()], [small('🚪'), '']);
      return '';
    },
  });
});

for (const how of ['end', 'breakOff'] as const) {
  routeTest(`a reply cut off inside a frame (${how}) keeps its words, is given no end, and is not charged`, async () => {
    const deepseek = deepseekBody();
    const half = prose(' door').slice(0, 220);

    const { status, answer, charges } = await askStream(deepseek.answer, {
      read: async (response) => {
        const { next } = reads(response);
        deepseek.send(prose('The'), half);
        const first = await next();
        await deepseek.taken(); // a broken stream gives up what it still held
        deepseek[how]();
        return first + await next() + await next();
      },
    });

    assertEquals(status, 200);
    assertEquals(answer, small('The') + half);
    assertEquals(charges, []);
  });
}

routeTest('usage on a last line with no newline is charged', async () => {
  const deepseek = deepseekBody();
  deepseek.send(prose('Once'), END.trimEnd());
  deepseek.end();

  const { answer, charges } = await askStream(deepseek.answer);

  assertEquals(answer, small('Once') + SMALL_END);
  assertEquals(charges.length, 1);
});

routeTest('an author who leaves is still charged: DeepSeek is read on to its usage, and then let go', async () => {
  const deepseek = deepseekBody();

  const { charges } = await askStream(deepseek.answer, {
    read: async (response, soFar) => {
      const { next, leave } = reads(response);
      deepseek.send(prose('Once'));
      assertEquals(await next(), small('Once'));
      await leave();
      deepseek.send(prose(' upon'), prose(' a time'));
      await deepseek.taken();
      assertEquals([deepseek.letGo(), soFar.length], [false, 0], 'let go before the usage');
      deepseek.send(END);
      // Until the charge has landed: the harness takes its stubs away once this is over.
      while (!soFar.length) await pause();
      return '';
    },
  });

  assert(deepseek.letGo());
  assertEquals(charges.length, 1);
});
