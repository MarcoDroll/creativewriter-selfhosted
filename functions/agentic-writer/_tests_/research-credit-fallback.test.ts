/**
 * Deno tests for the research agent's retry of a round OpenRouter refused for credit (#1856,
 * `runResearchAgent`, research-agent.ts).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/agentic-writer/_tests_/research-credit-fallback.test.ts
 *
 * The research round builds its own body, so it does not share `callModel`'s retry: it has to
 * ask for it. A plain OpenRouter slot whose model thinks unasked pads its 1500-token round by the
 * ratio the browser sent (30000 at 19). Refused for credit, the round goes once more at 1500, and
 * every later round of the same agent starts at the size that went through, as the browser's tool
 * loop does (`creditCap`, ai-tool-executor.service.ts), rather than being refused first each time.
 *
 * `globalThis.fetch` is ASSIGNED and restored in a `finally`, like its neighbours, with
 * `SELF_HOSTED` saved alongside (see research-agents-fanout.test.ts for why).
 */

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { runResearchAgent } from '../research-agent.ts';
import type { StoryDataCache } from '../research.ts';
import { UpstreamError } from '../../_shared/api-errors.ts';
import type { SlotTuning } from '../../_shared/model-calling.ts';

const SLOT = 'openrouter:moonshotai/kimi-k3.1-pro';
const PLAIN = { allowanceRatio: 19, fromSlotMap: true };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const CREDIT_REFUSAL = () => json({
  error: {
    code: 402,
    message: 'This request requires more credits, or fewer max_tokens. You requested up to 30000 tokens, but can only afford 900.',
    metadata: { limit_source: 'openrouter_credits' },
  },
}, 402);

const TOOL_ROUND = () => json({
  choices: [{
    message: {
      content: '',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_scene_text', arguments: JSON.stringify({ title: 'Alpha' }) } }],
    },
    finish_reason: 'tool_calls',
  }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});

const BRIEF = () => json({
  choices: [{ message: { content: 'the brief' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});

const cache: StoryDataCache = {
  codexEntries: [],
  scenes: [{ id: 'a', title: 'Alpha' }],
  loadSceneText: () => Promise.resolve('alpha text'),
};

async function run(responses: Response[], slot = SLOT, tuning: SlotTuning = PLAIN): Promise<{ sent: number[]; result: unknown }> {
  const realFetch = globalThis.fetch;
  const savedSelfHosted = Deno.env.get('SELF_HOSTED');
  const sent: number[] = [];
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    sent.push((JSON.parse(String(init?.body ?? '{}')) as { max_tokens: number }).max_tokens);
    return Promise.resolve(responses.shift() ?? new Response('no more answers', { status: 500 }));
  };
  try {
    const result = await runResearchAgent(
      slot, { focus: 'f', entities: [], scenes: [] }, { codexEntries: [], scenes: [] }, '', cache, 'sk-or',
      undefined, undefined, tuning,
    ).then(brief => brief.brief, (e: unknown) => e);
    return { sent, result };
  } finally {
    globalThis.fetch = realFetch;
    if (savedSelfHosted === undefined) Deno.env.delete('SELF_HOSTED');
    else Deno.env.set('SELF_HOSTED', savedSelfHosted);
  }
}

Deno.test('a research round refused for credit goes again at 1500, and the next round starts there', async () => {
  const { sent, result } = await run([CREDIT_REFUSAL(), TOOL_ROUND(), BRIEF()]);
  assertEquals(result, 'the brief');
  assertEquals(sent, [30000, 1500, 1500]);
});

Deno.test('a :reasoning round at high goes again at the room it had before, and the next round starts there (#2900)', async () => {
  const tuning: SlotTuning = { ...PLAIN, upstreamModel: 'openai/gpt-5.5-pro', reasoning: { effort: 'high' } };
  const { sent, result } = await run([CREDIT_REFUSAL(), TOOL_ROUND(), BRIEF()], 'openrouter:openai/gpt-5.5-pro:reasoning', tuning);
  assertEquals(result, 'the brief');
  assertEquals(sent, [30000, 7500, 7500]);
});

Deno.test('a research round refused for credit twice ends the agent provider-balance-low, after one retry', async () => {
  const { sent, result } = await run([CREDIT_REFUSAL(), CREDIT_REFUSAL(), BRIEF()]);
  assertEquals(result instanceof UpstreamError, true);
  assertEquals((result as UpstreamError).code, 'provider-balance-low');
  assertEquals(sent, [30000, 1500]);
});

Deno.test('a later round refused again at an affordable size goes once more, smaller', async () => {
  // Round 0 went through at OpenRouter's figure (4100), so round 1 starts there; by then the
  // balance covers less, and that round is retried at the phase's own 1500.
  const afford = (n: number) => json({
    error: { code: 402, message: `This request requires more credits, or fewer max_tokens. You requested up to 30000 tokens, but can only afford ${n}.`, metadata: { limit_source: 'openrouter_credits' } },
  }, 402);
  const { sent, result } = await run([afford(4100), TOOL_ROUND(), afford(900), BRIEF()]);
  assertEquals(result, 'the brief');
  assertEquals(sent, [30000, 4100, 4100, 1500]);
});
