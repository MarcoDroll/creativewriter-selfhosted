import { corsHeaders, handleCorsPreflightIfNeeded } from '../_shared/cors.ts';
import { extractAuthFromRequest } from '../_shared/auth.ts';
import { rateLimitResponse } from '../_shared/rate-limit.ts';
import { handleRequest, relayRateLimit, type RelayDeps } from './relay.ts';
import { relayStore } from './relay-store.ts';

// Injected by the edge runtime, hosted and self-hosted alike; declared for the type-checker only.
declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

const deps: RelayDeps = {
  store: relayStore,
  authenticate: async (request, headers) => {
    const auth = await extractAuthFromRequest(request, headers);
    return auth instanceof Response ? auth : { userId: auth.userId };
  },
  fetch: (input, init) => fetch(input, init),
  // Without it (an old local runtime) the handler still awaits the render; only a dropped client is no longer covered.
  waitUntil: work => {
    if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(work);
  },
  env: name => Deno.env.get(name),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

Deno.serve(async (request: Request) => {
  const headers = corsHeaders(request.headers.get('Origin') || '');
  const preflight = handleCorsPreflightIfNeeded(request, headers);
  if (preflight) return preflight;
  // A render is one request, so this is a bound on abuse, not on polling — there is none. Sogni's two
  // side routes get buckets of their own, so a balance read never eats the render allowance (ADR 0026).
  const limit = relayRateLimit(new URL(request.url).pathname);
  const limited = rateLimitResponse(request, headers, limit.max, 60_000, limit.bucket);
  if (limited) return limited;
  return await handleRequest(request, headers, deps);
});
