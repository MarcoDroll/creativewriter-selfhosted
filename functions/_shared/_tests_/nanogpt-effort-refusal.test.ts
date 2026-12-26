/**
 * Deno tests for the one retry a Deep Writer request gets when NanoGPT refuses its
 * `reasoning_effort` (#2473), through `callModel`, `streamToClient` (model-calling.ts) and
 * `runResearchAgent` (research-agent.ts), which builds its own body.
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/_shared/_tests_/nanogpt-effort-refusal.test.ts
 *
 * `globalThis.fetch` is ASSIGNED and restored in a `finally`, like its neighbours.
 */

import { assertEquals, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { callModel, streamToClient, type SlotTuning } from '../model-calling.ts';
import { UpstreamError } from '../api-errors.ts';
import { runResearchAgent } from '../../agentic-writer/research-agent.ts';

const SLOT = 'nanogpt:anthropic/claude-sonnet-4.5:thinking';
const CONFIG = { maxTokens: 1500, temperature: 0.7, reasoningEffort: 'low', maxOutput: 64000, fromSlotMap: true } satisfies
  SlotTuning & { maxTokens: number; temperature: number };

type Body = Record<string, unknown>;

/** NanoGPT's refusal as it answered on 2026-12-25; `over` changes its `error` fields. */
const refusal = (over: Body = {}, status = 400) => new Response(JSON.stringify({ error: {
  message: 'The requested parameter values are not supported for this model: reasoning_effort. Remove or change the listed parameters.',
  code: 'unsupported_parameter', param: 'reasoning_effort', unsupported_parameters: ['reasoning_effort'], ...over,
} }), { status });

const answer = (message: Body = { content: 'the plan' }, finish_reason = 'stop') => new Response(
  JSON.stringify({ choices: [{ message, finish_reason }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
  { status: 200 });

const sse = (content: string) => new Response(
  `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { status: 200 });

/** Answer each request with the next of `responses` (then a 500) and return every body sent. */
async function withFetch(responses: Response[], fn: () => Promise<void>): Promise<Body[]> {
  const realFetch = globalThis.fetch;
  const sent: Body[] = [];
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)) as Body);
    return Promise.resolve(responses.shift() ?? new Response('no more answers', { status: 500 }));
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
  return sent;
}

const failureOf = (promise: Promise<unknown>) => promise.then(() => null, (e: unknown) => e);
const without = (body: Body): Body => {
  const { reasoning_effort: _effort, ...rest } = body;
  return rest;
};

/** A writer whose readable side is drained, collecting the frames. */
function sink(): { writer: WritableStreamDefaultWriter; text: Promise<string> } {
  const { readable, writable } = new TransformStream();
  return { writer: writable.getWriter(), text: new Response(readable).text() };
}

Deno.test('callModel: a refused reasoning_effort is sent once more without it, all else the same', async () => {
  let result: Awaited<ReturnType<typeof callModel>> | undefined;
  const sent = await withFetch([refusal(), answer()], async () => {
    result = await callModel(SLOT, 'sys', 'user', CONFIG, 'k');
  });
  assertEquals(result?.content, 'the plan');
  assertEquals(result?.effortRefused, true);
  assertEquals(sent[0].reasoning_effort, 'low');
  assertEquals(sent.slice(1), [without(sent[0])]);
});

Deno.test('callModel: an answer to the first request reports no refusal', async () => {
  const sent = await withFetch([answer()], async () => {
    assertEquals((await callModel(SLOT, 'sys', 'user', CONFIG, 'k')).effortRefused, false);
  });
  assertEquals(sent.length, 1);
});

Deno.test('callModel: a second refusal ends the phase, after two requests, with the second body', async () => {
  const sent = await withFetch([refusal(), refusal({ message: 'the second reason' }), answer()], async () => {
    const err = await failureOf(callModel(SLOT, 'sys', 'user', CONFIG, 'k'));
    assertEquals(err instanceof UpstreamError, true);
    assertStringIncludes((err as Error).message, 'the second reason');
  });
  assertEquals(sent.length, 2);
});

const NOT_RETRIED: [string, string, SlotTuning & { maxTokens: number; temperature: number }, () => Response][] = [
  ['another parameter', SLOT, CONFIG, () => refusal({ param: 'temperature', unsupported_parameters: ['temperature'] })],
  ['another code', SLOT, CONFIG, () => refusal({ code: 'invalid_request' })],
  ['another status', SLOT, CONFIG, () => refusal({}, 422)],
  ['a body that is not JSON', SLOT, CONFIG, () => new Response('unsupported_parameter reasoning_effort', { status: 400 })],
  ['a request with no effort', SLOT, { ...CONFIG, reasoningEffort: undefined }, refusal],
  ['a Venice slot', 'venice:some-model', CONFIG, refusal],
];
for (const [name, slot, config, response] of NOT_RETRIED) {
  Deno.test(`callModel: no retry for ${name}`, async () => {
    const sent = await withFetch([response(), answer()], async () => {
      assertEquals(await failureOf(callModel(slot, 'sys', 'user', config, 'k')) instanceof UpstreamError, true);
    });
    assertEquals(sent.length, 1);
  });
}

Deno.test('callModel: a phase aborted while the refusal came back sends no retry', async () => {
  const watchdog = new AbortController();
  const refused = refusal();
  const clone = refused.clone.bind(refused);
  refused.clone = () => { watchdog.abort(); return clone(); };
  const sent = await withFetch([refused, answer()], async () => {
    const err = await failureOf(callModel(SLOT, 'sys', 'user', CONFIG, 'k', undefined, 30_000, watchdog.signal));
    assertEquals(err instanceof DOMException && err.name, 'AbortError');
  });
  assertEquals(sent.length, 1);
});

Deno.test('streamToClient: the retry streams, usage still asked for, and nothing is written twice', async () => {
  const { writer, text } = sink();
  const sent = await withFetch([refusal(), sse('Once.')], async () => {
    const result = await streamToClient(writer, SLOT, 'sys', 'user', null, CONFIG, 'k');
    assertEquals([result.content, result.effortRefused], ['Once.', true]);
    await writer.close();
  });
  assertEquals((await text).split('Once.').length, 2);
  assertEquals(sent[0].reasoning_effort, 'low');
  assertEquals(sent[0].stream_options, { include_usage: true });
  assertEquals(sent.slice(1), [without(sent[0])]);
});

Deno.test('runResearchAgent: a refused round goes once more, and later rounds carry no effort', async () => {
  const toolRound = answer({
    content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_scene_text', arguments: '{"title":"Alpha"}' } }],
  }, 'tool_calls');
  const sent = await withFetch([refusal(), toolRound, answer({ content: 'the brief' })], async () => {
    const brief = await runResearchAgent(
      SLOT, { focus: 'f', entities: [], scenes: [] }, { codexEntries: [], scenes: [] }, '',
      { codexEntries: [], scenes: [{ id: 'a', title: 'Alpha' }], loadSceneText: () => Promise.resolve('alpha text') },
      'k', undefined, undefined, { reasoningEffort: 'low', fromSlotMap: true },
    );
    assertEquals([brief.brief, brief.effortRefused], ['the brief', true]);
  });
  assertEquals(sent.map(b => b.reasoning_effort), ['low', undefined, undefined]);
  // The tool definitions were not the refused field, so the retry keeps them.
  assertEquals(sent.every(b => Array.isArray(b.tools)), true);
});
