/**
 * JSON mode on the Included AI chat route (`handleIncludedAiChat`, #100).
 *
 * The client sends `response_format: {type: 'json_object'}` for a call whose caller set `jsonMode`
 * (`IncludedAiApiService`), and this decides whether it reaches DeepSeek. Before #100 the route built
 * its request from named fields only and dropped it, so every JSON-shaped Included call ran
 * unconstrained and lived on the client's repair ladder.
 *
 * Probed 2026-12-21 on `deepseek-flash` (12 requests, under a cent): honoured with `thinking` on and
 * off, streaming or not, beside `reasoning_effort`. **DeepSeek refuses it with a 400 when no message
 * contains the word "json"** (any case, any role, text parts included). A request that would draw
 * that 400 goes without the field instead, unconstrained as it always was, rather than failing.
 *
 * Only `json_object` is accepted: it is all the client sends, and DeepSeek has no `json_schema`.
 */

export interface JsonObjectFormat {
  type: 'json_object';
}

/** Why a request's `response_format` is refused, or null when it is absent or `json_object`. */
export function responseFormatError(value: unknown): string | null {
  if (value === undefined || isJsonObjectFormat(value)) return null;
  return 'response_format must be {"type":"json_object"}';
}

/**
 * The `response_format` to send DeepSeek: `json_object` when the client asked for it, some message's
 * **text** names JSON, and the request carries no tools (JSON mode beside function calling was never
 * probed, and no JSON-mode caller sends tools). Otherwise nothing, and the request is the one this
 * route sent before #100.
 *
 * Text only — a string content or a text part, never a picture's data — so this can never say yes
 * where DeepSeek, reading the prompt, would say no.
 */
export function includedResponseFormat(
  value: unknown,
  messages: readonly { role?: unknown; content?: unknown }[],
  tools?: readonly unknown[],
): { response_format?: JsonObjectFormat } {
  if (!isJsonObjectFormat(value)) return {};
  if (tools?.length) {
    console.warn('[premium/ai/chat] response_format dropped: the request carries tools');
    return {};
  }
  if (!messages.some(message => namesJson(message.content))) {
    console.warn('[premium/ai/chat] response_format dropped: no message names JSON, which DeepSeek requires');
    return {};
  }
  return { response_format: { type: 'json_object' } };
}

function isJsonObjectFormat(value: unknown): value is JsonObjectFormat {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && (value as Record<string, unknown>)['type'] === 'json_object';
}

const JSON_WORD = /json/i;

function namesJson(content: unknown): boolean {
  if (typeof content === 'string') return JSON_WORD.test(content);
  if (!Array.isArray(content)) return false;
  return content.some(part => !!part && typeof part === 'object'
    && (part as Record<string, unknown>)['type'] === 'text'
    && typeof (part as Record<string, unknown>)['text'] === 'string'
    && JSON_WORD.test((part as Record<string, unknown>)['text'] as string));
}
