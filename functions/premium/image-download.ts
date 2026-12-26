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
 * download starts: see `ANSWER_WITHIN_MS`.
 *
 * This function logs no usage. The Included route has metered fal's render before it downloads,
 * deliberately, because fal bills on generation, so a failed download is still one billed image.
 */

import { encodeBase64 } from 'https://deno.land/std@0.224.0/encoding/base64.ts';
import { UpstreamError } from '../_shared/api-errors.ts';
import { fetchBodyWithTimeout, isTimeoutError } from '../_shared/timeout.ts';

/**
 * How long after the author's request came in the download is given up, so that the coded 504 is
 * still sent. A request that has sent nothing for 150 s is cut off uncoded: hosted Supabase's gateway
 * answers its own 504, and self-hosted Kong stops reading (`read_timeout`). The render before the
 * download may have used up to 120 s of that, so a fixed download timeout would not fit. The 10 s left
 * over are for sending the answer. `render-relay` holds its connection as long for the same
 * reason (`DEFAULT_HOLD_MS`, not exported).
 *
 * An aim, not a guarantee: a prompt build and a render that were both slow can pass 150 s between
 * them before the download starts, and a warm self-hosted worker may be near the end of its own 150 s.
 */
const ANSWER_WITHIN_MS = 140_000;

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

/** The download's deadline in ms, for a request that came in at `startedAt` (`Date.now()`). */
export function downloadBudgetMs(startedAt: number, now = Date.now()): number {
  return Math.max(MIN_DOWNLOAD_MS, startedAt + ANSWER_WITHIN_MS - now);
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
