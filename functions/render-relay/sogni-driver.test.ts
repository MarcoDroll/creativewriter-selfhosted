/**
 * Deno tests for the Sogni driver of the render relay (ADR 0026).
 *
 *   deno test --node-modules-dir=none --allow-env --allow-net supabase/functions/render-relay/
 *
 * A scripted Sogni answers the shapes `scripts/probes/sogni-probe.mjs` recorded on 2026-11-30: a 201
 * start with a workflow id, an event stream of `workflow_status` frames ending in `completed`, and a
 * snapshot whose step names its pictures on `media.sogni.ai`. Every fetch is recorded with its init,
 * because where the key went is the property under test.
 */

import { assert, assertEquals, assertFalse, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { handleRequest, relayRateLimit, sogniSideRoute, type RelayOutcome } from './relay.ts';
import { fake, type Fake, HEADERS, ID, json, relayRequest } from './relay-fake.ts';
import {
  failureCode, isFilterLocked, isPassableResultLink, isSogniStorageUploadUrl, lorasOf, parseSogniRequest, resetSogniCatalogCache,
  resetSogniLoraCache, SOGNI_LORA_MAX, SseParser, startFailure,
} from './sogni-driver.ts';

const API = 'https://api.sogni.ai';
const WF = 'wf_durable_workflow_1';
const R2 = 'https://generation-input-production.abc.r2.cloudflarestorage.com/2026-11-30/x';
const PICTURE_1 = 'https://media.sogni.ai/2026-11-30/P/complete-1.jpg?X-Amz-Signature=s1';
const PICTURE_2 = 'https://media.sogni.ai/2026-11-30/P/complete-2.jpg?X-Amz-Signature=s2';
const DATA_PNG = 'data:image/png;base64,iVBORw0KGgo=';

const GENERATE = { modelId: 'z_image_turbo_bf16', positivePrompt: 'a lighthouse at dusk', numberOfMedia: 2 };

/** An SSE answer: each string is one chunk; `onChunk` runs as each is handed over. */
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
const event = (id: string, type: string, data = '{}') => `id: ${id}\nevent: ${type}\ndata: ${data}\n\n`;

function snapshot(workflowStatus: string, extra: Record<string, unknown> = {}, links = [PICTURE_1, PICTURE_2]) {
  return json({
    status: 'success',
    data: {
      workflow: {
        workflowId: WF, status: workflowStatus,
        steps: [{ id: 'render', status: workflowStatus, artifacts: links.map((url, i) => ({ id: `a${i}`, kind: 'image', url, mimeType: 'image/jpeg' })) }],
        artifacts: links.map(url => ({ url })),
        ...extra,
      },
    },
  });
}

interface SogniScript {
  start?: () => Response;
  stream?: (attempt: number, init?: RequestInit) => Response;
  snapshot?: () => Response;
  uploadUrl?: string;
}

/** A Sogni that answers the probe's shapes; any part can be replaced. */
function sogni(script: SogniScript = {}) {
  let streams = 0;
  return (url: string, init?: RequestInit): Response => {
    const method = init?.method ?? 'GET';
    if (url.startsWith(`${API}/v1/image/uploadUrl`)) return json({ status: 'success', data: { uploadUrl: script.uploadUrl ?? `${R2}?put-sig` } });
    if (url.startsWith(`${API}/v1/image/downloadUrl`)) return json({ status: 'success', data: { downloadUrl: `${R2}?get-sig` } });
    if (url.startsWith(R2) && method === 'PUT') return new Response(null, { status: 200 });
    if (url === `${API}/v1/creative-agent/workflows` && method === 'POST') {
      return script.start?.() ?? json({ status: 'success', data: { workflow: { workflowId: WF, status: 'queued' } } }, 201);
    }
    if (url === `${API}/v1/creative-agent/workflows/${WF}/events/stream`) {
      return script.stream?.(streams++, init) ?? sse([event('0', 'workflow_progress', '{"status":"running"}'), status('running'), status('completed')]);
    }
    if (url === `${API}/v1/creative-agent/workflows/${WF}`) return script.snapshot?.() ?? snapshot('completed');
    if (url === `${API}/v1/creative-agent/workflows/${WF}/cancel`) return json({ status: 'success', data: { transitioned: true } });
    return new Response('not scripted', { status: 599 });
  };
}

async function renderSogni(f: Fake, route: string, body: unknown): Promise<{ response: Response; outcome: RelayOutcome }> {
  const response = await handleRequest(relayRequest('sogni', { relayId: ID, route, body }), HEADERS, f.deps);
  const outcome = await f.waited[0] as RelayOutcome;
  return { response, outcome };
}

const headerOf = (init: RequestInit | undefined, name: string): string | undefined =>
  (init?.headers as Record<string, string> | undefined)?.[name];

function keyedHosts(f: Fake): string[] {
  return [...new Set(f.calls.filter(call => headerOf(call.init, 'Authorization')).map(call => new URL(call.url).host))];
}

// --- the happy path -------------------------------------------------------------------------------

Deno.test('a render writes the links Sogni named, parks nothing, and keeps the workflow id while it runs', async () => {
  const f = fake(sogni());
  const { response, outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(response.status, 200);
  assertEquals(outcome, { status: 'done', urls: [PICTURE_1, PICTURE_2] });
  assertEquals(f.rows.get(ID)?.outcome, outcome);
  assertEquals(f.parkCalls, []);
  // Written while it ran, before the outcome replaced the row.
  assertEquals(f.rows.get(ID)?.note, `sogni-workflow:${WF}`);
});

Deno.test('the start carries the relay id as its idempotency key, the filter off, and the tool\'s own argument names', async () => {
  const f = fake(sogni());
  await renderSogni(f, 'generate_image', { ...GENERATE, negativePrompt: 'blur', seed: 7, guidance: 3.5, width: 1024, height: 768 });
  const start = f.calls.find(call => call.url === `${API}/v1/creative-agent/workflows`)!;
  assertEquals(headerOf(start.init, 'Idempotency-Key'), ID);
  const body = JSON.parse(String(start.init?.body));
  assertEquals(body.safe_content_filter, false);
  assertEquals(body.confirm_cost, true);
  assertFalse('network' in body, 'the workflow API refuses a network field (400, measured)');
  assertEquals(body.input.steps[0].toolName, 'generate_image');
  assertEquals(body.input.steps[0].arguments, {
    prompt: 'a lighthouse at dusk', model: 'z_image_turbo_bf16', numberOfVariations: 2, outputFormat: 'jpg',
    width: 1024, height: 768, negativePrompt: 'blur', seed: 7, guidance: 3.5,
  });
  assertFalse('media_references' in body);
});

Deno.test('img2img uploads the guide by presigned PUT and hands Sogni its signed link, with the strength it keeps', async () => {
  const f = fake(sogni());
  const { outcome } = await renderSogni(f, 'generate_image', { ...GENERATE, startingImage: DATA_PNG, startingImageStrength: 0.65 });
  assertEquals(outcome.status, 'done');
  const put = f.calls.find(call => call.init?.method === 'PUT')!;
  assert(put.url.startsWith(R2));
  assertEquals(put.init?.redirect, 'manual');
  assertEquals(headerOf(put.init, 'Authorization'), undefined, 'the key never goes to storage');
  assertStringIncludes(f.fetched.find(url => url.includes('uploadUrl'))!, `jobId=${ID}`);
  assertStringIncludes(f.fetched.find(url => url.includes('uploadUrl'))!, 'type=startingImage');
  const body = JSON.parse(String(f.calls.find(call => call.url.endsWith('/workflows'))!.init?.body));
  assertEquals(body.media_references, [{ kind: 'image', url: `${R2}?get-sig` }]);
  assertEquals(body.input.steps[0].arguments.starting_image_strength, 0.65);
  assertEquals(body.input.steps[0].arguments.sourceImageIndex, -1);
});

Deno.test('an edit uploads each reference into its own numbered slot, in order', async () => {
  const f = fake(sogni());
  await renderSogni(f, 'edit_image', { modelId: 'flux-3-klein', positivePrompt: 'merge them', contextImages: [DATA_PNG, DATA_PNG] });
  const types = f.fetched.filter(url => url.includes('/uploadUrl')).map(url => new URL(url).searchParams.get('type'));
  assertEquals(types, ['contextImage1', 'contextImage2']);
  const body = JSON.parse(String(f.calls.find(call => call.url.endsWith('/workflows'))!.init?.body));
  assertEquals(body.media_references.length, 2);
  assertEquals(body.input.steps[0].toolName, 'edit_image');
});

Deno.test('an upscale sends the picture and the scale, and no prompt', async () => {
  const f = fake(sogni());
  await renderSogni(f, 'upscale_image', { image: DATA_PNG, scale: 4 });
  const body = JSON.parse(String(f.calls.find(call => call.url.endsWith('/workflows'))!.init?.body));
  assertEquals(body.input.steps[0], { id: 'render', toolName: 'upscale_image', arguments: { sourceImageIndex: -1, scale: 4 } });
});

// --- the stream -----------------------------------------------------------------------------------

Deno.test('a dropped stream is reopened with Last-Event-ID, and a repeated frame is not read twice', async () => {
  const f = fake(sogni({
    stream: attempt => attempt === 0
      ? sse([event('0', 'workflow_progress', '{"status":"running"}'), status('running')])
      : sse([event('0', 'workflow_progress', '{"status":"running"}'), event('1', 'step_completed'), status('completed')]),
    snapshot: () => snapshot(f.calls.filter(call => call.url.endsWith('/events/stream')).length > 1 ? 'completed' : 'running'),
  }));
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome.status, 'done');
  const streams = f.calls.filter(call => call.url.endsWith('/events/stream'));
  assertEquals(streams.length, 2);
  assertEquals(headerOf(streams[0].init, 'Last-Event-ID'), undefined);
  assertEquals(headerOf(streams[1].init, 'Last-Event-ID'), '0');
});

Deno.test('a stream that cannot be opened falls back to the snapshot, which can end the render', async () => {
  const f = fake(sogni({ stream: () => new Response('busy', { status: 503 }) }));
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome, { status: 'done', urls: [PICTURE_1, PICTURE_2] });
});

Deno.test('SseParser: frames split across chunks, CRLF, comments and multi-line data', () => {
  const parser = new SseParser();
  const bytes = (text: string) => new TextEncoder().encode(text);
  assertEquals(parser.push(bytes(': heartbeat\n\nid: 3\nevent: workflow_st')), []);
  assertEquals(parser.push(bytes('atus\r\ndata: {"a":\r\ndata: 1}\r\n\r\n')), [{ id: '3', event: 'workflow_status', data: '{"a":\n1}' }]);
});

// --- cancel and deadline --------------------------------------------------------------------------

Deno.test('a cancel while Sogni renders reaches Sogni, and the row keeps its cancel', async () => {
  let f!: Fake;
  f = fake(sogni({
    stream: () => sse([status('running'), status('running'), status('running'), status('running')], index => {
      f.clock.now += 1_000;
      if (index === 2) f.rows.set(ID, { status: 'cancelled' });
    }, status('running')),
  }));
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome.status, 'cancelled');
  assert(f.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}/cancel`));
  assertEquals(f.rows.get(ID)?.status, 'cancelled');
  assertFalse(f.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}`), 'no snapshot is read for a render nobody waits for');
});

Deno.test('a cancel during the uploads starts nothing at Sogni', async () => {
  let f!: Fake;
  const base = sogni();
  f = fake((url, init) => {
    if (init?.method === 'PUT') f.rows.set(ID, { status: 'cancelled' });
    return base(url, init);
  });
  const { outcome } = await renderSogni(f, 'generate_image', { ...GENERATE, startingImage: DATA_PNG, startingImageStrength: 0.5 });
  assertEquals(outcome.status, 'cancelled');
  assertFalse(f.fetched.includes(`${API}/v1/creative-agent/workflows`));
});

Deno.test('the deadline cancels the workflow upstream and fails the row provider-timeout', async () => {
  let f!: Fake;
  f = fake(sogni({
    stream: () => sse([], () => { f.clock.now += 600; }, ': heartbeat\n\n'),
  }), { env: { RELAY_DEADLINE_MS: '1000' } });
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome.status, 'failed');
  assertEquals(outcome.code, 'provider-timeout');
  assert(f.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}/cancel`));
});

// --- refusals -------------------------------------------------------------------------------------

Deno.test('each refusal at the start gets its code, keeps Sogni\'s words, and is never retried', async () => {
  const cases: [number, unknown, string | undefined][] = [
    [401, { status: 'error', errorCode: 107, message: 'Invalid token' }, 'api-key-invalid'],
    [402, { status: 'error', errorCode: 4012, message: 'Not enough Spark' }, 'provider-balance-low'],
    [409, { status: 'error', message: 'Too many active workflows' }, 'rate-limited'],
    [429, { status: 'error', errorCode: 126, message: 'Slow down' }, 'rate-limited'],
    [400, { status: 'error', errorCode: 102, message: 'Unsupported model' }, undefined],
    [403, { status: 'error', message: 'Disabling the Sensitive Content Filter requires a subscription, Premium Spark, or SOGNI' }, 'provider-filter-locked'],
    [500, { status: 'error', message: 'boom' }, 'provider-unavailable'],
  ];
  for (const [httpStatus, body, code] of cases) {
    const f = fake(sogni({ start: () => json(body, httpStatus) }));
    const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
    assertEquals(outcome.status, 'failed', `${httpStatus}`);
    assertEquals(outcome.code, code, `${httpStatus}`);
    assertEquals(outcome.httpStatus, httpStatus);
    assertEquals(outcome.message, (body as { message: string }).message);
    assertEquals(f.fetched.filter(url => url === `${API}/v1/creative-agent/workflows`).length, 1, 'one start, no retry');
    assertFalse(f.fetched.some(url => url.endsWith('/cancel')), 'nothing was started, so nothing is cancelled');
  }
});

Deno.test('a 403 that is not JSON is Cloudflare\'s edge, not a refused key', () => {
  assertEquals(startFailure(403, { text: 'error code: 1010' }).outcome.code, undefined);
  assertEquals(startFailure(403, { status: 'error', message: 'Worker keys cannot start paid work' }).outcome.code, 'api-key-invalid');
});

Deno.test('the filter refusal is read before the NSFW match, which its words would also satisfy', () => {
  const words = 'Disabling the Sensitive Content Filter requires a subscription, Premium Spark, or SOGNI';
  assert(isFilterLocked(words));
  assertEquals(failureCode(words), 'provider-filter-locked');
  assertEquals(failureCode('NSFW content detected by the content filter'), 'moderation');
  assertEquals(failureCode('anything', 'insufficient_credit'), 'provider-balance-low');
  assertEquals(failureCode('anything', 'safety_review_required'), 'moderation');
  assertEquals(failureCode('worker lost'), 'provider-unavailable');
});

Deno.test('a failed workflow is coded from its words; a paused one is cancelled upstream first', async () => {
  const failed = fake(sogni({
    snapshot: () => snapshot('failed', { error: { message: 'NSFW content was detected', errorCode: 4100 } }, []),
    stream: () => sse([status('failed')]),
  }));
  const one = await renderSogni(failed, 'generate_image', GENERATE);
  assertEquals(one.outcome.code, 'moderation');
  assertFalse(failed.fetched.some(url => url.endsWith('/cancel')), 'a workflow Sogni ended needs no cancel');

  const paused = fake(sogni({
    snapshot: () => snapshot('waiting_for_user', { waitingReason: 'insufficient_credit' }, []),
    stream: () => sse([status('waiting_for_user')]),
  }));
  const two = await renderSogni(paused, 'generate_image', GENERATE);
  assertEquals(two.outcome.code, 'provider-balance-low');
  assert(paused.fetched.includes(`${API}/v1/creative-agent/workflows/${WF}/cancel`), 'a paused workflow holds a slot until cancelled');
});

/** Sogni's own sentence for a Seedream 5.5 Uncensored edit it refused, from an error report (#2692). */
const REWORD = "Sorry, we couldn't create this one. Please reword your prompt and try again. Nothing was charged.";

Deno.test('being asked to reword the prompt is a content refusal; not being able to create is not (#2692)', async () => {
  const f = fake(sogni({
    snapshot: () => snapshot('failed', { error: { message: REWORD } }, []),
    stream: () => sse([status('failed')]),
  }));
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome.code, 'moderation');
  assertEquals(outcome.message, REWORD, 'Sogni\'s sentence stays, "Nothing was charged" included');

  assertEquals(failureCode('Try rephrasing your prompt.'), 'moderation');
  assertEquals(failureCode("Sorry, we couldn't create this one. Please try again later. Nothing was charged."), 'provider-unavailable');
  assertEquals(failureCode('The keyword service failed for this prompt.'), 'provider-unavailable');
  assertEquals(failureCode('We may reword this message. The prompt queue is down.'), 'provider-unavailable', 'two sentences, not one request');
});

Deno.test('a content_policy category is a content refusal whatever the words, wherever the failure carries it (#2692)', async () => {
  const refusal = { message: 'The render failed.', vendorFailureCategory: 'content_policy' };
  const steps = (error: unknown) => [{ id: 'render', status: 'failed', artifacts: [], error }];
  // The shapes are a guess from the SDK's types: no category was seen on this API yet.
  const carried: [string, Record<string, unknown>, string][] = [
    ['the workflow error', { error: refusal }, 'moderation'],
    ['a step error', { error: { message: 'The render failed.' }, steps: steps(refusal) }, 'moderation'],
    ['a failure event', { events: [{ type: 'step_failed', ...refusal }] }, 'moderation'],
    ['a failure event\'s data', { events: [{ type: 'workflow_failed', message: 'The render failed.', data: refusal }] }, 'moderation'],
    ['an event named by `event`, under the REST name', { events: [{ event: 'workflow_failed', data: { category: 'content_policy' } }] }, 'moderation'],
    ['behind another step\'s category', { error: { message: 'x', vendorFailureCategory: 'vendor_transient' }, steps: steps(refusal) }, 'moderation'],
    ['an event that is no failure', { events: [{ type: 'step_retried', ...refusal }] }, 'provider-unavailable'],
    ['another category', { error: { ...refusal, vendorFailureCategory: 'vendor_transient' } }, 'provider-unavailable'],
    ['no category', { error: { message: 'The render failed.' }, steps: [null, 'odd'], events: [null] }, 'provider-unavailable'],
  ];
  for (const [where, extra, code] of carried) {
    const f = fake(sogni({ snapshot: () => snapshot('failed', extra, []), stream: () => sse([status('failed')]) }));
    const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
    assertEquals(outcome.status, 'failed', where);
    assertEquals(outcome.code, code, where);
  }
});

Deno.test('the filter lock and the balance are read ahead of the category (#2692)', () => {
  assertEquals(failureCode('Disabling the Sensitive Content Filter requires a subscription', undefined, 'content_policy'), 'provider-filter-locked');
  assertEquals(failureCode('Not enough Spark', undefined, 'content_policy'), 'provider-balance-low');
  assertEquals(failureCode('anything', 'insufficient_credit', 'content_policy'), 'provider-balance-low');
});

Deno.test('a partial failure keeps the pictures that were made', async () => {
  const f = fake(sogni({ snapshot: () => snapshot('partial_failure', {}, [PICTURE_1]), stream: () => sse([status('partial_failure')]) }));
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome, { status: 'done', urls: [PICTURE_1] });
});

// --- hosts ----------------------------------------------------------------------------------------

Deno.test('the key goes to api.sogni.ai only, over a whole img2img render', async () => {
  const f = fake(sogni());
  await renderSogni(f, 'generate_image', { ...GENERATE, startingImage: DATA_PNG, startingImageStrength: 0.4 });
  assertEquals(keyedHosts(f), ['api.sogni.ai']);
  for (const call of f.calls) assertEquals(call.init?.redirect, 'manual', call.url);
});

Deno.test('an upload address outside Sogni\'s or R2\'s storage is never sent a byte', async () => {
  const f = fake(sogni({ uploadUrl: 'https://169.254.169.254/latest/meta-data' }));
  const { outcome } = await renderSogni(f, 'generate_image', { ...GENERATE, startingImage: DATA_PNG, startingImageStrength: 0.4 });
  assertEquals(outcome.code, 'provider-unavailable');
  assertFalse(f.calls.some(call => call.init?.method === 'PUT'));
  assertFalse(f.fetched.includes(`${API}/v1/creative-agent/workflows`));
});

Deno.test('a redirect from the upload is refused, never followed', async () => {
  const base = sogni();
  const f = fake((url, init) => init?.method === 'PUT'
    ? new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } })
    : base(url, init));
  const { outcome } = await renderSogni(f, 'generate_image', { ...GENERATE, startingImage: DATA_PNG, startingImageStrength: 0.4 });
  assertEquals(outcome.code, 'provider-unavailable');
  assertFalse(f.fetched.some(url => url.startsWith('https://elsewhere.test')));
});

Deno.test('a result link that is clearly not storage is dropped; a render left with none fails', async () => {
  const f = fake(sogni({ snapshot: () => snapshot('completed', {}, ['http://media.sogni.ai/a.jpg', 'https://10.0.0.1/a.jpg', 'https://localhost/a.jpg']) }));
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome.status, 'failed');
  assertEquals(outcome.code, 'provider-unavailable');
});

Deno.test('link checks: uploads pinned to Sogni and R2; results refused only when clearly not storage', () => {
  assert(isSogniStorageUploadUrl(`${R2}?sig`));
  assert(isSogniStorageUploadUrl('https://media.sogni.ai/x'));
  assertEquals(isSogniStorageUploadUrl('https://evil.test/x'), null);
  assertEquals(isSogniStorageUploadUrl('http://media.sogni.ai/x'), null);
  assertEquals(isSogniStorageUploadUrl('https://user:pw@media.sogni.ai/x'), null);
  assertEquals(isSogniStorageUploadUrl('https://media.sogni.ai:8443/x'), null);
  assert(isPassableResultLink(PICTURE_1));
  assert(isPassableResultLink('https://cdn.new-sogni-storage.example/a.jpg'), 'Sogni says its storage host can change');
  for (const bad of ['http://media.sogni.ai/a', 'https://127.0.0.1/a', 'https://[::1]/a', 'https://intranet/a', 'https://x.local/a', 'javascript:alert(1)']) {
    assertFalse(isPassableResultLink(bad), bad);
  }
});

// --- the body -------------------------------------------------------------------------------------

Deno.test('an over-cap or malformed body is refused before a row starts or Sogni is asked', async () => {
  const bad: [string, unknown][] = [
    ['generate_image', { ...GENERATE, numberOfMedia: 9 }],
    ['generate_image', { ...GENERATE, steps: 8 }],
    ['generate_image', { ...GENERATE, modelId: 'x/../../y' }],
    ['generate_image', { ...GENERATE, startingImage: DATA_PNG }],
    ['generate_image', { ...GENERATE, startingImage: 'https://evil.test/a.png', startingImageStrength: 0.5 }],
    ['edit_image', { modelId: 'qwen', positivePrompt: 'x', contextImages: Array(17).fill(DATA_PNG) }],
    ['edit_image', { modelId: 'qwen', positivePrompt: 'x', contextImages: [] }],
    ['upscale_image', { image: DATA_PNG, scale: 8 }],
    ['generate_image', { ...GENERATE, positivePrompt: '' }],
    ['video', GENERATE],
  ];
  for (const [route, body] of bad) {
    const f = fake(sogni());
    const response = await handleRequest(relayRequest('sogni', { relayId: ID, route, body }), HEADERS, f.deps);
    assertEquals(response.status, 400, JSON.stringify(body).slice(0, 80));
    assertEquals(f.rows.size, 0);
    assertEquals(f.fetched, []);
  }
});

Deno.test('parseSogniRequest fills the defaults the composer leaves out', () => {
  assertEquals(parseSogniRequest('generate_image', { modelId: 'm', positivePrompt: 'p' }), {
    tool: 'generate_image', model: 'm', prompt: 'p', numberOfMedia: 1, outputFormat: 'jpg',
  });
  assertEquals(parseSogniRequest('upscale_image', { image: DATA_PNG }), {
    tool: 'upscale_image', image: { contentType: 'image/png', base64: 'iVBORw0KGgo=' }, scale: 2,
  });
});

Deno.test('parseSogniRequest takes Seedream 5.5\'s widest listed size, and refuses a side past 4608', () => {
  assertEquals(parseSogniRequest('generate_image', { modelId: 'seedream-5-5', positivePrompt: 'p', width: 4368, height: 1872 }), {
    tool: 'generate_image', model: 'seedream-5-5', prompt: 'p', numberOfMedia: 1, outputFormat: 'jpg', width: 4368, height: 1872,
  });
  assertEquals(parseSogniRequest('generate_image', { modelId: 'm', positivePrompt: 'p', width: 4609 }), 'width must be 64–4608');
});

Deno.test('a Sogni render never reaches the fixed-URL providers\' routes', async () => {
  const f = fake(sogni());
  const response = await handleRequest(relayRequest('sogni', { relayId: ID, route: 'images/generations', body: GENERATE }), HEADERS, f.deps);
  assertEquals(response.status, 400);
  assertEquals(f.fetched, []);
});

// --- the side routes ------------------------------------------------------------------------------

function sideRequest(route: 'account' | 'catalog' | 'loras', body: unknown, key: string | null = 'own-key'): Request {
  return new Request(`https://edge.test/functions/v1/render-relay/sogni/${route}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) },
    body: JSON.stringify(body),
  });
}

Deno.test('the side routes are matched on two segments and get buckets of their own', () => {
  assertEquals(sogniSideRoute('/functions/v1/render-relay/sogni/account'), 'account');
  assertEquals(sogniSideRoute('/functions/v1/render-relay/sogni/catalog'), 'catalog');
  assertEquals(sogniSideRoute('/functions/v1/render-relay/sogni'), null);
  assertEquals(sogniSideRoute('/functions/v1/render-relay/nanogpt/account'), null);
  assertEquals(relayRateLimit('/functions/v1/render-relay/sogni/account').bucket, 'render-relay-sogni-account');
  assertEquals(relayRateLimit('/functions/v1/render-relay/sogni/catalog').bucket, 'render-relay-sogni-catalog');
  assertEquals(relayRateLimit('/functions/v1/render-relay/sogni').bucket, 'render-relay');
  assertEquals(relayRateLimit('/functions/v1/render-relay/nanogpt').bucket, 'render-relay');
});

Deno.test('sogni/account reads balance and plan in parallel, as numbers, and starts no row', async () => {
  const f = fake(url => {
    if (url === `${API}/v4/account/balance`) {
      return json({ status: 'success', data: { spark: { net: '280.5', premiumCredit: '0' }, sogni: { net: '12.25' }, USD: {} } });
    }
    if (url === `${API}/v1/subscriptions/status`) {
      return json({ status: 'success', data: { subscription: { active: true, tier: 'unlimited', fairUse: { limited: false, daily: { usedPct: 12 }, monthly: { usedPct: 3.5 } } } } });
    }
    return new Response('', { status: 599 });
  });
  const response = await handleRequest(sideRequest('account', {}), HEADERS, f.deps);
  assertEquals(response.status, 200);
  assertEquals(await response.json(), {
    balance: { sparkNet: 280.5, premiumCredit: 0, sogni: 12.25 },
    plan: { active: true, tier: 'unlimited', fairUse: { dailyPct: 12, monthlyPct: 3.5, limited: false } },
  });
  assertEquals(f.rows.size, 0);
  assertEquals(f.waited, []);
  assertEquals(keyedHosts(f), ['api.sogni.ai']);
});

Deno.test('sogni/account: a refused key is api-key-invalid, a missing plan read is a null plan, no key is a 401', async () => {
  const refused = fake(() => json({ status: 'error', errorCode: 107, message: 'Invalid token' }, 401));
  const one = await handleRequest(sideRequest('account', {}), HEADERS, refused.deps);
  assertEquals(one.status, 502);
  assertEquals((await one.json()).code, 'api-key-invalid');

  const noPlan = fake(url => url.endsWith('/balance')
    ? json({ status: 'success', data: { spark: { net: '1', premiumCredit: '0' }, sogni: { net: '0' } } })
    : new Response('down', { status: 503 }));
  const two = await handleRequest(sideRequest('account', {}), HEADERS, noPlan.deps);
  assertEquals((await two.json()).plan, null);

  const noKey = fake(() => json({}));
  const three = await handleRequest(sideRequest('account', {}, null), HEADERS, noKey.deps);
  assertEquals(three.status, 401);
  assertEquals(noKey.fetched, []);
});

Deno.test('sogni/account: a status read with no subscription is no plan, never an unknown one', async () => {
  for (const status of [{}, { subscription: null }]) {
    const f = fake(url => url.endsWith('/balance')
      ? json({ status: 'success', data: { spark: { net: '1', premiumCredit: '0' }, sogni: { net: '0' } } })
      : json({ status: 'success', data: status }));
    const response = await handleRequest(sideRequest('account', {}), HEADERS, f.deps);
    assertEquals((await response.json()).plan, { active: false });
  }
});

Deno.test('sogni/catalog answers the premium flags per model, keyless, and caches them', async () => {
  resetSogniCatalogCache();
  const f = fake(url => {
    if (url.endsWith('/gpt-image-2')) return json({ status: 'success', data: { model: { id: 'gpt-image-2', parameters: { premiumOnly: true, isExternalAPI: true, vendor: 'openai' } } } });
    if (url.endsWith('/krea2_turbo_fp8_scaled')) return json({ status: 'success', data: { model: { id: 'k', parameters: {} } } });
    return json({ status: 'error', message: 'Model not found' }, 404);
  });
  const response = await handleRequest(sideRequest('catalog', { ids: ['gpt-image-2', 'krea2_turbo_fp8_scaled', 'gone'] }), HEADERS, f.deps);
  assertEquals(await response.json(), {
    models: {
      'gpt-image-2': { premiumOnly: true, isExternalAPI: true, vendor: 'openai' },
      krea2_turbo_fp8_scaled: { premiumOnly: false, isExternalAPI: false },
      gone: null,
    },
  });
  assertEquals(keyedHosts(f), [], 'the catalog is public: no key is sent');
  const before = f.fetched.length;
  await handleRequest(sideRequest('catalog', { ids: ['gpt-image-2'] }), HEADERS, f.deps);
  assertEquals(f.fetched.length, before, 'served from the isolate cache');
  assertEquals(f.rows.size, 0);

  const bad = await handleRequest(sideRequest('catalog', { ids: ['../x'] }), HEADERS, f.deps);
  assertEquals(bad.status, 400);
});

// --- review follow-ups: paths the first tests left unproved ---------------------------------------

Deno.test('a replayed older frame does not move Last-Event-ID backwards', async () => {
  const f = fake(sogni({
    stream: attempt => attempt === 0
      ? sse([event('0', 'workflow_progress'), event('1', 'step_started'), event('0', 'workflow_progress')])
      : sse([status('completed')]),
    snapshot: () => snapshot(f.calls.filter(call => call.url.endsWith('/events/stream')).length > 1 ? 'completed' : 'running'),
  }));
  await renderSogni(f, 'generate_image', GENERATE);
  const streams = f.calls.filter(call => call.url.endsWith('/events/stream'));
  assertEquals(headerOf(streams[1].init, 'Last-Event-ID'), '1');
});

Deno.test('a cancel is seen inside the open stream within ~3 s, without asking the row on every frame', async () => {
  let f!: Fake;
  let reads = 0;
  f = fake(sogni({
    stream: () => sse([], index => {
      f.clock.now += 500;
      if (index === 6) f.rows.set(ID, { status: 'cancelled' });
    }, status('running')),
  }));
  const statusOf = f.deps.store.statusOf.bind(f.deps.store);
  f.deps.store.statusOf = id => { reads++; return statusOf(id); };
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome.status, 'cancelled');
  assertEquals(f.calls.filter(call => call.url.endsWith('/events/stream')).length, 1, 'caught in the stream, not on a reconnect');
  assert(reads <= 6, `${reads} status reads for ~6 s of frames at 2 a second`);
  assert(f.clock.now - 1_000_000 <= 6_000 + 3_000 + 500, 'within one check interval of the cancel');
});

Deno.test('the guides together are capped, not only each one', async () => {
  const big = `data:image/png;base64,${'A'.repeat(11_000_000)}`;
  const f = fake(sogni());
  const response = await handleRequest(relayRequest('sogni', {
    relayId: ID, route: 'edit_image', body: { modelId: 'qwen', positivePrompt: 'x', contextImages: [big, big, big] },
  }), HEADERS, f.deps);
  assertEquals(response.status, 400);
  assertStringIncludes((await response.json()).error, 'together');
  assertEquals(f.rows.size, 0);
});

Deno.test('a guide that is not valid base64 is a 400 before a row starts', async () => {
  for (const bad of ['data:image/png;base64,abc', 'data:image/png;base64,ab$d', 'data:image/png;base64,a=bc']) {
    const f = fake(sogni());
    const response = await handleRequest(relayRequest('sogni', {
      relayId: ID, route: 'upscale_image', body: { image: bad },
    }), HEADERS, f.deps);
    assertEquals(response.status, 400, bad);
    assertEquals(f.rows.size, 0);
  }
});

Deno.test('a snapshot lagging behind the stream is read again, and the render still ends done', async () => {
  let reads = 0;
  const f = fake(sogni({ snapshot: () => snapshot(++reads < 3 ? 'running' : 'completed') }));
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome, { status: 'done', urls: [PICTURE_1, PICTURE_2] });
  assertFalse(f.fetched.some(url => url.endsWith('/cancel')));
});

Deno.test('a snapshot still running after the stream ended sends the driver back to following, not to a failure', async () => {
  let reads = 0;
  const f = fake(sogni({ snapshot: () => snapshot(++reads <= 5 ? 'running' : 'completed') }));
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome.status, 'done');
  assert(f.calls.filter(call => call.url.endsWith('/events/stream')).length >= 2, 'followed again');
});

Deno.test('one blip on the final snapshot does not fail a render Sogni finished and billed', async () => {
  let reads = 0;
  const f = fake(sogni({ snapshot: () => ++reads === 1 ? new Response('bad gateway', { status: 502 }) : snapshot('completed') }));
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome.status, 'done');
});

Deno.test('a stream that answers 404 just after the start is opened again before the workflow is believed gone', async () => {
  const f = fake(sogni({
    stream: attempt => attempt === 0 ? json({ status: 'error', message: 'Not found' }, 404) : sse([status('completed')]),
    snapshot: () => f.calls.filter(call => call.url.endsWith('/events/stream')).length > 1 ? snapshot('completed') : json({}, 404),
  }));
  const { outcome } = await renderSogni(f, 'generate_image', GENERATE);
  assertEquals(outcome.status, 'done');
});

Deno.test('the filter refusal is recognised in its likely wordings, and wins over a 403 or 402', () => {
  for (const words of [
    'Disabling the Sensitive Content Filter requires a subscription, Premium Spark, or SOGNI',
    'safe_content_filter=false requires an eligible account',
    'The Safe Content Filter cannot be disabled on this account',
    'Turning off the sensitive content filter is not allowed without a subscription',
  ]) {
    assert(isFilterLocked(words), words);
    assertEquals(startFailure(403, { status: 'error', message: words }).outcome.code, 'provider-filter-locked', words);
    assertEquals(startFailure(402, { status: 'error', message: words }).outcome.code, 'provider-filter-locked', words);
  }
  assertFalse(isFilterLocked('NSFW content was blocked by the content filter'));
  assertFalse(isFilterLocked('Safe content filter: on'));
});

Deno.test('sogni/account: a 403 that is not JSON is the edge, not a refused key', async () => {
  const f = fake(() => new Response('error code: 1010', { status: 403 }));
  const response = await handleRequest(sideRequest('account', {}), HEADERS, f.deps);
  assertEquals(response.status, 502);
  assertEquals((await response.json()).code, 'provider-unavailable');
});

// --- LoRAs (#1534) ---------------------------------------------------------------------------------

Deno.test('lorasOf takes both lists or neither, up to eight unique ids, each strength within ±100', () => {
  assertEquals(lorasOf({}), {});
  assertEquals(lorasOf({ loras: ['detail-a', 'warm_b.v2'], loraStrengths: [-2, 3.5] }), {
    loras: [{ id: 'detail-a', strength: -2 }, { id: 'warm_b.v2', strength: 3.5 }],
  });
  const refused: Record<string, unknown>[] = [
    { loras: ['a'] },
    { loraStrengths: [1] },
    { loras: 'a', loraStrengths: [1] },
    { loras: [], loraStrengths: [] },
    { loras: Array.from({ length: SOGNI_LORA_MAX + 1 }, (_, i) => `l${i}`), loraStrengths: Array(SOGNI_LORA_MAX + 1).fill(1) },
    { loras: ['a', 'b'], loraStrengths: [1] },
    { loras: ['a', 'a'], loraStrengths: [1, 1] },
    { loras: ['Bad Id'], loraStrengths: [1] },
    { loras: ['../x'], loraStrengths: [1] },
    { loras: ['a'], loraStrengths: [101] },
    { loras: ['a'], loraStrengths: [Number.NaN] },
    { loras: ['a'], loraStrengths: ['1'] },
  ];
  for (const body of refused) assertEquals(typeof lorasOf(body), 'string', JSON.stringify(body));
});

Deno.test('a still and an edit carry their LoRAs to Sogni under the tool\'s names, every strength sent', async () => {
  const f = fake(sogni());
  await renderSogni(f, 'generate_image', { ...GENERATE, loras: ['detail-a', 'warm-b'], loraStrengths: [-2, 1] });
  const start = f.calls.find(call => call.url === `${API}/v1/creative-agent/workflows`)!;
  const args = JSON.parse(String(start.init?.body)).input.steps[0].arguments;
  assertEquals(args.loras, ['detail-a', 'warm-b']);
  assertEquals(args.loraStrengths, [-2, 1]);

  assertEquals(parseSogniRequest('edit_image', { modelId: 'm', positivePrompt: 'p', contextImages: [DATA_PNG], loras: ['a'], loraStrengths: [0.5] }),
    { tool: 'edit_image', model: 'm', prompt: 'p', numberOfMedia: 1, outputFormat: 'jpg',
      contextImages: [{ contentType: 'image/png', base64: 'iVBORw0KGgo=' }], loras: [{ id: 'a', strength: 0.5 }] });
  assertEquals(typeof parseSogniRequest('upscale_image', { image: DATA_PNG, loras: ['a'], loraStrengths: [1] }), 'string');
});

Deno.test('a render without LoRAs sends no LoRA argument at all', async () => {
  const f = fake(sogni());
  await renderSogni(f, 'generate_image', GENERATE);
  const start = f.calls.find(call => call.url === `${API}/v1/creative-agent/workflows`)!;
  const args = JSON.parse(String(start.init?.body)).input.steps[0].arguments;
  assertFalse('loras' in args);
  assertFalse('loraStrengths' in args);
});

Deno.test('a malformed LoRA pick is a 400 before a row starts', async () => {
  const f = fake(sogni());
  const response = await handleRequest(relayRequest('sogni', { relayId: ID, route: 'generate_image', body: { ...GENERATE, loras: ['a', 'b'], loraStrengths: [1] } }), HEADERS, f.deps);
  assertEquals(response.status, 400);
  assertEquals(f.rows.size, 0);
  assertEquals(f.fetched, []);
});

/** Sogni's list, trimmed to the shapes that matter (2026-12-09). */
const LORA_LIST = {
  status: 'success',
  data: {
    constraints: { maxPerRequest: 8, minStrength: -100, maxStrength: 100 },
    loras: [
      { loraId: 'detail-a', name: 'Detail', ui: { min: -5, max: 5, default: 1, step: 0.1, nsfw: false, sexual: false,
        rangeLabels: { min: 'Less Detailed', max: 'More Detailed' }, examples: [{ url: 'https://cdn.example/x.jpg' }] },
        description: 'x'.repeat(900), compatibleModels: [{ modelId: 'model_one' }, { modelId: 'model_two' }] },
      { loraId: 'mature-b', name: 'Mature', ui: { min: 0, max: 2, default: 1, step: 0.1, nsfw: true, sexual: true },
        compatibleModels: [{ modelId: 'model_one' }] },
      { loraId: 'other-c', name: 'Other', ui: { min: 0, max: 1, default: 0.6, step: 0.05 }, compatibleModels: [{ modelId: 'model_three' }] },
      { loraId: 'Bad Id', name: 'Bad', ui: { min: 0, max: 1, default: 1 }, compatibleModels: [{ modelId: 'model_one' }] },
      { loraId: 'no-range', name: 'No range', ui: {}, compatibleModels: [{ modelId: 'model_one' }] },
    ],
  },
};

Deno.test('sogni/loras answers the public LoRAs for the models asked about, slimmed, keyless, and cached', async () => {
  resetSogniLoraCache();
  const f = fake(url => url === `${API}/v1/loras/comfy` ? json(LORA_LIST) : new Response('', { status: 599 }));
  const response = await handleRequest(sideRequest('loras', { ids: ['model_one', 'model_four'] }, null), HEADERS, f.deps);
  assertEquals(response.status, 200);
  assertEquals(await response.json(), {
    maxPerRequest: 8,
    loras: [
      { id: 'detail-a', name: 'Detail', min: -5, max: 5, default: 1, step: 0.1, mature: false,
        hint: 'Less Detailed ↔ More Detailed', models: ['model_one'] },
      { id: 'mature-b', name: 'Mature', min: 0, max: 2, default: 1, step: 0.1, mature: true, models: ['model_one'] },
    ],
  });
  assertEquals(keyedHosts(f), [], 'the list is public: no key is sent');
  const before = f.fetched.length;
  const again = await handleRequest(sideRequest('loras', { ids: ['model_three'] }, null), HEADERS, f.deps);
  assertEquals((await again.json()).loras.map((lora: { id: string }) => lora.id), ['other-c']);
  assertEquals(f.fetched.length, before, 'served from the isolate cache');
  assertEquals(f.rows.size, 0);
});

Deno.test('sogni/loras: Sogni unreachable or answering no list is a 502 and is not cached; bad ids are a 400', async () => {
  resetSogniLoraCache();
  const down = fake(() => new Response('down', { status: 503 }));
  const one = await handleRequest(sideRequest('loras', { ids: ['model_one'] }, null), HEADERS, down.deps);
  assertEquals(one.status, 502);
  assertEquals((await one.json()).code, 'provider-unavailable');

  const odd = fake(() => json({ status: 'success', data: { loras: 'nope' } }));
  assertEquals((await handleRequest(sideRequest('loras', { ids: ['model_one'] }, null), HEADERS, odd.deps)).status, 502);

  const up = fake(() => json(LORA_LIST));
  assertEquals((await handleRequest(sideRequest('loras', { ids: ['model_one'] }, null), HEADERS, up.deps)).status, 200);
  assertEquals(up.fetched.length, 1, 'the failures were never cached');

  for (const ids of [[], ['../x'], 'model_one', Array(201).fill('m')]) {
    const bad = await handleRequest(sideRequest('loras', { ids }, null), HEADERS, up.deps);
    assertEquals(bad.status, 400, JSON.stringify(ids).slice(0, 40));
  }
});

Deno.test('sogni/loras has its own route and bucket', () => {
  assertEquals(sogniSideRoute('/functions/v1/render-relay/sogni/loras'), 'loras');
  assertEquals(relayRateLimit('/functions/v1/render-relay/sogni/loras'), { bucket: 'render-relay-sogni-loras', max: 10 });
});
