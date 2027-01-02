/**
 * The Sogni SDK behind a narrow seam (ADR 0030): **the only module that loads `@sogni-ai/sogni-client`**, and with it
 * `ethers`, so neither ever reaches `render-relay`'s cold start. Everything else in `sogni-extend` talks to
 * {@link ExtendProjects}, which the tests fake.
 *
 * The SDK is imported **dynamically**, inside {@link sdkProjects}' `connect`, so a runtime that cannot load it fails
 * there, as a catchable error, before anything is billed: the row then fails `extend-unavailable` and the client falls
 * back to the hidden-frame route (#1807). Exact version, no range: `deno.lock` is gitignored, so this pin is the only
 * one, and the SDK's own dependencies (`ethers`, `ws`) still float within its ranges.
 *
 * Measured on the hosted runtime with 5.104.0 (dev, 2026-12-10, #1796 Phase 0): the SDK loads cold in 109 ms (heap 7.6 →
 * 15.5 MB) and connects with the `api-key` header. A client disposed mid-render leaves the job rendering at Sogni, and a
 * socket-free client (`disableSocket`) reads it back by id with `getResult` (`GET /v2/projects/:id`).
 *
 * **5.113.1 since #2586**, for Seedance 2.6. Everything this file sends for a Seedance 2.5 Continue is byte-identical to
 * 5.104.0's: this module run over both against a local server, 2026-12-26. Not yet run on the hosted runtime.
 */

/** What a Seedance Extend asks for, in this app's terms. Mapped onto the SDK's project fields by {@link sdkProjects}. */
export interface ExtendCreate {
  /** The SDK's model id (`seedance-2-5`, …). */
  readonly modelId: string;
  readonly prompt: string;
  /** Seconds of new footage. */
  readonly duration: number;
  readonly width?: number;
  readonly height?: number;
  /** The lead, as bytes: the SDK uploads it itself. */
  readonly lead: Blob;
  /** The author's References, already uploaded: Seedance takes loose pictures only as HTTPS links. */
  readonly pictureUrls: readonly string[];
}

/** One upload slot for a picture: the project it belongs to and its place. */
export interface PictureSlot {
  readonly jobId: string;
  readonly imageId: string;
  /** 1–9: `contextImage<n>`. */
  readonly index: number;
  readonly contentType: string;
}

/** A project's state, as one look at it reads it. */
export interface ProjectLook {
  readonly status: 'pending' | 'queued' | 'processing' | 'completed' | 'failed' | 'canceled';
  /** The completed renders' signed links. */
  readonly urls: readonly string[];
  /** A completed render with no link, and why (`sensitiveContent`, …). */
  readonly withheld?: string;
  readonly failure?: { readonly code?: string; readonly category?: string; readonly message?: string };
}

/** A failure the SDK reported: an `ApiError`'s status and words, a project's `ErrorData`, or a plain error's words. */
export interface SdkFailure {
  readonly status?: number;
  readonly category?: string;
  readonly message: string;
}

/** A connected client, for one render (or one cancel). Always {@link dispose}d. */
export interface ExtendSession {
  /** A presigned PUT for a picture. The caller sends the bytes, with its own checks. */
  pictureUploadUrl(slot: PictureSlot): Promise<string>;
  /** The picture's signed link, once its bytes are up. */
  pictureLink(slot: PictureSlot): Promise<string>;
  /** Start the project. `done` settles with its links when Sogni finishes it, and rejects with an {@link SdkFailure}. */
  create(params: ExtendCreate): Promise<{ id: string; done: Promise<readonly string[]> }>;
  /** Cancel a project by id, as its owner. Rejects when Sogni does not confirm. */
  cancel(projectId: string): Promise<void>;
  /** Close the socket and every timer the SDK keeps. A project already started keeps rendering at Sogni. */
  dispose(): void;
}

/** A socket-free client: reads a project, no render. Always {@link dispose}d. */
export interface ExtendReader {
  look(projectId: string): Promise<ProjectLook>;
  dispose(): void;
}

export interface ExtendProjects {
  /** Load the SDK and open a socket as the key's account, under `appId` (one per render: Sogni kicks a second). */
  connect(apiKey: string, appId: string): Promise<ExtendSession>;
  /** Load the SDK and make a socket-free client. */
  reader(apiKey: string): Promise<ExtendReader>;
}

/** Anything the SDK threw or rejected with, as an {@link SdkFailure}. */
export function sdkFailureOf(caught: unknown): SdkFailure {
  const record = caught && typeof caught === 'object' ? caught as Record<string, unknown> : {};
  const status = typeof record['status'] === 'number' ? record['status'] : undefined;
  const category = typeof record['category'] === 'string' ? record['category']
    : typeof record['vendorFailureCategory'] === 'string' ? record['vendorFailureCategory'] : undefined;
  const message = typeof record['message'] === 'string' && record['message']
    ? record['message']
    : caught instanceof Error ? caught.message : String(caught ?? 'Sogni failed');
  return { ...(status !== undefined ? { status } : {}), ...(category ? { category } : {}), message };
}

// deno-lint-ignore no-explicit-any
type SdkModule = any;
let loaded: Promise<SdkModule> | null = null;

/**
 * The SDK module, loaded once per isolate. A failed load is not kept: the next render tries again. The specifier is a
 * literal so the bundler sees it; bump it deliberately, since a new version is a new set of transitive dependencies.
 */
function loadSdk(): Promise<SdkModule> {
  loaded ??= import('npm:@sogni-ai/sogni-client@5.113.1').catch(caught => {
    loaded = null;
    throw caught;
  });
  return loaded;
}

/** `appSource`: what Sogni attributes the render to. */
const APP_SOURCE = 'creativewriter';

/** The real seam, over the SDK. */
export const sdkProjects: ExtendProjects = {
  async connect(apiKey, appId) {
    const sdk = await loadSdk();
    const client = await sdk.SogniClient.createInstance({
      appId, apiKey, network: 'fast', logLevel: 'error', appSource: APP_SOURCE,
      // A server worker for many authors: no shared upload library.
      savedUploads: false,
    });
    return {
      pictureUploadUrl: slot => client.projects.uploadUrl(imageUrlParams(slot)),
      pictureLink: slot => client.projects.downloadUrl(imageUrlParams(slot)),
      async create(params) {
        const project = await client.projects.create({
          type: 'video',
          network: 'fast',
          modelId: params.modelId,
          positivePrompt: params.prompt,
          numberOfMedia: 1,
          duration: params.duration,
          fps: 24,
          ...(params.width !== undefined ? { width: params.width, height: params.height } : {}),
          referenceVideo: params.lead,
          ...(params.pictureUrls.length ? { referenceImageUrls: [...params.pictureUrls] } : {}),
          seedanceTaskType: 'extend',
          // Seedance is Premium Spark only.
          tokenType: 'spark',
          // As the relay's `safe_content_filter: false` (Q22).
          disableNSFWFilter: true,
        });
        const done = (project.waitForCompletion() as Promise<string[]>).catch(caught => {
          throw sdkFailureOf(caught);
        });
        // Never an unhandled rejection: the caller may stop listening (a hand-over) before it settles.
        done.catch(() => undefined);
        return { id: String(project.id), done };
      },
      cancel: projectId => client.projects.cancel(projectId),
      dispose: () => client.dispose(),
    };
  },
  async reader(apiKey) {
    const sdk = await loadSdk();
    const client = await sdk.SogniClient.createInstance({ apiKey, disableSocket: true, logLevel: 'error' });
    return {
      async look(projectId) {
        const result = await client.projects.getResult(projectId, { kind: 'video' });
        // deno-lint-ignore no-explicit-any
        const jobs: any[] = Array.isArray(result?.jobs) ? result.jobs : [];
        const urls = jobs.map(job => job?.url).filter((url): url is string => typeof url === 'string' && !!url);
        const withheld = jobs.find(job => typeof job?.urlUnavailable === 'string')?.urlUnavailable as string | undefined;
        return {
          status: result.status,
          urls,
          ...(withheld ? { withheld } : {}),
          ...(result.failure ? { failure: result.failure } : {}),
        };
      },
      dispose: () => client.dispose(),
    };
  },
};

function imageUrlParams(slot: PictureSlot): Record<string, string> {
  return { imageId: slot.imageId, jobId: slot.jobId, type: `contextImage${slot.index}`, contentType: slot.contentType };
}
