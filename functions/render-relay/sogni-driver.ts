/**
 * The Sogni driver of the render relay (ADR 0026).
 *
 * Sogni cannot be called from a browser: `api.sogni.ai` sends no CORS header for our origin, and its
 * keys belong on a server. Its REST surface is a durable **workflow**: a start answers at once with a
 * workflow id, progress arrives as Server-Sent Events, and the finished snapshot names the pictures as
 * signed links on `media.sogni.ai` that a browser may read (`ACAO: *`) for 48 hours. So, unlike the
 * fixed-URL providers in `relay.ts`, nothing is ever **parked**: the row carries `urls` only.
 *
 * Measured with `scripts/probes/sogni-probe.mjs` on 2026-11-30 (ADR 0026 keeps the numbers):
 * - a guide picture is uploaded by a presigned PUT (`/v1/image/uploadUrl`, R2 storage) and handed to the
 *   workflow as its signed download link in `media_references`; `sourceImageIndex: -1` names the first;
 * - the stream sends a `workflow_status` frame about once a second plus heartbeat comments, and resumes
 *   with `Last-Event-ID` without repeating a frame;
 * - a cancel answers `{transitioned: true}` and the workflow ends `cancelled` with no artifact;
 * - the workflow body takes no `network` (400): a REST render is always on Sogni's fast network.
 *
 * - **The key goes to `https://api.sogni.ai` only.** Every keyed URL is built here from a fixed base and a
 *   checked workflow id. Links Sogni hands back are used without it.
 * - **The one link this function itself sends bytes to** — the presigned upload — must be on Sogni's or
 *   Cloudflare R2's storage, and is fetched without following a redirect.
 * - **A result link is only passed on**, to the author's own browser, so it is refused only when it is
 *   clearly not a storage link (not https, a port, credentials, an IP or a local name). Sogni's docs say
 *   its storage host "can change without notice", and an allowlist there would fail renders it billed.
 * - **Every job sends `safe_content_filter: false`** (Q22). Sogni refuses that without a plan, Premium
 *   Spark or SOGNI, and the refusal is coded `provider-filter-locked` (Q25), never retried.
 * - **Never logs** a key, a prompt, a body or a link.
 */

import { jsonResponse } from '../_shared/cors.ts';
import {
  capMessage, DEFAULT_PLATFORM_LIMIT_MS, errorResponse, fail, RELAY_HANDED_OVER, RelayFailure, timed, timeoutFailure,
  type OwnRow, type RelayDeps, type RelayOutcome,
} from './relay-core.ts';

const SOGNI_API = 'https://api.sogni.ai';
/** Sogni's edge refuses a client that sends no User-Agent it recognises (Cloudflare 1010). */
const USER_AGENT = 'CreativeWriter/1.0 (render-relay)';
const APP_SOURCE = 'creativewriter';

/** The Sogni tool a render runs, sent as the envelope's `route`. The last three make Clips (#1533, ADR 0029). */
export const SOGNI_ROUTES = [
  'generate_image', 'edit_image', 'upscale_image', 'generate_video', 'animate_photo', 'upscale_video',
] as const;
export type SogniRoute = typeof SOGNI_ROUTES[number];
/** The tools whose result is a Clip: one video, and a render long enough to be handed over at the deadline. */
export const VIDEO_TOOLS: ReadonlySet<SogniRoute> = new Set(['generate_video', 'animate_photo', 'upscale_video']);

/**
 * The largest clip a Clip Upscale sends, as base64 characters: ~9 MB of clip. Mirrored by `SOGNI_MAX_VIDEO_CHARS` in
 * `src/app/shared/services/picture-operations/clip-upscalers.ts` (`check:shared-constants`). Kept well under what a
 * phone can hold transiently: the Blob, the `data:` string, the JSON body and `fetch` each hold a copy.
 */
export const MAX_VIDEO_CHARS = 12_000_000;
/**
 * A Clip's References (`referenceImages`), at most — fresh or beside a Continue's lead. Mirrored by
 * `SOGNI_MAX_CLIP_REFERENCES` in `src/app/shared/services/video-providers/sogni-video-catalog.ts` (`check:shared-constants`).
 */
const MAX_CLIP_REFERENCES = 9;
const CLIP_RESOLUTIONS = [480, 720, 1080] as const;
const CLIP_ASPECTS = ['16:9', '9:16', '1:1', '4:3', '3:4'] as const;
const CLIP_UPSCALE_TARGETS = [1080, 1440] as const;
const CLIP_TYPES = ['video/mp4', 'video/webm'] as const;
/**
 * What a model does with a reference video's own sound (#1771): some models require it whenever one goes, each policy
 * with its own summary task in the prompt, which Sogni checks before the workflow starts. The client's catalog says
 * which models send it; no model is named in this synced file.
 */
const SOURCE_AUDIO_POLICIES = ['reuse_exact', 'reference_only', 'replace'] as const;
/**
 * The model's own operation on a Continue's lead (#1773): `extend` carries it on from its last frame and returns only the
 * new part, where a model has one. Sogni's schema has `reference` and `edit` too; the app sends neither, so neither is
 * taken. The client's catalog says which models send it; no model is named in this synced file.
 */
const REFERENCE_TASK_TYPES = ['extend'] as const;
type ClipType = typeof CLIP_TYPES[number];

/** The composer's own cap; Sogni allows 16. */
const MAX_MEDIA = 8;
/** `edit_image` takes up to 16 references (GPT Image 2); Sogni's upload slots stop at contextImage16. */
const MAX_CONTEXT_IMAGES = 16;
/** One guide picture as base64: ~9 MB of bytes. */
const MAX_IMAGE_CHARS = 12_000_000;
/** All guide pictures of one request together, so a worker holds at most this much base64. */
const MAX_TOTAL_IMAGE_CHARS = 32_000_000;
const MAX_PROMPT_CHARS = 10_000;
/**
 * The longest side a render may ask for: Seedream 5.5's 4K 21:9 is 4368 × 1872 (its catalog, read 2026-12-04). The
 * client's size tables (`sogni-model-catalog.ts`) are held under it by a spec in `sogni-image.provider.spec.ts`.
 */
const MAX_SIDE = 4608;
const MAX_PICTURES = 16;

/** How often the row is asked whether the author cancelled, while Sogni renders. */
const STATUS_CHECK_MS = 3_000;
/** A stream that sends nothing, not even a heartbeat, for this long is reopened. */
const STREAM_STALL_MS = 20_000;
/** Reconnect waits, growing to the second. */
const RECONNECT_FIRST_MS = 1_000;
const RECONNECT_MAX_MS = 8_000;
/** Reads of the final snapshot before a lag or a blip is given up on. */
const FINAL_READS = 4;
/** How many 404s on the stream are read as "not visible yet" before the workflow is believed gone. */
const NOT_FOUND_GRACE = 2;
/** A best-effort cancel gets this long, deadline or not: it is what stops the Spark being spent. */
const CANCEL_TIMEOUT_MS = 5_000;
/** The account and catalog routes answer within this, or say Sogni is unavailable. */
const SIDE_ROUTE_TIMEOUT_MS = 10_000;

const MODEL_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Sogni's LoRA limits (#1534): at most 8 per request, `loras` and `loraStrengths` of equal length, each strength
 * −100 to 100 — Sogni's own `constraints` on `/v1/loras/comfy`, and the hosted tools refuse a ninth LoRA or a length
 * mismatch on `generate_image`, `edit_image`, `generate_video` and `animate_photo` alike (free previews,
 * `scripts/probes/sogni-probe.mjs lora-preview`, 2026-12-09). An id is lowercase words joined by `-`, `.` or `_`.
 * Mirrored in `src/app/shared/services/image-providers/sogni-loras.ts`; `npm run check:shared-constants` holds the
 * two equal.
 */
export const SOGNI_LORA_MAX = 8;
export const SOGNI_LORA_STRENGTH_LIMIT = 100;
export const SOGNI_LORA_ID_PATTERN = '^[a-z0-9][a-z0-9._-]{0,63}$';
const LORA_ID = new RegExp(SOGNI_LORA_ID_PATTERN);

/** One LoRA a render applies, at what strength. Sent explicitly: Sogni reads an omitted strength as 1. */
interface LoraPick {
  readonly id: string;
  readonly strength: number;
}
const WORKFLOW_ID = /^[A-Za-z0-9_-]{1,200}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const GUIDE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
type GuideType = typeof GUIDE_TYPES[number];

/** One guide picture, as the client sent it. */
interface Guide {
  readonly contentType: GuideType;
  readonly base64: string;
}

interface Rendering {
  readonly loras?: readonly LoraPick[];
  readonly model: string;
  readonly prompt: string;
  readonly numberOfMedia: number;
  readonly width?: number;
  readonly height?: number;
  readonly outputFormat: 'jpg' | 'png' | 'webp';
}

/** One clip a Clip Upscale or a Continue sends, as the client sent it. */
interface Clip {
  readonly contentType: ClipType;
  readonly base64: string;
}

/** What every Clip render shares. No seed: `generate_video` has none. */
interface ClipRendering {
  readonly loras?: readonly LoraPick[];
  /** An exact size in place of `targetResolution` and `aspectRatio` (where a model's own size falls short). */
  readonly width?: number;
  readonly height?: number;
  readonly model: string;
  readonly prompt: string;
  readonly negativePrompt?: string;
  /** Seconds. */
  readonly duration?: number;
  readonly aspectRatio?: typeof CLIP_ASPECTS[number];
  /** The short side, in pixels. */
  readonly targetResolution?: typeof CLIP_RESOLUTIONS[number];
  readonly generateAudio?: boolean;
}

/** A checked Sogni render, one shape per tool. */
export type SogniRequest =
  | (Rendering & {
    readonly tool: 'generate_image';
    readonly negativePrompt?: string;
    readonly seed?: number;
    readonly guidance?: number;
    /** Img2img: the guide, and how much of it to KEEP (Sogni's `starting_image_strength`, 0–1). */
    readonly startingImage?: Guide;
    readonly startingImageStrength?: number;
  })
  | (Rendering & { readonly tool: 'edit_image'; readonly contextImages: readonly Guide[] })
  | { readonly tool: 'upscale_image'; readonly image: Guide; readonly scale: 2 | 3 | 4 }
  /**
   * Text → Clip; Seedance's `@Image` References ride along as `referenceImages`. A **Continue** (#1771) sends its lead
   * as `referenceVideo` named in the prompt, and where a model needs it what becomes of its sound.
   */
  | (ClipRendering & {
    readonly tool: 'generate_video';
    readonly referenceImages?: readonly Guide[];
    readonly referenceVideo?: Clip;
    readonly sourceAudioPolicy?: typeof SOURCE_AUDIO_POLICIES[number];
    readonly referenceTaskType?: typeof REFERENCE_TASK_TYPES[number];
  })
  /** Picture → Clip: a start frame, and optionally an end frame. */
  | (ClipRendering & { readonly tool: 'animate_photo'; readonly startImage: Guide; readonly endImage?: Guide })
  /** Clip Upscale: a finished clip, enlarged to a short side of 1080 or 1440. */
  | { readonly tool: 'upscale_video'; readonly video: Clip; readonly targetResolution: typeof CLIP_UPSCALE_TARGETS[number] };

const LORA_FIELDS = ['loras', 'loraStrengths'];
const CLIP_FIELDS = ['modelId', 'positivePrompt', 'negativePrompt', 'duration', 'aspectRatio', 'targetResolution', 'generateAudio',
  'width', 'height', ...LORA_FIELDS];

const FIELDS: Readonly<Record<SogniRoute, readonly string[]>> = {
  generate_image: ['modelId', 'positivePrompt', 'negativePrompt', 'numberOfMedia', 'width', 'height', 'seed', 'guidance',
    'outputFormat', 'startingImage', 'startingImageStrength', ...LORA_FIELDS],
  edit_image: ['modelId', 'positivePrompt', 'numberOfMedia', 'width', 'height', 'outputFormat', 'contextImages', ...LORA_FIELDS],
  upscale_image: ['image', 'scale'],
  generate_video: [...CLIP_FIELDS, 'referenceImages', 'referenceVideo', 'sourceAudioPolicy', 'referenceTaskType'],
  animate_photo: [...CLIP_FIELDS, 'startImage', 'endImage'],
  upscale_video: ['video', 'targetResolution'],
};

/**
 * Check a client body for `route` and type it, or answer why not — before a row starts, so a refused
 * body costs nothing. Unknown fields are refused rather than dropped: the client and this function ship
 * from one repo, and a silently dropped field is a render that ignored what the author asked for.
 */
export function parseSogniRequest(route: string, raw: object): SogniRequest | string {
  if (!(SOGNI_ROUTES as readonly string[]).includes(route)) return 'Unknown Sogni route';
  const tool = route as SogniRoute;
  const body = raw as Record<string, unknown>;
  const unknown = Object.keys(body).filter(key => !FIELDS[tool].includes(key));
  if (unknown.length) return `Unknown field ${unknown[0]}`;

  const chars = { total: 0 };
  if (tool === 'upscale_video') {
    const video = videoOf(body['video']);
    if (typeof video === 'string') return `video: ${video}`;
    const target = body['targetResolution'] ?? 1080;
    if (!(CLIP_UPSCALE_TARGETS as readonly unknown[]).includes(target)) return 'targetResolution must be 1080 or 1440';
    return { tool, video, targetResolution: target as typeof CLIP_UPSCALE_TARGETS[number] };
  }
  if (tool === 'generate_video' || tool === 'animate_photo') return parseClipRequest(tool, body, chars);
  if (tool === 'upscale_image') {
    const image = guideOf(body['image'], chars);
    if (typeof image === 'string') return `image: ${image}`;
    const scale = body['scale'] ?? 2;
    if (scale !== 2 && scale !== 3 && scale !== 4) return 'scale must be 2, 3 or 4';
    return { tool, image, scale };
  }

  const model = body['modelId'];
  if (typeof model !== 'string' || !MODEL_ID.test(model)) return 'modelId is required';
  const prompt = body['positivePrompt'];
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS) return 'positivePrompt is required';
  const numberOfMedia = body['numberOfMedia'] ?? 1;
  if (!isInt(numberOfMedia, 1, MAX_MEDIA)) return `numberOfMedia must be 1–${MAX_MEDIA}`;
  for (const side of ['width', 'height'] as const) {
    if (body[side] !== undefined && !isInt(body[side], 64, MAX_SIDE)) return `${side} must be 64–${MAX_SIDE}`;
  }
  const outputFormat = body['outputFormat'] ?? 'jpg';
  if (outputFormat !== 'jpg' && outputFormat !== 'png' && outputFormat !== 'webp') return 'outputFormat must be jpg, png or webp';
  const loras = lorasOf(body);
  if (typeof loras === 'string') return loras;
  const rendering: Rendering = {
    ...loras,
    model, prompt, numberOfMedia: numberOfMedia as number, outputFormat,
    ...(body['width'] !== undefined ? { width: body['width'] as number } : {}),
    ...(body['height'] !== undefined ? { height: body['height'] as number } : {}),
  };

  if (tool === 'edit_image') {
    const list = body['contextImages'];
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_CONTEXT_IMAGES) {
      return `contextImages must hold 1–${MAX_CONTEXT_IMAGES} pictures`;
    }
    const contextImages: Guide[] = [];
    for (const [index, item] of list.entries()) {
      const guide = guideOf(item, chars);
      if (typeof guide === 'string') return `contextImages[${index}]: ${guide}`;
      contextImages.push(guide);
    }
    return { tool, ...rendering, contextImages };
  }

  const negativePrompt = body['negativePrompt'];
  if (negativePrompt !== undefined && (typeof negativePrompt !== 'string' || negativePrompt.length > MAX_PROMPT_CHARS)) {
    return 'negativePrompt must be text';
  }
  const seed = body['seed'];
  if (seed !== undefined && !isInt(seed, -1, 4_294_967_295)) return 'seed must be a whole number';
  const guidance = body['guidance'];
  if (guidance !== undefined && !(typeof guidance === 'number' && Number.isFinite(guidance) && guidance >= 0 && guidance <= 30)) {
    return 'guidance must be 0–30';
  }
  let startingImage: Guide | undefined;
  if (body['startingImage'] !== undefined) {
    const guide = guideOf(body['startingImage'], chars);
    if (typeof guide === 'string') return `startingImage: ${guide}`;
    startingImage = guide;
  }
  const strength = body['startingImageStrength'];
  if (strength !== undefined && !(typeof strength === 'number' && strength >= 0 && strength <= 1)) {
    return 'startingImageStrength must be 0–1';
  }
  if ((startingImage === undefined) !== (strength === undefined)) {
    return 'startingImage and startingImageStrength go together';
  }
  return {
    tool, ...rendering,
    ...(negativePrompt ? { negativePrompt } : {}),
    ...(seed !== undefined ? { seed: seed as number } : {}),
    ...(guidance !== undefined ? { guidance } : {}),
    ...(startingImage ? { startingImage, startingImageStrength: strength as number } : {}),
  };
}

/**
 * A Clip render's body. `modelId` is checked by its shape only: the curated aliases live in the client's catalog,
 * and Sogni refuses one it does not know (400, "must be one of"). No model name is written in this synced file.
 */
function parseClipRequest(
  tool: 'generate_video' | 'animate_photo', body: Record<string, unknown>, chars: { total: number },
): SogniRequest | string {
  const model = body['modelId'];
  if (typeof model !== 'string' || !MODEL_ID.test(model)) return 'modelId is required';
  const prompt = body['positivePrompt'];
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS) return 'positivePrompt is required';
  const negativePrompt = body['negativePrompt'];
  if (negativePrompt !== undefined && (typeof negativePrompt !== 'string' || negativePrompt.length > MAX_PROMPT_CHARS)) {
    return 'negativePrompt must be text';
  }
  const duration = body['duration'];
  if (duration !== undefined && !isInt(duration, 2, 30)) return 'duration must be 2–30 seconds';
  const aspectRatio = body['aspectRatio'];
  if (aspectRatio !== undefined && !(CLIP_ASPECTS as readonly unknown[]).includes(aspectRatio)) {
    return `aspectRatio must be one of ${CLIP_ASPECTS.join(', ')}`;
  }
  const resolution = body['targetResolution'];
  if (resolution !== undefined && !(CLIP_RESOLUTIONS as readonly unknown[]).includes(resolution)) {
    return `targetResolution must be one of ${CLIP_RESOLUTIONS.join(', ')}`;
  }
  const audio = body['generateAudio'];
  if (audio !== undefined && typeof audio !== 'boolean') return 'generateAudio must be true or false';
  const loras = lorasOf(body);
  if (typeof loras === 'string') return loras;
  const width = body['width'];
  const height = body['height'];
  if ((width === undefined) !== (height === undefined)) return 'width and height go together';
  if (width !== undefined) {
    if (!isInt(width, 64, MAX_SIDE) || !isInt(height, 64, MAX_SIDE)) return `width and height must be 64–${MAX_SIDE}`;
    if (aspectRatio !== undefined || resolution !== undefined) return 'width and height replace aspectRatio and targetResolution';
  }
  const rendering: ClipRendering = {
    ...loras,
    ...(width !== undefined ? { width: width as number, height: height as number } : {}),
    model, prompt,
    ...(typeof negativePrompt === 'string' && negativePrompt.trim() ? { negativePrompt } : {}),
    ...(duration !== undefined ? { duration: duration as number } : {}),
    ...(aspectRatio !== undefined ? { aspectRatio: aspectRatio as typeof CLIP_ASPECTS[number] } : {}),
    ...(resolution !== undefined ? { targetResolution: resolution as typeof CLIP_RESOLUTIONS[number] } : {}),
    ...(audio !== undefined ? { generateAudio: audio } : {}),
  };

  if (tool === 'generate_video') {
    const lead = leadVideoOf(body);
    if (typeof lead === 'string') return lead;
    const list = body['referenceImages'];
    if (list === undefined) return { tool, ...rendering, ...lead };
    // Sogni's extend takes reference videos only: refused here, before a row starts.
    if (lead.referenceTaskType === 'extend') return 'referenceImages cannot go beside an extend';
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_CLIP_REFERENCES) {
      return `referenceImages must hold 1–${MAX_CLIP_REFERENCES} pictures`;
    }
    const referenceImages: Guide[] = [];
    for (const [index, item] of list.entries()) {
      const guide = guideOf(item, chars);
      if (typeof guide === 'string') return `referenceImages[${index}]: ${guide}`;
      referenceImages.push(guide);
    }
    return { tool, ...rendering, referenceImages, ...lead };
  }
  if (body['startImage'] === undefined) return body['endImage'] !== undefined ? 'endImage needs a startImage' : 'startImage is required';
  const startImage = guideOf(body['startImage'], chars);
  if (typeof startImage === 'string') return `startImage: ${startImage}`;
  if (body['endImage'] === undefined) return { tool, ...rendering, startImage };
  const endImage = guideOf(body['endImage'], chars);
  if (typeof endImage === 'string') return `endImage: ${endImage}`;
  return { tool, ...rendering, startImage, endImage };
}

/**
 * A render's LoRAs (#1534), both lists or neither, or why not: 1–{@link SOGNI_LORA_MAX} unique ids of the LoRA id shape,
 * and as many finite strengths within ±{@link SOGNI_LORA_STRENGTH_LIMIT}. Checked by shape only: which LoRA a model takes
 * is Sogni's to say, and it renders without an id it does not know (measured 2026-12-09) rather than refusing it.
 */
export function lorasOf(body: Record<string, unknown>): { loras?: readonly LoraPick[] } | string {
  const ids = body['loras'];
  const strengths = body['loraStrengths'];
  if (ids === undefined && strengths === undefined) return {};
  if (!Array.isArray(ids) || !Array.isArray(strengths)) return 'loras and loraStrengths go together, as lists';
  if (ids.length < 1 || ids.length > SOGNI_LORA_MAX) return `loras must hold 1–${SOGNI_LORA_MAX} ids`;
  if (strengths.length !== ids.length) return 'loras and loraStrengths must be the same length';
  const seen = new Set<string>();
  const loras: LoraPick[] = [];
  for (const [index, id] of ids.entries()) {
    if (typeof id !== 'string' || !LORA_ID.test(id)) return `loras[${index}] is not a LoRA id`;
    if (seen.has(id)) return `loras[${index}] is named twice`;
    seen.add(id);
    const strength = strengths[index];
    if (typeof strength !== 'number' || !Number.isFinite(strength) || Math.abs(strength) > SOGNI_LORA_STRENGTH_LIMIT) {
      return `loraStrengths[${index}] must be −${SOGNI_LORA_STRENGTH_LIMIT}–${SOGNI_LORA_STRENGTH_LIMIT}`;
    }
    loras.push({ id, strength });
  }
  return { loras };
}

/** The LoRAs as the hosted tools name them: the ids in order, and every strength sent (an omitted one is 1). */
function loraArguments(loras: readonly LoraPick[] | undefined): Record<string, unknown> {
  return loras?.length ? { loras: loras.map(lora => lora.id), loraStrengths: loras.map(lora => lora.strength) } : {};
}

/**
 * A Continue's lead, its sound policy (#1771) and its task (#1773), all optional, or why not. The policy and the task are
 * meaningless without a lead.
 */
function leadVideoOf(body: Record<string, unknown>): {
  referenceVideo?: Clip; sourceAudioPolicy?: typeof SOURCE_AUDIO_POLICIES[number]; referenceTaskType?: typeof REFERENCE_TASK_TYPES[number];
} | string {
  const policy = body['sourceAudioPolicy'];
  const task = body['referenceTaskType'];
  if (body['referenceVideo'] === undefined) {
    if (policy !== undefined) return 'sourceAudioPolicy needs a referenceVideo';
    return task === undefined ? {} : 'referenceTaskType needs a referenceVideo';
  }
  const referenceVideo = videoOf(body['referenceVideo']);
  if (typeof referenceVideo === 'string') return `referenceVideo: ${referenceVideo}`;
  if (policy !== undefined && !(SOURCE_AUDIO_POLICIES as readonly unknown[]).includes(policy)) {
    return `sourceAudioPolicy must be one of ${SOURCE_AUDIO_POLICIES.join(', ')}`;
  }
  if (task !== undefined && !(REFERENCE_TASK_TYPES as readonly unknown[]).includes(task)) {
    return `referenceTaskType must be ${REFERENCE_TASK_TYPES.join(' or ')}`;
  }
  return {
    referenceVideo,
    ...(policy !== undefined ? { sourceAudioPolicy: policy as typeof SOURCE_AUDIO_POLICIES[number] } : {}),
    ...(task !== undefined ? { referenceTaskType: task as typeof REFERENCE_TASK_TYPES[number] } : {}),
  };
}

/** A `data:video/<mp4|webm>;base64,…` clip within {@link MAX_VIDEO_CHARS}, or why not — before a row starts. */
function videoOf(value: unknown): Clip | string {
  if (typeof value !== 'string' || !value.startsWith('data:')) return 'must be a data: URL';
  const comma = value.indexOf(',');
  const header = comma > 0 ? value.slice(5, comma) : '';
  const [type, encoding] = header.split(';');
  if (!(CLIP_TYPES as readonly string[]).includes(type) || encoding !== 'base64') return 'must be a base64 MP4 or WebM';
  const base64 = value.slice(comma + 1);
  if (!base64 || base64.length > MAX_VIDEO_CHARS) return 'is empty or too large';
  if (base64.length % 4 !== 0 || !BASE64.test(base64)) return 'is not valid base64';
  return { contentType: type as ClipType, base64 };
}

function isInt(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** A `data:image/<png|jpeg|webp>;base64,…` picture, within the size caps, or why not. */
function guideOf(value: unknown, chars: { total: number }): Guide | string {
  if (typeof value !== 'string' || !value.startsWith('data:')) return 'must be a data: URL';
  const comma = value.indexOf(',');
  const header = comma > 0 ? value.slice(5, comma) : '';
  const [type, encoding] = header.split(';');
  if (!(GUIDE_TYPES as readonly string[]).includes(type) || encoding !== 'base64') return 'must be a base64 PNG, JPEG or WebP';
  const base64 = value.slice(comma + 1);
  if (!base64 || base64.length > MAX_IMAGE_CHARS) return 'is empty or too large';
  // Checked here so a bad picture is a 400 before a row starts, not a failure after earlier guides uploaded.
  if (base64.length % 4 !== 0 || !BASE64.test(base64)) return 'is not valid base64';
  chars.total += base64.length;
  if (chars.total > MAX_TOTAL_IMAGE_CHARS) return 'the pictures together are too large';
  return { contentType: type as GuideType, base64 };
}

// --- the render -----------------------------------------------------------------------------------

export interface SogniJob {
  relayId: string;
  apiKey: string;
  /** Replaced by {@link withoutGuides} once the guides are uploaded, so their bytes are not held. */
  request: SogniRequest;
}

const UPLOADED: Guide = { contentType: 'image/png', base64: '' };
const UPLOADED_CLIP: Clip = { contentType: 'video/mp4', base64: '' };

/** The request with every guide's base64 dropped: what is left is all `argumentsOf` reads. */
function withoutGuides(request: SogniRequest): SogniRequest {
  switch (request.tool) {
    case 'generate_image': return request.startingImage ? { ...request, startingImage: UPLOADED } : request;
    case 'edit_image': return { ...request, contextImages: request.contextImages.map(() => UPLOADED) };
    case 'upscale_image': return { ...request, image: UPLOADED };
    case 'generate_video':
      return {
        ...request,
        ...(request.referenceImages ? { referenceImages: request.referenceImages.map(() => UPLOADED) } : {}),
        ...(request.referenceVideo ? { referenceVideo: UPLOADED_CLIP } : {}),
      };
    case 'animate_photo': return { ...request, startImage: UPLOADED, ...(request.endImage ? { endImage: UPLOADED } : {}) };
    case 'upscale_video': return { ...request, video: UPLOADED_CLIP };
  }
}

/** What a render's worker answers: a row outcome, or "handed over" — the row stays running for `sogni/collect`. */
export type WorkerOutcome = RelayOutcome | { status: typeof RELAY_HANDED_OVER };

/** The author cancelled while Sogni rendered: stop following, cancel upstream, write nothing. */
class CancelledHere extends Error {}

/** A workflow status Sogni will not move on from by itself. */
const FINAL = new Set(['completed', 'partial_failure', 'failed', 'cancelled', 'waiting_for_user']);

/** The note a running row carries while Sogni renders it: Sogni's own workflow id (ADR 0026). */
const NOTE_PREFIX = 'sogni-workflow:';

/** The workflow id a row's note names, or null for none or one that is not an id. */
export function workflowIdOfNote(message: string | null | undefined): string | null {
  if (!message?.startsWith(NOTE_PREFIX)) return null;
  const id = message.slice(NOTE_PREFIX.length);
  return WORKFLOW_ID.test(id) ? id : null;
}

/**
 * Upload the guides, start the workflow, follow it to its end and answer the outcome — `urls` only.
 * Throws a {@link RelayFailure} for a failure, which `render` writes. Once a workflow exists, any way
 * out that is not Sogni's own end cancels it upstream first (best-effort), so the Spark stops.
 *
 * **The one exception is a Clip at the deadline** (ADR 0029). A video workflow whose id is on the row is not
 * cancelled: the row is marked handed over and stays running, and `sogni/collect` settles it when the app looks
 * again. A still, or a Clip whose id could not be noted, cancels as before. If the author cancelled in the same
 * moment (`handOver` finds the row no longer running), the workflow is cancelled after all, so none keeps spending
 * unfollowed.
 */
export async function runSogni(job: SogniJob, deadline: number, deps: RelayDeps): Promise<WorkerOutcome> {
  const references = await uploadGuides(job, deadline, deps);
  // The guides are Sogni's now: drop their base64 (up to ~32 MB) for the rest of a render that may run minutes.
  job.request = withoutGuides(job.request);
  // Asked once more before anything is billed: a render cancelled during the uploads starts nothing.
  if ((await deps.store.statusOf(job.relayId)) !== 'running') return { status: 'cancelled' };
  const workflowId = await startWorkflow(job, references, deadline, deps);
  // Sogni's own id, kept while it runs, so `sogni/collect` can find the job. A Clip's hand-over depends on it, so a
  // failed write is tried once more; a still only loses the reconcile it never had.
  const noted = await noteWorkflow(job.relayId, workflowId, deps);

  let upstreamEnded = false;
  try {
    let workflow: Record<string, unknown> | null = null;
    while (!workflow) {
      await follow(job, workflowId, deadline, deps);
      workflow = await finalSnapshot(job, workflowId, deadline, deps);
    }
    const status = String(workflow['status'] ?? '');
    // A snapshot still lagging behind the stream is not an end: the workflow may still be spending.
    upstreamEnded = FINAL.has(status) && status !== 'waiting_for_user';
    return outcomeOf(workflow, status, kindOf(job.request.tool));
  } catch (caught) {
    if (!upstreamEnded && noted && VIDEO_TOOLS.has(job.request.tool) && isTimeout(caught)) {
      const handedOver = await deps.store.handOver(job.relayId).catch(() => false);
      if (handedOver) return { status: RELAY_HANDED_OVER };
      // Not running any more: the author's cancel landed as the deadline did. Today's path, then.
      await cancelUpstream(job.apiKey, workflowId, deps);
      return { status: 'cancelled' };
    }
    if (!upstreamEnded) await cancelUpstream(job.apiKey, workflowId, deps);
    if (caught instanceof CancelledHere) return { status: 'cancelled' };
    throw caught;
  }
}

function isTimeout(caught: unknown): boolean {
  return caught instanceof RelayFailure && caught.outcome.code === 'provider-timeout';
}

/** Write the workflow id onto the running row, a second time if the first write failed. Answers whether it landed. */
async function noteWorkflow(relayId: string, workflowId: string, deps: RelayDeps): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await deps.store.note(relayId, `${NOTE_PREFIX}${workflowId}`);
      return true;
    } catch {
      // Asked once more.
    }
  }
  return false;
}

/** What a tool's result is: pictures or one Clip. */
function kindOf(tool: SogniRoute): 'image' | 'video' {
  return VIDEO_TOOLS.has(tool) ? 'video' : 'image';
}

/** The headers of every keyed call — to {@link SOGNI_API} only. */
function keyed(apiKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, 'User-Agent': USER_AGENT, ...extra };
}

/** One keyed call to Sogni's fixed host, against the deadline, never following a redirect. */
function sogniFetch(path: string, init: RequestInit, apiKey: string, deadline: number, deps: RelayDeps): Promise<Response> {
  return timed(deps, deadline, signal => deps.fetch(`${SOGNI_API}${path}`, {
    ...init, headers: keyed(apiKey, (init.headers ?? {}) as Record<string, string>), redirect: 'manual', signal,
  }));
}

/** Sogni's JSON envelope `{status, errorCode?, message?, data?}`, or an empty one for a non-JSON answer. */
async function envelopeOf(response: Response, deps: RelayDeps, deadline: number): Promise<SogniEnvelope> {
  const text = await timed(deps, deadline, () => response.text()).catch(() => '');
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed as SogniEnvelope : { text };
  } catch {
    return { text };
  }
}

interface SogniEnvelope {
  status?: string;
  errorCode?: number | string;
  message?: string;
  data?: Record<string, unknown>;
  text?: string;
}

/** One input a render uploads: its slot, the endpoint family it goes through, and its bytes. */
interface Upload {
  readonly type: string;
  /** Pictures go through `/v1/image/…`; a clip through `/v1/media/…` (measured 2026-12-02). */
  readonly media: 'image' | 'video';
  readonly part: Guide | Clip;
}

/** The upload slot each input fills, in the order `media_references` lists them (`-1` is the first of a kind). */
function guidesOf(request: SogniRequest): Upload[] {
  const image = (type: string, part: Guide): Upload => ({ type, media: 'image', part });
  switch (request.tool) {
    case 'generate_image':
      return request.startingImage ? [image('startingImage', request.startingImage)] : [];
    case 'edit_image':
      return request.contextImages.map((guide, index) => image(`contextImage${index + 1}`, guide));
    case 'upscale_image':
      return [image('referenceImage', request.image)];
    case 'generate_video':
      // A Continue's lead after the pictures: each kind is numbered on its own (`-1` is the first video).
      return [
        ...(request.referenceImages ?? []).map((guide, index) => image(`contextImage${index + 1}`, guide)),
        ...(request.referenceVideo ? [{ type: 'referenceVideo', media: 'video' as const, part: request.referenceVideo }] : []),
      ];
    case 'animate_photo':
      return [image('referenceImage', request.startImage), ...(request.endImage ? [image('referenceImageEnd', request.endImage)] : [])];
    case 'upscale_video':
      return [{ type: 'referenceVideo', media: 'video', part: request.video }];
  }
}

type MediaReference = { kind: 'image' | 'video'; url: string };

/**
 * Each input: ask Sogni for a presigned PUT, send the bytes there, and ask for its signed download link,
 * which the workflow reads (it takes http(s) links only, never a `data:` URL). One input's bytes at a time.
 * A clip uses the media endpoints and its numbered slot (`referenceVideo1`); a picture the image endpoints.
 */
async function uploadGuides(job: SogniJob, deadline: number, deps: RelayDeps): Promise<MediaReference[]> {
  const references: MediaReference[] = [];
  for (const { type, media, part } of guidesOf(job.request)) {
    const route = media === 'video' ? '/v1/media' : '/v1/image';
    const query = new URLSearchParams({
      type, jobId: job.relayId, contentType: part.contentType, ...(media === 'video' ? { id: `${type}1` } : {}),
    }).toString();
    const uploadUrl = await signedLink(`${route}/uploadUrl?${query}`, 'uploadUrl', job.apiKey, deadline, deps);
    const target = isSogniStorageUploadUrl(uploadUrl);
    if (!target) throw fail('provider-unavailable', 'Sogni answered with an upload address outside its storage.');
    const bytes = decodeBase64(part.base64);
    const put = await timed(deps, deadline, signal => deps.fetch(target, {
      method: 'PUT', headers: { 'Content-Type': part.contentType }, body: bytes, redirect: 'manual', signal,
    }));
    await put.body?.cancel();
    if (put.status < 200 || put.status >= 300) {
      throw fail('provider-unavailable', `A ${media === 'video' ? 'clip' : 'guide picture'} could not be uploaded to Sogni (${put.status}).`);
    }
    const download = await signedLink(`${route}/downloadUrl?${query}`, 'downloadUrl', job.apiKey, deadline, deps);
    if (!isHttpsLink(download)) throw fail('provider-unavailable', 'Sogni answered with a guide link that is not https.');
    references.push({ kind: media, url: download });
  }
  return references;
}

async function signedLink(path: string, field: 'uploadUrl' | 'downloadUrl', apiKey: string, deadline: number, deps: RelayDeps): Promise<string> {
  const response = await sogniFetch(path, { method: 'GET' }, apiKey, deadline, deps);
  const envelope = await envelopeOf(response, deps, deadline);
  if (!response.ok) throw startFailure(response.status, envelope);
  const link = envelope.data?.[field];
  if (typeof link !== 'string' || !link) throw fail('provider-unavailable', `Sogni answered without a ${field}.`);
  return link;
}

/**
 * The selector a start frame alone is sent as. Sogni's `animate_photo` takes a start-only Clip under a selector of its
 * own, refusing the model's text alias ("videoModel must be one of …"); where a model has a start + end selector, whose
 * mode reads `flf2v`, its start-only twin reads `i2v` in the same place (Sogni's hosted-tool schema, SDK 5.100). So the
 * client sends the start + end selector for either and this picks, which keeps the start-only names out of the app's
 * bundle (`check:private-terms`). Any other selector goes as it is.
 */
export function startOnlySelector(model: string): string {
  return model.replace(/(^|-)flf2v(?=-|$)/, '$1i2v');
}

/** The tool's arguments, by the names Sogni's hosted-tool schema gives them. */
function argumentsOf(request: SogniRequest): Record<string, unknown> {
  if (request.tool === 'upscale_image') return { sourceImageIndex: -1, scale: request.scale };
  // A Clip Upscale is promptless: the clip it enlarges is `-1`, the first uploaded video.
  if (request.tool === 'upscale_video') return { sourceVideoIndex: -1, targetResolution: request.targetResolution };
  if (request.tool === 'generate_video' || request.tool === 'animate_photo') {
    const clip: Record<string, unknown> = {
      prompt: request.prompt,
      videoModel: request.tool === 'animate_photo' && !request.endImage ? startOnlySelector(request.model) : request.model,
      numberOfVariations: 1,
      outputFormat: 'mp4',
      ...(request.negativePrompt ? { negativePrompt: request.negativePrompt } : {}),
      ...(request.duration !== undefined ? { duration: request.duration } : {}),
      ...(request.aspectRatio !== undefined ? { aspectRatio: request.aspectRatio } : {}),
      ...(request.targetResolution !== undefined ? { targetResolution: request.targetResolution } : {}),
      ...(request.generateAudio !== undefined ? { generateAudio: request.generateAudio } : {}),
      ...(request.width !== undefined ? { width: request.width, height: request.height } : {}),
      ...loraArguments(request.loras),
      // As written, on every Clip: the app's Prompt Improver writes the model's own format, so Sogni neither shapes the
      // prompt, describes a frame into it nor expands it. Both flags are in Sogni's hosted-tool schema for both tools
      // (SDK 5.100); `expandPrompt` acts on the models that expand and is ignored elsewhere, so no model is named here.
      skipPromptProcessing: true,
      expandPrompt: false,
    };
    if (request.tool === 'animate_photo') {
      return { ...clip, sourceImageIndex: -1, ...(request.endImage ? { endImageIndex: -2, frameRole: 'both' } : {}) };
    }
    // Seedance's References: the uploads in order, `-1` first, named `@Image1`… in the prompt. A Continue's lead is the
    // first video (#1771), and where a model needs it says what becomes of its sound.
    return {
      ...clip,
      ...(request.referenceImages?.length ? { referenceImageIndices: request.referenceImages.map((_, index) => -(index + 1)) } : {}),
      ...(request.referenceVideo ? { referenceVideoIndices: [-1] } : {}),
      ...(request.referenceVideo && request.sourceAudioPolicy ? { sourceAudioPolicy: request.sourceAudioPolicy } : {}),
      // The model's own extend (#1773): the lead carried on from its last frame, only the new part back.
      ...(request.referenceVideo && request.referenceTaskType ? { referenceTaskType: request.referenceTaskType } : {}),
    };
  }
  const common: Record<string, unknown> = {
    prompt: request.prompt,
    model: request.model,
    numberOfVariations: request.numberOfMedia,
    outputFormat: request.outputFormat,
    ...(request.width !== undefined ? { width: request.width } : {}),
    ...(request.height !== undefined ? { height: request.height } : {}),
    ...loraArguments(request.loras),
  };
  if (request.tool === 'edit_image') return { ...common, sourceImageIndex: -1 };
  return {
    ...common,
    ...(request.negativePrompt ? { negativePrompt: request.negativePrompt } : {}),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
    ...(request.guidance !== undefined ? { guidance: request.guidance } : {}),
    ...(request.startingImage ? { starting_image_strength: request.startingImageStrength, sourceImageIndex: -1 } : {}),
  };
}

/**
 * `POST /v1/creative-agent/workflows`, one step. The relay id is the Idempotency-Key, so a retried
 * request cannot start — or bill — a second workflow.
 */
async function startWorkflow(
  job: SogniJob, references: MediaReference[], deadline: number, deps: RelayDeps,
): Promise<string> {
  const body = {
    input: { title: 'CreativeWriter', steps: [{ id: 'render', toolName: job.request.tool, arguments: argumentsOf(job.request) }] },
    token_type: 'auto',
    billing_mode: 'auto',
    app_source: APP_SOURCE,
    confirm_cost: true,
    safe_content_filter: false,
    ...(references.length ? { media_references: references } : {}),
  };
  const response = await sogniFetch('/v1/creative-agent/workflows', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': job.relayId },
    body: JSON.stringify(body),
  }, job.apiKey, deadline, deps);
  const envelope = await envelopeOf(response, deps, deadline);
  if (!response.ok) throw startFailure(response.status, envelope);
  const workflowId = (envelope.data?.['workflow'] as { workflowId?: unknown } | undefined)?.workflowId;
  if (typeof workflowId !== 'string' || !WORKFLOW_ID.test(workflowId)) {
    throw fail('provider-unavailable', 'Sogni started the render without a workflow id.');
  }
  return workflowId;
}

/**
 * A refused call, coded by its status and Sogni's own `errorCode`. Sogni's words are kept as the message.
 * - 401 (an invalid, paused or revoked key; errorCode 107 measured) and 403 with a JSON envelope (a worker
 *   key, or code 4200) → `api-key-invalid`. A 403 that is not JSON is Cloudflare's edge, not the key.
 * - 402 (no Spark that can pay, or a vendor model without Premium Spark) → `provider-balance-low`.
 * - 409 (the active-workflow cap) and 429 (the start rate) → `rate-limited`.
 * - The filter refusal, wherever it surfaces, → `provider-filter-locked`, ahead of everything else.
 * - Any other 4xx keeps its status and words, uncoded, for the client's ladder; 5xx → `provider-unavailable`.
 */
export function startFailure(status: number, envelope: SogniEnvelope): RelayFailure {
  const words = envelopeWords(envelope) || `Sogni answered ${status}`;
  if (isFilterLocked(words)) return fail('provider-filter-locked', words, status);
  const isJson = envelope.text === undefined;
  if (status === 401 || (status === 403 && isJson)) return fail('api-key-invalid', words, status);
  if (status === 402) return fail('provider-balance-low', words, status);
  if (status === 409 || status === 429) return fail('rate-limited', words, status);
  if (status >= 400 && status < 500) return fail(undefined, words, status);
  return fail('provider-unavailable', words, status);
}

function envelopeWords(envelope: SogniEnvelope): string {
  if (typeof envelope.message === 'string' && envelope.message) return envelope.message;
  return (envelope.text ?? '').slice(0, 300);
}

/**
 * Sogni's refusal of a render with the filter off: "Disabling the Sensitive Content Filter requires a
 * subscription, Premium Spark, or SOGNI" (docs.sogni.ai, safe-content-filter). Sogni documents no error
 * code for it, and the probe account (on a plan) could not be refused, so this is the one refusal read by
 * its words. It is checked before the NSFW match, which "content filter" would otherwise also satisfy.
 */
export function isFilterLocked(words: string): boolean {
  // The documented sentence names the "Sensitive Content Filter"; the request field is `safe_content_filter`,
  // and an unobserved wording may use either. The second half names why it is locked: an entitlement.
  return /(sensitive|safe)[ _-]?content[ _-]?filter/i.test(words)
    && /requir|subscri|premium|sogni\b|eligib|entitle|not allowed|cannot be (disabled|turned off)/i.test(words);
}

/** Sogni's category for a render refused over its content (SDK 5.113, `ErrorData.vendorFailureCategory`). */
const CONTENT_POLICY = 'content_policy';

/**
 * A failed or paused render's code: the filter lock first, then the balance, then a content refusal. A refusal is
 * Sogni's `category` where it gave one, whatever the words are; else its words, among them being asked to reword
 * the prompt (#2692). "Couldn't create this one" alone is not a refusal: an outage could say it too.
 */
export function failureCode(words: string, waitingReason?: string, category?: string): string {
  if (isFilterLocked(words)) return 'provider-filter-locked';
  if (waitingReason === 'insufficient_credit' || /insufficient|not enough (spark|credit|balance)|balance is too low/i.test(words)) {
    return 'provider-balance-low';
  }
  if (category === CONTENT_POLICY || waitingReason === 'safety_review_required'
    || /nsfw|content filter|safety|moderat|not allowed content/i.test(words)
    || /\bre-?(?:word|phras)(?:e|ing)?\b[^.]{0,40}\bprompt\b/i.test(words)) {
    return 'moderation';
  }
  return 'provider-unavailable';
}

/**
 * Follow the workflow's event stream until it reaches a final status, the author cancels, or the deadline.
 * Frames are de-duplicated by their id, and a dropped stream is reopened with `Last-Event-ID`. The row is
 * asked about a cancel every {@link STATUS_CHECK_MS}; frames arrive about once a second, so that is when.
 */
async function follow(job: SogniJob, workflowId: string, deadline: number, deps: RelayDeps): Promise<void> {
  const url = `${SOGNI_API}/v1/creative-agent/workflows/${workflowId}/events/stream`;
  const seen = new Set<string>();
  let lastEventId: string | undefined;
  let nextCheck = 0;
  let notFound = 0;
  let wait = RECONNECT_FIRST_MS;
  const checkCancel = async (force = false) => {
    if (!force && deps.now() < nextCheck) return;
    nextCheck = deps.now() + STATUS_CHECK_MS;
    if ((await deps.store.statusOf(job.relayId)) !== 'running') throw new CancelledHere();
  };

  for (;;) {
    if (deps.now() >= deadline) throw timeoutFailure();
    await checkCancel(true);
    const controller = new AbortController();
    let ended: 'final' | 'dropped' = 'dropped';
    try {
      const response = await raceDeadline(deps.fetch(url, {
        headers: keyed(job.apiKey, { Accept: 'text/event-stream', ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}) }),
        redirect: 'manual', signal: controller.signal,
      }), deadline, deps);
      if (response === STALLED) throw timeoutFailure();
      // A 404 just after the start may be a stream not visible yet: read as a drop, twice, before believing it.
      if (response.status === 404 && ++notFound <= NOT_FOUND_GRACE) {
        await response.body?.cancel();
      } else if (response.status === 401 || response.status === 403 || response.status === 404) {
        throw startFailure(response.status, await envelopeOf(response, deps, deadline));
      }
      if (response.ok && response.body) {
        wait = RECONNECT_FIRST_MS;
        const reader = response.body.getReader();
        const parser = new SseParser();
        for (;;) {
          const chunk = await raceDeadline(reader.read(), deadline, deps, STREAM_STALL_MS);
          if (chunk === STALLED || chunk.done) break;
          for (const frame of parser.push(chunk.value)) {
            if (frame.id !== undefined) {
              if (seen.has(frame.id)) continue;
              seen.add(frame.id);
              lastEventId = frame.id;
            }
            if (FINAL.has(statusOfFrame(frame) ?? '')) ended = 'final';
          }
          if (ended === 'final') break;
          await checkCancel();
        }
      } else {
        await response.body?.cancel();
      }
    } catch (caught) {
      if (caught instanceof RelayFailure || caught instanceof CancelledHere) throw caught;
      // A dropped connection: read on below.
    } finally {
      controller.abort();
    }
    if (ended === 'final') return;
    // The stream ended without a final status, or could not be opened: the snapshot says whether it is over.
    // Only a refused key or the deadline ends the wait here; a blip (5xx, 429, a reset) is asked again.
    const workflow = await readSnapshot(job, workflowId, deadline, deps).catch(caught => {
      const code = caught instanceof RelayFailure ? caught.outcome.code : undefined;
      if (code === 'api-key-invalid' || code === 'provider-timeout') throw caught;
      return null;
    });
    if (workflow && FINAL.has(String(workflow['status'] ?? ''))) return;
    await checkCancel(true);
    await deps.sleep(Math.min(wait, Math.max(0, deadline - deps.now())));
    wait = Math.min(wait * 2, RECONNECT_MAX_MS);
  }
}

const STALLED = Symbol('stalled');

/** A step raced against the deadline (a timeout) and, for a stream read, against a stall. */
async function raceDeadline<T>(step: Promise<T>, deadline: number, deps: RelayDeps, stallMs?: number): Promise<T | typeof STALLED> {
  const remaining = deadline - deps.now();
  if (remaining <= 0) throw timeoutFailure();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = stallMs !== undefined ? Math.min(stallMs, remaining) : remaining;
  const expired = new Promise<typeof STALLED>(resolve => { timer = setTimeout(() => resolve(STALLED), limit); });
  try {
    const result = await Promise.race([step, expired]);
    if (result === STALLED && deps.now() >= deadline) throw timeoutFailure();
    return result;
  } finally {
    clearTimeout(timer);
  }
}

interface SseFrame {
  id?: string;
  event?: string;
  data?: string;
}

/** An incremental Server-Sent Events parser: bytes in, whole frames out. Comments (heartbeats) yield nothing. */
export class SseParser {
  private buffer = '';
  private readonly decoder = new TextDecoder();

  push(bytes: Uint8Array): SseFrame[] {
    this.buffer += this.decoder.decode(bytes, { stream: true });
    const frames: SseFrame[] = [];
    let cut: number;
    while ((cut = this.buffer.search(/\r?\n\r?\n/)) >= 0) {
      const block = this.buffer.slice(0, cut);
      this.buffer = this.buffer.slice(cut).replace(/^\r?\n\r?\n/, '');
      const frame: SseFrame = {};
      let fields = 0;
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') frame.data = frame.data === undefined ? value : `${frame.data}\n${value}`;
        else if (field === 'id' || field === 'event') frame[field] = value;
        else continue;
        fields++;
      }
      if (fields) frames.push(frame);
    }
    return frames;
  }
}

/** The workflow status a frame announces, if any. */
function statusOfFrame(frame: SseFrame): string | undefined {
  const byEvent: Record<string, string> = {
    workflow_completed: 'completed', workflow_failed: 'failed', workflow_cancelled: 'cancelled',
    workflow_waiting_for_user: 'waiting_for_user',
  };
  if (frame.event && byEvent[frame.event]) return byEvent[frame.event];
  if (frame.event !== 'workflow_status' || frame.data === undefined) return undefined;
  try {
    const status = (JSON.parse(frame.data) as { status?: unknown })?.status;
    return typeof status === 'string' ? status : undefined;
  } catch {
    return undefined;
  }
}

/** `GET /v1/creative-agent/workflows/:id` → the workflow record. */
async function readSnapshot(job: SogniJob, workflowId: string, deadline: number, deps: RelayDeps): Promise<Record<string, unknown>> {
  const response = await sogniFetch(`/v1/creative-agent/workflows/${workflowId}`, { method: 'GET' }, job.apiKey, deadline, deps);
  const envelope = await envelopeOf(response, deps, deadline);
  if (!response.ok) throw startFailure(response.status, envelope);
  const workflow = envelope.data?.['workflow'];
  if (!workflow || typeof workflow !== 'object') throw fail('provider-unavailable', 'Sogni answered without the workflow.');
  return workflow as Record<string, unknown>;
}

/**
 * The snapshot once the stream said it ended. A blip (5xx, 429, a reset) is read again, because the render
 * is likely finished and billed; so is a snapshot that still lags behind the stream. Answers null when it
 * is still not final after {@link FINAL_READS} reads — the caller then follows the workflow again.
 */
async function finalSnapshot(job: SogniJob, workflowId: string, deadline: number, deps: RelayDeps): Promise<Record<string, unknown> | null> {
  let lastFailure: RelayFailure | undefined;
  for (let attempt = 0; attempt < FINAL_READS; attempt++) {
    if (attempt) await deps.sleep(Math.min(1_000, Math.max(0, deadline - deps.now())));
    try {
      const workflow = await readSnapshot(job, workflowId, deadline, deps);
      if (FINAL.has(String(workflow['status'] ?? ''))) return workflow;
      lastFailure = undefined;
    } catch (caught) {
      const code = caught instanceof RelayFailure ? caught.outcome.code : undefined;
      if (code === 'api-key-invalid' || code === 'provider-timeout' || !(caught instanceof RelayFailure)) throw caught;
      lastFailure = caught;
    }
  }
  if (lastFailure) throw lastFailure;
  return null;
}

/** A final snapshot as the row's outcome. `kind` says what the result must be: pictures, or one Clip. */
function outcomeOf(workflow: Record<string, unknown>, status: string, kind: 'image' | 'video'): RelayOutcome {
  if (status === 'completed' || status === 'partial_failure') {
    const urls = resultLinksOf(workflow, kind);
    if (urls.length) return { status: 'done', urls };
    if (status === 'completed') {
      throw fail('provider-unavailable', `Sogni finished the render without a ${kind === 'video' ? 'clip' : 'picture'}.`);
    }
  }
  if (status === 'cancelled') throw fail('provider-unavailable', 'Sogni cancelled this render.');
  const waitingReason = typeof workflow['waitingReason'] === 'string' ? workflow['waitingReason'] : undefined;
  const words = failureWordsOf(workflow) || (waitingReason ? `Sogni paused the render: ${waitingReason}` : 'Sogni could not finish this render.');
  throw fail(failureCode(words, waitingReason, refusedByPolicy(workflow) ? CONTENT_POLICY : undefined), words);
}

/** A link whose path names a clip, for an artifact that carries no `mimeType`. */
const CLIP_PATH = /\.(mp4|webm|mov)$/i;

/**
 * The result links: the step's artifacts (falling back to the workflow's), de-duplicated. Pictures for a still
 * (a `video/*` artifact is never one); for a Clip the one `video/*` artifact, or one with no type whose path names a
 * clip, at most one.
 */
export function resultLinksOf(workflow: Record<string, unknown>, kind: 'image' | 'video'): string[] {
  const steps = Array.isArray(workflow['steps']) ? workflow['steps'] as Record<string, unknown>[] : [];
  const fromSteps = steps.flatMap(step => Array.isArray(step?.['artifacts']) ? step['artifacts'] as unknown[] : []);
  const artifacts = fromSteps.length ? fromSteps : Array.isArray(workflow['artifacts']) ? workflow['artifacts'] as unknown[] : [];
  const links: string[] = [];
  const most = kind === 'video' ? 1 : MAX_PICTURES;
  for (const artifact of artifacts) {
    const row = artifact && typeof artifact === 'object' ? artifact as Record<string, unknown> : {};
    const mime = typeof row['mimeType'] === 'string' ? row['mimeType'] : '';
    const url = row['url'];
    if (typeof url !== 'string' || !isPassableResultLink(url) || links.includes(url)) continue;
    if (kind === 'video') {
      if (mime ? !mime.startsWith('video/') : !CLIP_PATH.test(new URL(url).pathname)) continue;
    } else if (mime && !mime.startsWith('image/')) {
      continue;
    }
    links.push(url);
    if (links.length >= most) break;
  }
  return links;
}

type Fields = Record<string, unknown>;

/** The steps of a workflow, and those of its last events that say it failed, stopped or paused. */
function failurePartsOf(workflow: Fields): { steps: Fields[]; events: Fields[] } {
  const rows = (value: unknown) => Array.isArray(value) ? value as Fields[] : [];
  return {
    steps: rows(workflow['steps']),
    // The SDK types an event's name as `type` or `event`.
    events: rows(workflow['events']).slice(-5)
      .filter(event => /failed|cancelled|waiting/.test(String(event?.['type'] ?? event?.['event'] ?? ''))),
  };
}

/**
 * Whether any part of a failed workflow carries Sogni's `content_policy` category: its error, a step's error, a
 * failure event or that event's data. Any, not the first: an earlier step's `vendor_transient` must not hide it.
 *
 * **Not observed on this API.** Sogni's SDK (5.113.1) documents `vendorFailureCategory` on a socket job's error and
 * `category` on a REST project's failure, and types a workflow's error as `unknown`. Read when present (#2692).
 */
function refusedByPolicy(workflow: Fields): boolean {
  const { steps, events } = failurePartsOf(workflow);
  const carriers = [workflow['error'], ...steps.map(step => step?.['error']), ...events.flatMap(event => [event, event['data']])];
  return carriers.some(carrier => {
    const record = carrier && typeof carrier === 'object' ? carrier as Fields : {};
    return record['vendorFailureCategory'] === CONTENT_POLICY || record['category'] === CONTENT_POLICY;
  });
}

/** Whatever a failed workflow says about why: its error, a step's error, the last failure event. */
function failureWordsOf(workflow: Record<string, unknown>): string {
  const words: string[] = [];
  const take = (value: unknown) => {
    if (typeof value === 'string' && value) words.push(value);
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      take(record['message']);
      if (record['errorCode'] !== undefined) words.push(`(${String(record['errorCode'])})`);
    }
  };
  take(workflow['error']);
  const { steps, events } = failurePartsOf(workflow);
  for (const step of steps) take(step?.['error']);
  for (const event of events) take(event['message']);
  return capMessage([...new Set(words)].join(' '));
}

/** Best-effort `POST …/cancel`, with its own short timeout: it must run even past the render's deadline. */
async function cancelUpstream(apiKey: string, workflowId: string, deps: RelayDeps): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CANCEL_TIMEOUT_MS);
  try {
    const response = await deps.fetch(`${SOGNI_API}/v1/creative-agent/workflows/${workflowId}/cancel`, {
      method: 'POST', headers: keyed(apiKey), redirect: 'manual', signal: controller.signal,
    });
    await response.body?.cancel();
  } catch {
    // Nothing more to do: the deadline or the author already ended this render on our side.
  } finally {
    clearTimeout(timer);
  }
}

// --- links ----------------------------------------------------------------------------------------

/** A name that is an IP literal, a single label, or local — never a storage host. */
function isLocalOrAddress(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return /^[\d.]+$/.test(host) || host.includes(':') || !host.includes('.')
    || /(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host);
}

/**
 * The presigned upload this function PUTs bytes to: https on Sogni's own domain or Cloudflare R2
 * (`*.r2.cloudflarestorage.com`, measured 2026-11-30), no port, no credentials. Answers the URL, or null.
 */
export function isSogniStorageUploadUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    const allowed = host === 'sogni.ai' || host.endsWith('.sogni.ai') || host.endsWith('.r2.cloudflarestorage.com');
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && allowed ? url.toString() : null;
  } catch {
    return null;
  }
}

function isHttpsLink(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !isLocalOrAddress(url.hostname);
  } catch {
    return false;
  }
}

/**
 * A result link written to the row and read by the author's browser — never fetched here. Refused only
 * when it is clearly not a storage link; Sogni's own storage host may change (`media.sogni.ai` today).
 */
export function isPassableResultLink(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && !isLocalOrAddress(url.hostname);
  } catch {
    return false;
  }
}

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  // Native where the runtime has it (one pass, no intermediate string); `atob` otherwise.
  const native = (Uint8Array as unknown as { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  if (native) {
    try {
      return native.call(Uint8Array, base64);
    } catch {
      throw fail('provider-unavailable', 'A guide picture could not be decoded.');
    }
  }
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw fail('provider-unavailable', 'A guide picture could not be decoded.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// --- the side routes ------------------------------------------------------------------------------

/** A decimal string or number as a number, or null. */
function amount(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * What `sogni/account` answers, amounts as numbers. `plan` is `null` only when the subscription read failed (unknown); Sogni answering 200 with no subscription is
 * `{active: false}` (no plan), so the client can tell the two apart.
 */
export interface SogniAccount {
  balance: { sparkNet: number | null; premiumCredit: number | null; sogni: number | null };
  plan: { active: boolean; tier?: string; fairUse?: { dailyPct: number | null; monthlyPct: number | null; limited: boolean } } | null;
}

/**
 * `POST /render-relay/sogni/account`, the author's key in `X-API-Key`: the Sogni balance and plan in one
 * invocation. Two upstream reads in parallel — `/v4/account/balance` and `/v1/subscriptions/status`, which
 * carries the fair-use share too (measured). A refused key answers `api-key-invalid` (502, as the relay's
 * other upstream refusals); anything else that fails, `provider-unavailable`. Nothing is logged.
 */
export async function handleSogniAccount(request: Request, headers: Record<string, string>, deps: RelayDeps): Promise<Response> {
  const apiKey = request.headers.get('X-API-Key');
  if (!apiKey) return errorResponse('Missing X-API-Key header', 401, headers, 'api-key-invalid');
  const deadline = deps.now() + SIDE_ROUTE_TIMEOUT_MS;
  const read = async (path: string) => {
    try {
      const response = await sogniFetch(path, { method: 'GET' }, apiKey, deadline, deps);
      return { status: response.status, envelope: await envelopeOf(response, deps, deadline) };
    } catch {
      return { status: 0, envelope: {} as SogniEnvelope };
    }
  };
  const [balance, plan] = await Promise.all([read('/v4/account/balance'), read('/v1/subscriptions/status')]);
  // A 403 that is not JSON is Cloudflare's edge, not the key — the same rule as `startFailure`.
  const refused = (read: { status: number; envelope: SogniEnvelope }) =>
    read.status === 401 || (read.status === 403 && read.envelope.text === undefined);
  if (refused(balance) || refused(plan)) {
    return errorResponse('Sogni refused this API key', 502, headers, 'api-key-invalid');
  }
  if (balance.status !== 200) return errorResponse('Sogni could not be reached', 502, headers, 'provider-unavailable');
  const data = balance.envelope.data ?? {};
  const spark = (data['spark'] ?? {}) as Record<string, unknown>;
  const sogni = (data['sogni'] ?? {}) as Record<string, unknown>;
  const planRead = plan.status === 200;
  const listed = planRead ? plan.envelope.data?.['subscription'] : undefined;
  const subscription = listed && typeof listed === 'object' ? listed as Record<string, unknown> : null;
  const fairUse = subscription?.['fairUse'] as Record<string, unknown> | undefined;
  const answer: SogniAccount = {
    balance: { sparkNet: amount(spark['net']), premiumCredit: amount(spark['premiumCredit']), sogni: amount(sogni['net']) },
    plan: subscription
      ? {
        active: subscription['active'] === true,
        ...(typeof subscription['tier'] === 'string' ? { tier: subscription['tier'] } : {}),
        ...(fairUse
          ? {
            fairUse: {
              dailyPct: amount((fairUse['daily'] as Record<string, unknown> | undefined)?.['usedPct']),
              monthlyPct: amount((fairUse['monthly'] as Record<string, unknown> | undefined)?.['usedPct']),
              limited: fairUse['limited'] === true,
            },
          }
          : {}),
      }
      // Read, and no subscription in it: no plan. Not read: unknown.
      : planRead ? { active: false } : null,
  };
  return jsonResponse(answer, 200, headers);
}

/** How long `sogni/collect` gives Sogni to answer a snapshot or a cancel. */
const COLLECT_TIMEOUT_MS = 10_000;

/**
 * `POST /render-relay/sogni/collect` with `{relayId, cancel?}` and the author's key in `X-API-Key` (ADR 0029): settle
 * a Clip the worker handed over at its deadline, by reading Sogni's snapshot of the workflow the row names. Starts no
 * row. Branches **in this order** — `relay.cancel` has already marked the row cancelled, so a settled-row branch
 * first would skip the upstream cancel:
 *
 * 1. No row of the author's, or not Sogni's → `{relay: 'expired'}`.
 * 2. `cancel` → cancel the workflow at Sogni (the note survives the cancel RPC) and finish the row cancelled.
 * 3. A settled row → the row's outcome.
 * 4. Running, not handed over, and younger than the platform limit → 202: its worker still owns it.
 * 5. Otherwise Sogni's snapshot: final → the outcome, written (a lost write answers the row as re-read);
 *    paused → cancelled upstream and a coded failure; still rendering → 202. A refused key → 502 `api-key-invalid`,
 *    the row untouched; a workflow Sogni no longer knows → `provider-unavailable`, written; anything else → 502.
 *
 * The key goes to `api.sogni.ai` only, and only the workflow id the row's own note names is read.
 */
export async function handleSogniCollect(
  request: Request, headers: Record<string, string>, deps: RelayDeps, userId: string,
): Promise<Response> {
  const apiKey = request.headers.get('X-API-Key');
  if (!apiKey) return errorResponse('Missing X-API-Key header', 401, headers, 'api-key-invalid');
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
  const workflowId = workflowIdOfNote(row.message);

  if (payload.cancel === true) {
    if (row.status === 'running' || row.status === 'cancelled') {
      if (workflowId) await cancelUpstream(apiKey, workflowId, deps);
      await deps.store.finish(relayId, { status: 'cancelled' }).catch(() => false);
      return jsonResponse({ status: 'cancelled' }, 200, headers);
    }
    return jsonResponse(outcomeOfRow(row), 200, headers);
  }
  if (row.status !== 'running') return jsonResponse(outcomeOfRow(row), 200, headers);
  const platformSeconds = (positiveNumber(deps.env('RELAY_PLATFORM_LIMIT_MS')) ?? DEFAULT_PLATFORM_LIMIT_MS) / 1000;
  if (row.code !== RELAY_HANDED_OVER && row.ageSeconds < platformSeconds) {
    return jsonResponse({ relay: 'running' }, 202, headers);
  }
  // Past every worker's life with no id to ask about: the workflow may have started and been billed, unseen.
  if (!workflowId) return await settle(relayId, timeoutFailure().outcome, headers, deps, userId);

  const deadline = deps.now() + COLLECT_TIMEOUT_MS;
  let workflow: Record<string, unknown>;
  try {
    workflow = await readSnapshot({ relayId, apiKey, request: PLACEHOLDER_CLIP }, workflowId, deadline, deps);
  } catch (caught) {
    const refused = caught instanceof RelayFailure ? caught.outcome : undefined;
    // A refused key leaves the row as it is: the author fixes the key, and the next look settles it.
    if (refused?.code === 'api-key-invalid') {
      return errorResponse('Sogni refused this API key', 502, headers, 'api-key-invalid');
    }
    if (refused?.httpStatus === 404) {
      return await settle(relayId, fail('provider-unavailable', 'Sogni no longer knows this render.').outcome, headers, deps, userId);
    }
    return errorResponse('Sogni could not be reached', 502, headers, 'provider-unavailable');
  }
  const status = String(workflow['status'] ?? '');
  if (!FINAL.has(status)) return jsonResponse({ relay: 'running' }, 202, headers);
  let outcome: RelayOutcome;
  try {
    outcome = outcomeOf(workflow, status, 'video');
  } catch (caught) {
    outcome = caught instanceof RelayFailure ? caught.outcome : { status: 'failed', code: 'provider-unavailable' };
  }
  // A paused workflow would wait for an answer nobody gives, and may still be spending.
  if (status === 'waiting_for_user') await cancelUpstream(apiKey, workflowId, deps);
  return await settle(relayId, outcome, headers, deps, userId);
}

/** A request shape `readSnapshot` takes; only the key and the id are read. */
const PLACEHOLDER_CLIP: SogniRequest = { tool: 'upscale_video', video: UPLOADED_CLIP, targetResolution: 1080 };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function positiveNumber(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Write an outcome onto a running row and answer it — or, when another writer got there first, the row as it is. */
async function settle(
  relayId: string, outcome: RelayOutcome, headers: Record<string, string>, deps: RelayDeps, userId: string,
): Promise<Response> {
  const written = await deps.store.finish(relayId, outcome).catch(() => false);
  if (written) return jsonResponse(outcome, 200, headers);
  const now = await deps.store.readOwn(relayId, userId).catch(() => null);
  if (!now) return jsonResponse({ relay: 'expired' }, 200, headers);
  return now.status === 'running' ? jsonResponse({ relay: 'running' }, 202, headers) : jsonResponse(outcomeOfRow(now), 200, headers);
}

/** A settled row as the outcome the function answers, field for field. */
function outcomeOfRow(row: OwnRow): RelayOutcome {
  return {
    status: row.status as RelayOutcome['status'],
    // The cancel RPC changes `status` only, so a Clip cancelled after its hand-over still carries the marker.
    ...(row.code && row.code !== RELAY_HANDED_OVER ? { code: row.code } : {}),
    ...(row.httpStatus !== null ? { httpStatus: row.httpStatus } : {}),
    // A cancelled row may still hold the running note (the cancel RPC leaves `message` alone): never an outcome's words.
    ...(row.message && !workflowIdOfNote(row.message) ? { message: row.message } : {}),
    ...(row.urls?.length ? { urls: row.urls } : {}),
  };
}

/** One public LoRA as `sogni/loras` answers it: what a picker needs, and nothing more. */
export interface SogniLoraOffer {
  id: string;
  name: string;
  min: number;
  max: number;
  default: number;
  step: number;
  /** Sogni marks it `nsfw` or `sexual`: the picker tags it 18+. */
  mature: boolean;
  /** What the ends of its slider do ("Less Detailed ↔ More Detailed"), where Sogni says. */
  hint?: string;
  /** The asked-for models it applies to. */
  models: string[];
}

const MAX_LORA_IDS = 200;
const LORA_LIST_CACHE_MS = 60 * 60_000;
/** Sogni's whole list, slimmed, kept an hour per isolate: it is public, and 297 KB upstream (2026-12-09). */
let loraListCache: { at: number; max: number; loras: SogniLoraOffer[] } | null = null;

/** For the tests: forget the LoRA list this isolate holds. */
export function resetSogniLoraCache(): void {
  loraListCache = null;
}

const TEXT_CAP = 80;
const short = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, TEXT_CAP) : undefined;
const finite = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

/** One upstream entry as an offer, or null for one this app could not send (bad id, missing range, no models). */
function loraOfferOf(raw: unknown): SogniLoraOffer | null {
  if (!raw || typeof raw !== 'object') return null;
  const entry = raw as Record<string, unknown>;
  const id = entry['loraId'];
  if (typeof id !== 'string' || !LORA_ID.test(id)) return null;
  const ui = (entry['ui'] && typeof entry['ui'] === 'object' ? entry['ui'] : {}) as Record<string, unknown>;
  const min = finite(ui['min']);
  const max = finite(ui['max']);
  if (min === null || max === null || min > max || Math.abs(min) > SOGNI_LORA_STRENGTH_LIMIT || Math.abs(max) > SOGNI_LORA_STRENGTH_LIMIT) return null;
  const fallback = finite(ui['default']) ?? 1;
  const step = finite(ui['step']);
  const models = (Array.isArray(entry['compatibleModels']) ? entry['compatibleModels'] : [])
    .map(model => (model && typeof model === 'object' ? (model as Record<string, unknown>)['modelId'] : undefined))
    .filter((model): model is string => typeof model === 'string' && MODEL_ID.test(model));
  if (!models.length) return null;
  const labels = (ui['rangeLabels'] && typeof ui['rangeLabels'] === 'object' ? ui['rangeLabels'] : {}) as Record<string, unknown>;
  const low = short(labels['min']);
  const high = short(labels['max']);
  return {
    id,
    name: short(entry['name']) ?? id,
    min, max,
    default: Math.min(Math.max(fallback, min), max),
    step: step !== null && step > 0 ? step : 0.1,
    mature: ui['nsfw'] === true || ui['sexual'] === true,
    ...(low && high ? { hint: `${low} ↔ ${high}` } : {}),
    models: [...new Set(models)],
  };
}

/**
 * `POST /render-relay/sogni/loras` with `{ids: string[]}` (#1534): Sogni's public LoRAs that apply to any of those
 * models, slimmed — `{maxPerRequest, loras: [{id, name, min, max, default, step, mature, hint?, models}]}`, `models`
 * narrowed to the ones asked for. No key: the list is public. It exists because `api.sogni.ai` sends no CORS header.
 * One upstream read (~297 KB), cached an hour per isolate; the client keeps the answer a day. Sogni unreachable, or a
 * list that is not one: 502 `provider-unavailable`, never cached.
 */
export async function handleSogniLoras(request: Request, headers: Record<string, string>, deps: RelayDeps): Promise<Response> {
  let payload: { ids?: unknown };
  try {
    payload = await request.json();
  } catch {
    return errorResponse('The request is not JSON', 400, headers);
  }
  const ids = Array.isArray(payload?.ids) ? payload.ids : null;
  if (!ids || !ids.length || ids.length > MAX_LORA_IDS || !ids.every(id => typeof id === 'string' && MODEL_ID.test(id))) {
    return errorResponse(`ids must hold 1–${MAX_LORA_IDS} model ids`, 400, headers);
  }
  if (!loraListCache || deps.now() - loraListCache.at >= LORA_LIST_CACHE_MS) {
    const deadline = deps.now() + SIDE_ROUTE_TIMEOUT_MS;
    try {
      const response = await timed(deps, deadline, signal => deps.fetch(`${SOGNI_API}/v1/loras/comfy`, {
        headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', signal,
      }));
      const envelope = await envelopeOf(response, deps, deadline);
      const list = envelope.data?.['loras'];
      if (!response.ok || !Array.isArray(list)) return errorResponse('Sogni\'s LoRA list could not be read', 502, headers, 'provider-unavailable');
      const constraints = (envelope.data?.['constraints'] ?? {}) as Record<string, unknown>;
      const stated = finite(constraints['maxPerRequest']);
      loraListCache = {
        at: deps.now(),
        max: stated !== null && stated >= 1 ? Math.min(Math.floor(stated), SOGNI_LORA_MAX) : SOGNI_LORA_MAX,
        loras: list.map(loraOfferOf).filter((offer): offer is SogniLoraOffer => offer !== null),
      };
    } catch {
      return errorResponse('Sogni could not be reached', 502, headers, 'provider-unavailable');
    }
  }
  const wanted = new Set(ids as string[]);
  const loras = loraListCache.loras.flatMap(offer => {
    const models = offer.models.filter(model => wanted.has(model));
    return models.length ? [{ ...offer, models }] : [];
  });
  return jsonResponse({ maxPerRequest: loraListCache.max, loras }, 200, headers);
}

/** The flags a catalog read answers per model; null for a model Sogni does not know. */
export interface SogniModelFlags {
  premiumOnly: boolean;
  isExternalAPI: boolean;
  vendor?: string;
}

const MAX_CATALOG_IDS = 64;
const CATALOG_CONCURRENCY = 8;
const CATALOG_CACHE_MS = 60 * 60_000;
/** The cache holds at most this many ids; the oldest go first. Any author can name ids, so it is bounded. */
const CATALOG_CACHE_MAX = 500;
const catalogCache = new Map<string, { flags: SogniModelFlags | null; at: number }>();

/** For the tests: forget the catalog flags this isolate holds. */
export function resetSogniCatalogCache(): void {
  catalogCache.clear();
}

/**
 * `POST /render-relay/sogni/catalog` with `{ids: string[]}`: `{models: {id → flags | null}}`.
 *
 * **Three answers per id, and the client must keep them apart:** flags (Sogni knows the model), `null`
 * (Sogni answered 404: it does not know it), and **absent** (its read failed: unknown, ask again later —
 * never "not premium"). All reads failing is a 502 `provider-unavailable`.
 *
 * Exists because `api.sogni.ai` sends no CORS header for a browser, and the flags that say a model needs
 * Premium Spark (`premiumOnly`, `isExternalAPI`, `vendor`) are only on a model's own catalog entry — the
 * list carries none (measured). Public reads, no key. Cached per isolate for an hour, and by the client
 * for a day, so this is about one invocation per device per day.
 */
export async function handleSogniCatalog(request: Request, headers: Record<string, string>, deps: RelayDeps): Promise<Response> {
  let payload: { ids?: unknown };
  try {
    payload = await request.json();
  } catch {
    return errorResponse('The request is not JSON', 400, headers);
  }
  const ids = Array.isArray(payload?.ids) ? payload.ids : null;
  if (!ids || !ids.length || ids.length > MAX_CATALOG_IDS || !ids.every(id => typeof id === 'string' && MODEL_ID.test(id))) {
    return errorResponse(`ids must hold 1–${MAX_CATALOG_IDS} model ids`, 400, headers);
  }
  const deadline = deps.now() + SIDE_ROUTE_TIMEOUT_MS;
  const models: Record<string, SogniModelFlags | null> = {};
  const wanted = [...new Set(ids as string[])];
  let failed = 0;
  const readOne = async (id: string) => {
    const cached = catalogCache.get(id);
    if (cached && deps.now() - cached.at < CATALOG_CACHE_MS) {
      models[id] = cached.flags;
      return;
    }
    try {
      const response = await timed(deps, deadline, signal => deps.fetch(`${SOGNI_API}/v1/model-catalog/${encodeURIComponent(id)}`, {
        headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', signal,
      }));
      const envelope = await envelopeOf(response, deps, deadline);
      if (response.status === 404) {
        models[id] = null;
      } else if (response.ok) {
        const parameters = ((envelope.data?.['model'] as Record<string, unknown> | undefined)?.['parameters'] ?? {}) as Record<string, unknown>;
        models[id] = {
          premiumOnly: parameters['premiumOnly'] === true,
          isExternalAPI: parameters['isExternalAPI'] === true,
          ...(typeof parameters['vendor'] === 'string' ? { vendor: parameters['vendor'] } : {}),
        };
      } else {
        failed++;
        return;
      }
      catalogCache.delete(id);
      catalogCache.set(id, { flags: models[id], at: deps.now() });
      while (catalogCache.size > CATALOG_CACHE_MAX) catalogCache.delete(catalogCache.keys().next().value as string);
    } catch {
      failed++;
    }
  };
  for (let i = 0; i < wanted.length; i += CATALOG_CONCURRENCY) {
    await Promise.all(wanted.slice(i, i + CATALOG_CONCURRENCY).map(readOne));
  }
  if (failed === wanted.length) return errorResponse('Sogni could not be reached', 502, headers, 'provider-unavailable');
  return jsonResponse({ models }, 200, headers);
}
