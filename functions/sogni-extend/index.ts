import { corsHeaders, handleCorsPreflightIfNeeded } from '../_shared/cors.ts';
import { extractAuthFromRequest } from '../_shared/auth.ts';
import { rateLimitResponse } from '../_shared/rate-limit.ts';
import { relayStore } from '../render-relay/relay-store.ts';
import { extendRateLimit, handleExtend, type ExtendDeps } from './extend.ts';
import { sdkProjects } from './projects.ts';

// Injected by the edge runtime; declared for the type-checker only.
declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

/** The real side effects: `render-relay`'s row store, and the SDK (loaded on the first render, never before). */
const deps: ExtendDeps = {
  store: relayStore,
  projects: sdkProjects,
  authenticate: async (request, headers) => {
    const auth = await extractAuthFromRequest(request, headers);
    return auth instanceof Response ? auth : { userId: auth.userId };
  },
  fetch: (input, init) => fetch(input, init),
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
  const limit = extendRateLimit(new URL(request.url).pathname);
  const limited = rateLimitResponse(request, headers, limit.max, 60_000, limit.bucket);
  if (limited) return limited;
  return await handleExtend(request, headers, deps);
});
