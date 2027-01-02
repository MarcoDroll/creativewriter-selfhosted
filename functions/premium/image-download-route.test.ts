/**
 * Deno tests for a picture that never arrives, asked of the premium function's real handler: a
 * download that stalls (#2356) and an answer that is no picture, downloaded (#2357) or inline (#2453).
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
 * brought a page instead or the provider's inline answer was empty or something else, is a 502 coded
 * `provider-unavailable`.
 *
 * `premium-route-harness.ts` asks the handler and stubs the clock.
 */

import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { encodeBase64 } from 'https://deno.land/std@0.224.0/encoding/base64.ts';
import { askPremium, jsonAnswer, type Outcome, stalledAnswer } from './premium-route-harness.ts';

/** How long the portrait route's prompt build takes on the stubbed clock, before its render. */
const PROMPT_BUILD_MS = 10_000;
const PICTURE_URL = 'https://cdn.example/picture.jpg';

/**
 * POST `body` to `path`, with a render that takes `renderMs` and answers `pictureUrl`, which
 * downloads as `picture`.
 */
async function post(
  path: string,
  body: Record<string, unknown>,
  { renderMs = 0, pictureUrl = PICTURE_URL, picture = stalledAnswer }: {
    renderMs?: number;
    pictureUrl?: string;
    picture?: () => Response;
  },
): Promise<Outcome & { downloadDeadlineMs: number | undefined }> {
  const outcome = await askPremium(path, body, async (request, advance) => {
    if (request.url === PICTURE_URL) return picture();
    if (request.url.startsWith('https://fal.run/')) {
      advance(renderMs);
      return jsonAnswer({ images: [{ url: pictureUrl }] });
    }
    assert(request.url.startsWith('https://openrouter.ai/'), `unexpected request to ${request.url}`);
    if (!(await request.json()).modalities) {
      advance(PROMPT_BUILD_MS);
      return jsonAnswer({ choices: [{ message: { content: 'a prompt' } }] });
    }
    advance(renderMs);
    return jsonAnswer({ choices: [{ message: { images: [{ type: 'image_url', image_url: { url: pictureUrl } }] } }] });
  });
  const download = outcome.calls.find(({ url }) => url === PICTURE_URL);
  return { ...outcome, downloadDeadlineMs: download?.deadlines[0] };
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
        const { status, answer, downloadDeadlineMs, charges } = await post(path, body, { renderMs });

        assertEquals(status, 504, JSON.stringify(answer));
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
      const { status, answer, charges } = await post(path, body, {
        picture: () => new Response('<html>Gone</html>', { headers: { 'content-type': 'text/html' } }),
      });

      assertEquals(status, 502, JSON.stringify(answer));
      assertEquals(answer.code, 'provider-unavailable');
      // The provider made and billed the render, so what the download brought changes no charge.
      assertEquals(charges.length, chargedImages);
    },
  });
}

for (const { what, inline } of [
  { what: 'nothing', inline: '' },
  { what: 'an HTML page', inline: encodeBase64('<html><body>Gone</body></html>') },
  { what: 'text that is not base64', inline: '{"error":"no picture"}' },
]) {
  Deno.test({
    name: `premium /generate-portrait: an inline picture that holds ${what} is a coded 502`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { path, body } = ROUTES[1];
      const { status, answer } = await post(path, body, { pictureUrl: `data:image/png;base64,${inline}` });

      assertEquals(status, 502, JSON.stringify(answer));
      assertEquals(answer.code, 'provider-unavailable');
    },
  });
}

Deno.test({
  name: 'premium /generate-portrait: an inline picture is answered with its own bytes',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { path, body } = ROUTES[1];
    const png = encodeBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]));
    const { status, answer } = await post(path, body, { pictureUrl: `data:image/png;base64,${png}` });

    assertEquals(status, 200, JSON.stringify(answer));
    assertEquals(answer.imageBase64, png);
  },
});
