/**
 * Asks the premium function's real handler a question, for the Deno route tests
 * (`image-download-route.test.ts`, `provider-answer-route.test.ts`, `handler-throws-route.test.ts`,
 * `included-chat-stream-route.test.ts`). Not a test itself, and imported by nothing that is deployed.
 *
 * `index.ts` exports nothing, so its callback is captured from `Deno.serve`, as
 * `cors-preflight-every-function.test.ts` does. A license key is the one way in without the hosted
 * signing key; `crypto.subtle.verify` is stubbed, so a license signed by a throwaway key passes.
 *
 * The clock is stubbed too: a provider moves `Date.now` on by as long as it is meant to have taken
 * (`advance`), and a timer of a second or more, which is a deadline here, fires after
 * `DEADLINE_FIRES_AFTER_MS`.
 */

import { assert } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { exportJWK, generateKeyPair, SignJWT } from 'npm:jose@6';

type Handler = (request: Request) => Response | Promise<Response>;

const SUPABASE_URL = 'http://premium-route-harness.test:54321';
const ENV: Record<string, string | undefined> = {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role',
  FAL_KEY: 'fal-key',
  DEEPSEEK_API_KEY: 'deepseek-key',
  SELF_HOSTED: undefined,
  SUPABASE_PUBLIC_URL: undefined,
  LICENSE_KEY: undefined,
  LICENSE_SIGNING_KEY: undefined,
};

/**
 * How long a deadline really takes to fire, whatever it was set to. It runs in the tests whose provider
 * answers too, so it leaves a loaded CI runner time to read a ready answer.
 */
export const DEADLINE_FIRES_AFTER_MS = 300;

let handler: Handler | undefined;

async function premiumHandler(): Promise<Handler> {
  if (handler) return handler;
  const realServe = Deno.serve;
  // deno-lint-ignore no-explicit-any
  (Deno as any).serve = (...args: unknown[]) => {
    handler = args.find((arg): arg is Handler => typeof arg === 'function');
    return { finished: Promise.resolve(), shutdown: () => Promise.resolve(), ref() {}, unref() {}, addr: {} };
  };
  try {
    await import('./index.ts');
  } finally {
    // deno-lint-ignore no-explicit-any
    (Deno as any).serve = realServe;
  }
  assert(handler, 'premium/index.ts did not hand a handler to Deno.serve');
  return handler;
}

/** One request the function made to a provider. */
export interface ProviderCall {
  url: string;
  /** The deadlines running when it was made, in ms, shortest first. */
  deadlines: number[];
  /** Whether the function has cancelled it. */
  cancelled: () => boolean;
}

/** Plays every provider: answers a request, and may move the clock on first. */
export type Provider = (request: Request, advance: (ms: number) => void) => Response | Promise<Response>;

export interface Outcome {
  status: number;
  headers: Headers;
  /** The answer's body: parsed when it is JSON, else its text. */
  // deno-lint-ignore no-explicit-any
  answer: any;
  /** What was charged to the Included budget, one entry a charge. */
  charges: number[];
  /** The requests made to providers, in order. */
  calls: ProviderCall[];
  /** Deadlines neither cleared nor fired by the time the whole answer was read. */
  deadlinesLeft: number;
}

export const jsonAnswer = (value: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' }, ...init });

/** An answer whose headers come and whose body never does. */
export const stalledAnswer = (status = 200) =>
  new Response(new ReadableStream({ start() { /* headers, then nothing */ } }), { status });

export interface AskOptions {
  /** How long checking who the author is takes, before any provider is asked. */
  signInMs?: number;
  /** Checking who the author is throws, which no handler catches: every one of them starts with it. */
  signInThrows?: boolean;
  /** `GET` sends no body. */
  method?: 'POST' | 'GET';
  /** Reads the answer in place of `response.text()`, to watch a stream arrive or to leave it. `charges` fills as they land. */
  read?: (response: Response, charges: readonly number[]) => Promise<string>;
}

/** Send `body` to `path` as a Premium author, with `provider` behind every request that is not Supabase's. */
export async function askPremium(
  path: string,
  body: Record<string, unknown>,
  provider: Provider,
  { signInMs = 0, signInThrows = false, method = 'POST', read = (response) => response.text() }: AskOptions = {},
): Promise<Outcome> {
  const savedEnv = new Map(Object.keys(ENV).map((key) => [key, Deno.env.get(key)]));
  const setEnv = (key: string, value: string | undefined) =>
    value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);

  const real = {
    fetch: globalThis.fetch,
    now: Date.now,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    verify: crypto.subtle.verify,
  };
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256' };
  const license = await generateKeyPair('EdDSA');
  const token = await new SignJWT({ email: 'author@test.local' })
    .setProtectedHeader({ alg: 'ES256', kid: 'test' })
    .setIssuer(`${SUPABASE_URL}/auth/v1`).setAudience('authenticated').setSubject('user-1')
    .setExpirationTime('5m').sign(privateKey);
  const licenseKey = await new SignJWT({ tier: 'premium', email: 'author@test.local' })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer('creativewriter').setSubject('license').setAudience('creativewriter-selfhosted')
    .setExpirationTime('1h').sign(license.privateKey);

  let clockOffset = 0;
  const running = new Map<unknown, number>();
  const charges: number[] = [];
  const calls: ProviderCall[] = [];

  try {
    const handle = await premiumHandler();
    for (const [key, value] of Object.entries(ENV)) setEnv(key, value);
    crypto.subtle.verify = () => {
      clockOffset = signInMs; // asked for the session and the license, both before any provider
      return Promise.resolve(true);
    };
    Date.now = () => real.now.call(Date) + clockOffset;
    globalThis.setTimeout = ((fn: () => void, ms = 0) => {
      if (ms < 1_000) return real.setTimeout(fn, ms);
      const id = real.setTimeout(() => {
        running.delete(id);
        fn();
      }, DEADLINE_FIRES_AFTER_MS);
      running.set(id, ms);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: number) => {
      running.delete(id);
      real.clearTimeout(id);
    }) as typeof clearTimeout;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = request.url;
      if (url.endsWith('/jwks.json')) return jsonAnswer({ keys: [jwk] });
      if (url.includes('/rpc/increment_ai_usage')) {
        charges.push((await request.json()).p_cost);
        return jsonAnswer(null);
      }
      if (url.startsWith(SUPABASE_URL)) return jsonAnswer([]);
      calls.push({
        url,
        deadlines: [...running.values()].sort((a, b) => a - b),
        cancelled: () => request.signal.aborted,
      });
      return await provider(request, (ms) => { clockOffset += ms; });
    }) as typeof fetch;

    const asked = (async () => {
      const asking = new Request(`https://edge.test/premium${path}`, {
        method,
        headers: {
          'Authorization': `Bearer ${token}`,
          'X-License-Key': licenseKey,
          'Content-Type': 'application/json',
        },
        ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
      });
      if (signInThrows) {
        const get = asking.headers.get.bind(asking.headers);
        asking.headers.get = (name) => {
          if (name === 'X-License-Key') throw new Error('the sign-in check broke');
          return get(name);
        };
      }
      const response = await handle(asking);
      const text = await read(response, charges);
      let answer: unknown = text;
      try {
        answer = JSON.parse(text);
      } catch { /* a stream */ }
      return { status: response.status, headers: response.headers, answer };
    })();
    let bound: ReturnType<typeof setTimeout> | undefined;
    const { status, headers, answer } = await Promise.race([
      asked,
      new Promise<never>((_, reject) => {
        bound = real.setTimeout(() => reject(new Error('the route never answered')), 3_000);
      }),
    ]).finally(() => real.clearTimeout(bound));
    return { status, headers, answer, charges, calls, deadlinesLeft: running.size };
  } finally {
    globalThis.fetch = real.fetch;
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
    Date.now = real.now;
    crypto.subtle.verify = real.verify;
    for (const [key, value] of savedEnv) setEnv(key, value);
  }
}
