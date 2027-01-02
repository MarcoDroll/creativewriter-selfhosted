/**
 * Deno tests for a premium handler that throws (#2565): the router answers a JSON 500 with CORS headers.
 * A case that returns its handler's promise without `await` lets the rejection past the router's `catch`, and the
 * runtime's own 500 carries no CORS headers, which a browser reports as a network error.
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/premium/handler-throws-route.test.ts
 */

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { type AskOptions, askPremium, jsonAnswer, type Outcome } from './premium-route-harness.ts';

function assertJson500({ status, headers, answer }: Outcome): void {
  assertEquals(status, 500);
  assertEquals(answer, { error: 'Internal server error', code: 'provider-unavailable' });
  assertEquals(headers.get('Content-Type'), 'application/json');
  assertEquals(headers.get('Access-Control-Allow-Origin'), 'https://creativewriter.dev');
}

/** The Supabase client the module opens is not closed; see cors-preflight-every-function.test.ts. */
function routeTest(name: string, fn: () => Promise<void>): void {
  Deno.test({ name: `premium ${name}`, sanitizeOps: false, sanitizeResources: false, fn });
}

routeTest('/ai/chat: a DeepSeek answer that is the JSON null is a JSON 500, and is not charged', async () => {
  const outcome = await askPremium('/ai/chat', { stream: false, messages: [{ role: 'user', content: 'Hello' }] },
    () => jsonAnswer(null));

  assertJson500(outcome);
  assertEquals(outcome.calls.length, 1);
  assertEquals(outcome.charges, []);
});

/** Every case of the router: a new one belongs here. */
const ROUTES: [string, AskOptions['method']][] = [
  ['/character-chat', 'GET'],
  ['/beat-rewrite', 'GET'],
  ['/generate-portrait', 'POST'],
  ['/ai/chat', 'POST'],
  ['/ai/image', 'POST'],
  ['/ai/budget', 'GET'],
];

for (const [path, method] of ROUTES) {
  routeTest(`${path}: a handler that throws is a JSON 500 with CORS headers`, async () => {
    assertJson500(await askPremium(path, {}, () => jsonAnswer({}), { method, signInThrows: true }));
  });
}
