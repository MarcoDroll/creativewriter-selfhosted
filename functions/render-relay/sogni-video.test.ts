/**
 * Deno tests for Sogni Clips on the render relay (#1533, ADR 0029): the three video tools, the hand-over of a long
 * Clip at the deadline, and `sogni/collect`, which settles a handed-over row from Sogni's snapshot.
 *
 *   deno test --node-modules-dir=none --allow-env --allow-net supabase/functions/render-relay/
 *
 * The scripted Sogni answers the shapes `scripts/probes/sogni-probe.mjs` recorded on 2026-12-02: clips go up through
 * `/v1/media/uploadUrl` to R2, and a finished video workflow names one `video/mp4` artifact on `media.sogni.ai`.
 */

import { assert, assertEquals, assertFalse, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { handleRequest, relayRateLimit, sogniSideRoute, type RelayOutcome } from './relay.ts';
import { fake, type Fake, HEADERS, ID, json, relayRequest, USER } from './relay-fake.ts';
import { MAX_VIDEO_CHARS, parseSogniRequest, resultLinksOf, workflowIdOfNote } from './sogni-driver.ts';
import { RELAY_HANDED_OVER } from './relay-core.ts';

const API = 'https://api.sogni.ai';
const WF = 'wf_clip_workflow_1';
const R2 = 'https://generation-input-production.abc.r2.cloudflarestorage.com/video/x';
const CLIP = 'https://media.sogni.ai/2026-12-02/P/complete-1.mp4?X-Amz-Signature=s1';
const DATA_PNG = 'data:image/png;base64,iVBORw0KGgo=';
const DATA_MP4 = 'data:video/mp4;base64,AAAAGGZ0eXBpc29t';

const CLIP_BODY = { modelId: 'ltx23', positivePrompt: 'a paper boat drifts on a pond', duration: 5, targetResolution: 720 };

function sse(chunks: string[], onChunk?: (index: number) => void, endless?: string): Response {
  let index = 0;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        onChunk?.(index);
        controller.enqueue(encoder.encode(chunks[index++]));
      } else if (endless !== undefined) {
        onChunk?.(index++);
        controller.enqueue(encoder.encode(endless));
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const status = (value: string) => `event: workflow_status\ndata: {"workflowId":"${WF}","status":"${value}"}\n\n`;

function clipSnapshot(workflowStatus: string, artifacts: Record<string, unknown>[] = [{ url: CLIP, mimeType: 'video/mp4' }], extra = {}) {
  return json({
    status: 'success',
    data: { workflow: { workflowId: WF, status: workflowStatus, steps: [{ id: 'render', status: workflowStatus, artifacts }], ...extra } },
  });
}

interface Script {
  stream?: () => Response;
  snapshot?: () => Response;
}

function sogni(script: Script = {}) {
  return (url: string, init?: RequestInit): Response => {
    const method = init?.method ?? 'GET';
    for (const route of ['/v1/image', '/v1/media']) {
      if (url.startsWith(`${API}${route}/uploadUrl`)) return json({ status: 'success', data: { uploadUrl: `${R2}?put-sig` } });
      if (url.startsWith(`${API}${route}/downloadUrl`)) return json({ status: 'success', data: { downloadUrl: `${R2}?get-sig` } });
    }
    if (url.startsWith(R2) && method === 'PUT') return new Response(null, { status: 200 });
    if (url === `${API}/v1/creative-agent/workflows` && method === 'POST') {
      return json({ status: 'success', data: { workflow: { workflowId: WF, status: 'queued' } } }, 201);
    }
    if (url === `${API}/v1/creative-agent/workflows/${WF}/events/stream`) {
      return script.stream?.() ?? sse([status('running'), status('completed')]);
    }
    if (url === `${API}/v1/creative-agent/workflows/${WF}`) return script.snapshot?.() ?? clipSnapshot('completed');
    if (url === `${API}/v1/creative-agent/workflows/${WF}/cancel`) return json({ status: 'success', data: { transitioned: true } });
    return new Response('not scripted', { status: 599 });
  };
}

async function render(f: Fake, route: string, body: unknown): Promise<{ response: Response; outcome: RelayOutcome }> {
  const response = await handleRequest(relayRequest('sogni', { relayId: ID, route, body }), HEADERS, f.deps);
  const outcome = await f.waited[0] as RelayOutcome;
  return { response, outcome };
}

function startBody(f: Fake): { input: { steps: { toolName: string; arguments: Record<string, unknown> }[] }; media_references?: unknown[] } {
  const start = f.calls.find(call => call.url === `${API}/v1/creative-agent/workflows`)!;
  return JSON.parse(String(start.init?.body));
}

/** A stream that never ends and moves the clock past a 1 s deadline. */
function endlessStream(f: () => Fake): () => Response {
  return () => sse([], () => { f().clock.now += 600; }, ': heartbeat\n\n');
}

// --- parsing --------------------------------------------------------------------------------------

Deno.test('each video tool parses its own fields and refuses an unknown one', () => {
  assertEquals(parseSogniRequest('generate_video', CLIP_BODY), {
    tool: 'generate_video', model: 'ltx23', prompt: 'a paper boat drifts on a pond', duration: 5, targetResolution: 720,
  });
  const animate = parseSogniRequest('animate_photo', { ...CLIP_BODY, startImage: DATA_PNG, endImage: DATA_PNG });
  assert(typeof animate === 'object' && animate.tool === 'animate_photo' && !!animate.endImage);
  assertEquals(parseSogniRequest('upscale_video', { video: DATA_MP4, targetResolution: 1440 }),
    { tool: 'upscale_video', video: { contentType: 'video/mp4', base64: 'AAAAGGZ0eXBpc29t' }, targetResolution: 1440 });
  assertStringIncludes(String(parseSogniRequest('generate_video', { ...CLIP_BODY, seed: 4 })), 'Unknown field seed');
  assertStringIncludes(String(parseSogniRequest('upscale_video', { video: DATA_MP4, positivePrompt: 'x' })), 'Unknown field');
  assertStringIncludes(String(parseSogniRequest('animate_photo', { ...CLIP_BODY, startImage: DATA_PNG, scale: 2 })), 'Unknown field');
});

Deno.test('a Clip body out of range is refused before a row starts', () => {
  assertStringIncludes(String(parseSogniRequest('generate_video', { ...CLIP_BODY, duration: 31 })), 'duration');
  assertStringIncludes(String(parseSogniRequest('generate_video', { ...CLIP_BODY, duration: 4.5 })), 'duration');
  assertStringIncludes(String(parseSogniRequest('generate_video', { ...CLIP_BODY, targetResolution: 2160 })), 'targetResolution');
  assertStringIncludes(String(parseSogniRequest('generate_video', { ...CLIP_BODY, aspectRatio: '21:9' })), 'aspectRatio');
  assertStringIncludes(String(parseSogniRequest('generate_video', { ...CLIP_BODY, modelId: 'bad id!' })), 'modelId');
  assertStringIncludes(String(parseSogniRequest('animate_photo', { ...CLIP_BODY, endImage: DATA_PNG })), 'endImage needs a startImage');
  assertStringIncludes(String(parseSogniRequest('animate_photo', CLIP_BODY)), 'startImage is required');
  assertStringIncludes(String(parseSogniRequest('upscale_video', { video: DATA_MP4, targetResolution: 2160 })), '1080 or 1440');
  assertStringIncludes(String(parseSogniRequest('upscale_video', { video: DATA_PNG })), 'MP4 or WebM');
  assertStringIncludes(String(parseSogniRequest('upscale_video', { video: `data:video/mp4;base64,${'A'.repeat(MAX_VIDEO_CHARS + 4)}` })), 'too large');
  assertStringIncludes(String(parseSogniRequest('upscale_video', { video: 'data:video/mp4;base64,AAA' })), 'not valid base64');
});

Deno.test('an over-cap clip is a 400 and no row starts', async () => {
  const f = fake(sogni());
  const response = await handleRequest(relayRequest('sogni', {
    relayId: ID, route: 'upscale_video', body: { video: `data:video/mp4;base64,${'A'.repeat(MAX_VIDEO_CHARS + 4)}` },
  }), HEADERS, f.deps);
  assertEquals(response.status, 400);
  assertFalse(f.rows.has(ID));
  assertEquals(f.fetched, []);
});

// --- arguments and uploads ------------------------------------------------------------------------

Deno.test('text to Clip sends videoModel, one mp4, and no seed', async () => {
  const f = fake(sogni());
  const { outcome } = await render(f, 'generate_video', { ...CLIP_BODY, aspectRatio: '9:16', generateAudio: false, negativePrompt: 'blur' });
  assertEquals(outcome, { status: 'done', urls: [CLIP] });
  const body = startBody(f);
  assertEquals(body.input.steps[0].toolName, 'generate_video');
  assertEquals(body.input.steps[0].arguments, {
    prompt: 'a paper boat drifts on a pond', videoModel: 'ltx23', numberOfVariations: 1, outputFormat: 'mp4',
    negativePrompt: 'blur', duration: 5, aspectRatio: '9:16', targetResolution: 720, generateAudio: false,
  });
  assertFalse('media_references' in body);
});

Deno.test('a start and an end frame go up as pictures, -1 and -2, both ends', async () => {
  const f = fake(sogni());
  await render(f, 'animate_photo', { ...CLIP_BODY, startImage: DATA_PNG, endImage: DATA_PNG });
  const uploads = f.fetched.filter(url => url.includes('/uploadUrl'));
  assertEquals(uploads.length, 2);
  assert(uploads.every(url => url.startsWith(`${API}/v1/image/uploadUrl`)));
  assertStringIncludes(uploads[0], 'type=referenceImage&');
  assertStringIncludes(uploads[1], 'type=referenceImageEnd&');
  const body = startBody(f);
  assertEquals(body.input.steps[0].arguments.sourceImageIndex, -1);
  assertEquals(body.input.steps[0].arguments.endImageIndex, -2);
  assertEquals(body.input.steps[0].arguments.frameRole, 'both');
  assertEquals(body.media_references, [{ kind: 'image', url: `${R2}?get-sig` }, { kind: 'image', url: `${R2}?get-sig` }]);
});

Deno.test('a start frame alone names no end', async () => {
  const f = fake(sogni());
  await render(f, 'animate_photo', { ...CLIP_BODY, startImage: DATA_PNG });
  const args = startBody(f).input.steps[0].arguments;
  assertEquals(args.sourceImageIndex, -1);
  assertFalse('endImageIndex' in args);
  assertFalse('frameRole' in args);
});

Deno.test('Seedance References go up as numbered context pictures and are named by index', async () => {
  const f = fake(sogni());
  await render(f, 'generate_video', { ...CLIP_BODY, modelId: 'seedance2-mini', referenceImages: [DATA_PNG, DATA_PNG, DATA_PNG] });
  assertEquals(startBody(f).input.steps[0].arguments.referenceImageIndices, [-1, -2, -3]);
  assertEquals(f.fetched.filter(url => url.includes('/uploadUrl') && url.includes('type=contextImage')).length, 3);
});

Deno.test('a Clip Upscale sends the clip through the media endpoints, promptless', async () => {
  const f = fake(sogni());
  const { outcome } = await render(f, 'upscale_video', { video: DATA_MP4, targetResolution: 1080 });
  assertEquals(outcome, { status: 'done', urls: [CLIP] });
  const upload = f.fetched.find(url => url.includes('/uploadUrl'))!;
  assert(upload.startsWith(`${API}/v1/media/uploadUrl`));
  assertStringIncludes(upload, 'type=referenceVideo&');
  assertStringIncludes(upload, 'contentType=video%2Fmp4');
  assertStringIncludes(upload, 'id=referenceVideo1');
  const put = f.calls.find(call => call.init?.method === 'PUT')!;
  assertEquals((put.init?.headers as Record<string, string>)['Content-Type'], 'video/mp4');
  const body = startBody(f);
  assertEquals(body.input.steps[0].arguments, { sourceVideoIndex: -1, targetResolution: 1080 });
  assertEquals(body.media_references, [{ kind: 'video', url: `${R2}?get-sig` }]);
});

// --- result links ---------------------------------------------------------------------------------

Deno.test('a Clip keeps one video link; a still never takes a video artifact', () => {
  const workflow = (artifacts: Record<string, unknown>[]) => ({ steps: [{ artifacts }] });
  const still = 'https://media.sogni.ai/a.jpg';
  const untyped = 'https://media.sogni.ai/b/complete.webm?sig=1';
  assertEquals(resultLinksOf(workflow([{ url: still, mimeType: 'image/jpeg' }, { url: CLIP, mimeType: 'video/mp4' }]), 'video'), [CLIP]);
  assertEquals(resultLinksOf(workflow([{ url: untyped }, { url: CLIP, mimeType: 'video/mp4' }]), 'video'), [untyped]);
  assertEquals(resultLinksOf(workflow([{ url: still }]), 'video'), []);
  assertEquals(resultLinksOf(workflow([{ url: still, mimeType: 'image/jpeg' }, { url: CLIP, mimeType: 'video/mp4' }]), 'image'), [still]);
});

Deno.test('a video workflow that finished without a clip fails, saying so', async () => {
  const f = fake(sogni({ snapshot: () => clipSnapshot('completed', [{ url: 'https://media.sogni.ai/x.jpg', mimeType: 'image/jpeg' }]) }));
  const { outcome } = await render(f, 'generate_video', CLIP_BODY);
  assertEquals(outcome.status, 'failed');
  assertStringIncludes(outcome.message ?? '', 'without a clip');
});

// --- the hand-over --------------------------------------------------------------------------------

Deno.test('a Clip at the deadline is handed over: no cancel, the code set, the row left running', async () => {
  let f!: Fake;
  f = fake(sogni({ stream: endlessStream(() => f) }), { env: { RELAY_DEADLINE_MS: '1000' } });
  const { response, outcome } = await render(f, 'generate_video', CLIP_BODY);
  assertEquals(outcome.status as string, RELAY_HANDED_OVER);
  assertFalse(f.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}/cancel`));
  const row = f.rows.get(ID)!;
  assertEquals(row.status, 'running');
  assertEquals(row.code, RELAY_HANDED_OVER);
  assertEquals(row.note, `sogni-workflow:${WF}`);
  assertEquals(row.outcome, undefined, 'nothing finished the row');
  assertEquals(response.status, 202);
});

Deno.test('an author cancel landing between the deadline and the hand-over still cancels at Sogni', async () => {
  let f!: Fake;
  f = fake(sogni({ stream: endlessStream(() => f) }), { env: { RELAY_DEADLINE_MS: '1000' } });
  const handOver = f.deps.store.handOver;
  f.deps.store.handOver = id => {
    f.rows.get(id)!.status = 'cancelled';
    return handOver(id);
  };
  const { outcome } = await render(f, 'generate_video', CLIP_BODY);
  assertEquals(outcome.status, 'cancelled');
  assert(f.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}/cancel`));
  assertFalse(f.rows.get(ID)!.code === RELAY_HANDED_OVER);
});

Deno.test('a still at the deadline is cancelled as before', async () => {
  let f!: Fake;
  f = fake(sogni({ stream: endlessStream(() => f) }), { env: { RELAY_DEADLINE_MS: '1000' } });
  const { outcome } = await render(f, 'generate_image', { modelId: 'z_image_turbo_bf16', positivePrompt: 'x' });
  assertEquals(outcome.code, 'provider-timeout');
  assert(f.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}/cancel`));
});

Deno.test('a Clip whose workflow id could not be noted is cancelled at the deadline, as a still is', async () => {
  let f!: Fake;
  f = fake(sogni({ stream: endlessStream(() => f) }), { env: { RELAY_DEADLINE_MS: '1000' } });
  let notes = 0;
  f.deps.store.note = () => { notes++; return Promise.reject(new Error('write failed')); };
  const { outcome } = await render(f, 'generate_video', CLIP_BODY);
  assertEquals(notes, 2, 'the note is tried twice');
  assertEquals(outcome.code, 'provider-timeout');
  assert(f.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}/cancel`));
});

Deno.test('the note is tried a second time, and a second success is enough to hand over', async () => {
  let f!: Fake;
  f = fake(sogni({ stream: endlessStream(() => f) }), { env: { RELAY_DEADLINE_MS: '1000' } });
  const note = f.deps.store.note;
  let notes = 0;
  f.deps.store.note = (id, message) => (++notes === 1 ? Promise.reject(new Error('blip')) : note(id, message));
  const { outcome } = await render(f, 'generate_video', CLIP_BODY);
  assertEquals(outcome.status as string, RELAY_HANDED_OVER);
});

Deno.test('a deadline shorter than the hold answers 202 for a handed-over Clip', async () => {
  let f!: Fake;
  f = fake(sogni({ stream: endlessStream(() => f) }), { env: { RELAY_DEADLINE_MS: '1000', RELAY_HOLD_MS: '60000' } });
  const response = await handleRequest(relayRequest('sogni', { relayId: ID, route: 'generate_video', body: CLIP_BODY }), HEADERS, f.deps);
  assertEquals(response.status, 202);
  assertEquals(await response.json(), { relay: 'running' });
});

// --- sogni/collect --------------------------------------------------------------------------------

function collectRequest(body: unknown, key: string | null = 'own-key'): Request {
  return new Request('https://edge.test/functions/v1/render-relay/sogni/collect', {
    method: 'POST',
    headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) },
    body: JSON.stringify(body),
  });
}

/** A Sogni row planted as a handed-over Clip, `ageSeconds` old. */
function handedOver(f: Fake, ageSeconds = 400, extra: Partial<{ code: string; note: string; status: string }> = {}): void {
  f.rows.set(ID, {
    status: 'running', user: USER, provider: 'sogni', createdAt: f.clock.now - ageSeconds * 1000,
    code: RELAY_HANDED_OVER, note: `sogni-workflow:${WF}`, ...extra,
  });
}

async function collect(f: Fake, body: Record<string, unknown> = { relayId: ID }, key: string | null = 'own-key') {
  const response = await handleRequest(collectRequest(body, key), HEADERS, f.deps);
  return { response, body: await response.json() };
}

Deno.test('sogni/collect is a side route with its own bucket', () => {
  assertEquals(sogniSideRoute('/functions/v1/render-relay/sogni/collect'), 'collect');
  assertEquals(relayRateLimit('/functions/v1/render-relay/sogni/collect'), { bucket: 'render-relay-sogni-collect', max: 30 });
});

Deno.test('collect: a row that is not the author\'s, or not Sogni\'s, reads expired', async () => {
  const f = fake(sogni());
  assertEquals((await collect(f)).body, { relay: 'expired' });
  handedOver(f);
  f.rows.get(ID)!.user = 'someone-else';
  assertEquals((await collect(f)).body, { relay: 'expired' });
  handedOver(f);
  f.rows.get(ID)!.provider = 'nanogpt';
  assertEquals((await collect(f)).body, { relay: 'expired' });
  assertEquals(f.fetched, [], 'Sogni is never asked about a row the author cannot see');
});

Deno.test('collect: a finished handed-over Clip is written and answered', async () => {
  const f = fake(sogni());
  handedOver(f);
  const { response, body } = await collect(f);
  assertEquals(response.status, 200);
  assertEquals(body, { status: 'done', urls: [CLIP] });
  assertEquals(f.rows.get(ID)!.status, 'done');
  assertEquals(f.rows.get(ID)!.code, undefined, 'the hand-over code is replaced by the outcome');
  assertEquals(f.fetched, [`${API}/v1/creative-agent/workflows/${WF}`]);
});

Deno.test('collect: still rendering at Sogni is a 202, and the row is untouched', async () => {
  const f = fake(sogni({ snapshot: () => clipSnapshot('running', []) }));
  handedOver(f);
  const { response } = await collect(f);
  assertEquals(response.status, 202);
  assertEquals(f.rows.get(ID)!.status, 'running');
  assertEquals(f.rows.get(ID)!.code, RELAY_HANDED_OVER);
});

Deno.test('collect: a row its worker still owns is a 202, and Sogni is not asked', async () => {
  const f = fake(sogni());
  handedOver(f, 100, { code: undefined as unknown as string });
  delete f.rows.get(ID)!.code;
  const { response } = await collect(f);
  assertEquals(response.status, 202);
  assertEquals(f.fetched, []);
});

Deno.test('collect: a row past every worker\'s life with no hand-over code is still collected', async () => {
  const f = fake(sogni());
  handedOver(f, 401);
  delete f.rows.get(ID)!.code;
  assertEquals((await collect(f)).body, { status: 'done', urls: [CLIP] });
});

Deno.test('collect: a settled row is answered as it is, without asking Sogni', async () => {
  const f = fake(sogni());
  f.rows.set(ID, { status: 'done', user: USER, provider: 'sogni', outcome: { status: 'done', urls: [CLIP] } });
  assertEquals((await collect(f)).body, { status: 'done', urls: [CLIP] });
  assertEquals(f.fetched, []);
});

Deno.test('collect: cancel reaches Sogni even though the row already reads cancelled, and leaks no note', async () => {
  const f = fake(sogni());
  handedOver(f, 400, { status: 'cancelled' });
  const { body } = await collect(f, { relayId: ID, cancel: true });
  assertEquals(body, { status: 'cancelled' });
  assert(f.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}/cancel`));
  // A later look at the cancelled row does not hand back the running note as words.
  assertEquals((await collect(f)).body, { status: 'cancelled' });
});

Deno.test('collect: cancel on a running handed-over row cancels upstream and finishes it cancelled', async () => {
  const f = fake(sogni());
  handedOver(f);
  await collect(f, { relayId: ID, cancel: true });
  assert(f.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}/cancel`));
  assertEquals(f.rows.get(ID)!.status, 'cancelled');
});

Deno.test('collect: a paused workflow is cancelled upstream and fails coded', async () => {
  const f = fake(sogni({ snapshot: () => clipSnapshot('waiting_for_user', [], { waitingReason: 'insufficient_credit' }) }));
  handedOver(f);
  const { body } = await collect(f);
  assertEquals(body.code, 'provider-balance-low');
  assert(f.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}/cancel`));
  assertEquals(f.rows.get(ID)!.status, 'failed');
});

Deno.test('collect: a refused key is a 502 api-key-invalid and leaves the row for the next look', async () => {
  const f = fake(sogni({ snapshot: () => json({ status: 'error', errorCode: 107, message: 'Invalid token' }, 401) }));
  handedOver(f);
  const { response, body } = await collect(f);
  assertEquals(response.status, 502);
  assertEquals(body.code, 'api-key-invalid');
  assertEquals(f.rows.get(ID)!.status, 'running');
});

Deno.test('collect: a workflow Sogni no longer knows fails the row provider-unavailable', async () => {
  const f = fake(sogni({ snapshot: () => json({ status: 'error', message: 'not found' }, 404) }));
  handedOver(f);
  const { body } = await collect(f);
  assertEquals(body.code, 'provider-unavailable');
  assertEquals(f.rows.get(ID)!.status, 'failed');
});

Deno.test('collect: a Sogni outage is a 502 and the row waits', async () => {
  const f = fake(sogni({ snapshot: () => new Response('bad gateway', { status: 502 }) }));
  handedOver(f);
  const { response } = await collect(f);
  assertEquals(response.status, 502);
  assertEquals(f.rows.get(ID)!.status, 'running');
});

Deno.test('collect: a write lost to another writer answers the row as it now is', async () => {
  const f = fake(sogni());
  handedOver(f);
  f.deps.store.finish = id => {
    f.rows.set(id, { ...f.rows.get(id)!, status: 'failed', code: 'provider-timeout', outcome: { status: 'failed', code: 'provider-timeout' } });
    return Promise.resolve(false);
  };
  assertEquals((await collect(f)).body, { status: 'failed', code: 'provider-timeout' });
});

Deno.test('collect: a planted note that is not a workflow id is never sent anywhere', async () => {
  const f = fake(sogni());
  handedOver(f, 400, { note: 'sogni-workflow:../../v4/account/balance' });
  const { body } = await collect(f);
  assertEquals(body.code, 'provider-timeout');
  assertEquals(f.fetched, []);
  assertEquals(workflowIdOfNote('sogni-workflow:wf_ok-1'), 'wf_ok-1');
  assertEquals(workflowIdOfNote('sogni-workflow:a/b'), null);
  assertEquals(workflowIdOfNote('something else'), null);
});

Deno.test('collect: the key goes to api.sogni.ai only, and a missing key is a 401', async () => {
  const f = fake(sogni());
  handedOver(f);
  await collect(f);
  for (const call of f.calls) assertEquals(new URL(call.url).host, 'api.sogni.ai');
  assertEquals((await collect(f, { relayId: ID }, null)).response.status, 401);
  assertEquals((await collect(f, { relayId: 'not-a-uuid' })).response.status, 400);
});
