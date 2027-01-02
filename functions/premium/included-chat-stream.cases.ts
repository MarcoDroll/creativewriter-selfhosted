/**
 * Chat streams as `/ai/chat` gets them from DeepSeek (#2512), read by the Deno tests beside this file and by the
 * client's own reader in the Karma spec `src/app/core/services/openai-sse-stream.util.spec.ts`: each must mean the
 * same to it raw and rewritten.
 *
 * The frames are those of DeepSeek's API page (https://api-docs.deepseek.com/api/create-chat-completion, read
 * 2027-01-01), {@link DOCUMENTED_REPLY} word for word. That page prints no thinking and no tool call, so those are
 * built from its schema; the keep-alive comment is from its rate-limit page. The last cases are no DeepSeek answer at
 * all: what the function must hand on all the same.
 *
 * Imports nothing: Karma bundles this file as well as Deno running it.
 */

const ENVELOPE = '"id":"071f229d-daa0-4557-a580-106a22e8df73","object":"chat.completion.chunk","created":1793084907,'
  + '"model":"deepseek-flash","system_fingerprint":"e72d3c7f663d3e1383b00b3884cb4501"';

/** One `data:` line of DeepSeek's and the blank line after it. */
export function deepseekFrame(delta: object, finishReason: string | null = null, usage: object | null = null): string {
  const choices = [{ index: 0, delta, logprobs: null, finish_reason: finishReason }];
  return `data: {${ENVELOPE},"choices":${JSON.stringify(choices)},"usage":${JSON.stringify(usage)}}\n\n`;
}

export const KEEP_ALIVE = ': keep-alive\n\n';
export const DONE = 'data: [DONE]\n';

/** The words of {@link DOCUMENTED_REPLY}, a token a frame. */
export const DOCUMENTED_TOKENS = ['Hello', '!', ' 👋', ' How', ' can', ' I', ' help', ' you', ' today', '?'];

export const DOCUMENTED_USAGE = {
  prompt_tokens: 7, completion_tokens: 11, total_tokens: 18, prompt_tokens_details: { cached_tokens: 0 },
  prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 7,
};

/** The page's whole stream, its frames in order. */
export const DOCUMENTED_REPLY = [
  deepseekFrame({ role: 'assistant', content: '' }),
  ...DOCUMENTED_TOKENS.map(content => deepseekFrame({ content })),
  deepseekFrame({ content: '' }, 'stop', DOCUMENTED_USAGE),
  DONE,
];

const THINKING_USAGE = {
  prompt_tokens: 1200, completion_tokens: 90, total_tokens: 1290, prompt_tokens_details: { cached_tokens: 1088 },
  completion_tokens_details: { reasoning_tokens: 61 }, prompt_cache_hit_tokens: 1088, prompt_cache_miss_tokens: 112,
};

const prose = (text: string) => text.split(/(?= )/).map(content => deepseekFrame({ content, reasoning_content: null }));
const thought = (text: string) => text.split(/(?= )/).map(piece => deepseekFrame({ content: null, reasoning_content: piece }));
const call = (fragment: object) => deepseekFrame({ tool_calls: [{ index: 0, ...fragment }] });

export interface IncludedStreamCase {
  name: string;
  /** What the body holds, whatever reads it arrives in. */
  body: string;
}

export const INCLUDED_STREAM_CASES: IncludedStreamCase[] = [
  { name: 'the reply of DeepSeek\'s own documentation', body: DOCUMENTED_REPLY.join('') },
  {
    name: 'keep-alives, then thinking, then prose',
    body: [
      KEEP_ALIVE, KEEP_ALIVE, deepseekFrame({ role: 'assistant', content: null, reasoning_content: '' }),
      ...thought('The door is the third one. She must not open it yet.'), KEEP_ALIVE,
      ...prose('„Grüße“, sagte sie — und öffnete die Tür. 🚪'),
      deepseekFrame({ content: '', reasoning_content: null }, 'stop', THINKING_USAGE), DONE,
    ].join(''),
  },
  {
    name: 'prose, thinking again, and a delta that holds both',
    body: [
      ...prose('One two'), ...thought('hm, three'), deepseekFrame({ reasoning_content: ' next', content: ' three' }),
      ...prose(' four'), deepseekFrame({}, 'stop', THINKING_USAGE), DONE,
    ].join(''),
  },
  {
    name: 'a thinking budget used up before any prose',
    body: [...thought('so many things to weigh'), deepseekFrame({ content: '' }, 'length', THINKING_USAGE), DONE].join(''),
  },
  {
    name: 'a tool call in fragments, after a word of prose',
    body: [
      ...prose('Let me look.'),
      call({ id: 'call_0', type: 'function', function: { name: 'lookup_codex', arguments: '' } }),
      ...['{"', 'name', '":"', 'Mára "the 🦊"'.replaceAll('"', '\\"'), '"}'].map(piece => call({ function: { arguments: piece } })),
      deepseekFrame({ content: '' }, 'tool_calls', THINKING_USAGE), DONE,
    ].join(''),
  },
  {
    name: 'two tool calls in one delta that also holds prose and ends the reply',
    body: [
      deepseekFrame({
        content: 'Both.', tool_calls: [
          { index: 0, id: 'call_0', type: 'function', function: { name: 'lookup_codex', arguments: '{"name":"A"}' } },
          { index: 1, id: 'call_1', type: 'function', function: { name: 'lookup_scene', arguments: '{"title":"B"}' } },
        ],
      }, 'tool_calls', THINKING_USAGE), DONE,
    ].join(''),
  },
  { name: 'a reply that says it was interrupted', body: [...prose('The door opened and'), deepseekFrame({ content: '' }, 'insufficient_system_resource'), DONE].join('') },
  { name: 'a reply cut off between two frames', body: prose('The door opened and').join('') },
  { name: 'a reply cut off inside a frame', body: prose('The door opened and then').join('').slice(0, -60) },
  { name: 'a reply whose last frame has no newline', body: [...prose('The end.'), deepseekFrame({ content: ' Really.' }, 'stop', DOCUMENTED_USAGE)].join('').trimEnd() },
  { name: 'a reply whose [DONE] has no newline', body: [...prose('The end.'), DONE.trimEnd()].join('') },
  {
    name: 'an error frame after prose',
    body: [...prose('The door'), 'data: {"error":{"message":"Service is too busy.","type":"service_unavailable_error","param":null,"code":"service_unavailable_error"}}\n\n'].join(''),
  },
  {
    name: 'an error frame that also holds choices and usage',
    body: [...prose('The door'), `data: ${JSON.stringify({ error: 'gone', choices: [{ index: 0, delta: { content: ' shut' }, finish_reason: 'error' }], usage: DOCUMENTED_USAGE })}\n\n`, DONE].join(''),
  },
  { name: 'a garbled frame between two whole ones', body: [...prose('one two'), 'data: {"id":"071f229d","choices":[{"ind\n\n', ...prose(' three'), DONE].join('') },
  { name: 'CRLF line ends', body: [KEEP_ALIVE, ...DOCUMENTED_REPLY].join('').replaceAll('\n', '\r\n') },
  {
    name: 'usage on a frame of its own, after the one that ends the reply',
    body: [...prose('Done.'), deepseekFrame({}, 'stop'), `data: {${ENVELOPE},"choices":[],"usage":${JSON.stringify(DOCUMENTED_USAGE)}}\n\n`, DONE].join(''),
  },
  {
    name: 'the other spellings of reasoning, and data: with no space',
    body: [
      deepseekFrame({ thinking: 'hm' }), deepseekFrame({ reasoning: ' so' }), deepseekFrame({ reasoning_content: '', reasoning: ' then' }),
      deepseekFrame({ content: 'Yes.' }, 'stop').replace('data: ', 'data:'), 'data:[DONE]\n',
    ].join(''),
  },
  {
    name: 'an emoji escaped in two halves, and a raw line separator',
    body: [deepseekFrame({ content: '#1' }).replace('#1', '\\ud83d'), deepseekFrame({ content: '#2' }).replace('#2', '\\udeaa'), deepseekFrame({ content: ' a\u2028b' }), DONE].join(''),
  },
  {
    name: 'frames that are no chat frame, and two choices',
    body: [
      'event: message\nid: 7\nretry: 100\n\n', 'data: null\n\n', 'data: 123\n\n', 'data: "text"\n\n', 'data: [1]\n\n', 'data: {}\n\n',
      'data: {"choices":[null]}\n\n', 'data: {"choices":[{"index":0,"delta":null,"finish_reason":""}]}\n\n',
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'first' } }, { index: 1, delta: { content: 'second' } }] })}\n\n`,
      DONE,
    ].join(''),
  },
  { name: 'no stream at all', body: '<html>\n<body>Bad gateway</body>\n</html>' },
  { name: 'an empty body', body: '' },
];
