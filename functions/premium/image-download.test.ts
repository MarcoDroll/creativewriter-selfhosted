/**
 * Deno tests for the premium function's image download (#2296, #2357) and its check of an inline picture (#2453).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none supabase/functions/premium/image-download.test.ts
 *
 * Run in CI via the "Test (Edge Functions / Deno)" step in ci.yml's lint-and-test job.
 *
 * `fetch` is stubbed by assigning `globalThis.fetch` and restored in `finally`, as the `_shared/_tests_`
 * suites do. A failed download must throw, never hand back the error page's bytes as the picture.
 */

import { assert, assertEquals, assertRejects, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { encodeBase64 } from 'https://deno.land/std@0.224.0/encoding/base64.ts';
import { UpstreamError } from '../_shared/api-errors.ts';
import { isTimeoutError } from '../_shared/timeout.ts';
import { downloadBudgetMs, fetchImageAsBase64, isBase64Picture } from './image-download.ts';

const URL_UNDER_TEST = 'https://v3.fal.media/files/example/picture.jpg';

async function withFetch<T>(
  stub: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  run: () => Promise<T>,
): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = stub as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = realFetch;
  }
}

for (const status of [404, 500]) {
  Deno.test(`fetchImageAsBase64: an HTTP ${status} throws a coded 502, not the error page's bytes`, async () => {
    const err = await withFetch(
      () => Promise.resolve(new Response('<html><body>Not here</body></html>', {
        status,
        headers: { 'content-type': 'text/html' },
      })),
      () => assertRejects(() => fetchImageAsBase64(URL_UNDER_TEST, Date.now()), UpstreamError),
    );

    assertEquals(err.code, 'provider-unavailable');
    assertEquals(err.status, 502);
    assertStringIncludes(err.message, String(status));
  });
}

Deno.test('fetchImageAsBase64: a 200 returns the base64 of the bytes it was sent', async () => {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const result = await withFetch(
    () => Promise.resolve(new Response(bytes, { status: 200, headers: { 'content-type': 'image/jpeg' } })),
    () => fetchImageAsBase64(URL_UNDER_TEST, Date.now()),
  );

  assertEquals(result, encodeBase64(bytes));
});

Deno.test('fetchImageAsBase64: a fetch that rejects (DNS, reset) is a coded 502 too', async () => {
  const err = await withFetch(
    () => Promise.reject(new TypeError('error sending request: connection reset')),
    () => assertRejects(() => fetchImageAsBase64(URL_UNDER_TEST, Date.now()), UpstreamError),
  );

  assertEquals(err.code, 'provider-unavailable');
  assertEquals(err.status, 502);
  assertStringIncludes(err.message, 'connection reset');
});

Deno.test('fetchImageAsBase64: a body that breaks off after a 200 is a coded 502, not a 500', async () => {
  const broken = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new TypeError('body broke off'));
    },
  });
  const err = await withFetch(
    () => Promise.resolve(new Response(broken, { status: 200 })),
    () => assertRejects(() => fetchImageAsBase64(URL_UNDER_TEST, Date.now()), UpstreamError),
  );

  assertEquals(err.code, 'provider-unavailable');
  assertEquals(err.status, 502);
  assertStringIncludes(err.message, 'body broke off');
});

Deno.test("fetchImageAsBase64: a non-2xx answer's body is cancelled unread", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull() {
      // Never enqueues: a read would hang, so only a cancel lets the test end.
    },
    cancel() {
      cancelled = true;
    },
  });
  await withFetch(
    () => Promise.resolve(new Response(body, { status: 404 })),
    () => assertRejects(() => fetchImageAsBase64(URL_UNDER_TEST, Date.now()), UpstreamError),
  );

  assertEquals(cancelled, true);
});

Deno.test("fetchImageAsBase64: a non-2xx answer whose body never finishes cancelling is still a 502", async () => {
  const body = new ReadableStream<Uint8Array>({ cancel: () => new Promise<void>(() => {}) });
  let bound: ReturnType<typeof setTimeout> | undefined;
  const outcome = await withFetch(
    () => Promise.resolve(new Response(body, { status: 404 })),
    () => Promise.race([
      fetchImageAsBase64(URL_UNDER_TEST, Date.now()).catch((err: unknown) => err),
      new Promise<string>((resolve) => { bound = setTimeout(() => resolve('still pending'), 1_000); }),
    ]),
  );
  clearTimeout(bound);

  assert(outcome instanceof UpstreamError, `expected the coded 502 at once, got ${outcome}`);
  assertEquals(outcome.status, 502);
});

Deno.test('fetchImageAsBase64: a timeout is passed through as itself, so callers can answer 504', async () => {
  const err = await withFetch(
    () => Promise.reject(new DOMException('The signal has been aborted', 'AbortError')),
    () => assertRejects(() => fetchImageAsBase64(URL_UNDER_TEST, Date.now())),
  );

  assertEquals(isTimeoutError(err), true);
});

// ---- A 200 that is not a picture (#2357) ----

/** A 200 with `body`, labelled `contentType`, fetched as the picture. */
function download(body: BodyInit | null, contentType: string): Promise<string> {
  return withFetch(
    () => Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': contentType } })),
    () => fetchImageAsBase64(URL_UNDER_TEST, Date.now()),
  );
}

for (const { what, body, contentType } of [
  { what: 'an HTML page', body: '<!DOCTYPE html><html><body>Gone</body></html>', contentType: 'text/html' },
  { what: 'an HTML page labelled image/jpeg', body: '<html><body>Gone</body></html>', contentType: 'image/jpeg' },
  { what: 'a page with a signature inside its first bytes', body: '<html>BMW</html>', contentType: 'text/html' },
  { what: 'a file cut off inside its signature', body: 'RIFF\x10\0\0\0WEB', contentType: 'image/webp' },
  { what: 'a JSON error', body: '{"error":"object expired"}', contentType: 'application/json' },
  { what: 'an empty body', body: null, contentType: 'image/jpeg' },
  { what: 'a RIFF file that is not WebP', body: 'RIFF\x10\0\0\0WAVEfmt ', contentType: 'image/webp' },
]) {
  Deno.test(`fetchImageAsBase64: a 200 carrying ${what} is a coded 502, not the picture`, async () => {
    const err = await assertRejects(() => download(body, contentType), UpstreamError);

    assertEquals(err.code, 'provider-unavailable');
    assertEquals(err.status, 502);
    assertStringIncludes(err.message, contentType);
  });
}

const latin1 = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));

// The first bytes each format's files start with, and nothing after them that a check could lean on.
const FORMATS = [
  { format: 'JPEG', head: '\xff\xd8\xff\xe0' },
  { format: 'PNG', head: '\x89PNG\r\n\x1a\n' },
  { format: 'GIF', head: 'GIF89a' },
  { format: 'WebP', head: 'RIFF\x10\0\0\0WEBPVP8 ' },
  { format: 'AVIF', head: '\0\0\0\x20ftypavif' },
  { format: 'AVIF under the generic HEIF brand', head: '\0\0\0\x1cftypmif1' },
  { format: 'HEIC', head: '\0\0\0\x18ftypheic' },
  { format: 'BMP', head: 'BM\x36\0\0\0' },
  { format: 'TIFF, little-endian', head: 'II*\0' },
  { format: 'TIFF, big-endian', head: 'MM\0*' },
  { format: 'JPEG XL, bare codestream', head: '\xff\x0a' },
  { format: 'JPEG XL, container', head: '\0\0\0\x0cJXL \r\n\x87\n' },
];

for (const { format, head } of FORMATS) {
  Deno.test(`fetchImageAsBase64: a real picture passes, whatever its label says: ${format}`, async () => {
    const bytes = latin1(`${head}\x01\x02\x03\x04`);

    assertEquals(await download(bytes, 'text/html'), encodeBase64(bytes));
  });
}

// ---- A picture the provider sent inline (#2453) ----

for (const { format, head } of FORMATS) {
  Deno.test(`isBase64Picture: a real picture passes: ${format}`, () => {
    assertEquals(isBase64Picture(encodeBase64(latin1(head))), true);
    assertEquals(isBase64Picture(encodeBase64(latin1(head + '\x01'.repeat(5_000)))), true);
  });
}

// WebP's signature needs all twelve bytes, so a head cut short anywhere fails here.
const WEBP = encodeBase64(latin1('RIFF\x10\0\0\0WEBPVP8 \x01\x02\x03\x04'));

for (const { what, payload } of [
  { what: 'broken into lines', payload: WEBP.replace(/.{4}/g, '$&\r\n') },
  { what: 'as a whole data: url', payload: `data:image/webp;base64,${WEBP}` },
  { what: 'as a data: url with a long header', payload: `data:image/webp;name=${'a'.repeat(200)};base64,${WEBP}` },
]) {
  Deno.test(`isBase64Picture: a picture the client can show passes: ${what}`, () => {
    assertEquals(isBase64Picture(payload), true);
  });
}

for (const { what, payload } of [
  { what: 'an HTML page', payload: encodeBase64('<html><body>Gone</body></html>') },
  { what: 'an HTML page in a data: url', payload: `data:image/png;base64,${encodeBase64('<html></html>')}` },
  { what: 'text that is not base64', payload: '{"error":"no picture"}' },
  { what: 'a data: url without a payload', payload: 'data:image/png;base64' },
  { what: 'an empty string', payload: '' },
  { what: 'an object', payload: { url: 'x' } },
  { what: 'nothing', payload: undefined },
]) {
  Deno.test(`isBase64Picture: is false, and does not throw, for ${what}`, () => {
    assertEquals(isBase64Picture(payload), false);
  });
}

// ---- The deadline (#2356) ----

Deno.test('downloadBudgetMs: the download gets what the request has left, never less than the minimum', () => {
  const startedAt = 1_000_000;
  assertEquals(downloadBudgetMs(startedAt, startedAt), 140_000);
  assertEquals(downloadBudgetMs(startedAt, startedAt + 100_000), 40_000);
  assertEquals(downloadBudgetMs(startedAt, startedAt + 134_000), 6_000);
  // Nearly spent, spent, and overspent: the render is made and paid for, so it is still tried.
  assertEquals(downloadBudgetMs(startedAt, startedAt + 138_000), 5_000);
  assertEquals(downloadBudgetMs(startedAt, startedAt + 140_000), 5_000);
  assertEquals(downloadBudgetMs(startedAt, startedAt + 200_000), 5_000);
});
