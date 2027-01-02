/**
 * Deno tests for the Included chat stream without DeepSeek's envelope (#2512). What the client's own reader makes of
 * it is compared in `src/app/core/services/openai-sse-stream.util.spec.ts`, over the same `included-chat-stream.cases.ts`;
 * the function around it in `included-chat-stream-route.test.ts`.
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/premium/included-chat-stream.test.ts
 */

import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { IncludedChatStream, MAX_HELD_LINE_CHARS } from './included-chat-stream.ts';
import {
  deepseekFrame, DOCUMENTED_REPLY, DOCUMENTED_TOKENS, DOCUMENTED_USAGE, DONE, KEEP_ALIVE,
} from './included-chat-stream.cases.ts';

/** What each read comes out as, and last what is left when the body ends. */
function rewrite(...reads: string[]): string[] {
  const stream = new IncludedChatStream();
  return [...reads.map((read) => stream.push(read)), stream.end()];
}

const small = (delta: object, rest: object = {}) => `data: ${JSON.stringify({ choices: [{ delta, ...rest }] })}\n\n`;
const text = (content: string) => small({ content });
const bytes = (s: string) => new TextEncoder().encode(s).length;

Deno.test('a frame a read: each keeps its text, the last its finish_reason and usage, and [DONE] comes as it was', () => {
  assertEquals(rewrite(...DOCUMENTED_REPLY), [
    small({}),
    ...DOCUMENTED_TOKENS.map(text),
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: DOCUMENTED_USAGE })}\n\n`,
    DONE,
    '',
  ]);
});

Deno.test('the text frames of one read become one frame, and the end stays a frame of its own', () => {
  assertEquals(rewrite(DOCUMENTED_REPLY.join('')), [
    text(DOCUMENTED_TOKENS.join(''))
    + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: DOCUMENTED_USAGE })}\n\n`
    + DONE,
    '',
  ]);
});

// What a token costs in Supabase egress, the figures of `.claude/rules/supabase-cost.md`. A token a read is the most it
// can be: tokens that arrive together share a frame.
Deno.test('bytes a token, over the words DeepSeek documents: 289 of prose become 50, 314 of thinking 60', () => {
  const perToken = (frames: string[]) => Math.round(bytes(frames.join('')) / DOCUMENTED_TOKENS.length);
  const prose = DOCUMENTED_TOKENS.map((content) => deepseekFrame({ content }));
  const thinking = DOCUMENTED_TOKENS.map((word) => deepseekFrame({ content: null, reasoning_content: word }));

  assertEquals([perToken(prose), perToken(rewrite(...prose))], [289, 50]);
  assertEquals([perToken(thinking), perToken(rewrite(...thinking))], [314, 60]);
  assertEquals(perToken(rewrite(prose.join(''))), 8);
});

Deno.test('a finish_reason with no usage keeps its frame, its text and its place', () => {
  assertEquals(rewrite(deepseekFrame({ content: 'a' }) + deepseekFrame({ content: 'b' }, 'length') + deepseekFrame({ content: 'c' })), [
    text('a') + small({ content: 'b' }, { finish_reason: 'length' }) + text('c'), '',
  ]);
});

Deno.test('thinking is merged with thinking and prose with prose, and never one with the other', () => {
  const thought = (reasoning_content: string) => deepseekFrame({ content: null, reasoning_content });
  const prose = (content: string) => deepseekFrame({ content, reasoning_content: null });

  assertEquals(rewrite(thought('Hm,') + thought(' so.') + prose('The') + prose(' door') + thought(' wait')), [
    small({ reasoning_content: 'Hm, so.' }) + text('The door') + small({ reasoning_content: ' wait' }), '',
  ]);
  // A delta DeepSeek itself filled with both stays one, and nothing joins it.
  assertEquals(rewrite(thought('Hm.') + deepseekFrame({ reasoning_content: ' so', content: 'The' }) + prose(' door')), [
    small({ reasoning_content: 'Hm.' }) + small({ reasoning_content: ' so', content: 'The' }) + text(' door'), '',
  ]);
});

Deno.test('the other spellings of reasoning come out as reasoning_content, the first that says something', () => {
  assertEquals(rewrite(deepseekFrame({ thinking: 'a' })), [small({ reasoning_content: 'a' }), '']);
  assertEquals(rewrite(deepseekFrame({ reasoning: 'b' })), [small({ reasoning_content: 'b' }), '']);
  assertEquals(rewrite(deepseekFrame({ reasoning_content: '', thinking: 'a', reasoning: 'b' })), [small({ reasoning_content: 'a' }), '']);
});

Deno.test('tool calls pass as sent, each delta a frame, after the prose before them', () => {
  const first = [{ index: 0, id: 'call_0', type: 'function', function: { name: 'lookup_codex', arguments: '' } }];
  const second = [{ index: 0, function: { arguments: '{"name":"Mára"}' } }];

  assertEquals(rewrite(deepseekFrame({ content: 'Let me look.' }) + deepseekFrame({ tool_calls: first }) + deepseekFrame({ tool_calls: second })), [
    text('Let me look.') + small({ tool_calls: first }) + small({ tool_calls: second }), '',
  ]);
  assertEquals(rewrite(deepseekFrame({ content: 'x', tool_calls: [] })), [text('x'), '']);
});

Deno.test('a keep-alive goes out in the read it came in, blank lines too', () => {
  assertEquals(rewrite(KEEP_ALIVE, KEEP_ALIVE, '\n'), [KEEP_ALIVE, KEEP_ALIVE, '\n', '']);
  // Between two text frames of one read it keeps its place.
  assertEquals(rewrite(deepseekFrame({ content: 'a' }) + KEEP_ALIVE + deepseekFrame({ content: 'b' })), [text('a') + KEEP_ALIVE + text('b'), '']);
});

Deno.test('the blank line that ends a rewritten frame is not sent twice, and a further one passes', () => {
  const frame = deepseekFrame({ content: 'a' });
  const line = frame.slice(0, -1);

  assertEquals(rewrite(line, '\n', '\n'), [text('a'), '', '\n', '']);
  assertEquals(rewrite(line.replace('\n', '\r\n'), '\r\n', '\r\n'), [text('a'), '', '\r\n', '']);
  // Only a blank line is: a keep-alive right behind the frame is not lost for it.
  assertEquals(rewrite(line + KEEP_ALIVE), [text('a') + KEEP_ALIVE, '']);
});

Deno.test('a line split across reads goes out once it is whole, with what came before it at once', () => {
  const [one, two] = [deepseekFrame({ content: 'one' }), deepseekFrame({ content: ' two' })];

  assertEquals(rewrite(one + two.slice(0, 40), two.slice(40, 90), two.slice(90)), [text('one'), '', text(' two'), '']);
});

Deno.test('a frame with an error is never rewritten, and the prose before it goes first', () => {
  const error = 'data: {"error": {"message":"Service is too busy.","code":"busy"}, "choices":[{"index":0,"delta":{"content":"x"}}]}\n\n';

  assertEquals(rewrite(deepseekFrame({ content: 'The door' }) + error), [text('The door') + error, '']);
});

Deno.test('what is no chat frame is handed on as it came', () => {
  for (const line of [
    'data: {"choices":[{"ind\n\n', 'data: null\n\n', 'data: 123\n\n', 'data: [1]\n\n', 'data: {}\n\n', 'data: { "choices" : [null] }\n\n',
    'data: {"choices":[{"delta":{"content":"a"}},{"delta":{"content":"b"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":[{"type":"text","text":"a"}]}}]}\n\n', 'data: {"choices":[{"delta":{"reasoning_content":7}}]}\n\n',
    'data: {"choices":[{"delta":"a"}]}\n\n', 'event: message\nid: 7\n\n', '{"choices":[]}\n', '<html>\n', 'data:[DONE]\r\n\r\n',
  ]) {
    assertEquals(rewrite(line), [line, ''], line);
    assertEquals(rewrite(line.slice(0, -1)).join(''), line.slice(0, -1), line);
  }
});

Deno.test('a last line with no newline goes out at the end: rewritten when it is whole, as it came when it is not', () => {
  const frame = deepseekFrame({ content: 'end' });

  assertEquals(rewrite(frame.trimEnd()), ['', text('end')]);
  assertEquals(rewrite(frame.slice(0, 200)), ['', frame.slice(0, 200)]);
  assertEquals(rewrite('data: [DONE]'), ['', 'data: [DONE]']);
});

Deno.test('a line too long to hold goes through as it comes, and the next frame is rewritten again', () => {
  const long = `data: {"choices":[{"delta":{"content":"${'x'.repeat(MAX_HELD_LINE_CHARS)}`;
  const rest = '"}}]}\n';
  const noBlankYet = deepseekFrame({ content: 'a' }).slice(0, -1);

  assertEquals(rewrite(noBlankYet + long, 'yy', rest + '\n' + deepseekFrame({ content: 'b' }), deepseekFrame({ content: 'c' })), [
    text('a') + long, 'yy', rest + '\n' + text('b'), text('c'), '',
  ]);
  // One character less is still held, and rewritten once it is whole.
  const held = long.slice(0, MAX_HELD_LINE_CHARS);
  const [first, second] = rewrite(held, rest);
  assertEquals(first, '');
  assert(second.startsWith('data: {"choices":[{"delta":{"content":"xxx') && second.endsWith('x"}}]}\n\n'), second.slice(-40));
});

// The charge is read from it, whatever the frame it came in.
Deno.test('usage is the last one a frame carried', () => {
  const usageOf = (...reads: string[]) => {
    const stream = new IncludedChatStream();
    reads.forEach((read) => stream.push(read));
    stream.end();
    return stream.usage;
  };
  const later = { ...DOCUMENTED_USAGE, completion_tokens: 12 };
  const only = (usage: unknown, rest: object = {}) => `data: ${JSON.stringify({ ...rest, usage })}\n\n`;

  assertEquals(usageOf(...DOCUMENTED_REPLY), DOCUMENTED_USAGE);
  assertEquals(usageOf(DOCUMENTED_REPLY.join('').slice(0, -20)), undefined, 'cut off inside the frame');
  assertEquals(usageOf(only(DOCUMENTED_USAGE) + only(later) + only(null)), later);
  assertEquals(usageOf(only(DOCUMENTED_USAGE, { error: { message: 'gone' } })), DOCUMENTED_USAGE);
  assertEquals(usageOf(only(DOCUMENTED_USAGE).trimEnd()), DOCUMENTED_USAGE);
  assertEquals(usageOf(deepseekFrame({ content: 'a' }), only('7'), DONE), undefined);
});

Deno.test('usage on a frame with no choice keeps the frame, without its envelope', () => {
  assertEquals(rewrite(`data: ${JSON.stringify({ id: 'x', model: 'deepseek-flash', choices: [], usage: DOCUMENTED_USAGE })}\n\n`), [
    `data: ${JSON.stringify({ choices: [], usage: DOCUMENTED_USAGE })}\n\n`, '',
  ]);
});
