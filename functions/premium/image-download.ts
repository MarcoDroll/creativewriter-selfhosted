/**
 * Downloading a picture a provider handed back as a hosted url, for the premium function's two
 * image routes: the Included render (fal's CDN, `handleIncludedImage`) and own-key portraits whose
 * OpenRouter answer carries a url rather than inline bytes (`generateImage`).
 *
 * **A failed download throws; it never returns bytes (#2296).** This used to base64-encode whatever
 * came back, so a CDN 404 or 500 (an expired object, an HTML error page) was answered as
 * `{ imageBase64, success: true }` with status 200, and the client failed later, at decode, with an
 * uncoded error that named the wrong step. Now every failure is one `UpstreamError`
 * (`provider-unavailable`, **502**), whichever route asked:
 *
 *   - a non-2xx answer: the message names the status, and the body is cancelled unread
 *   - a `fetch` that rejects (DNS, a reset connection) or a body that breaks off mid-read
 *   - a 200 whose body is no picture: empty, or a CDN's HTML or JSON page (#2357). The first bytes
 *     decide (`IMAGE_SIGNATURE`), never the `content-type`, which can be wrong for a real picture
 *
 * The portrait route's catch relays an `UpstreamError` as it is; any other `Error` there answers 500.
 * That is why the throw is coded here rather than left to each caller.
 *
 * **A timeout is the one exception**, passed through as the `AbortError` `fetchBodyWithTimeout` rejects
 * with, so both callers keep answering `provider-timeout` 504 (`isTimeoutError`). It covers the body
 * read too (#2356), and it is counted from when the author's request came in, not from when the
 * download starts: see `ANSWER_WITHIN_MS` in `provider-answer.ts`.
 *
 * A picture the provider sent **inline** instead never comes through here. The portrait route checks it
 * with {@link isBase64Picture}, by the same first bytes, and answers the same coded 502 (#2453).
 *
 * This function logs no usage. The Included route has metered fal's render before it downloads,
 * deliberately, because fal bills on generation, so a failed download is still one billed image.
 */

import { encodeBase64 } from 'https://deno.land/std@0.224.0/encoding/base64.ts';
import { UpstreamError } from '../_shared/api-errors.ts';
import { fetchBodyWithTimeout, isTimeoutError } from '../_shared/timeout.ts';
import { timeLeftMs } from './provider-answer.ts';

/**
 * What the download gets even when that time is nearly or fully spent. The render is made and paid for
 * by then and a picture usually downloads in a second or two, so it is always tried. Started at
 * `ANSWER_WITHIN_MS`, it still ends 5 s inside the 150.
 */
const MIN_DOWNLOAD_MS = 5_000;

/**
 * How a picture's file starts, read as one character a byte: JPEG, PNG, GIF, WebP, AVIF and HEIC
 * (`ftyp`), BMP, TIFF in both byte orders, JPEG XL bare and in its container.
 *
 * Wide on purpose. The render is paid for by now, so refusing a real picture costs more than passing a
 * file the client then fails to decode. Only the Included route asks for a format (JPEG); nobody has
 * measured what OpenRouter's models return, and the client shows whatever its browser can decode. So
 * this names the raster formats a render may come in that some browser decodes, and takes `ftyp` under any brand,
 * though a video starts that way too.
 */
// deno-lint-ignore no-control-regex
const IMAGE_SIGNATURE = /^(?:\xff\xd8\xff|\x89PNG|GIF8|RIFF[^]{4}WEBP|[^]{4}ftyp|BM|II\*\0|MM\0\*|\xff\x0a|\0\0\0\x0cJXL )/;

/** The longest signature above, WebP's. */
const SIGNATURE_BYTES = 12;

function isPicture(bytes: Uint8Array): boolean {
  return IMAGE_SIGNATURE.test(String.fromCharCode(...bytes.subarray(0, SIGNATURE_BYTES)));
}

/**
 * Whether `payload`, a picture as base64, starts like one. Only its head is decoded. Never throws: what is
 * no string, or no base64, is no picture.
 *
 * As wide as what the client can show: a whole `data:` url passes, since the client takes one as it is
 * (`imageDataUrl`), and so does base64 broken into lines.
 */
export function isBase64Picture(payload: unknown): boolean {
  if (typeof payload !== 'string') return false;
  const start = payload.startsWith('data:') ? payload.indexOf(',') + 1 : 0;
  // 16 characters carry SIGNATURE_BYTES; the slice before leaves room for line breaks among them.
  const head = payload.slice(start, start + 64).replace(/\s/g, '').slice(0, 16);
  try {
    return isPicture(Uint8Array.from(atob(head), (char) => char.charCodeAt(0)));
  } catch {
    return false;
  }
}

/** The download's deadline in ms, for a request that came in at `startedAt` (`Date.now()`). */
export function downloadBudgetMs(startedAt: number, now = Date.now()): number {
  return Math.max(MIN_DOWNLOAD_MS, timeLeftMs(startedAt, now));
}

/**
 * Download an image URL and return it as base64 (encoded without a stack overflow).
 * `startedAt` is when the author's request came in, which sets the deadline.
 */
export async function fetchImageAsBase64(url: string, startedAt: number): Promise<string> {
  let picture: Uint8Array;
  try {
    picture = await fetchBodyWithTimeout(url, { timeout: downloadBudgetMs(startedAt) }, async (imgResponse) => {
      if (!imgResponse.ok) {
        // Release the connection without reading an error page we will not use. Not awaited: neither a
        // failed cancel nor one that hangs may replace the error the caller is told about.
        imgResponse.body?.cancel().catch(() => {});
        throw new UpstreamError(
          'provider-unavailable',
          `Image download failed: HTTP ${imgResponse.status}`,
          502,
        );
      }
      const bytes = new Uint8Array(await imgResponse.arrayBuffer());
      if (!isPicture(bytes)) {
        const label = imgResponse.headers.get('content-type')?.slice(0, 100) ?? 'no content-type';
        throw new UpstreamError(
          'provider-unavailable',
          `Image download failed: HTTP ${imgResponse.status} without a picture (${label}, ${bytes.length} bytes)`,
          502,
        );
      }
      return bytes;
    });
  } catch (err) {
    if (err instanceof UpstreamError || isTimeoutError(err)) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    throw new UpstreamError('provider-unavailable', `Image download failed: ${reason}`, 502);
  }
  return encodeBase64(picture);
}
