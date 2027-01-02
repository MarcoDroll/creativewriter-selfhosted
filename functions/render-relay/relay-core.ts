/**
 * What every render-relay driver shares: the row's outcome, the side-effect seams, and the failure,
 * deadline and message helpers. `relay.ts` (the fixed-URL providers, ADR 0021) and `sogni-driver.ts`
 * (Sogni's workflow API, ADR 0026) both build on it, and neither imports the other's internals.
 */

import { jsonResponse } from '../_shared/cors.ts';
import type { ErrorResponse } from '../_shared/types.ts';

/** The providers whose one long request the relay makes. Sogni is its own driver (ADR 0026). */
export type UpstreamProvider = 'nanogpt' | 'venice' | 'openrouter';
export type RelayProvider = UpstreamProvider | 'sogni';

export type StartAnswer = 'started' | 'duplicate' | 'busy';

/** One row's outcome — the function's answer and what `read_render_relay` returns, field for field. */
export interface RelayOutcome {
  status: 'done' | 'failed' | 'cancelled';
  code?: string;
  httpStatus?: number;
  message?: string;
  urls?: string[];
  paths?: string[];
}

/**
 * The `code` a **running** row carries once its worker handed a long Sogni Clip over at the deadline (ADR 0029):
 * the workflow still renders at Sogni, and `sogni/collect` settles the row. Mirrored by `RELAY_HANDED_OVER` in
 * `src/app/shared/services/render-relay/render-relay.service.ts` (`check:shared-constants`).
 */
export const RELAY_HANDED_OVER = 'handed-over';

/**
 * The platform's wall clock for one invocation: hosted paid plans and self-hosted (Q3) both allow 400 s.
 * `RELAY_PLATFORM_LIMIT_MS` overrides it (150 s on a Free-tier project, ADR 0021).
 */
export const DEFAULT_PLATFORM_LIMIT_MS = 400_000;

/** One row as its owner may read it, for `sogni/collect`. */
export interface OwnRow {
  provider: string;
  status: string;
  code: string | null;
  httpStatus: number | null;
  message: string | null;
  urls: string[] | null;
  ageSeconds: number;
}

/** Everything with a side effect on the row and the bucket. `index.ts` wires the real ones. */
export interface RelayStore {
  /** `start_render_relay`, as the author (their JWT), so `auth.uid()` owns the row. */
  start(jwt: string, id: string, provider: RelayProvider): Promise<StartAnswer>;
  /** The row's status, or null when it is gone. Service role. */
  statusOf(id: string): Promise<string | null>;
  /** Write a finished outcome **only if the row is still running**. Answers whether it was. */
  finish(id: string, outcome: RelayOutcome): Promise<boolean>;
  /**
   * Write `message` on a row **still running**, and nothing else. The Sogni driver keeps the provider's
   * own job id there while it runs, so a later reconcile could find the job (ADR 0026). A finished row's
   * message is its outcome's and is never touched.
   */
  note(id: string, message: string): Promise<void>;
  /**
   * Mark a row **still running** as handed over ({@link RELAY_HANDED_OVER} in `code`), and nothing else. Answers
   * whether it was still running: false means the author's cancel got there first, and the caller cancels upstream.
   */
  handOver(id: string): Promise<boolean>;
  /** The row with this id **if it belongs to `userId`**, or null. Service role, filtered by owner. */
  readOwn(id: string, userId: string): Promise<OwnRow | null>;
  park(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  unpark(paths: string[]): Promise<void>;
  /** Parked objects older than an hour (`stale_render_relay_objects`). */
  staleObjects(limit: number): Promise<string[]>;
  /** Rows older than two hours, for an install without pg_cron. Answers how many went. */
  deleteOldRows(): Promise<number>;
}

export interface RelayDeps {
  store: RelayStore;
  /** The author's user id, or the 401 to answer with. */
  authenticate(request: Request, headers: Record<string, string>): Promise<{ userId: string } | Response>;
  fetch: typeof fetch;
  waitUntil(work: Promise<unknown>): void;
  env(name: string): string | undefined;
  sleep(ms: number): Promise<void>;
  now(): number;
}

/** The table checks `message` at 1 KB; cut below it, on a character boundary. */
const MAX_MESSAGE_BYTES = 1000;

/** A failure with the outcome to write. Thrown inside a driver, caught by `render`. */
export class RelayFailure extends Error {
  constructor(readonly outcome: RelayOutcome) {
    super(outcome.message ?? outcome.code ?? 'failed');
  }
}

export function fail(code: string | undefined, message: string, httpStatus?: number): RelayFailure {
  return new RelayFailure({
    status: 'failed',
    ...(code ? { code } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    message: capMessage(message),
  });
}

export function timeoutFailure(): RelayFailure {
  return fail('provider-timeout', 'The provider did not finish this render in time. It may still be billed.');
}

/** Run one step against the deadline: past it, the step is aborted and the render is a timeout. */
export async function timed<T>(deps: RelayDeps, deadline: number, step: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const remaining = deadline - deps.now();
  if (remaining <= 0) throw timeoutFailure();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutFailure());
    }, remaining);
  });
  try {
    return await Promise.race([step(controller.signal), expired]);
  } catch (caught) {
    if (caught instanceof RelayFailure) throw caught;
    if (controller.signal.aborted) throw timeoutFailure();
    throw fail('provider-unavailable', 'The provider could not be reached.');
  } finally {
    clearTimeout(timer);
  }
}

/** At most {@link MAX_MESSAGE_BYTES} of UTF-8, cut on a character. */
export function capMessage(message: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(message).length <= MAX_MESSAGE_BYTES) return message;
  let cut = message.slice(0, MAX_MESSAGE_BYTES);
  while (encoder.encode(cut).length > MAX_MESSAGE_BYTES) cut = cut.slice(0, -1);
  return cut;
}

export function positive(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function errorResponse(
  message: string, status: number, headers: Record<string, string>, code?: ErrorResponse['code'],
): Response {
  return jsonResponse<ErrorResponse>({ error: message, ...(code ? { code } : {}) }, status, headers);
}
