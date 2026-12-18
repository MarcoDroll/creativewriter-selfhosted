/**
 * Deno tests for how one research round runs the tool calls the model asked for
 * (`runResearchAgent`, research-agent.ts).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/agentic-writer/_tests_/research-tool-round.test.ts
 *
 * A round's calls used to run one after another, so a round asking for three unread
 * scenes paid for three reads back to back (#405). They now run together, a few at a
 * time, and the contract pinned here has three parts:
 *
 *   - the calls overlap (peak concurrency above one), bounded per agent;
 *   - the tool messages sent back keep the `tool_calls` order and ids, however the reads
 *     finish — a provider pairs a reply with its call by position as well as by id;
 *   - a call with unparseable arguments still gets its reply, beside its siblings'.
 *
 * It also pins that a last round the provider refused on content grounds is not resent
 * without the answer-now instruction: the resend would be refused again (#1122). Nor is one
 * throttled with a 400/422 that says "rate limit": the throttle would refuse the resend too (#1923).
 *
 * Round 0 has its own resend: a model with no tool template is asked again without `tools`. Only a
 * failure the classifier could not name (`provider-message`) takes it. A throttle (#2106), a content
 * refusal, or a key or balance failure (#2111) that happens to mention tools is thrown after one request.
 *
 * `globalThis.fetch` is ASSIGNED and restored in a `finally`, like its neighbours, with
 * `SELF_HOSTED` saved alongside (see research-agents-fanout.test.ts for why).
 */

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { runResearchAgent } from '../research-agent.ts';
import type { StoryDataCache } from '../research.ts';
import { UpstreamError } from '../../_shared/api-errors.ts';

const SLOT = 'openrouter:test/model';

interface ToolCall { id: string; title?: string; rawArguments?: string }
interface SentMessage { role: string; content?: string; tool_call_id?: string }

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

/**
 * Round 0 answers with `calls`, every later round with a brief. Returns the messages the
 * round after the tool calls was sent.
 */
async function runOneToolRound(calls: ToolCall[], cache: StoryDataCache): Promise<SentMessage[]> {
  const realFetch = globalThis.fetch;
  const savedSelfHosted = Deno.env.get('SELF_HOSTED');
  let round = 0;
  let followUp: SentMessage[] = [];
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages: SentMessage[] };
    if (round++ === 0) {
      return Promise.resolve(json({
        choices: [{
          message: {
            content: '',
            tool_calls: calls.map(c => ({
              id: c.id,
              type: 'function',
              function: { name: 'get_scene_text', arguments: c.rawArguments ?? JSON.stringify({ title: c.title }) },
            })),
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    }
    followUp = body.messages;
    return Promise.resolve(json({
      choices: [{ message: { content: 'the brief' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
  };
  try {
    const brief = await runResearchAgent(
      SLOT,
      { focus: 'f', entities: [], scenes: [] },
      { codexEntries: [], scenes: [] },
      '',
      cache,
      'sk-x',
    );
    assertEquals(brief.brief, 'the brief');
    return followUp;
  } finally {
    globalThis.fetch = realFetch;
    if (savedSelfHosted === undefined) Deno.env.delete('SELF_HOSTED');
    else Deno.env.set('SELF_HOSTED', savedSelfHosted);
  }
}

const tick = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Counts how many loads are in flight at once. */
function concurrencyProbe() {
  let active = 0;
  let peak = 0;
  return {
    get peak() { return peak; },
    async around<T>(work: () => Promise<T>): Promise<T> {
      active++;
      peak = Math.max(peak, active);
      try {
        return await work();
      } finally {
        active--;
      }
    },
  };
}

Deno.test('a round runs its tool calls together and answers them in the order asked', async () => {
  const probe = concurrencyProbe();
  // A is the slow read: it waits until B has started (or 50 ms, so a sequential loop fails
  // the peak assertion instead of hanging), then a beat longer, so B finishes first.
  let markBStarted!: () => void;
  const bStarted = new Promise<void>(resolve => { markBStarted = resolve; });
  const cache: StoryDataCache = {
    codexEntries: [],
    scenes: [{ id: 'a', title: 'Alpha' }, { id: 'b', title: 'Beta' }],
    loadSceneText: (id) => probe.around(async () => {
      if (id === 'b') {
        markBStarted();
        return 'beta text';
      }
      let fallback: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([bStarted, new Promise<void>(r => { fallback = setTimeout(r, 50); })]);
      clearTimeout(fallback);
      await tick(5);
      return 'alpha text';
    }),
  };

  const sent = await runOneToolRound(
    [{ id: 'A', title: 'Alpha' }, { id: 'B', title: 'Beta' }, { id: 'C', rawArguments: '{not json' }],
    cache,
  );

  assertEquals(probe.peak, 2);
  assertEquals(
    sent.filter(m => m.role === 'tool').map(m => [m.tool_call_id, m.content]),
    [
      ['A', '[Scene: Alpha]\nalpha text'],
      ['B', '[Scene: Beta]\nbeta text'],
      ['C', 'No title provided'],
    ],
  );
});

Deno.test('a round with many tool calls runs at most four at once, and answers every one', async () => {
  const probe = concurrencyProbe();
  const scenes = Array.from({ length: 6 }, (_, n) => ({ id: `s${n}`, title: `Chapter ${'IVX'[n % 3]}-${n}` }));
  const cache: StoryDataCache = {
    codexEntries: [],
    scenes,
    loadSceneText: (id) => probe.around(async () => {
      await tick(5);
      return `text of ${id}`;
    }),
  };

  const sent = await runOneToolRound(scenes.map(s => ({ id: `call-${s.id}`, title: s.title })), cache);

  assertEquals(probe.peak, 4);
  assertEquals(
    sent.filter(m => m.role === 'tool').map(m => m.tool_call_id),
    scenes.map(s => `call-${s.id}`),
  );
});

Deno.test('a round refused by Google\'s usage policy answers policy-blocked, read past 200 chars (#466)', async () => {
  // OpenRouter's envelope puts the policy's name past char 200. The round used to cut the body to
  // 200 before classifying, so the refusal reached the author as raw `provider-message` text.
  const raw = JSON.stringify({
    error: {
      code: 400,
      message: 'Input blocked: The prompt could not be submitted. The prompt contains sensitive words'
        + ' that violate Google\'s Generative AI Prohibited Use policy. Try rephrasing the prompt.',
      status: 'INVALID_ARGUMENT',
    },
  }, null, 2);
  const envelope = JSON.stringify({ error: { message: 'Provider returned error', code: 400, metadata: { raw } } });
  const cache: StoryDataCache = { codexEntries: [], scenes: [], loadSceneText: () => Promise.resolve('') };
  const realFetch = globalThis.fetch;
  const savedSelfHosted = Deno.env.get('SELF_HOSTED');
  globalThis.fetch = () => Promise.resolve(new Response(envelope, { status: 400 }));
  try {
    const err = await runResearchAgent(
      SLOT, { focus: 'f', entities: [], scenes: [] }, { codexEntries: [], scenes: [] }, '', cache, 'sk-x',
    ).then(() => null, (e: unknown) => e);
    assertEquals(err instanceof UpstreamError, true);
    assertEquals((err as UpstreamError).code, 'policy-blocked');
    assertEquals((err as UpstreamError).status, 400);
  } finally {
    globalThis.fetch = realFetch;
    if (savedSelfHosted === undefined) Deno.env.delete('SELF_HOSTED');
    else Deno.env.set('SELF_HOSTED', savedSelfHosted);
  }
});

Deno.test('a NanoGPT research slot marked omitTemperature sends no temperature, and an unmarked one does', async () => {
  const realFetch = globalThis.fetch;
  const sent: Record<string, unknown>[] = [];
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body ?? '{}')));
    return Promise.resolve(json({
      choices: [{ message: { content: 'the brief' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
  };
  try {
    // Research builds its own body rather than going through `callModel`, so it is pinned here.
    for (const tuning of [{ omitTemperature: true }, {}]) {
      await runResearchAgent(
        'nanogpt:moonshotai/kimi-k3', { focus: 'f', entities: [], scenes: [] }, { codexEntries: [], scenes: [] },
        '', { codexEntries: [], scenes: [], loadSceneText: () => Promise.resolve('') }, 'nk', undefined, undefined, tuning,
      );
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(sent.map(b => 'temperature' in b), [false, true]);
});

/** The answer-now instruction the last round carries (`LAST_ROUND_INSTRUCTION`, research-agent.ts). */
const ANSWER_NOW = 'The tool budget is spent.';

/**
 * The other half of the contract — a last round that is NOT a refusal (a strict chat template refusing a
 * `user` turn after a `tool` one) is still retried once without the instruction — is pinned in
 * research-agents-fanout.test.ts ("a last round rejected with the instruction is retried once without it").
 *
 * Rounds 0–3 ask for a tool, the last round (the one carrying the answer-now instruction) gets
 * `lastRound`, and anything after it (the retry without the instruction) gets a brief. Returns every
 * request body sent, and what `runResearchAgent` rejected with (`null` when it resolved).
 */
async function runToTheLastRound(lastRound: () => Response) {
  const cache: StoryDataCache = {
    codexEntries: [],
    scenes: [{ id: 'a', title: 'Alpha' }],
    loadSceneText: () => Promise.resolve('alpha text'),
  };
  const realFetch = globalThis.fetch;
  const savedSelfHosted = Deno.env.get('SELF_HOSTED');
  const sent: Array<{ messages: SentMessage[] }> = [];
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    const round = sent.length;
    sent.push(JSON.parse(String(init?.body ?? '{}')));
    if (round < 4) {
      return Promise.resolve(json({
        choices: [{
          message: {
            content: '',
            tool_calls: [{
              id: `call-${round}`,
              type: 'function',
              function: { name: 'get_scene_text', arguments: JSON.stringify({ title: 'Alpha' }) },
            }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    }
    if (round === 4) return Promise.resolve(lastRound());
    return Promise.resolve(json({
      choices: [{ message: { content: 'the brief' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
  };
  try {
    const error = await runResearchAgent(
      SLOT, { focus: 'f', entities: [], scenes: [] }, { codexEntries: [], scenes: [] }, '', cache, 'sk-x',
    ).then(() => null, (e: unknown) => e);
    return { sent, error };
  } finally {
    globalThis.fetch = realFetch;
    if (savedSelfHosted === undefined) Deno.env.delete('SELF_HOSTED');
    else Deno.env.set('SELF_HOSTED', savedSelfHosted);
  }
}

const carriesAnswerNow = (body: { messages: SentMessage[] }) =>
  body.messages.some(m => m.role === 'user' && (m.content ?? '').startsWith(ANSWER_NOW));

/** OpenRouter's envelope around a provider's own error body, which pushes the provider's words past char 200. */
function openRouterEnvelope(providerMessage: string): string {
  const raw = JSON.stringify({ error: { code: 400, message: providerMessage, status: 'INVALID_ARGUMENT' } }, null, 2);
  return JSON.stringify({ error: { message: 'Provider returned error', code: 400, metadata: { raw, provider_name: 'Google' } } });
}

Deno.test('a last round refused by Google\'s usage policy is not resent without the answer-now instruction (#1122)', async () => {
  const body = openRouterEnvelope(
    'Input blocked: The prompt could not be submitted. The prompt contains sensitive words'
      + ' that violate Google\'s Generative AI Prohibited Use policy. Try rephrasing the prompt.',
  );
  // The retry decision must read the body uncut: the policy's name is past the 200 chars the log keeps.
  assertEquals(body.toLowerCase().indexOf('prohibited use polic') > 200, true);

  const { sent, error } = await runToTheLastRound(() => new Response(body, { status: 400 }));

  assertEquals(sent.length, 5);
  assertEquals(carriesAnswerNow(sent[4]), true);
  assertEquals(error instanceof UpstreamError, true);
  assertEquals((error as UpstreamError).code, 'policy-blocked');
  assertEquals((error as UpstreamError).status, 400);
});

Deno.test('a last round refused by moderation is not resent without the answer-now instruction (#1122)', async () => {
  const body = openRouterEnvelope(
    'Your request was rejected. Review the content of the messages in this conversation before sending it again;'
      + ' the input was flagged as potentially violating the usage guidelines.',
  );
  assertEquals(body.indexOf('flagged') > 200, true);

  const { sent, error } = await runToTheLastRound(() => new Response(body, { status: 422 }));

  assertEquals(sent.length, 5);
  assertEquals(error instanceof UpstreamError, true);
  assertEquals((error as UpstreamError).code, 'moderation');
  assertEquals((error as UpstreamError).status, 400);
});

Deno.test('a last round throttled with a 400 is not resent without the answer-now instruction (#1923)', async () => {
  const body = JSON.stringify({ error: { message: 'Rate limit exceeded: too many requests, try again shortly' } });

  const { sent, error } = await runToTheLastRound(() => new Response(body, { status: 400 }));

  assertEquals(sent.length, 5);
  assertEquals(carriesAnswerNow(sent[4]), true);
  assertEquals(error instanceof UpstreamError, true);
  assertEquals((error as UpstreamError).code, 'rate-limited');
  assertEquals((error as UpstreamError).status, 429);
});

/**
 * Round 0 gets `firstRound`, anything after it (the retry without tools) a brief. Returns every request
 * body sent, and what `runResearchAgent` resolved to or rejected with. `slot` is the research slot.
 */
async function runRoundZero(firstRound: () => Response, slot = SLOT) {
  const realFetch = globalThis.fetch;
  const savedSelfHosted = Deno.env.get('SELF_HOSTED');
  const sent: Array<{ tools?: unknown[]; messages?: unknown[] }> = [];
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    const round = sent.length;
    sent.push(JSON.parse(String(init?.body ?? '{}')));
    if (round === 0) return Promise.resolve(firstRound());
    return Promise.resolve(json({
      choices: [{ message: { content: 'the brief' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
  };
  try {
    const outcome = await runResearchAgent(
      slot, { focus: 'f', entities: [], scenes: [] }, { codexEntries: [], scenes: [] }, '',
      { codexEntries: [], scenes: [], loadSceneText: () => Promise.resolve('') }, 'sk-x',
    ).then(brief => ({ brief: brief.brief, error: null }), (e: unknown) => ({ brief: null, error: e }));
    return { sent, ...outcome };
  } finally {
    globalThis.fetch = realFetch;
    if (savedSelfHosted === undefined) Deno.env.delete('SELF_HOSTED');
    else Deno.env.set('SELF_HOSTED', savedSelfHosted);
  }
}

const declaresTools = (body: { tools?: unknown[] }) => Array.isArray(body.tools) && body.tools.length > 0;

Deno.test('a round-0 throttle (429) that mentions tools is not resent without tools (#2106)', async () => {
  const body = JSON.stringify({ error: { message: 'Rate limit exceeded for tool calls' } });

  const { sent, error } = await runRoundZero(() => new Response(body, { status: 429 }));

  assertEquals(sent.length, 1);
  assertEquals(error instanceof UpstreamError, true);
  assertEquals((error as UpstreamError).code, 'rate-limited');
  assertEquals((error as UpstreamError).status, 429);
});

Deno.test('a round-0 throttle given as a 400 that mentions function calls is not resent without tools (#2106)', async () => {
  const body = JSON.stringify({ error: { message: 'Rate limit exceeded for function calls, try again shortly' } });

  const { sent, error } = await runRoundZero(() => new Response(body, { status: 400 }));

  assertEquals(sent.length, 1);
  assertEquals(error instanceof UpstreamError, true);
  assertEquals((error as UpstreamError).code, 'rate-limited');
  assertEquals((error as UpstreamError).status, 429);
});

Deno.test('a round 0 that rejects the tool definitions is retried once without tools and still answers (#2106)', async () => {
  const body = JSON.stringify({ error: { message: 'tools are not supported for this model' } });

  const { sent, brief, error } = await runRoundZero(() => new Response(body, { status: 400 }));

  assertEquals(error, null);
  assertEquals(brief, 'the brief');
  assertEquals(sent.map(declaresTools), [true, false]);
  // Round 0 holds no tool turns, so the retry is the same conversation, only without `tools`.
  assertEquals(sent[1].messages, sent[0].messages);
});

Deno.test('a round-0 key failure (403) that mentions tools is not resent without tools (#2111)', async () => {
  const body = JSON.stringify({ error: { message: 'Invalid API key for tool calls' } });

  const { sent, brief, error } = await runRoundZero(() => new Response(body, { status: 403 }));

  assertEquals(sent.length, 1);
  assertEquals(brief, null);
  assertEquals(error instanceof UpstreamError, true);
  assertEquals((error as UpstreamError).code, 'api-key-invalid');
  assertEquals((error as UpstreamError).status, 502);
});

Deno.test('a round-0 policy refusal that mentions tools is not resent without tools (#2111)', async () => {
  const body = JSON.stringify({
    error: {
      message: 'Request with tool calls blocked: the prompt contains sensitive words that violate'
        + ' Google\'s Generative AI Prohibited Use policy. Try rephrasing the prompt.',
    },
  });

  const { sent, brief, error } = await runRoundZero(() => new Response(body, { status: 400 }));

  assertEquals(sent.length, 1);
  assertEquals(brief, null);
  assertEquals(error instanceof UpstreamError, true);
  assertEquals((error as UpstreamError).code, 'policy-blocked');
  assertEquals((error as UpstreamError).status, 400);
});

Deno.test('a round-0 Included balance failure that mentions tools is not resent without tools (#2111)', async () => {
  // A second request here would be a second DeepSeek call on the app's own account.
  const body = JSON.stringify({ error: { message: 'Insufficient Balance for tool calls' } });

  const savedKey = Deno.env.get('DEEPSEEK_API_KEY');
  Deno.env.set('DEEPSEEK_API_KEY', 'sk-deepseek-test');
  let run: Awaited<ReturnType<typeof runRoundZero>>;
  try {
    run = await runRoundZero(() => new Response(body, { status: 402 }), 'included:deepseek-chat');
  } finally {
    if (savedKey === undefined) Deno.env.delete('DEEPSEEK_API_KEY');
    else Deno.env.set('DEEPSEEK_API_KEY', savedKey);
  }
  const { sent, brief, error } = run;

  assertEquals(sent.length, 1);
  assertEquals(brief, null);
  assertEquals(error instanceof UpstreamError, true);
  assertEquals((error as UpstreamError).code, 'provider-unavailable');
  assertEquals((error as UpstreamError).status, 502);
  // The app's account is not the author's business: DeepSeek's sentence is not relayed.
  assertEquals((error as UpstreamError).message.includes('Insufficient'), false);
});

// The two named codes left: a hand-listed subset of codes in place of "anything but provider-message" fails here.
for (const { what, status, message, code, httpStatus } of [
  { what: 'moderation refusal', status: 400, message: 'Tool call input was flagged by moderation', code: 'moderation', httpStatus: 400 },
  { what: 'own-key balance failure (402)', status: 402, message: 'Insufficient balance for tool calls', code: 'provider-balance-low', httpStatus: 502 },
]) {
  Deno.test(`a round-0 ${what} that mentions tools is not resent without tools (#2111)`, async () => {
    const body = JSON.stringify({ error: { message } });

    const { sent, brief, error } = await runRoundZero(() => new Response(body, { status }));

    assertEquals(sent.length, 1);
    assertEquals(brief, null);
    assertEquals(error instanceof UpstreamError, true);
    assertEquals((error as UpstreamError).code, code);
    assertEquals((error as UpstreamError).status, httpStatus);
  });
}
