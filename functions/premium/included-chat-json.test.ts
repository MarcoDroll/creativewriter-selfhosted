/**
 * Deno tests for the Included chat route's JSON mode (#100).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/premium/included-chat-json.test.ts
 */

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { includedResponseFormat, responseFormatError } from './included-chat-json.ts';

const JSON_OBJECT = { type: 'json_object' } as const;
const forwarded = { response_format: JSON_OBJECT };

Deno.test('json_object is forwarded when a system message names JSON, in any case', () => {
  assertEquals(includedResponseFormat(JSON_OBJECT, [
    { role: 'system', content: 'Reply with a JSON object.' },
    { role: 'user', content: 'The scene.' },
  ]), forwarded);
  assertEquals(includedResponseFormat(JSON_OBJECT, [{ role: 'user', content: 'Give me json.' }]), forwarded);
});

Deno.test('a text part counts, as it does for DeepSeek', () => {
  assertEquals(includedResponseFormat(JSON_OBJECT, [
    { role: 'user', content: [{ type: 'text', text: 'Answer in Json.' }] },
  ]), forwarded);
});

// DeepSeek refuses json_object with a 400 when no message names JSON (probed 2026-12-21), so
// such a call goes as it always did, unconstrained, rather than failing.
Deno.test('dropped when no message names JSON', () => {
  assertEquals(includedResponseFormat(JSON_OBJECT, [
    { role: 'system', content: 'Return an object with keys a and b.' },
    { role: 'user', content: [{ type: 'text', text: 'a=1, b=2' }] },
    { role: 'assistant', content: null },
  ]), {});
});

// Our check reads text only, so it can never say yes where DeepSeek, reading the prompt, says no.
Deno.test('the word inside a picture\'s data does not count', () => {
  assertEquals(includedResponseFormat(JSON_OBJECT, [
    { role: 'user', content: [
      { type: 'text', text: 'Describe this.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAAjsonAAAA' } },
    ] },
  ]), {});
});

// JSON mode beside function calling was never probed, and no JSON-mode caller sends tools.
Deno.test('dropped when the request carries tools', () => {
  assertEquals(includedResponseFormat(JSON_OBJECT, [{ role: 'user', content: 'Reply in JSON.' }], [{ type: 'function' }]), {});
  assertEquals(includedResponseFormat(JSON_OBJECT, [{ role: 'user', content: 'Reply in JSON.' }], []), forwarded);
});

Deno.test('nothing is sent when the client asks for nothing', () => {
  assertEquals(includedResponseFormat(undefined, [{ role: 'user', content: 'Reply in JSON.' }]), {});
});

Deno.test('response_format: absent or json_object is accepted; anything else is refused', () => {
  assertEquals(responseFormatError(undefined), null);
  assertEquals(responseFormatError(JSON_OBJECT), null);
  for (const bad of [null, 'json_object', [], {}, { type: 'json_schema' }, { type: 'text' }, { type: 7 }]) {
    assertEquals(typeof responseFormatError(bad), 'string', JSON.stringify(bad));
  }
});
