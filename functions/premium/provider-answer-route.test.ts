/**
 * Deno tests for a provider that never finishes its answer (#2451), asked of the premium function's real
 * handler: `/ai/chat`, `/ai/image` and `/generate-portrait`, at each provider call they make.
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/premium/provider-answer-route.test.ts
 *
 * Run in CI via the "Test (Edge Functions / Deno)" step in ci.yml's lint-and-test job.
 *
 * Three things only `index.ts` decides: what the author is answered, what the Included budget is charged,
 * and how long each call is given. The picture's download has `image-download-route.test.ts`.
 */

import { assert, assertEquals, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  askPremium,
  DEADLINE_FIRES_AFTER_MS,
  jsonAnswer,
  type Outcome,
  type Provider,
  stalledAnswer,
} from './premium-route-harness.ts';

const PICTURE_URL = 'https://cdn.example/picture.jpg';
const USAGE = { prompt_tokens: 1_000, completion_tokens: 100 };
const PROMPT_ANSWER = { choices: [{ message: { content: 'a prompt' } }], usage: USAGE };

/** What a route test needs from the author's side. */
const CHAT = { path: '/ai/chat', body: { stream: false, messages: [{ role: 'user', content: 'Hello' }] } };
const STREAM = { path: '/ai/chat', body: { ...CHAT.body, stream: true } };
const READY_PROMPT = { path: '/ai/image', body: { prompt: 'a lighthouse' } };
const BUILT_PROMPT = { path: '/ai/image', body: { characterName: 'Mara' } };
const PORTRAIT = { path: '/generate-portrait', body: { openRouterApiKey: 'sk-or', characterName: 'Mara' } };

const picture = () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));

/** The prompt builds and the render works, unless a test says otherwise. */
function imageProvider({ prompt, render }: { prompt?: Provider; render?: Provider } = {}): Provider {
  return async (request, advance) => {
    if (request.url === PICTURE_URL) return picture();
    const isRender = request.url.startsWith('https://fal.run/')
      || (request.url.startsWith('https://openrouter.ai/') && !!(await request.clone().json()).modalities);
    if (!isRender) return prompt ? prompt(request, advance) : jsonAnswer(PROMPT_ANSWER);
    if (render) return render(request, advance);
    return jsonAnswer({
      images: [{ url: PICTURE_URL }],
      choices: [{ message: { images: [{ type: 'image_url', image_url: { url: PICTURE_URL } }] } }],
    });
  };
}

/** The Supabase client the module opens is not closed; see cors-preflight-every-function.test.ts. */
function routeTest(name: string, fn: () => Promise<void>): void {
  Deno.test({ name: `premium ${name}`, sanitizeOps: false, sanitizeResources: false, fn });
}

function assertAnswer({ status, answer }: Outcome, expected: { status: number; code?: string }): void {
  assertEquals({ status, code: answer.code }, { code: undefined, ...expected }, JSON.stringify(answer));
}

/** The last provider call is cancelled, and no deadline is left running. */
function assertLetGo({ calls, deadlinesLeft }: Outcome): void {
  assert(calls.at(-1)!.cancelled(), 'the provider request was not cancelled');
  assertEquals(deadlinesLeft, 0);
}

// --- a 200 whose body never comes -------------------------------------------------------------------

/** Each call, with how many calls and charges a stall in it leaves. */
const STALLS: { name: string; path: string; body: Record<string, unknown>; provider: (stall: Provider) => Provider; calls: number; charges: number }[] = [
  { name: '/ai/chat', ...CHAT, provider: (stall) => stall, calls: 1, charges: 0 },
  // No picture is asked for, and nothing is charged: the prompt never came.
  { name: '/ai/image prompt build', ...BUILT_PROMPT, provider: (stall) => imageProvider({ prompt: stall }), calls: 1, charges: 0 },
  { name: '/ai/image render of a ready prompt', ...READY_PROMPT, provider: (stall) => imageProvider({ render: stall }), calls: 1, charges: 0 },
  // The one charge is the prompt's text, which was used up before the render.
  { name: '/ai/image render of a built prompt', ...BUILT_PROMPT, provider: (stall) => imageProvider({ render: stall }), calls: 2, charges: 1 },
  { name: '/generate-portrait prompt build', ...PORTRAIT, provider: (stall) => imageProvider({ prompt: stall }), calls: 1, charges: 0 },
  { name: '/generate-portrait render', ...PORTRAIT, provider: (stall) => imageProvider({ render: stall }), calls: 2, charges: 0 },
];

for (const { name, path, body, provider, calls, charges } of STALLS) {
  routeTest(`${name}: a body that stalls after its headers is a coded 504`, async () => {
    const outcome = await askPremium(path, body, provider(() => stalledAnswer()));

    assertAnswer(outcome, { status: 504, code: 'provider-timeout' });
    assertEquals(outcome.calls.length, calls);
    assertEquals(outcome.charges.length, charges);
    assertLetGo(outcome);
  });
}

// --- a refusal whose body never comes ---------------------------------------------------------------

const TIMED_OUT = { status: 504, code: 'provider-timeout' };
const RATE_LIMITED = { status: 429, code: 'rate-limited' };
const UNAVAILABLE = { status: 502, code: 'provider-unavailable' };

/** The provider's status, and the answer when that status is all that ever comes. */
const REFUSALS: { name: string; path: string; body: Record<string, unknown>; provider: (stall: Provider) => Provider; charges: number; answers: [number, { status: number; code: string }][] }[] = [
  ...[{ name: '/ai/chat', ...CHAT }, { name: '/ai/chat streamed', ...STREAM }].map((route) => ({
    ...route,
    provider: (stall: Provider) => stall,
    charges: 0,
    answers: [
      [429, RATE_LIMITED],
      ...[401, 402, 403].map((refusal) => [refusal, { status: 424, code: 'provider-unavailable' }]),
      [408, TIMED_OUT],
      [503, UNAVAILABLE],
      // The body says whether this was the content or the request, so the status does not settle it.
      [400, TIMED_OUT],
    ] as [number, { status: number; code: string }][],
  })),
  {
    name: '/ai/image prompt build', ...BUILT_PROMPT, provider: (stall) => imageProvider({ prompt: stall }), charges: 0,
    answers: [[400, UNAVAILABLE], [503, UNAVAILABLE]],
  },
  {
    name: '/ai/image render', ...READY_PROMPT, provider: (stall) => imageProvider({ render: stall }), charges: 0,
    answers: [[429, RATE_LIMITED], [500, UNAVAILABLE], [422, TIMED_OUT], [400, TIMED_OUT]],
  },
  ...(['prompt', 'render'] as const).map((call) => ({
    name: `/generate-portrait ${call}`, ...PORTRAIT, provider: (stall: Provider) => imageProvider({ [call]: stall }), charges: 0,
    answers: [
      [429, RATE_LIMITED],
      [402, { status: 502, code: 'provider-message' }],
      [503, { status: 502, code: 'provider-message' }],
      // OpenRouter answers a moderated prompt with any of these, and says so in the body only.
      [400, TIMED_OUT],
      [403, TIMED_OUT],
      [422, TIMED_OUT],
    ] as [number, { status: number; code: string }][],
  })),
];

for (const { name, path, body, provider, charges, answers } of REFUSALS) {
  for (const [refusal, expected] of answers) {
    routeTest(`${name}: a ${refusal} whose body stalls answers ${expected.status} ${expected.code}`, async () => {
      const outcome = await askPremium(path, body, provider(() => stalledAnswer(refusal)));

      assertAnswer(outcome, expected);
      assertEquals(outcome.charges.length, charges);
      assertLetGo(outcome);
      // The one thing known about it is passed on.
      if (expected.code === 'provider-message') assertStringIncludes(outcome.answer.error, `(${refusal})`);
    });
  }
}

routeTest('/ai/chat: a refusal that arrives whole still relays DeepSeek\'s sentence', async () => {
  const outcome = await askPremium(CHAT.path, CHAT.body,
    () => jsonAnswer({ error: { message: 'maximum context length is 10 tokens' } }, { status: 400 }));

  assertAnswer(outcome, { status: 400 });
  assertStringIncludes(outcome.answer.error, 'maximum context length');
  assertEquals(outcome.deadlinesLeft, 0);
});

routeTest('/ai/image: a content refusal that arrives whole is still moderation', async () => {
  const outcome = await askPremium(READY_PROMPT.path, READY_PROMPT.body, imageProvider({
    render: () => jsonAnswer({ detail: [{ type: 'content_policy_violation', msg: 'flagged' }] }, { status: 422 }),
  }));

  assertAnswer(outcome, { status: 400, code: 'moderation' });
  assertEquals(outcome.charges, []);
});

// --- what is charged when the answer comes ----------------------------------------------------------

routeTest('/ai/chat: a whole answer is relayed and charged once', async () => {
  const outcome = await askPremium(CHAT.path, CHAT.body, () => jsonAnswer(PROMPT_ANSWER));

  assertEquals(outcome.status, 200);
  assertEquals(outcome.answer, PROMPT_ANSWER);
  assertEquals(outcome.charges.length, 1);
  assertEquals(outcome.deadlinesLeft, 0);
});

routeTest('/ai/chat: a 200 that is not JSON is a coded 502, and is not charged', async () => {
  const outcome = await askPremium(CHAT.path, CHAT.body, () => new Response('<html>'));

  assertAnswer(outcome, UNAVAILABLE);
  assertEquals(outcome.charges, []);
});

routeTest('/ai/image: a 200 from fal that is not JSON is a coded 502, and is not charged', async () => {
  const outcome = await askPremium(READY_PROMPT.path, READY_PROMPT.body,
    imageProvider({ render: () => new Response('<html>') }));

  assertAnswer(outcome, UNAVAILABLE);
  assertEquals(outcome.charges, []);
});

routeTest('/ai/image: a picture made from a built prompt is charged as text and as an image', async () => {
  const outcome = await askPremium(BUILT_PROMPT.path, BUILT_PROMPT.body, imageProvider());

  assertEquals(outcome.status, 200, JSON.stringify(outcome.answer));
  assertEquals(outcome.answer.generatedPrompt, 'a prompt');
  assertEquals(outcome.charges.length, 2);
  assertEquals(outcome.deadlinesLeft, 0);
});

routeTest('/ai/image: a picture with a reference is charged what fal says it billed', async () => {
  const body = { ...READY_PROMPT.body, image_urls: ['data:image/jpeg;base64,/9j/4AAQ'] };
  const outcome = await askPremium(READY_PROMPT.path, body, imageProvider({
    render: () => jsonAnswer({ images: [{ url: PICTURE_URL }] }, { headers: { 'x-fal-billable-units': '3' } }),
  }));

  assertEquals(outcome.status, 200, JSON.stringify(outcome.answer));
  assertEquals(outcome.charges, [0.03]);
});

routeTest('/ai/chat: a DeepSeek that cannot be reached is a coded 502, and leaves no deadline', async () => {
  const outcome = await askPremium(CHAT.path, CHAT.body, () => Promise.reject(new TypeError('connection refused')));

  assertAnswer(outcome, UNAVAILABLE);
  assertEquals(outcome.charges, []);
  assertEquals(outcome.deadlinesLeft, 0);
});

// --- a stream ---------------------------------------------------------------------------------------

routeTest('/ai/chat: a stream still sending after its deadline arrives whole and is charged once', async () => {
  const frames = ['Once', ' upon', ' a', ' time'].map((content) =>
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  frames.push(`data: ${JSON.stringify({ choices: [], usage: USAGE })}\n\n`, 'data: [DONE]\n\n');

  // A deadline is a timer of a second or more on the stubbed clock, so this one is real.
  const pause = () => new Promise((resolve) => setTimeout(resolve, DEADLINE_FIRES_AFTER_MS / 2));
  const outcome = await askPremium(STREAM.path, STREAM.body, (request) => new Response(new ReadableStream({
    async start(controller) {
      request.signal.addEventListener('abort', () => controller.error(request.signal.reason));
      for (const frame of frames) {
        await pause();
        if (request.signal.aborted) return;
        controller.enqueue(new TextEncoder().encode(frame));
      }
      controller.close();
    },
  })));

  assertEquals(outcome.status, 200);
  assertEquals(outcome.answer, frames.join(''));
  assertEquals(outcome.charges.length, 1);
  assertEquals(outcome.calls[0].cancelled(), false);
  assertEquals(outcome.deadlinesLeft, 0);
});

// --- how long each call is given --------------------------------------------------------------------

/** `actual` is `expected`, less up to 5 s for the test itself. */
function assertAbout(actual: number | undefined, expected: number): void {
  assert(actual !== undefined && actual <= expected && actual > expected - 5_000, `${actual} ms, expected ${expected}`);
}

routeTest('/ai/chat: DeepSeek has 120 s to start its answer and 140 s to finish it', async () => {
  for (const { path, body } of [CHAT, STREAM]) {
    const { calls } = await askPremium(path, body, () => jsonAnswer(PROMPT_ANSWER));
    assertEquals(calls[0].deadlines.length, 2);
    assertEquals(calls[0].deadlines[0], 120_000);
    assertAbout(calls[0].deadlines[1], 140_000);
  }
});

for (const { path, body } of [CHAT, BUILT_PROMPT, PORTRAIT]) {
  routeTest(`${path}: a slow sign-in is taken off the first call's time`, async () => {
    const { calls } = await askPremium(path, body, path === CHAT.path ? () => jsonAnswer(PROMPT_ANSWER) : imageProvider(), { signInMs: 60_000 });
    assertAbout(calls[0].deadlines[0], 80_000);
  });
}

for (const { path, body } of [BUILT_PROMPT, PORTRAIT]) {
  const promptTaking = (ms: number) => imageProvider({
    prompt: (_, advance) => {
      advance(ms);
      return jsonAnswer(PROMPT_ANSWER);
    },
  });

  routeTest(`${path}: the prompt build and a render right after it have 120 s each`, async () => {
    const { calls } = await askPremium(path, body, promptTaking(5_000));
    assertEquals(calls[0].deadlines, [120_000]);
    assertEquals(calls[1].deadlines, [120_000]);
  });

  routeTest(`${path}: a render after a slow prompt build has what is left of 140 s`, async () => {
    const { calls } = await askPremium(path, body, promptTaking(110_000));
    assertAbout(calls[1].deadlines[0], 30_000);
  });

  routeTest(`${path}: with no time left the render is never asked for`, async () => {
    const outcome = await askPremium(path, body, promptTaking(141_000));
    assertAnswer(outcome, TIMED_OUT);
    assertEquals(outcome.calls.length, 1);
    assertEquals(outcome.deadlinesLeft, 0);
  });
}
