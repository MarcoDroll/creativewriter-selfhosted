/**
 * Deno tests for the Included text chat's soft budget gate (#1712).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/premium/included-chat-budget.test.ts
 *
 * Ruled by the user, 2026-12-06: allow a small overrun, text chats only. A chat is refused only
 * when its estimated cost exceeds what is left of the author's Monthly Budget by more than 10% of
 * the tier's monthly budget, so the last call of a month still goes through.
 */

import { assert, assertAlmostEquals, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { deepseekCostUsd, getMonthlyBudget } from '../_shared/ai-usage.ts';
import {
  INCLUDED_CHAT_CHARS_PER_TOKEN,
  INCLUDED_CHAT_IMAGE_TOKENS,
  INCLUDED_CHAT_OVERRUN_FRACTION,
  estimateIncludedChatCostUsd,
  estimateIncludedChatInputTokens,
  includedChatBudgetRefusal,
  includedChatExceedsBudget,
} from './included-chat-budget.ts';

const picture = (chars = 400_000) => ({
  type: 'image_url',
  image_url: { url: `data:image/jpeg;base64,${'A'.repeat(chars)}` },
});

Deno.test('text is estimated at the client\'s 4 characters per token, rounded up', () => {
  assertEquals(INCLUDED_CHAT_CHARS_PER_TOKEN, 4);
  assertEquals(estimateIncludedChatInputTokens([{ role: 'user', content: 'x'.repeat(4000) }]), 1000);
  assertEquals(estimateIncludedChatInputTokens([{ role: 'user', content: 'x'.repeat(4001) }]), 1001);
  // Every message counts, text parts included.
  assertEquals(estimateIncludedChatInputTokens([
    { role: 'system', content: 'x'.repeat(400) },
    { role: 'user', content: [{ type: 'text', text: 'y'.repeat(400) }] },
    { role: 'assistant', content: null },
  ]), 200);
});

Deno.test('a picture counts as DeepSeek\'s 1024-token cap, never as its base64 characters', () => {
  assertEquals(INCLUDED_CHAT_IMAGE_TOKENS, 1024);
  assertEquals(estimateIncludedChatInputTokens([
    { role: 'user', content: [{ type: 'text', text: 'x'.repeat(40) }, picture(), picture()] },
  ]), 10 + 2 * 1024);
});

Deno.test('tool definitions are input too', () => {
  const tools = [{ type: 'function', function: { name: 'lookup', description: 'd'.repeat(400) } }];
  const chars = JSON.stringify(tools).length;
  assertEquals(estimateIncludedChatInputTokens([{ role: 'user', content: 'hi' }], tools), Math.ceil((2 + chars) / 4));
});

Deno.test('the estimate is what the meter would charge: peak rate, cold cache, the whole max_tokens', () => {
  for (const model of ['deepseek-chat', 'deepseek-reasoner']) {
    assertAlmostEquals(estimateIncludedChatCostUsd(100_000, 4000, model), deepseekCostUsd(100_000, 4000, 0, model), 1e-12);
  }
  // A full call at the #823 window: 60% of 1,048,576 tokens in, 8000 out — ~$0.198.
  assertAlmostEquals(estimateIncludedChatCostUsd(629_145, 8000, 'deepseek-chat'), 0.629145 * 0.30 + 0.008 * 1.20, 1e-9);
});

/** A request whose estimate is exactly `usd`: input tokens only, no output. */
function callCosting(usd: number) {
  const tokens = Math.round((usd / 0.30) * 1_000_000);
  return { messages: [{ role: 'user', content: 'x'.repeat(tokens * 4) }], tools: undefined, maxTokens: 0, model: 'deepseek-chat' };
}

Deno.test('a call within the remaining budget goes through', () => {
  assertEquals(includedChatExceedsBudget({ ...callCosting(0.10), remainingUsd: 0.30, tier: 'app_trial' }), false);
});

Deno.test('a call over the remaining budget by less than the margin goes through', () => {
  assertEquals(INCLUDED_CHAT_OVERRUN_FRACTION, 0.10);
  // Trial: $0.50 a month, so the margin is $0.05. $0.01 left, a $0.05 call: over by $0.04.
  assertEquals(includedChatExceedsBudget({ ...callCosting(0.05), remainingUsd: 0.01, tier: 'app_trial' }), false);
});

Deno.test('a call over the remaining budget by more than the margin is refused', () => {
  // Trial: $0.01 left, a $0.07 call: over by $0.06, past the $0.05 margin.
  assertEquals(includedChatExceedsBudget({ ...callCosting(0.07), remainingUsd: 0.01, tier: 'app_trial' }), true);
  // The full-window call that motivated #1712, against a trial with half its month left.
  assertEquals(includedChatExceedsBudget({ ...callCosting(0.198), remainingUsd: 0.10, tier: 'app_trial' }), true);
});

Deno.test('the margin is 10% of each tier\'s own monthly budget', () => {
  for (const tier of ['app_trial', 'basic', 'premium'] as const) {
    const margin = getMonthlyBudget(tier) * 0.10;
    const remainingUsd = 0.02;
    assertEquals(includedChatExceedsBudget({ ...callCosting(remainingUsd + margin * 0.9), remainingUsd, tier }), false, tier);
    assertEquals(includedChatExceedsBudget({ ...callCosting(remainingUsd + margin * 1.1), remainingUsd, tier }), true, tier);
  }
});

Deno.test('the output allowance counts toward the estimate', () => {
  // $0.04 of input against $0.00 left passes on a trial; 8000 output tokens ($0.0096) tip it over.
  const input = callCosting(0.045);
  assertEquals(includedChatExceedsBudget({ ...input, remainingUsd: 0, tier: 'app_trial' }), false);
  assert(includedChatExceedsBudget({ ...input, maxTokens: 8000, remainingUsd: 0, tier: 'app_trial' }));
});

Deno.test('fields hung on a forwarded message are billed, so they are estimated', () => {
  // A string-content message is forwarded whole: a large tool_calls field reaches DeepSeek.
  const toolCalls = [{ id: 'c1', type: 'function', function: { name: 'f', arguments: 'z'.repeat(40_000) } }];
  const tokens = estimateIncludedChatInputTokens([{ role: 'assistant', content: '', tool_calls: toolCalls }]);
  assert(tokens >= 10_000, `estimated ${tokens}`);
});

Deno.test('Premium never refuses a full-window call: its $0.50 margin is past the worst call', () => {
  const fullWindow = { messages: [{ role: 'user', content: 'x'.repeat(629_145 * 4) }], maxTokens: 8000, model: 'deepseek-chat' };
  assertEquals(includedChatExceedsBudget({ ...fullWindow, remainingUsd: 0.001, tier: 'premium' }), false);
  assertEquals(includedChatExceedsBudget({ ...fullWindow, remainingUsd: 0.001, tier: 'basic' }), true);
});

Deno.test('the refusal is a 429 carrying the request-over-budget code and the usage figure', () => {
  assertEquals(includedChatBudgetRefusal({ ...callCosting(0.01), remainingUsd: 0.30, tier: 'basic' }, 70), null);
  const refusal = includedChatBudgetRefusal({ ...callCosting(0.20), remainingUsd: 0.01, tier: 'basic' }, 99);
  assertEquals(refusal?.status, 429);
  assertEquals(refusal?.body.code, 'request-over-budget');
  assertEquals(refusal?.body.budget, { usagePercent: 99 });
});
