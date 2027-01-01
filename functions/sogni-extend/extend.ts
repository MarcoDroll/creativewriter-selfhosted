/**
 * `sogni-extend` (ADR 0030, #1796): a Seedance 2.5 or 2.6 **Continue** through the Sogni SDK's projects API with
 * `seedanceTaskType: 'extend'` — the one route measured seamless (on 2.5: 3.1–3.5 at the join against the lead's own 2.6, where
 * the hosted workflow API's reference route jumped at 15–17). Only the SDK's socket can ask for Extend: the hosted
 * workflow API overwrites the task with `reference`.
 *
 * The row is `render-relay`'s own (`render_relay`, provider `sogni`, the same RPCs, store and caps), and so is its
 * life: a 140 s hold then `202`, a 380 s deadline, and at the deadline a **hand-over** (ADR 0029) — the project keeps
 * rendering at Sogni, the row stays running and marked, and `POST /collect` settles it.
 *
 * **`extend-unavailable`** is written only when the SDK could not be loaded or connected — always **before**
 * `projects.create`, so nothing can have been billed. The client reads that code (or no row at all) as "fall back to
 * the hidden-frame route" (#1807) and sends that body to `render-relay` under a new id. Any failure from `create` on is
 * a plain failure: a project may exist.
 *
 * - **The key goes to Sogni only**, through the SDK (its REST host and socket), and to no URL built from input.
 * - **The one link this function sends bytes to itself** — a picture's presigned upload — must be on Sogni's or
 *   Cloudflare R2's storage and is fetched without following a redirect (`isSogniStorageUploadUrl`). The **lead** is
 *   uploaded by the SDK, through its own `fetch`, to the address Sogni gives it: an accepted difference (ADR 0030).
 * - **Never logs** a key, a prompt, a body or a link.
 */

import { jsonResponse } from '../_shared/cors.ts';
import {
  capMessage, DEFAULT_PLATFORM_LIMIT_MS, errorResponse, fail, positive, RELAY_HANDED_OVER, RelayFailure, timeoutFailure,
  type OwnRow, type RelayDeps, type RelayOutcome, type StartAnswer,
} from '../render-relay/relay-core.ts';
import { relayDeadlineMs } from '../render-relay/relay.ts';
import {
  failureCode, isPassableResultLink, isSogniStorageUploadUrl, parseSogniRequest, startFailure, type SogniRequest,
  type WorkerOutcome,
} from '../render-relay/sogni-driver.ts';
import { type ExtendProjects, type ExtendSession, type SdkFailure, sdkFailureOf } from './projects.ts';

/** The relay's seams, plus the SDK's. */
export interface ExtendDeps extends RelayDeps {
  projects: ExtendProjects;
}

/**
 * The row's code when the SDK could not be loaded or connected, before anything was billed: the client falls back to
 * the hidden-frame route. Mirrored by `SOGNI_EXTEND_UNAVAILABLE` in
 * `src/app/shared/services/video-providers/sogni-extend-route.ts` (`check:shared-constants`).
 */
export const EXTEND_UNAVAILABLE = 'extend-unavailable';

/** The note a running row carries once its project exists: Sogni's project id, for `/collect`. */
const NOTE_PREFIX = 'sogni-project:';
const PROJECT_ID = /^[A-Za-z0-9_-]{1,200}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * The models the pinned SDK runs Extend on: the Seedance 2.5 and 2.6 families (its `isSeedance25Model` and
 * `isSeedance26Model`). No 2.6 Extend was rendered (#2586). Checked before a row starts, so a body for another model is a
 * 400 that costs nothing.
 */
const EXTEND_MODEL = /^seedance-2-[56](-flash)?(-uncensored)?$/;

/** How long the handler holds the connection before `202`, as `render-relay` (hosted Supabase 504s a silent 150 s). */
const DEFAULT_HOLD_MS = 140_000;
/** Loading the SDK and opening its socket: 0.1–1.5 s measured. Past this the route is unavailable, and nothing billed. */
const CONNECT_TIMEOUT_MS = 20_000;
/** How often the row is asked whether the author cancelled, while Sogni renders. */
const STATUS_CHECK_MS = 3_000;
/** A best-effort cancel gets this long, deadline or not. */
const CANCEL_TIMEOUT_MS = 10_000;
/** A `/collect` look answers within this, or says Sogni is unavailable. */
const COLLECT_TIMEOUT_MS = 10_000;

/** The project id a row's note names, or null. */
export function projectIdOfNote(message: string | null | undefined): string | null {
  if (!message?.startsWith(NOTE_PREFIX)) return null;
  const id = message.slice(NOTE_PREFIX.length);
  return PROJECT_ID.test(id) ? id : null;
}

/** The rate-limit bucket for a path, per author and minute: renders as `render-relay`'s, looks as `sogni/collect`'s. */
export function extendRateLimit(pathname: string): { bucket: string; max: number } {
  return isCollect(pathname) ? { bucket: 'sogni-extend-collect', max: 30 } : { bucket: 'sogni-extend', max: 30 };
}

function isCollect(pathname: string): boolean {
  return pathname.split('/').filter(Boolean).pop() === 'collect';
}

/** A checked Extend: the relay's own Clip body, narrowed to what an Extend takes. */
type ClipRequest = Extract<SogniRequest, { tool: 'generate_video' }>;
type ExtendRequest = ClipRequest & { readonly referenceVideo: NonNullable<ClipRequest['referenceVideo']> };

/**
 * A body the relay's parser takes for `generate_video`, narrowed to an Extend: a lead, a Seedance 2.5 or 2.6 model, and none
 * of what Extend does not take (LoRAs, a sound policy, an audio switch, a negative prompt). Or why not.
 */
export function parseExtendRequest(raw: object): ExtendRequest | string {
  const parsed = parseSogniRequest('generate_video', raw);
  if (typeof parsed === 'string') return parsed;
  if (parsed.tool !== 'generate_video') return 'Only a Clip can be extended';
  if (!parsed.referenceVideo) return 'referenceVideo is required';
  if (!EXTEND_MODEL.test(parsed.model)) return 'modelId must be a Seedance 2.5 or 2.6 model';
  if (parsed.loras || parsed.sourceAudioPolicy || parsed.generateAudio !== undefined || parsed.negativePrompt) {
    return 'An Extend takes no LoRAs, sound policy, audio switch or negative prompt';
  }
  return parsed as ExtendRequest;
}

/**
 * `POST /sogni-extend` with `{relayId, body}` and the author's key in `X-API-Key`, or `POST /sogni-extend/collect`.
 * The render answers as `render-relay/sogni` does: 200 with the outcome, 202 `{relay: 'running'}` past the hold, 409
 * `{relay: 'duplicate'}`, or an `ErrorResponse` for a request refused before a row started.
 */
export async function handleExtend(request: Request, headers: Record<string, string>, deps: ExtendDeps): Promise<Response> {
  if (request.method !== 'POST') return errorResponse('Method not allowed', 405, headers);
  const auth = await deps.authenticate(request, headers);
  if (auth instanceof Response) return auth;
  const apiKey = request.headers.get('X-API-Key');
  if (!apiKey) return errorResponse('Missing X-API-Key header', 401, headers, 'api-key-invalid');
  if (isCollect(new URL(request.url).pathname)) return await handleCollect(request, headers, deps, auth.userId, apiKey);

  const jwt = (request.headers.get('Authorization') ?? '').slice('Bearer '.length);
  let payload: { relayId?: unknown; body?: unknown };
  try {
    payload = await request.json();
  } catch {
    return errorResponse('The request is not JSON', 400, headers);
  }
  const relayId = typeof payload?.relayId === 'string' && UUID.test(payload.relayId) ? payload.relayId.toLowerCase() : null;
  let body = payload?.body && typeof payload.body === 'object' && !Array.isArray(payload.body) ? payload.body : null;
  if (!relayId || !body) return errorResponse('relayId and body are required', 400, headers);
  // Checked before a row starts: a refused body costs nothing, and starts no fallback the client need not make.
  let parsed: ExtendRequest | string | undefined = parseExtendRequest(body);
  if (typeof parsed === 'string') return errorResponse(parsed, 400, headers);

  let started: StartAnswer;
  try {
    started = await deps.store.start(jwt, relayId, 'sogni');
  } catch {
    return errorResponse('The render could not be started', 502, headers, 'provider-unavailable');
  }
  if (started === 'duplicate') return jsonResponse({ relay: 'duplicate' }, 409, headers);
  if (started === 'busy') return errorResponse('Eight renders are already running. Wait for one to finish.', 429, headers, 'rate-limited');

  // The parsed request travels in the job alone, and this frame lets go of it for the hold: up to ~12 M characters.
  const job: ExtendJob = { relayId, apiKey, request: parsed };
  payload = {};
  body = null;
  parsed = undefined;
  const work = runExtend(job, deps);
  deps.waitUntil(work);
  const hold = positive(deps.env('RELAY_HOLD_MS')) ?? DEFAULT_HOLD_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const held = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), hold); });
  try {
    const outcome = await Promise.race([work, held]);
    return outcome && outcome.status !== RELAY_HANDED_OVER
      ? jsonResponse(outcome, 200, headers)
      : jsonResponse({ relay: 'running' }, 202, headers);
  } finally {
    clearTimeout(timer);
  }
}

export interface ExtendJob {
  relayId: string;
  apiKey: string;
  /** Dropped once the bytes are with Sogni, so a render that runs minutes does not hold them. */
  request: ExtendRequest | null;
}

/** The author cancelled while Sogni rendered. */
class CancelledHere extends Error {}

/**
 * Make the Extend and write the row. Never rejects. A project handed over at the deadline writes nothing: its row stays
 * running, marked, for `/collect`.
 */
export async function runExtend(job: ExtendJob, deps: ExtendDeps): Promise<WorkerOutcome> {
  const deadline = deps.now() + relayDeadlineMs(deps.env);
  let outcome: WorkerOutcome;
  try {
    outcome = await extendOnce(job, deadline, deps);
  } catch (caught) {
    outcome = caught instanceof RelayFailure
      ? caught.outcome
      : { status: 'failed', code: 'provider-unavailable', message: 'Sogni could not finish this Continue.' };
  }
  if (outcome.status === RELAY_HANDED_OVER) return outcome;
  try {
    if (outcome.status === 'cancelled' || !(await deps.store.finish(job.relayId, outcome))) return { status: 'cancelled' };
  } catch {
    // The row could not be written. The client sees it running until it is stale; nothing better to do here.
  }
  return outcome;
}

async function extendOnce(job: ExtendJob, deadline: number, deps: ExtendDeps): Promise<WorkerOutcome> {
  const session = await connectOrUnavailable(job, deadline, deps);
  try {
    return await withSession(job, session, deadline, deps);
  } finally {
    // Closes the socket and the SDK's timers; a project already handed over keeps rendering at Sogni (measured).
    try {
      session.dispose();
    } catch {
      // Nothing more to do.
    }
  }
}

/** Load the SDK and connect, or fail `extend-unavailable`: nothing is billed before `create`. */
async function connectOrUnavailable(job: ExtendJob, deadline: number, deps: ExtendDeps): Promise<ExtendSession> {
  const limit = Math.min(CONNECT_TIMEOUT_MS, deadline - deps.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const connecting = deps.projects.connect(job.apiKey, job.relayId);
  try {
    return await Promise.race([
      connecting,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('connect timed out')), limit); }),
    ]);
  } catch (caught) {
    // The client falls back and the Continue still lands, so this line is the only sign of it. Its class and
    // status alone: an SDK message is not known to be free of the key.
    console.warn('[sogni-extend] The SDK could not load or connect:',
      caught instanceof Error ? caught.name : typeof caught, sdkFailureOf(caught).status ?? '(no status)');
    // A connect that lands after the timeout is closed, not left holding a socket.
    connecting.then(late => late.dispose(), () => undefined);
    throw fail(EXTEND_UNAVAILABLE, 'Sogni\'s Extend could not be reached from here. Nothing was billed.');
  } finally {
    clearTimeout(timer);
  }
}

async function withSession(job: ExtendJob, session: ExtendSession, deadline: number, deps: ExtendDeps): Promise<WorkerOutcome> {
  const created = await startProject(job, session, deadline, deps);
  if (created === 'cancelled') return { status: 'cancelled' };
  const noted = await noteProject(job.relayId, created.id, deps);

  let urls: readonly string[];
  try {
    urls = await follow(job.relayId, created.done, deadline, deps);
  } catch (caught) {
    if (isTimeout(caught)) {
      // At the deadline with the id on the row: handed over, no cancel (ADR 0029). Without the id nobody could find
      // the project again, so it is cancelled, as a still is.
      const handedOver = noted ? await deps.store.handOver(job.relayId).catch(() => null) : null;
      if (handedOver) return { status: RELAY_HANDED_OVER };
      await cancelQuietly(session, created.id);
      // `false`: the row was no longer running (the author's cancel landed as the deadline did). Otherwise the row is
      // still running, and the timeout is written on it rather than leaving it to go stale.
      if (handedOver === false) return { status: 'cancelled' };
      throw caught;
    }
    if (caught instanceof CancelledHere) {
      await cancelQuietly(session, created.id);
      return { status: 'cancelled' };
    }
    // Sogni's own end, a failure: nothing left to cancel.
    throw caught;
  }
  const url = urls.find(isPassableResultLink);
  if (!url) throw fail('provider-unavailable', 'Sogni finished this Continue without a clip.');
  return { status: 'done', urls: [url] };
}

/**
 * Upload the pictures, decode the lead and create the project — or `'cancelled'` when the author cancelled during the
 * uploads, so nothing starts. A function of its own so the request, the decoded lead and the params go out of scope
 * the moment the project exists: the follow that comes after may hold the worker for minutes.
 */
async function startProject(
  job: ExtendJob, session: ExtendSession, deadline: number, deps: ExtendDeps,
): Promise<{ id: string; done: Promise<readonly string[]> } | 'cancelled'> {
  const request = job.request!;
  const pictureUrls = await uploadPictures(job, request, session, deadline, deps);
  const lead = new Blob([decodeBase64(request.referenceVideo.base64)], { type: request.referenceVideo.contentType });
  const params = {
    modelId: request.model,
    prompt: request.prompt,
    duration: request.duration ?? 5,
    ...(request.width !== undefined ? { width: request.width, height: request.height } : {}),
    lead,
    pictureUrls,
  };
  // The base64 is Sogni's from here on (the Blob holds the bytes until the SDK has sent them).
  job.request = null;
  // Asked once more before anything is billed: a Continue cancelled during the uploads starts nothing.
  if ((await deps.store.statusOf(job.relayId)) !== 'running') return 'cancelled';
  try {
    return await beforeDeadline(session.create(params), deadline, deps);
  } catch (caught) {
    if (caught instanceof RelayFailure) throw caught;
    throw failureOf(sdkFailureOf(caught));
  }
}

/** The author's References: each up to Sogni's storage by its presigned PUT, then its signed link. One at a time. */
async function uploadPictures(
  job: ExtendJob, request: ExtendRequest, session: ExtendSession, deadline: number, deps: ExtendDeps,
): Promise<string[]> {
  const links: string[] = [];
  for (const [index, guide] of (request.referenceImages ?? []).entries()) {
    const slot = { jobId: job.relayId, imageId: crypto.randomUUID(), index: index + 1, contentType: guide.contentType };
    const uploadUrl = await sdkStep(session.pictureUploadUrl(slot), deadline, deps);
    const target = isSogniStorageUploadUrl(uploadUrl);
    if (!target) throw fail('provider-unavailable', 'Sogni answered with an upload address outside its storage.');
    const put = await beforeDeadline(deps.fetch(target, {
      method: 'PUT', headers: { 'Content-Type': guide.contentType }, body: decodeBase64(guide.base64), redirect: 'manual',
    }), deadline, deps).catch(caught => {
      throw caught instanceof RelayFailure ? caught : fail('provider-unavailable', 'A picture could not be uploaded to Sogni.');
    });
    await put.body?.cancel();
    if (put.status < 200 || put.status >= 300) throw fail('provider-unavailable', `A picture could not be uploaded to Sogni (${put.status}).`);
    const link = await sdkStep(session.pictureLink(slot), deadline, deps);
    if (typeof link !== 'string' || !isPassableResultLink(link)) throw fail('provider-unavailable', 'Sogni answered with a picture link that is not https.');
    links.push(link);
  }
  return links;
}

/** One SDK call before the deadline, its failure coded. */
async function sdkStep<T>(step: Promise<T>, deadline: number, deps: ExtendDeps): Promise<T> {
  try {
    return await beforeDeadline(step, deadline, deps);
  } catch (caught) {
    if (caught instanceof RelayFailure) throw caught;
    throw failureOf(sdkFailureOf(caught));
  }
}

/** `step`, or a timeout failure at the deadline. The step itself is not aborted: the SDK has no signal for it. */
async function beforeDeadline<T>(step: Promise<T>, deadline: number, deps: ExtendDeps): Promise<T> {
  const remaining = deadline - deps.now();
  if (remaining <= 0) {
    step.catch(() => undefined);
    throw timeoutFailure();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      step,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeoutFailure()), remaining); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait for the project, asking the row every {@link STATUS_CHECK_MS} whether the author cancelled. Answers the links;
 * throws a timeout at the deadline, {@link CancelledHere} on a cancel, or the project's failure.
 */
async function follow(relayId: string, done: Promise<readonly string[]>, deadline: number, deps: ExtendDeps): Promise<readonly string[]> {
  const settled = done.then(urls => ({ urls }), (caught: unknown) => ({ failure: caught as SdkFailure }));
  for (;;) {
    const remaining = deadline - deps.now();
    if (remaining <= 0) throw timeoutFailure();
    // Ticks through `deps.sleep`, so the tests' clock drives the deadline. `settled` first: it wins a tie.
    const next = await Promise.race([settled, deps.sleep(Math.min(STATUS_CHECK_MS, remaining)).then(() => null)]);
    if (next && 'urls' in next) return next.urls;
    if (next && 'failure' in next) throw failureOf(next.failure);
    // A row read that fails says nothing: keep following.
    const status = await deps.store.statusOf(relayId).catch(() => 'running');
    if (status !== 'running') throw new CancelledHere();
  }
}

function isTimeout(caught: unknown): boolean {
  return caught instanceof RelayFailure && caught.outcome.code === 'provider-timeout';
}

/** Write the project id onto the running row, a second time if the first write failed. Answers whether it landed. */
async function noteProject(relayId: string, projectId: string, deps: ExtendDeps): Promise<boolean> {
  if (!PROJECT_ID.test(projectId)) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await deps.store.note(relayId, `${NOTE_PREFIX}${projectId}`);
      return true;
    } catch {
      // Asked once more.
    }
  }
  return false;
}

/** A best-effort cancel with its own timeout: it is what stops the Spark being spent. */
async function cancelQuietly(session: ExtendSession, projectId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      session.cancel(projectId),
      new Promise<void>(resolve => { timer = setTimeout(resolve, CANCEL_TIMEOUT_MS); }),
    ]);
  } catch {
    // Nothing more to do: Sogni did not confirm, and the row already says what happened here.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An SDK failure as the row's failure, coded as the relay's Sogni driver codes a refused call: by its HTTP status where
 * it has one (401/403 key, 402 balance, 409/429 rate, the filter refusal, 5xx unavailable), else by its words and
 * category (`content_policy` → moderation), in {@link failureCode}'s order.
 */
export function failureOf(failure: SdkFailure): RelayFailure {
  const words = capMessage(failure.message || 'Sogni could not finish this Continue.');
  if (failure.status !== undefined) return startFailure(failure.status, { message: words });
  return fail(failureCode(words, undefined, failure.category), words);
}

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const native = (Uint8Array as unknown as { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  try {
    if (native) return native.call(Uint8Array, base64);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    throw fail('provider-unavailable', 'A file for this Continue could not be decoded.');
  }
}

// --- /collect -------------------------------------------------------------------------------------

/**
 * `POST /sogni-extend/collect` with `{relayId, cancel?}`: settle, or cancel, a row this function started, by the project
 * id its note names. One look at Sogni (`GET /v2/projects/:id` through a socket-free client); a cancel opens a socket,
 * which Sogni's cancel needs. A row that is not this function's (no project note) is settled only once it is past
 * every worker's life, as `render-relay`'s collect does.
 */
async function handleCollect(
  request: Request, headers: Record<string, string>, deps: ExtendDeps, userId: string, apiKey: string,
): Promise<Response> {
  let payload: { relayId?: unknown; cancel?: unknown };
  try {
    payload = await request.json();
  } catch {
    return errorResponse('The request is not JSON', 400, headers);
  }
  const relayId = typeof payload?.relayId === 'string' && UUID.test(payload.relayId) ? payload.relayId.toLowerCase() : null;
  if (!relayId) return errorResponse('relayId is required', 400, headers);

  const row = await deps.store.readOwn(relayId, userId).catch(() => undefined);
  if (row === undefined) return errorResponse('The render could not be read', 502, headers, 'provider-unavailable');
  if (!row || row.provider !== 'sogni') return jsonResponse({ relay: 'expired' }, 200, headers);
  const projectId = projectIdOfNote(row.message);

  if (payload.cancel === true) {
    if (row.status === 'running' || row.status === 'cancelled') {
      if (projectId) await cancelProject(apiKey, relayId, projectId, deps);
      await deps.store.finish(relayId, { status: 'cancelled' }).catch(() => false);
      return jsonResponse({ status: 'cancelled' }, 200, headers);
    }
    return jsonResponse(outcomeOfRow(row), 200, headers);
  }
  if (row.status !== 'running') return jsonResponse(outcomeOfRow(row), 200, headers);
  const platformSeconds = (positive(deps.env('RELAY_PLATFORM_LIMIT_MS')) ?? DEFAULT_PLATFORM_LIMIT_MS) / 1000;
  if (row.code !== RELAY_HANDED_OVER && row.ageSeconds < platformSeconds) return jsonResponse({ relay: 'running' }, 202, headers);
  // Past every worker's life with no id to ask about: the project may have started and been billed, unseen.
  if (!projectId) return await settle(relayId, timeoutFailure().outcome, headers, deps, userId);

  let look;
  try {
    const reader = await within(deps.projects.reader(apiKey), COLLECT_TIMEOUT_MS);
    try {
      look = await within(reader.look(projectId), COLLECT_TIMEOUT_MS);
    } finally {
      reader.dispose();
    }
  } catch (caught) {
    const failure = sdkFailureOf(caught);
    // A refused key leaves the row as it is: the author fixes the key, and the next look settles it.
    if (failure.status === 401 || failure.status === 403) return errorResponse('Sogni refused this API key', 502, headers, 'api-key-invalid');
    if (failure.status === 404) {
      return await settle(relayId, fail('provider-unavailable', 'Sogni no longer knows this Continue.').outcome, headers, deps, userId);
    }
    return errorResponse('Sogni could not be reached', 502, headers, 'provider-unavailable');
  }
  if (look.status === 'completed') {
    const url = look.urls.find(isPassableResultLink);
    if (url) return await settle(relayId, { status: 'done', urls: [url] }, headers, deps, userId);
    const outcome = look.withheld === 'sensitiveContent'
      ? fail('moderation', 'Sogni\'s filter withheld this clip.').outcome
      : fail('provider-unavailable', 'Sogni finished this Continue without a clip.').outcome;
    return await settle(relayId, outcome, headers, deps, userId);
  }
  if (look.status === 'failed') {
    const words = look.failure?.message || 'Sogni could not finish this Continue.';
    return await settle(relayId, failureOf({ message: words, ...(look.failure?.category ? { category: look.failure.category } : {}) }).outcome, headers, deps, userId);
  }
  if (look.status === 'canceled') return await settle(relayId, fail('provider-unavailable', 'Sogni cancelled this Continue.').outcome, headers, deps, userId);
  return jsonResponse({ relay: 'running' }, 202, headers);
}

/** Cancel a handed-over project: a socket under the row's own id, the cancel, then closed. Best-effort. */
async function cancelProject(apiKey: string, relayId: string, projectId: string, deps: ExtendDeps): Promise<void> {
  let session: ExtendSession | undefined;
  try {
    session = await within(deps.projects.connect(apiKey, relayId), CONNECT_TIMEOUT_MS);
    await cancelQuietly(session, projectId);
  } catch {
    // Sogni could not be reached: the row is cancelled here regardless, and the project ends on its own.
  } finally {
    session?.dispose();
  }
}

async function within<T>(step: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      step,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Sogni did not answer in time')), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Write an outcome onto a running row and answer it — or, when another writer got there first, the row as it is. */
async function settle(
  relayId: string, outcome: RelayOutcome, headers: Record<string, string>, deps: ExtendDeps, userId: string,
): Promise<Response> {
  const written = await deps.store.finish(relayId, outcome).catch(() => false);
  if (written) return jsonResponse(outcome, 200, headers);
  const now = await deps.store.readOwn(relayId, userId).catch(() => null);
  if (!now) return jsonResponse({ relay: 'expired' }, 200, headers);
  return now.status === 'running' ? jsonResponse({ relay: 'running' }, 202, headers) : jsonResponse(outcomeOfRow(now), 200, headers);
}

/** A settled row as the outcome the function answers, field for field; a project note is never an outcome's words. */
function outcomeOfRow(row: OwnRow): RelayOutcome {
  return {
    status: row.status as RelayOutcome['status'],
    ...(row.code && row.code !== RELAY_HANDED_OVER ? { code: row.code } : {}),
    ...(row.httpStatus !== null ? { httpStatus: row.httpStatus } : {}),
    ...(row.message && !projectIdOfNote(row.message) ? { message: row.message } : {}),
    ...(row.urls?.length ? { urls: row.urls } : {}),
  };
}
