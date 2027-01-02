import { assert, assertEquals, assertFalse, assertStringIncludes } from 'jsr:@std/assert@1';

import { fake, HEADERS, ID, json, PNG, b64, type Script, USER } from '../render-relay/relay-fake.ts';
import { RELAY_HANDED_OVER } from '../render-relay/relay-core.ts';
import {
  EXTEND_UNAVAILABLE, extendRateLimit, failureOf, handleExtend, parseExtendRequest, projectIdOfNote, runExtend,
  type ExtendDeps, type ExtendJob,
} from './extend.ts';
import { type ExtendCreate, type ExtendProjects, type PictureSlot, type ProjectLook, sdkProjects } from './projects.ts';

const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const LEAD = `data:video/mp4;base64,${b64(MP4)}`;
const PICTURE = `data:image/png;base64,${b64(PNG)}`;
const UPLOAD = 'https://generation-input-production.abc.r2.cloudflarestorage.com/put?sig=1';
const PICTURE_LINK = 'https://media-input.sogni.ai/picture-1.png?verify=1';
const CLIP = 'https://media.sogni.ai/clip.mp4?verify=1';
const PROJECT = 'F04C39FA-9681-44F1-B707-7CCFB12F6EB4';

const BODY = {
  modelId: 'seedance-2-5', positivePrompt: '@Video1 carries on: the boat drifts on.', duration: 5, width: 864, height: 496,
  referenceVideo: LEAD,
};

/** What the fake SDK was asked, and how it answers. */
interface SdkScript {
  connect?: () => Promise<void>;
  create?: () => Promise<string>;
  /** How the project ends; a never-settling promise by default (a hand-over). */
  done?: Promise<readonly string[]>;
  look?: () => Promise<ProjectLook>;
  cancel?: () => Promise<void>;
}

interface SdkLog {
  connects: string[];
  creates: ExtendCreate[];
  cancels: string[];
  disposes: number;
  readers: number;
  slots: PictureSlot[];
}

function fakeSdk(script: SdkScript = {}): { projects: ExtendProjects; log: SdkLog } {
  const log: SdkLog = { connects: [], creates: [], cancels: [], disposes: 0, readers: 0, slots: [] };
  const projects: ExtendProjects = {
    async connect(_key, appId) {
      log.connects.push(appId);
      await script.connect?.();
      return {
        pictureUploadUrl: slot => { log.slots.push(slot); return Promise.resolve(UPLOAD); },
        pictureLink: slot => Promise.resolve(PICTURE_LINK.replace('1', String(slot.index))),
        async create(params) {
          log.creates.push(params);
          const id = script.create ? await script.create() : PROJECT;
          const done = script.done ?? new Promise<readonly string[]>(() => undefined);
          return { id, done };
        },
        cancel: id => { log.cancels.push(id); return script.cancel?.() ?? Promise.resolve(); },
        dispose: () => { log.disposes++; },
      };
    },
    reader() {
      log.readers++;
      return Promise.resolve({
        look: () => script.look?.() ?? Promise.resolve({ status: 'processing', urls: [] }),
        dispose: () => { log.disposes++; },
      });
    },
  };
  return { projects, log };
}

const okStorage: Script = url => url === UPLOAD ? new Response(null, { status: 200 }) : json({}, 404);

function setup(script: SdkScript = {}, env: Record<string, string> = {}, storage: Script = okStorage) {
  const f = fake(storage, { env });
  const sdk = fakeSdk(script);
  const deps: ExtendDeps = { ...f.deps, projects: sdk.projects };
  return { ...f, deps, log: sdk.log };
}

function started(f: ReturnType<typeof setup>) {
  f.rows.set(ID, { status: 'running', user: USER, provider: 'sogni', createdAt: f.clock.now });
}

function job(body: Record<string, unknown> = BODY): ExtendJob {
  const request = parseExtendRequest(body);
  if (typeof request === 'string') throw new Error(request);
  return { relayId: ID, apiKey: 'own-key', request };
}

function extendRequest(payload: unknown, path = ''): Request {
  return new Request(`https://edge.test/functions/v1/sogni-extend${path}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer jwt', 'X-API-Key': 'own-key', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

// --- the pinned SDK --------------------------------------------------------------------------------

// Every other test fakes the SDK, and a pin that cannot load only sends each Continue to the fallback, which looks like
// it worked. Reaches no server: a socket-free client asks nothing until it is used.
Deno.test('the pinned SDK loads and makes a socket-free client', async () => {
  const reader = await sdkProjects.reader('key');
  reader.dispose();
});

// --- the boundary of the fallback -----------------------------------------------------------------

Deno.test('the SDK failing to load or connect writes extend-unavailable, and nothing is created', async () => {
  const f = setup({ connect: () => Promise.reject(new Error('Cannot find module')) });
  started(f);
  const outcome = await runExtend(job(), f.deps);
  assertEquals(outcome.status, 'failed');
  assertEquals(f.rows.get(ID)?.outcome?.code, EXTEND_UNAVAILABLE);
  assertEquals(f.log.creates.length, 0);
});

Deno.test('an SDK that cannot start leaves one line in the log, without its message: that could hold the key', async () => {
  const f = setup({ connect: () => Promise.reject(Object.assign(new TypeError('refused for own-key'), { status: 401 })) });
  started(f);
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
  try {
    await runExtend(job(), f.deps);
  } finally {
    console.warn = warn;
  }
  assertEquals(lines, ['[sogni-extend] The SDK could not load or connect: TypeError 401']);
});

Deno.test('create refused with a status is a plain failure, never extend-unavailable', async () => {
  const f = setup({ create: () => Promise.reject(Object.assign(new Error('Not enough Spark'), { status: 402 })) });
  started(f);
  await runExtend(job(), f.deps);
  const outcome = f.rows.get(ID)?.outcome;
  assertEquals(outcome?.code, 'provider-balance-low');
  assertEquals(outcome?.httpStatus, 402);
  assertEquals(f.log.disposes, 1);
});

Deno.test('create refused by the SDK\'s own check is a plain failure too, with its words', async () => {
  const f = setup({ create: () => Promise.reject(new Error('Video duration must greater or equal 4, got 1')) });
  started(f);
  await runExtend(job(), f.deps);
  const outcome = f.rows.get(ID)?.outcome;
  assert(outcome?.code !== EXTEND_UNAVAILABLE);
  assertStringIncludes(outcome?.message ?? '', 'Video duration');
});

// --- the render -----------------------------------------------------------------------------------

Deno.test('an Extend maps the body onto the SDK project, notes the id, and writes the clip', async () => {
  const f = setup({ done: Promise.resolve([CLIP]) });
  started(f);
  const outcome = await runExtend(job(), f.deps);
  assertEquals(outcome, { status: 'done', urls: [CLIP] });
  assertEquals(f.rows.get(ID)?.note, `sogni-project:${PROJECT}`);
  assertEquals(f.log.connects, [ID]);
  const [params] = f.log.creates;
  assertEquals(params.modelId, 'seedance-2-5');
  assertEquals(params.prompt, BODY.positivePrompt);
  assertEquals(params.duration, 5);
  assertEquals([params.width, params.height], [864, 496]);
  assertEquals(params.pictureUrls, []);
  assertEquals(params.lead.type, 'video/mp4');
  assertEquals(new Uint8Array(await params.lead.arrayBuffer()), MP4);
  assertEquals(f.log.cancels, []);
  assertEquals(f.log.disposes, 1);
});

Deno.test('References go up to Sogni\'s storage, without the key, then go as links in order', async () => {
  const f = setup({ done: Promise.resolve([CLIP]) });
  started(f);
  await runExtend(job({ ...BODY, referenceImages: [PICTURE, PICTURE] }), f.deps);
  assertEquals(f.log.slots.map(slot => [slot.index, slot.jobId, slot.contentType]), [[1, ID, 'image/png'], [2, ID, 'image/png']]);
  assertEquals(f.log.creates[0].pictureUrls, [PICTURE_LINK, PICTURE_LINK.replace('1', '2')]);
  assertEquals(f.calls.length, 2);
  for (const call of f.calls) {
    assertEquals(call.url, UPLOAD);
    assertEquals(call.init?.method, 'PUT');
    assertEquals(call.init?.redirect, 'manual');
    assertFalse(JSON.stringify(call.init?.headers ?? {}).includes('own-key'));
  }
});

Deno.test('an upload address outside Sogni\'s storage is refused, and nothing is created', async () => {
  const f = setup({}, {}, okStorage);
  const sdk = fakeSdk({});
  const connect = sdk.projects.connect;
  sdk.projects.connect = async (key, appId) => ({ ...(await connect(key, appId)), pictureUploadUrl: () => Promise.resolve('https://evil.example/put') });
  const deps = { ...f.deps, projects: sdk.projects };
  started(f);
  await runExtend(job({ ...BODY, referenceImages: [PICTURE] }), deps);
  assertEquals(f.rows.get(ID)?.status, 'failed');
  assertEquals(f.calls.length, 0);
  assertEquals(sdk.log.creates.length, 0);
});

Deno.test('a project still rendering at the deadline is handed over: no cancel, the code set, the row running', async () => {
  const f = setup({}, { RELAY_DEADLINE_MS: '9000' });
  started(f);
  const outcome = await runExtend(job(), f.deps);
  assertEquals(outcome.status, RELAY_HANDED_OVER);
  assertEquals(f.rows.get(ID)?.status, 'running');
  assertEquals(f.rows.get(ID)?.code, RELAY_HANDED_OVER);
  assertEquals(f.log.cancels, []);
  assertEquals(f.log.disposes, 1);
});

Deno.test('a hand-over that cannot be written cancels the project and writes the timeout, never leaving the row running', async () => {
  const f = setup({}, { RELAY_DEADLINE_MS: '9000' });
  started(f);
  f.deps.store.handOver = () => Promise.reject(new Error('db down'));
  await runExtend(job(), f.deps);
  assertEquals(f.log.cancels, [PROJECT]);
  assertEquals(f.rows.get(ID)?.status, 'failed');
  assertEquals(f.rows.get(ID)?.outcome?.code, 'provider-timeout');
});

Deno.test('a hand-over that finds the row cancelled cancels the project and writes nothing', async () => {
  const f = setup({}, { RELAY_DEADLINE_MS: '9000' });
  started(f);
  f.deps.store.handOver = () => { f.rows.set(ID, { ...f.rows.get(ID)!, status: 'cancelled' }); return Promise.resolve(false); };
  const outcome = await runExtend(job(), f.deps);
  assertEquals(outcome.status, 'cancelled');
  assertEquals(f.log.cancels, [PROJECT]);
  assertEquals(f.rows.get(ID)?.status, 'cancelled');
});

Deno.test('the author cancelling while it renders cancels the project at Sogni, and writes nothing', async () => {
  const f = setup({}, { RELAY_DEADLINE_MS: '60000' });
  started(f);
  const statusOf = f.deps.store.statusOf;
  let reads = 0;
  f.deps.store.statusOf = id => {
    if (++reads === 3) f.rows.set(ID, { ...f.rows.get(ID)!, status: 'cancelled' });
    return statusOf(id);
  };
  const outcome = await runExtend(job(), f.deps);
  assertEquals(outcome.status, 'cancelled');
  assertEquals(f.log.cancels, [PROJECT]);
  assertEquals(f.log.disposes, 1);
});

Deno.test('a cancel during the uploads starts nothing', async () => {
  const f = setup();
  f.rows.set(ID, { status: 'cancelled', user: USER, provider: 'sogni' });
  const outcome = await runExtend(job(), f.deps);
  assertEquals(outcome.status, 'cancelled');
  assertEquals(f.log.creates.length, 0);
});

Deno.test('a project Sogni fails is coded by its category, and not cancelled', async () => {
  const done = Promise.reject({ message: 'The output was flagged', category: 'content_policy' });
  done.catch(() => undefined);
  const f = setup({ done });
  started(f);
  await runExtend(job(), f.deps);
  assertEquals(f.rows.get(ID)?.outcome?.code, 'moderation');
  assertEquals(f.log.cancels, []);
});

Deno.test('a finished project without a passable link fails, saying so', async () => {
  const f = setup({ done: Promise.resolve(['http://10.0.0.1/clip.mp4']) });
  started(f);
  await runExtend(job(), f.deps);
  assertEquals(f.rows.get(ID)?.outcome?.code, 'provider-unavailable');
});

Deno.test('SDK failures are coded as the relay codes a refused call', () => {
  assertEquals(failureOf({ status: 401, message: 'no' }).outcome.code, 'api-key-invalid');
  assertEquals(failureOf({ status: 403, message: 'no' }).outcome.code, 'api-key-invalid');
  assertEquals(failureOf({ status: 402, message: 'no' }).outcome.code, 'provider-balance-low');
  assertEquals(failureOf({ status: 409, message: 'no' }).outcome.code, 'rate-limited');
  assertEquals(failureOf({ status: 429, message: 'no' }).outcome.code, 'rate-limited');
  assertEquals(failureOf({ status: 503, message: 'no' }).outcome.code, 'provider-unavailable');
  assertEquals(failureOf({ message: 'Disabling the Sensitive Content Filter requires a subscription' }).outcome.code, 'provider-filter-locked');
  assertEquals(failureOf({ message: 'insufficient balance' }).outcome.code, 'provider-balance-low');
  // Sogni's own sentence for a refused render (#2692), and its category, which the filter lock stays ahead of.
  const reword = "Sorry, we couldn't create this one. Please reword your prompt and try again. Nothing was charged.";
  assertEquals(failureOf({ message: reword }).outcome.code, 'moderation');
  assertEquals(failureOf({ message: reword }).outcome.message, reword);
  assertEquals(failureOf({ message: 'failed', category: 'content_policy' }).outcome.code, 'moderation');
  assertEquals(failureOf({ message: 'failed', category: 'vendor_transient' }).outcome.code, 'provider-unavailable');
  assertEquals(failureOf({ message: 'Disabling the Sensitive Content Filter requires a subscription', category: 'content_policy' }).outcome.code,
    'provider-filter-locked');
});

// --- the request ----------------------------------------------------------------------------------

Deno.test('only a Seedance 2.5 or 2.6 Continue body is taken, before a row starts', async () => {
  for (const body of [
    { ...BODY, modelId: 'seedance-2-0-mini' },
    { ...BODY, modelId: 'seedance-2-0' },
    { ...BODY, modelId: 'seedance-2-6-mini' },
    { ...BODY, modelId: 'seedance2-6' },
    { ...BODY, referenceVideo: undefined },
    { ...BODY, loras: ['x'], loraStrengths: [1] },
    { ...BODY, generateAudio: true },
    { ...BODY, unknown: 1 },
  ]) {
    const f = setup();
    const response = await handleExtend(extendRequest({ relayId: ID, body }), HEADERS, f.deps);
    assertEquals(response.status, 400, JSON.stringify(Object.keys(body)));
    assertEquals(f.rows.size, 0);
  }
});

Deno.test('every Seedance 2.5 and 2.6 build reaches the SDK under its own id', async () => {
  for (const modelId of [
    'seedance-2-5', 'seedance-2-5-uncensored', 'seedance-2-5-flash', 'seedance-2-5-flash-uncensored',
    'seedance-2-6', 'seedance-2-6-uncensored', 'seedance-2-6-flash', 'seedance-2-6-flash-uncensored',
  ]) {
    const f = setup({ done: Promise.resolve([CLIP]) });
    const response = await handleExtend(extendRequest({ relayId: ID, body: { ...BODY, modelId } }), HEADERS, f.deps);
    assertEquals(response.status, 200, modelId);
    assertEquals(f.log.creates.map(create => create.modelId), [modelId]);
  }
});

Deno.test('the render answers its outcome within the hold, 202 past it, and 409 for an id already started', async () => {
  const done = setup({ done: Promise.resolve([CLIP]) });
  const answered = await handleExtend(extendRequest({ relayId: ID, body: BODY }), HEADERS, done.deps);
  assertEquals(answered.status, 200);
  assertEquals((await answered.json()).urls, [CLIP]);
  assertEquals(done.rows.get(ID)?.provider, 'sogni');

  const held = setup({}, { RELAY_HOLD_MS: '5' });
  const running = await handleExtend(extendRequest({ relayId: ID, body: BODY }), HEADERS, held.deps);
  assertEquals(running.status, 202);
  assertEquals((await running.json()).relay, 'running');

  const again = await handleExtend(extendRequest({ relayId: ID, body: BODY }), HEADERS, held.deps);
  assertEquals(again.status, 409);
});

Deno.test('a render with no key is refused before anything starts', async () => {
  const f = setup();
  const request = new Request('https://edge.test/functions/v1/sogni-extend', {
    method: 'POST', headers: { Authorization: 'Bearer jwt' }, body: JSON.stringify({ relayId: ID, body: BODY }),
  });
  const response = await handleExtend(request, HEADERS, f.deps);
  assertEquals(response.status, 401);
  assertEquals((await response.json()).code, 'api-key-invalid');
  assertEquals(f.rows.size, 0);
});

// --- /collect -------------------------------------------------------------------------------------

function handedOver(f: ReturnType<typeof setup>, note = `sogni-project:${PROJECT}`) {
  f.rows.set(ID, { status: 'running', user: USER, provider: 'sogni', code: RELAY_HANDED_OVER, note, createdAt: f.clock.now });
}

Deno.test('collect settles a handed-over project Sogni finished, with its link', async () => {
  const f = setup({ look: () => Promise.resolve({ status: 'completed', urls: [CLIP] }) });
  handedOver(f);
  const response = await handleExtend(extendRequest({ relayId: ID }, '/collect'), HEADERS, f.deps);
  assertEquals(await response.json(), { status: 'done', urls: [CLIP] });
  assertEquals(f.rows.get(ID)?.status, 'done');
  assertEquals(f.log.readers, 1);
  assertEquals(f.log.connects, []);
});

Deno.test('collect answers 202 while Sogni still renders, and for a young row without asking', async () => {
  const f = setup();
  handedOver(f);
  assertEquals((await handleExtend(extendRequest({ relayId: ID }, '/collect'), HEADERS, f.deps)).status, 202);
  const young = setup();
  young.rows.set(ID, { status: 'running', user: USER, provider: 'sogni', note: `sogni-project:${PROJECT}`, createdAt: young.clock.now });
  assertEquals((await handleExtend(extendRequest({ relayId: ID }, '/collect'), HEADERS, young.deps)).status, 202);
  assertEquals(young.log.readers, 0);
});

Deno.test('collect codes a failed project, and settles a project Sogni no longer knows', async () => {
  const failed = setup({ look: () => Promise.resolve({ status: 'failed', urls: [], failure: { message: 'flagged', category: 'content_policy' } }) });
  handedOver(failed);
  assertEquals((await (await handleExtend(extendRequest({ relayId: ID }, '/collect'), HEADERS, failed.deps)).json()).code, 'moderation');

  const gone = setup({ look: () => Promise.reject(Object.assign(new Error('Not found'), { status: 404 })) });
  handedOver(gone);
  await handleExtend(extendRequest({ relayId: ID }, '/collect'), HEADERS, gone.deps);
  assertEquals(gone.rows.get(ID)?.outcome?.code, 'provider-unavailable');
});

Deno.test('collect leaves the row running when Sogni refuses the key', async () => {
  const f = setup({ look: () => Promise.reject(Object.assign(new Error('Unauthorized'), { status: 401 })) });
  handedOver(f);
  const response = await handleExtend(extendRequest({ relayId: ID }, '/collect'), HEADERS, f.deps);
  assertEquals(response.status, 502);
  assertEquals((await response.json()).code, 'api-key-invalid');
  assertEquals(f.rows.get(ID)?.status, 'running');
});

Deno.test('collect with cancel cancels the project under the row\'s id and marks the row', async () => {
  const f = setup();
  handedOver(f);
  const response = await handleExtend(extendRequest({ relayId: ID, cancel: true }, '/collect'), HEADERS, f.deps);
  assertEquals(await response.json(), { status: 'cancelled' });
  assertEquals(f.log.connects, [ID]);
  assertEquals(f.log.cancels, [PROJECT]);
  assertEquals(f.log.disposes, 1);
  assertEquals(f.rows.get(ID)?.status, 'cancelled');
});

Deno.test('collect answers expired for no row, and a settled row as it is, its note never as words', async () => {
  const none = setup();
  assertEquals(await (await handleExtend(extendRequest({ relayId: ID }, '/collect'), HEADERS, none.deps)).json(), { relay: 'expired' });

  const cancelled = setup();
  cancelled.rows.set(ID, { status: 'cancelled', user: USER, provider: 'sogni', note: `sogni-project:${PROJECT}` });
  const body = await (await handleExtend(extendRequest({ relayId: ID }, '/collect'), HEADERS, cancelled.deps)).json();
  assertEquals(body, { status: 'cancelled' });
});

Deno.test('the project note reads back only its own prefix, and the side bucket is collect\'s', () => {
  assertEquals(projectIdOfNote(`sogni-project:${PROJECT}`), PROJECT);
  assertEquals(projectIdOfNote('sogni-workflow:abc'), null);
  assertEquals(projectIdOfNote('sogni-project:../x'), null);
  assertEquals(extendRateLimit('/functions/v1/sogni-extend/collect').bucket, 'sogni-extend-collect');
  assertEquals(extendRateLimit('/functions/v1/sogni-extend').bucket, 'sogni-extend');
});
