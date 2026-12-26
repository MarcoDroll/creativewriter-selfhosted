/**
 * Deno tests for a picture that never arrives, asked of the premium function's real handler: a
 * download that stalls (#2356) and an answer that is no picture (#2357).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/premium/image-download-route.test.ts
 *
 * Run in CI via the "Test (Edge Functions / Deno)" step in ci.yml's lint-and-test job.
 *
 * `image-download.test.ts` covers the download by itself. These cover what only `index.ts` decides:
 * that each route counts the download's time from when the REQUEST came in (the render before it has
 * spent some), that the author gets a 504 coded `provider-timeout`, and that the Included route has
 * charged its one image by then, no more and no less. And that no picture, whether the download
 * brought a page instead or the provider's inline answer was empty, is a 502 coded
 * `provider-unavailable`.
 *
 * `index.ts` exports nothing, so its callback is captured from `Deno.serve`, as
 * `cors-preflight-every-function.test.ts` does. A license key is the one way in without the hosted
 * signing key; `crypto.subtle.verify` is stubbed, so a license signed by a throwaway key passes. The
 * clock is stubbed too: `Date.now` jumps by the length of the render, and a long timer fires early.
 */

import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { exportJWK, generateKeyPair, SignJWT } from 'npm:jose@6';

type Handler = (request: Request) => Response | Promise<Response>;

const SUPABASE_URL = 'http://image-download-route.test:54321';
/** How long the portrait route's prompt build takes on the stubbed clock, before its render. */
const PROMPT_BUILD_MS = 10_000;
const PICTURE_URL = 'https://cdn.example/picture.jpg';
const ENV: Record<string, string | undefined> = {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: 'service-role',
  FAL_KEY: 'fal-key',
  SELF_HOSTED: undefined,
  SUPABASE_PUBLIC_URL: undefined,
  LICENSE_KEY: undefined,
  LICENSE_SIGNING_KEY: undefined,
};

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

interface Outcome {
  response: Response;
  /** The timer running when the picture was asked for: the download's deadline. */
  downloadDeadlineMs: number | undefined;
  /** What was charged to the Included budget, one entry a charge. */
  charges: number[];
}

/** A picture whose headers come and whose body never does. */
const stalledPicture = () =>
  new Response(new ReadableStream({ start() { /* headers, then nothing */ } }), { status: 200 });

/**
 * POST `body` to `path`, with a render that takes `renderMs` and answers `pictureUrl`, which
 * downloads as `picture`.
 */
async function post(
  path: string,
  body: Record<string, unknown>,
  { renderMs = 0, pictureUrl = PICTURE_URL, picture = stalledPicture }: {
    renderMs?: number;
    pictureUrl?: string;
    picture?: () => Response;
  },
): Promise<Outcome> {
  const savedEnv = new Map(Object.keys(ENV).map((key) => [key, Deno.env.get(key)]));
  const setEnv = (key: string, value: string | undefined) =>
    value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);

  const real = {
    fetch: globalThis.fetch,
    now: Date.now,
    setTimeout: globalThis.setTimeout,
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
  let lastLongTimer: number | undefined;
  let downloadDeadlineMs: number | undefined;
  const charges: number[] = [];
  const json = (value: unknown) =>
    Promise.resolve(new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } }));

  try {
    const handle = await premiumHandler();
    for (const [key, value] of Object.entries(ENV)) setEnv(key, value);
    crypto.subtle.verify = () => Promise.resolve(true);
    Date.now = () => real.now.call(Date) + clockOffset;
    globalThis.setTimeout = ((fn: () => void, ms = 0) => {
      if (ms < 1_000) return real.setTimeout(fn, ms);
      lastLongTimer = ms;
      return real.setTimeout(fn, 100);
    }) as typeof setTimeout;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = request.url;
      if (url === PICTURE_URL) {
        downloadDeadlineMs = lastLongTimer;
        return picture();
      }
      if (url.endsWith('/jwks.json')) return json({ keys: [jwk] });
      if (url.includes('/rpc/increment_ai_usage')) {
        charges.push((await request.json()).p_cost);
        return json(null);
      }
      if (url.startsWith(SUPABASE_URL)) return json([]);
      if (url.startsWith('https://fal.run/')) {
        clockOffset += renderMs;
        return json({ images: [{ url: pictureUrl }] });
      }
      if (url.startsWith('https://openrouter.ai/')) {
        if (!(await request.json()).modalities) {
          clockOffset += PROMPT_BUILD_MS;
          return json({ choices: [{ message: { content: 'a prompt' } }] });
        }
        clockOffset += renderMs;
        return json({ choices: [{ message: { images: [{ type: 'image_url', image_url: { url: pictureUrl } }] } }] });
      }
      throw new Error(`unexpected request to ${url}`);
    }) as typeof fetch;

    const answered = handle(new Request(`https://edge.test/premium${path}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'X-License-Key': licenseKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }));
    let bound: ReturnType<typeof setTimeout> | undefined;
    const response = await Promise.race([
      answered,
      new Promise<never>((_, reject) => {
        bound = real.setTimeout(() => reject(new Error('the route never answered')), 5_000);
      }),
    ]).finally(() => clearTimeout(bound));
    return { response, downloadDeadlineMs, charges };
  } finally {
    globalThis.fetch = real.fetch;
    globalThis.setTimeout = real.setTimeout;
    Date.now = real.now;
    crypto.subtle.verify = real.verify;
    for (const [key, value] of savedEnv) setEnv(key, value);
  }
}

const ROUTES = [
  { path: '/ai/image', body: { prompt: 'a lighthouse' }, chargedImages: 1, beforeRenderMs: 0 },
  {
    path: '/generate-portrait',
    body: { openRouterApiKey: 'sk-or', characterName: 'Mara' },
    chargedImages: 0,
    beforeRenderMs: PROMPT_BUILD_MS,
  },
];

for (const { path, body, chargedImages, beforeRenderMs } of ROUTES) {
  for (const { renderMs, least, most } of [
    // 140 s after the request came in, less up to 5 s for the test itself.
    { renderMs: 100_000, least: 35_000 - beforeRenderMs, most: 40_000 - beforeRenderMs },
    // Nothing left: the minimum.
    { renderMs: 142_000, least: 5_000, most: 5_000 },
  ]) {
    Deno.test({
      name: `premium ${path}: a stalled picture after a ${renderMs / 1000} s render is a coded 504`,
      // The Supabase client the module opens is not closed; see cors-preflight-every-function.test.ts.
      sanitizeOps: false,
      sanitizeResources: false,
      fn: async () => {
        const { response, downloadDeadlineMs, charges } = await post(path, body, { renderMs });

        const answer = await response.json();
        assertEquals(response.status, 504, JSON.stringify(answer));
        assertEquals(answer.code, 'provider-timeout');
        assert(
          downloadDeadlineMs !== undefined && downloadDeadlineMs >= least && downloadDeadlineMs <= most,
          `the download was given ${downloadDeadlineMs} ms`,
        );
        // Charged on the provider's render, before the download, so a stall neither adds nor refunds.
        assertEquals(charges.length, chargedImages);
        assert(charges.every((cost) => cost > 0));
      },
    });
  }
}

for (const { path, body, chargedImages } of ROUTES) {
  Deno.test({
    name: `premium ${path}: a 200 that carries a page instead of the picture is a coded 502`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { response, charges } = await post(path, body, {
        picture: () => new Response('<html>Gone</html>', { headers: { 'content-type': 'text/html' } }),
      });

      const answer = await response.json();
      assertEquals(response.status, 502, JSON.stringify(answer));
      assertEquals(answer.code, 'provider-unavailable');
      // The provider made and billed the render, so what the download brought changes no charge.
      assertEquals(charges.length, chargedImages);
    },
  });
}

Deno.test({
  name: 'premium /generate-portrait: an inline picture with nothing in it is a coded 502',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { path, body } = ROUTES[1];
    const { response } = await post(path, body, { pictureUrl: 'data:image/png;base64,' });

    const answer = await response.json();
    assertEquals(response.status, 502, JSON.stringify(answer));
    assertEquals(answer.code, 'provider-unavailable');
  },
});
