/**
 * The Included text chat's soft budget gate (#1712): refuse a call whose **estimated** cost is
 * larger than what is left of the author's Monthly Budget by more than a small margin.
 *
 * Ruled by the user, 2026-12-06: **allow a small overrun, text chats only.** The month is metered
 * after a call ends (`logUsage`), so the gate before it can only estimate. Refusing every call
 * that might overshoot by a cent would strand an author with a few cents left; letting any call
 * through let one full-window call (~$0.198 since #823, ~40% of a trial month) land on an
 * almost-spent month. The margin, 10% of the tier's monthly budget, lets the last call of a month
 * go through and still bounds what it can cost. Picture renders keep their own check: they cost a
 * fixed few tenths of a cent.
 *
 * ## The estimate
 *
 * - **Text at {@link INCLUDED_CHAT_CHARS_PER_TOKEN} characters per token**, the ratio the client
 *   sizes its context with (`AI_CHARS_PER_TOKEN`), so the window the app fills and the gate agree.
 *   That ratio runs **low** on dense prose, proper nouns and non-English text, so on those the
 *   estimate undercounts; the overshoot past what is left is then the margin plus that error,
 *   and still bounded by DeepSeek's own window.
 * - **Every field of a message but its content parts is counted as JSON** (role, name,
 *   `tool_calls`, `reasoning_content`, ...): string-content messages are forwarded whole, so
 *   anything on them is billed. Tool definitions count the same way.
 * - **A picture counts as {@link INCLUDED_CHAT_IMAGE_TOKENS} tokens**, DeepSeek's cap per picture,
 *   never as its base64 characters.
 * - **Priced by the meter's own function** (`deepseekCostUsd`, `FLASH_PEAK`), at a cold cache and
 *   with the whole `max_tokens` as output. Peak rate and a cold cache over-estimate most calls
 *   (off-peak is half; a cache hit ~50× cheaper), so a warm roleplay turn near the month's end can
 *   be refused when its real charge would have fitted. Deliberate: the error is on the side of the
 *   month.
 *
 * The margin is per call. Parallel calls from one author each read the same remaining budget,
 * as every pre-call check here does (see `handleIncludedAiImage`).
 *
 * Cost of the gate itself: no invocation, read or egress. `checkMonthlyBudget` already ran for the
 * `budget-exhausted` check; this is one pass over the request already in memory.
 */

import { deepseekCostUsd, getMonthlyBudget } from '../_shared/ai-usage.ts';

/**
 * Characters per token for the estimate. Mirrors the client's `AI_CHARS_PER_TOKEN`
 * (`src/app/core/models/ai-context-budget.util.ts`), checked by `scripts/check-shared-constants.mjs`.
 */
export const INCLUDED_CHAT_CHARS_PER_TOKEN = 4;

/** What one picture costs at most: DeepSeek caps a picture at 1024 input tokens (`included-chat-content.ts`). */
export const INCLUDED_CHAT_IMAGE_TOKENS = 1024;

/** The overrun allowed past what is left, as a share of the tier's monthly budget. */
export const INCLUDED_CHAT_OVERRUN_FRACTION = 0.10;

interface ChatMessage {
  role?: unknown;
  content?: unknown;
  [field: string]: unknown;
}

/**
 * Estimated input tokens of a request **already accepted** by `checkMessageContents`: its
 * content is a string, null, or text and `image_url` parts.
 */
export function estimateIncludedChatInputTokens(messages: readonly ChatMessage[], tools?: readonly unknown[]): number {
  let chars = 0;
  let pictures = 0;
  for (const message of messages) {
    const { content, ...rest } = message;
    // Role alone would add a handful of characters per message; counting the fields keeps
    // anything a caller hangs on the message (tool_calls above all) inside the estimate.
    if (Object.keys(rest).some(key => key !== 'role')) chars += JSON.stringify(rest).length;
    if (typeof content === 'string') {
      chars += content.length;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        const record = part as Record<string, unknown>;
        if (record['type'] === 'text' && typeof record['text'] === 'string') chars += record['text'].length;
        else pictures++;
      }
    }
  }
  if (tools?.length) chars += JSON.stringify(tools).length;
  return Math.ceil(chars / INCLUDED_CHAT_CHARS_PER_TOKEN) + pictures * INCLUDED_CHAT_IMAGE_TOKENS;
}

/** What the meter would charge for these tokens: peak rate, no cache hit, the whole output allowance. */
export function estimateIncludedChatCostUsd(inputTokens: number, maxTokens: number, model: string): number {
  return deepseekCostUsd(inputTokens, maxTokens, 0, model);
}

export interface IncludedChatBudgetCheck {
  messages: readonly ChatMessage[];
  tools?: readonly unknown[];
  /** The `max_tokens` actually sent upstream, after the handler's clamp. */
  maxTokens: number;
  model: string;
  remainingUsd: number;
  tier: string;
}

/** Whether the call's estimate is past what is left by more than the margin. */
export function includedChatExceedsBudget(check: IncludedChatBudgetCheck): boolean {
  const estimateUsd = estimateIncludedChatCostUsd(
    estimateIncludedChatInputTokens(check.messages, check.tools), check.maxTokens, check.model);
  const marginUsd = getMonthlyBudget(check.tier) * INCLUDED_CHAT_OVERRUN_FRACTION;
  return estimateUsd > check.remainingUsd + marginUsd;
}

/**
 * The refusal the handler answers, or `null` to let the call through. A **429** like
 * `budget-exhausted`, so a client older than `request-over-budget` still reads it as a limit it
 * hit (its status fallback), and with the same `budget` field, which the client's budget cache reads.
 */
export function includedChatBudgetRefusal(
  check: IncludedChatBudgetCheck,
  usagePercent: number,
): { status: 429; body: { error: string; code: 'request-over-budget'; budget: { usagePercent: number } } } | null {
  if (!includedChatExceedsBudget(check)) return null;
  return {
    status: 429,
    body: {
      error: 'This request is larger than what is left of the monthly AI budget',
      code: 'request-over-budget',
      budget: { usagePercent },
    },
  };
}
