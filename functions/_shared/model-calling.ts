/**
 * Model-calling helpers shared across agentic-writer phase endpoints — and, for
 * `resolveUpstream` alone, by `premium/`'s portrait generation. Those three call sites
 * take the URL + headers and build their own request: one is an *image* call over the
 * same chat/completions endpoint, so `callModel`/`streamToClient` do not fit them.
 * That is the intended granularity — the resolver is the shared thing, not the call.
 *
 * Supported slot providers — `<provider>:<modelId>`, provider matched lowercased:
 *   - 'openrouter:<modelId>'       — OpenRouter, uses the user-supplied API key
 *   - 'venice:<modelId>'           — Venice, uses the user-supplied API key
 *   - 'nanogpt:<modelId>'          — NanoGPT, uses the user-supplied API key
 *   - 'included:<slot>'            — DeepSeek, uses DEEPSEEK_API_KEY env (hosted only)
 *   - 'ollama:<modelId>'           — self-hosted only, OLLAMA_BASE_URL env
 *   - 'openaiCompatible:<modelId>' — self-hosted only, OPENAI_COMPATIBLE_BASE_URL env
 *
 * `resolveUpstream` is the ONE place a slot turns into a URL + headers. It used to be
 * four hand-copied `if (openrouter) {…} else { DeepSeek }` branches whose `else` was an
 * unguarded fallthrough — an `ollama:llama3` slot was POSTed to api.deepseek.com with the
 * platform key. The switch is exhaustive and throws on anything it does not know.
 *
 * Two call modes:
 *   - callModel:      non-streaming, system+user pair (planning, analyzer)
 *   - streamToClient: streaming, writes content chunks to an SSE writer (draft, refine)
 */

import { fetchWithTimeout } from './timeout.ts';
import { requireEnv } from './stripe-helpers.ts';
import { deepseekRequestFields, isDeepseekReasoningEffort } from './deepseek-model.ts';
import { sendContentChunk } from './sse-helpers.ts';
import { UpstreamError } from './api-errors.ts';
import { classifyUpstreamFailure } from './upstream-classify.ts';
import { cachedTokensOf } from './usage-tokens.ts';
import { sendWithCreditFallback } from './openrouter-credit-fallback.ts';
import { sendWithEffortFallback } from './nanogpt-effort-refusal.ts';

export interface ModelConfig {
  provider: string; // 'openrouter', 'included', 'ollama' or 'openaiCompatible'
  modelId: string;  // e.g., 'deepseek/deepseek-chat' or 'deepseek-chat'
}

export interface CallModelResult {
  content: string;
  inputTokens: number;
  outputTokens: number;
  /** The part of `inputTokens` the provider served from its prompt cache (#473); 0 when unsaid. */
  cachedInputTokens?: number;
  finishReason: string | null;
  /**
   * The `max_tokens` the answer was asked for: the padded budget (`maxTokensForSlot`), or the
   * smaller size a credit retry went out at (`sendWithCreditFallback`, #1856). What a truncation
   * warning should name (#2035).
   */
  sentMaxTokens: number;
  /** NanoGPT refused the slot's `reasoning_effort`, and this is the answer to the retry without it (#2473). */
  effortRefused: boolean;
}

/** Parse an `<provider>:<modelId>` slot. */
export function parseModelSlot(slot: string): ModelConfig {
  const [provider, ...rest] = slot.split(':');
  return { provider, modelId: rest.join(':') };
}

/**
 * A slot's provider, lowercased — the form every policy decision must compare.
 *
 * `slot.startsWith('included:')` is the shape this replaces: it silently answers
 * false for `Included:deepseek-chat`, which `resolveUpstream` serves perfectly well,
 * so a budget or credential guard written that way can be walked around by casing.
 */
export function slotProvider(slot: string): string {
  return parseModelSlot(slot).provider.toLowerCase();
}

/** Extract human-readable model name from a slot like 'openrouter:anthropic/claude-3.5-sonnet' → 'claude-3.5-sonnet' */
export function shortModelName(slot: string): string {
  const afterColon = slot.includes(':') ? slot.split(':').slice(1).join(':') : slot;
  const lastSegment = afterColon.split('/').pop() || afterColon;
  // Strip OpenRouter suffixes like :free, :extended
  return lastSegment.replace(/:(?:free|extended|beta|nitro)$/, '');
}

// ---------------------------------------------------------------------------
// Upstream resolution — slot → URL + headers + body extras
// ---------------------------------------------------------------------------

/** Where a slot's request goes, and what has to be added to it. */
export interface UpstreamTarget {
  url: string;
  headers: Record<string, string>;
  /**
   * Fields to merge into the request body **after** it is built.
   * Order matters: `deepseekRequestFields()` overwrites `body.model` (the
   * `included:` slot ids are internal, never wire model names). Merge these
   * first and an `included:` call silently sends the wrong model id.
   */
  bodyExtras: Record<string, unknown>;
}

/**
 * Venice's `reasoning_effort` levels, weakest first — mirroring `VeniceReasoningEffort` in
 * `src/app/core/services/venice-api.service.ts`. `npm run check:shared-constants` compares the
 * two, so a level one side knows and the other rejects fails the build rather than every run.
 *
 * **The server never picks a level itself (#107).** Which levels a Venice model accepts is
 * known only from Venice's model list, which the browser already holds: it resolves each Venice
 * slot's level with `listedReasoningEffort` (`src/app/core/models/reasoning-policy.ts`) and sends
 * the result in the per-slot `reasoning` map (`veniceEfforts` from an older client). One
 * rounding rule, not two copies that could drift. This list is only what the router accepts.
 *
 * NanoGPT and OpenRouter use the same seven names, so their entries reuse this list, type and
 * validator rather than a second union.
 */
export const VENICE_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type VeniceReasoningEffort = typeof VENICE_REASONING_EFFORTS[number];

export function isVeniceReasoningEffort(value: unknown): value is VeniceReasoningEffort {
  return typeof value === 'string' && (VENICE_REASONING_EFFORTS as readonly string[]).includes(value);
}

/**
 * What a Venice call sends when an **older client** named no level — one that predates the
 * per-slot `reasoning` map, whose own fallback this was. A current client's map is read strictly
 * (`SlotTuning.fromSlotMap`), so a Venice slot on "Model default" gets nothing (#921).
 */
const VENICE_DEFAULT_REASONING_EFFORT: VeniceReasoningEffort = 'medium';

/**
 * Per-slot facts the browser resolved from a provider's model list and the author's Reasoning
 * setting, which this function has not got (#107, #1064). Which provider reads what:
 *
 * - Venice, NanoGPT, Included: `reasoningEffort`; NanoGPT also `maxOutput` and `omitTemperature`.
 * - OpenRouter: `upstreamModel`, `reasoning`, `allowanceRatio` and `maxOutput` (#1068), for a
 *   `:reasoning` slot; only `allowanceRatio` and `maxOutput` for a plain id whose model thinks
 *   unasked (#106), which keeps its own id and is sent no reasoning object. `omitTemperature` on either (#2904).
 *
 * Every other provider ignores them all.
 */
export interface SlotTuning {
  reasoningEffort?: VeniceReasoningEffort;
  maxOutput?: number;
  /** OpenRouter: the id to send in place of the slot's — its `:reasoning` marker stripped. */
  upstreamModel?: string;
  /** OpenRouter: the `reasoning` object to send. */
  reasoning?: { effort?: VeniceReasoningEffort; enabled?: true };
  /** OpenRouter: reasoning tokens to allow per output token (`maxTokensForSlot`). */
  allowanceRatio?: number;
  /**
   * The browser sent the per-slot `reasoning` map, so an absent effort means **send none**. Unset
   * for an older client, whose Venice slots keep {@link VENICE_DEFAULT_REASONING_EFFORT}.
   */
  fromSlotMap?: boolean;
  /**
   * NanoGPT, OpenRouter: the model's published list does not name `temperature` (Kimi K3 on NanoGPT
   * refuses one), so the body carries none. See {@link temperatureFor}.
   */
  omitTemperature?: boolean;
}

/** The `temperature` field for a slot's body: none where the browser said the model does not take it. */
export function temperatureFor(temperature: number, tuning?: SlotTuning): { temperature?: number } {
  return tuning?.omitTemperature ? {} : { temperature };
}

/**
 * A slot names a provider this instance cannot serve, or the operator config it
 * needs is missing/malformed. Callers map this to **400**, not 500 — the message
 * is operator-authored config guidance and is meant to be shown.
 */
export class ModelProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelProviderConfigError';
  }
}

/**
 * The hosted server itself lacks its `DEEPSEEK_API_KEY`. Unlike every other config error
 * this is not the caller's to fix, so callers answer 502 `provider-unavailable`, not 400.
 */
export class IncludedKeyMissingError extends ModelProviderConfigError {
  constructor() {
    super('Included AI models require DEEPSEEK_API_KEY to be configured');
    this.name = 'IncludedKeyMissingError';
  }
}

const DOCS_ANCHOR ='docs/configuration.md#local-ai-providers-for-deep-writer-self-hosted';

/**
 * Providers whose upstream is a server the **operator** runs, keyed lowercased.
 *
 * SSRF invariants — these are the whole reason a local provider is safe here, and
 * "let the client send its baseUrl" is the obvious future "improvement" that breaks
 * every one of them:
 *
 * - The base URL comes from `Deno.env` ONLY. No request field carries it and none
 *   may be added. A client-supplied URL turns every authenticated user into an
 *   arbitrary-origin POST proxy *inside the operator's Docker network*, with reach
 *   to `db:5432` and `kong:8000`.
 * - The slot's `modelId` only ever becomes the JSON body's `model` field. It is
 *   never interpolated into the URL path.
 * - Scheme allowlist: `http:` / `https:` (see {@link toChatCompletionsUrl}).
 * - Unset env + a local slot → throw, naming the env var. Never a fallback: an
 *   operator who does nothing gets no new egress at all.
 * - Accepted residual: upstream error bodies are echoed truncated to 200 chars.
 *   Against a *fixed operator-chosen* URL that is a debugging aid rather than a
 *   scanning primitive — and it stays true only because the URL is not variable.
 */
const LOCAL_PROVIDERS: Record<string, { label: string; baseUrlEnv: string; apiKeyEnv: string }> = {
  ollama: {
    label: 'Ollama',
    baseUrlEnv: 'OLLAMA_BASE_URL',
    apiKeyEnv: 'OLLAMA_API_KEY',
  },
  openaicompatible: {
    label: 'OpenAI-compatible provider',
    baseUrlEnv: 'OPENAI_COMPATIBLE_BASE_URL',
    apiKeyEnv: 'OPENAI_COMPATIBLE_API_KEY',
  },
};

/**
 * Normalise the five spellings operators actually write into a chat-completions URL:
 * `http://h:11434`, `http://h:11434/`, `…/v1`, `…/v1/`, `…/v1/chat/completions`.
 *
 * Rejects any scheme but http/https, and anything that is not a URL at all.
 */
export function toChatCompletionsUrl(base: string): string {
  const trimmed = (base || '').trim();
  if (!trimmed) {
    throw new ModelProviderConfigError('base URL is empty');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ModelProviderConfigError(`"${trimmed}" is not a valid URL`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ModelProviderConfigError(
      `only http:// and https:// base URLs are supported (got "${trimmed}")`,
    );
  }

  // Suffix matching is case-INSENSITIVE: `/V1` is a spelling operators paste, and a
  // case-sensitive `endsWith('/v1')` appended a second one — `http://h:11434/V1`
  // became `…/V1/v1/chat/completions`, a 404 with a baffling message. The operator's
  // own casing is preserved in what we send; the upstream server decides on it.
  const path = parsed.pathname.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(path)) {
    parsed.pathname = path;
  } else if (/\/v1$/i.test(path)) {
    parsed.pathname = `${path}/chat/completions`;
  } else {
    parsed.pathname = `${path}/v1/chat/completions`;
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function resolveLocalUpstream(providerKey: string): UpstreamTarget {
  const cfg = LOCAL_PROVIDERS[providerKey];

  // Defense in depth. `checkSlotProviders` is the gate; this makes the resolver
  // itself refuse to open local egress on a hosted instance even if a call site
  // ever forgets to run the gate first. Read at call time, never at module scope.
  if (Deno.env.get('SELF_HOSTED') !== 'true') {
    throw new ModelProviderConfigError(
      `${cfg.label} models are only available on self-hosted instances`,
    );
  }

  const rawBase = Deno.env.get(cfg.baseUrlEnv) || '';
  if (!rawBase.trim()) {
    throw new ModelProviderConfigError(
      `${cfg.label} is not configured on this server — set ${cfg.baseUrlEnv} on the functions container. See ${DOCS_ANCHOR}`,
    );
  }

  let url: string;
  try {
    url = toChatCompletionsUrl(rawBase);
  } catch (err) {
    throw new ModelProviderConfigError(
      `${cfg.baseUrlEnv} is invalid: ${(err as Error).message}. See ${DOCS_ANCHOR}`,
    );
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  // Optional — Ollama behind an authenticating proxy, or vLLM's --api-key. The
  // credential must belong to whoever owns the URL, so it comes from the
  // operator's env and NEVER from the request's X-API-Key (that header
  // unambiguously means "the OpenRouter key" at three call sites).
  const localKey = Deno.env.get(cfg.apiKeyEnv);
  if (localKey) headers['Authorization'] = `Bearer ${localKey}`;

  return { url, headers, bodyExtras: {} };
}

/**
 * Resolve a `<provider>:<modelId>` slot to its upstream endpoint.
 *
 * The switch is **exhaustive and throws on anything unknown** — that is the point.
 * The provider is lowercased first because `ModelService` mints `openaiCompatible:`
 * with a capital C while every comparison here is lowercase; that exact casing
 * mismatch has already been a real bug (see `core/models/text-model-providers.ts`).
 */
export function resolveUpstream(
  slot: string,
  opts: {
    /**
     * The author's own key for **this slot's** provider — OpenRouter's or Venice's.
     *
     * It used to mean "the OpenRouter key". Widening the meaning rather than adding a second
     * field is what keeps `callModel`, `callModelStream` and `runResearchAgents`
     * untouched: each already receives the slot beside the key, so the CALLER picks which key
     * belongs to it (`keyForSlot` in the router). A second field here would have had to be
     * threaded through their positional signatures instead. (There was a fourth,
     * `analyzeCliches`, until the cliché-index build moved into the browser.)
     *
     * Never forwarded to a local provider — see `resolveLocalUpstream`.
     */
    apiKey: string | null;
    openRouterPrefs?: Record<string, unknown>;
    /**
     * Venice and NanoGPT: the level the browser resolved for this slot (#107). Unset on Venice
     * sends {@link VENICE_DEFAULT_REASONING_EFFORT}, which is what the browser sends for a model
     * it has no list for. Unset on NanoGPT sends nothing: the browser leaves it unset for a model
     * it does not take to reason (by the list's flag, or a `:thinking` id before the list loads),
     * and for one that takes no effort.
     * Ignored by every other provider.
     */
    reasoningEffort?: VeniceReasoningEffort;
    /**
     * Everything else the browser resolved for this slot (#1064 slice 3): the OpenRouter id and
     * `reasoning` object, and whether the per-slot map was sent at all. Its `reasoningEffort`,
     * when set, wins over the option above.
     */
    tuning?: SlotTuning;
  },
): UpstreamTarget {
  const { provider, modelId } = parseModelSlot(slot);
  const effort = opts.tuning?.reasoningEffort ?? opts.reasoningEffort;

  switch (provider.toLowerCase()) {
    case 'openrouter': {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${opts.apiKey}`,
        'HTTP-Referer': 'https://creativewriter.dev',
        'X-Title': 'Creative Writer',
      };
      const bodyExtras: Record<string, unknown> = {};
      if (opts.openRouterPrefs && Object.keys(opts.openRouterPrefs).length > 0) {
        bodyExtras.provider = opts.openRouterPrefs;
      }
      // A `:reasoning` slot: the app's marker is not an OpenRouter suffix, so the browser sends
      // the real id to put in its place, and the reasoning object to send with it (#1064).
      // `bodyExtras` is assigned over the built body, so `model` here replaces the slot's.
      if (opts.tuning?.upstreamModel) bodyExtras.model = opts.tuning.upstreamModel;
      if (opts.tuning?.reasoning) bodyExtras.reasoning = opts.tuning.reasoning;
      return { url: 'https://openrouter.ai/api/v1/chat/completions', headers, bodyExtras };
    }

    case 'included': {
      let deepseekKey: string;
      try {
        deepseekKey = requireEnv('DEEPSEEK_API_KEY');
      } catch {
        // Same status + wording as setupBudgetContext's own check, so hoisting the
        // resolve into validateCommonBody does not change what a caller sees.
        throw new IncludedKeyMissingError();
      }
      return {
        url: 'https://api.deepseek.com/v1/chat/completions',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${deepseekKey}`,
        },
        // The reasoner slot's effort, as the browser rounded it to low/high/max (#1064 slice 4);
        // the router refuses any other level. No entry sends none, which DeepSeek runs at high.
        bodyExtras: deepseekRequestFields(
          modelId, isDeepseekReasoningEffort(effort) ? effort : undefined),
      };
    }

    case 'venice': {
      // The author's own key, forwarded from the browser exactly as OpenRouter's is. Venice
      // is OpenAI-shaped, so the one extra is `reasoning_effort` — the same field, at the same
      // level, that `VeniceApiService` sends for this model in the browser (#107). This used to
      // send nothing, so a DeepSeek model thought at its default `high` here, inside the
      // 600-800-token budgets of plan/research/analyze, while the browser capped it. Still no
      // `venice_parameters`: the browser sends none either, and the rule is the same model
      // answering the same way whichever surface called it.
      return {
        url: 'https://api.venice.ai/api/v1/chat/completions',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${opts.apiKey}`,
        },
        // A current client's map is read strictly: no effort means "Model default", so none is
        // sent (#921). An older client that sent no map keeps its own fallback.
        bodyExtras: effort ? { reasoning_effort: effort }
          : opts.tuning?.fromSlotMap ? {}
            : { reasoning_effort: VENICE_DEFAULT_REASONING_EFFORT },
      };
    }

    case 'nanogpt': {
      // The author's own key, forwarded from the browser like Venice's. The effort is the one
      // `NanoGptApiService` resolved: the nearest listed level, or the author's own for a reasoning
      // model that lists none. **No default here, unlike Venice:** the browser leaves it unset for a
      // model that does not reason or takes no effort, and on "Model default". A model that refuses
      // the field all the same is retried without it (`sendWithEffortFallback`, #2473).
      return {
        url: 'https://nano-gpt.com/api/v1/chat/completions',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${opts.apiKey}`,
        },
        bodyExtras: effort ? { reasoning_effort: effort } : {},
      };
    }

    case 'ollama':
      return resolveLocalUpstream('ollama');

    case 'openaicompatible':
      return resolveLocalUpstream('openaicompatible');

    default:
      throw new ModelProviderConfigError(
        `Unsupported model provider "${provider}" — Deep Writer slots must name a provider this instance can serve`,
      );
  }
}

// ---------------------------------------------------------------------------
// Provider gate — which providers may appear in a Deep Writer slot at all
// ---------------------------------------------------------------------------

/**
 * Providers a hosted instance can serve server-side.
 *
 * `openrouter`, `venice` and `nanogpt` are here because each is an ordinary remote HTTPS API
 * the function can reach with a key the author forwards. `gemini` and `claude` are not, and
 * cannot be: the app reaches those through browser-side proxies.
 */
const HOSTED_SLOT_PROVIDERS: readonly string[] = ['openrouter', 'included', 'venice', 'nanogpt'];

/** …plus the operator's own local servers, on self-hosted. */
const SELF_HOSTED_SLOT_PROVIDERS: readonly string[] = ['ollama', 'openaicompatible'];

/**
 * Lowercased providers allowed in a slot on this instance.
 *
 * Reads `SELF_HOSTED` at **call time**, never at module scope: the Deno test run
 * loads every function's tests into one process, and one of them sets
 * `SELF_HOSTED=true` while its module is evaluated.
 *
 * `included` deliberately stays in the self-hosted set. Dropping it would replace
 * `setupBudgetContext`'s precise 403 ("Included AI is not available on self-hosted
 * instances") — which designates itself the guard for a stale `included:` slot —
 * with a vague 400 from here. Shape and policy stay separate concerns:
 * `isValidModelSlot` checks the shape, this checks the policy, and the budget
 * guard owns the included-AI entitlement.
 */
export function allowedSlotProviders(): ReadonlySet<string> {
  const allowed = new Set(HOSTED_SLOT_PROVIDERS);
  if (Deno.env.get('SELF_HOSTED') === 'true') {
    for (const p of SELF_HOSTED_SLOT_PROVIDERS) allowed.add(p);
  }
  return allowed;
}

/**
 * Check every slot's provider against {@link allowedSlotProviders}.
 * Returns an error message for the first offending field, or null when all pass.
 */
export function checkSlotProviders(slots: Record<string, string>): string | null {
  const allowed = allowedSlotProviders();
  for (const [field, slot] of Object.entries(slots)) {
    const provider = parseModelSlot(slot).provider.toLowerCase();
    if (!allowed.has(provider)) {
      return `Model provider "${provider}" is not available on this instance (${field}). Allowed: ${[...allowed].sort().join(', ')}`;
    }
  }
  return null;
}

/**
 * Reasoning allowance, mirroring `REASONING_CONSTRAINTS` in
 * `src/app/core/models/model-variants.config.ts`.
 *
 * **A deliberate second copy**, like the `ApiErrorCode`/`ProviderErrorCode` wire contract:
 * an Edge Function cannot import from `src/`. Change one and change the other, or the same
 * Venice model gets a different budget depending on which surface called it — which is the
 * exact failure this padding exists to prevent.
 *
 * `npm run check:shared-constants` compares the two numerically and fails the build on a
 * difference, so this is a guarded duplicate rather than a hoped-for one. Add a row there
 * for any new pair — the check cannot discover one by itself.
 */
const REASONING_MIN_TOKENS = 1024;
const REASONING_MAX_TOKENS = 32_000;
/** Reasoning budget as a multiple of the output budget. Carried explicitly rather than folded
 *  away: the client's `calculateReasoningBudget` multiplies by it, and the two copies are equal
 *  today only BECAUSE it is 1. Writing `min(maxTokens, …)` here would make a future change to
 *  the client's ratio silently diverge instead of obviously so. */
const REASONING_RATIO = 1.0;

/**
 * The `max_tokens` to send for this slot.
 *
 * On Venice, `max_tokens` is **one shared budget**: hidden `<think>` tokens come out of the
 * same pool as the visible completion. Venice's own docs say so of the sibling field it now
 * prefers — `max_completion_tokens` is "an upper bound … including visible output tokens and
 * reasoning tokens" — and nothing in a slot id says whether the chosen model reasons.
 *
 * That is survivable on `/draft` and `/refine` (3000-32000 tokens of budget) and not on the
 * three small phases: planning, research and the analyzer get 1500 each (600-800 until 2026-10). A thinking model can
 * spend all of it before writing a visible word. `handlePlan` and `handleAnalyze` report a cut
 * (`truncated`) and the client warns the author, but a plan cut to nothing still yields no
 * research — the warning is how the author learns why.
 *
 * **Call it from any body you hand-build.** `callModel` and `streamToClient` apply it, but
 * they are not the only things that POST to a slot: `research-agent.ts` assembles its own body
 * and has to ask. A first version of this helper covered only the two shared callers while its
 * own comment claimed research was handled — which is worse than not padding at all, because it
 * reads as finished.
 *
 * So Venice slots get the same padding `withReasoningHeadroom` (`src/app/core/models/reasoning-policy.ts`) already
 * applies in the browser, for the same reason and by the same arithmetic. Harmless for a
 * non-reasoning model: it raises a ceiling, and cost follows tokens actually generated.
 *
 * **Not** `venice_parameters.disable_thinking`, which Venice does offer. Turning off a
 * model's reasoning is not this app's call to make — the browser path settled that — and
 * doing it on one surface only would be worse than either choice made consistently.
 *
 * **An OpenRouter `:reasoning` slot is padded by the ratio the browser sent** (`allowanceRatio`,
 * #1064 slice 3): OpenRouter spends a share of `max_tokens` on reasoning that grows with the
 * effort, so the browser — which owns that table — sends the reasoning tokens to allow per output
 * token, and the same 1024..32000 clamp applies. 1 at medium, which is the Venice arithmetic.
 * Without a ratio an OpenRouter slot is not padded, as before.
 */
export function maxTokensForSlot(slot: string, maxTokens: number, maxOutput?: number, allowanceRatio?: number): number {
  const provider = parseModelSlot(slot).provider.toLowerCase();
  if (provider === 'openrouter' && allowanceRatio !== undefined) {
    const padded = maxTokens + Math.max(
      REASONING_MIN_TOKENS,
      Math.min(Math.ceil(maxTokens * allowanceRatio), REASONING_MAX_TOKENS),
    );
    // Held to the model's listed `max_completion_tokens` where the browser sent it (#1068), as a
    // NanoGPT budget is below: the padding alone can ask a small model for more than it can write.
    return maxOutput !== undefined ? Math.min(padded, maxOutput) : padded;
  }
  if (provider !== 'venice' && provider !== 'nanogpt') return maxTokens;
  const scaled = Math.max(
    REASONING_MIN_TOKENS,
    Math.min(Math.ceil(maxTokens * REASONING_RATIO), REASONING_MAX_TOKENS),
  );
  // NanoGPT: the same padding, then the model's ceiling. The browser sends that ceiling per slot
  // (its `reasoning` map entry's `maxOutput`, or `nanoGptMaxOutputs` from an older client: the
  // model's published `max_output_tokens`, or its safe default when
  // the list says null), because the padding alone can push a request past it into a 400. Probed
  // 2026-10-08: reasoning tokens count against `max_tokens` (a 120 cap came back all reasoning,
  // `finish_reason: length`), so the padding is needed and the cap is what bounds it.
  if (provider === 'nanogpt' && maxOutput !== undefined) {
    return Math.min(maxTokens + scaled, maxOutput);
  }
  return maxTokens + scaled;
}

/**
 * The share of `max_tokens` OpenRouter's guide gives to thinking at `high`, in percent, and so the room a `:reasoning`
 * slot at `high` is retried at after a refusal for credit ({@link creditFallbackMaxTokens}). **Mirrored** as the constant
 * of the same name in `src/app/core/models/reasoning-policy.ts`, where the browser sizes its own retry:
 * `npm run check:shared-constants` compares the two.
 */
const OPENROUTER_HIGH_REASONING_SHARE_PERCENT = 80;

/**
 * The `max_tokens` to send again when OpenRouter refuses this slot's padded request for credit
 * (#1856), or `undefined` when it gets no second try. As in the browser (`openRouterReasoningRequest`):
 *
 * - **A plain OpenRouter slot** whose model thinks unasked: the browser sends it an
 *   `allowanceRatio` and no `reasoning` object (#106, #1847), so the room {@link maxTokensForSlot}
 *   adds was never asked for, and it is what made the request dearer. The fallback is the phase's own
 *   budget, the size it had before that room existed.
 * - **A `:reasoning` slot at `high`**: the room at high's own share. A model OpenRouter gives no thinking
 *   budget is sent more than that (#2900), and this is the size it had before. Any other `:reasoning` slot
 *   never had a smaller one, and is not retried.
 *
 * Nothing is retried where the fallback is no smaller (`sendWithCreditFallback`): a plain slot with no
 * ratio, a padded total a model ceiling held at or below it, and a slot at `high` whose ratio already is
 * that share's (an older client, a model with a budget, a lower level the browser rounded up).
 *
 * **Call it beside `maxTokensForSlot` from any body you hand-build** and send through
 * `sendWithCreditFallback`, as `callModel`, `streamToClient` and `research-agent.ts` do.
 */
export function creditFallbackMaxTokens(slot: string, maxTokens: number, tuning: SlotTuning): number | undefined {
  if (slotProvider(slot) !== 'openrouter') return undefined;
  if (!tuning.reasoning) return maxTokens;
  if (tuning.reasoning.effort !== 'high') return undefined;
  const ratio = OPENROUTER_HIGH_REASONING_SHARE_PERCENT / (100 - OPENROUTER_HIGH_REASONING_SHARE_PERCENT);
  return maxTokensForSlot(slot, maxTokens, tuning.maxOutput, ratio);
}

/**
 * Call a model (non-streaming). Used for planning + analyzer.
 * Accepts a systemPrompt + userContent pair (always builds a 2-message array).
 */
export async function callModel(
  modelSlot: string,
  systemPrompt: string,
  userContent: string,
  config: { maxTokens: number; temperature: number } & SlotTuning,
  apiKey: string | null,
  openRouterPrefs?: Record<string, unknown>,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<CallModelResult> {
  const { modelId } = parseModelSlot(modelSlot);

  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userContent },
  ];

  const target = resolveUpstream(modelSlot, { apiKey, openRouterPrefs, tuning: config });
  const send = (maxTokens: number): Promise<Response> => {
    const body: Record<string, unknown> = {
      model: modelId,
      messages,
      max_tokens: maxTokens,
      ...temperatureFor(config.temperature, config),
      stream: false,
    };
    // AFTER the body is built — bodyExtras overwrites `model` for `included:` slots.
    Object.assign(body, target.bodyExtras);
    return fetchWithTimeout(target.url, {
      method: 'POST',
      headers: target.headers,
      body: JSON.stringify(body),
      timeout: timeoutMs,
      signal,
    });
  };

  let effortRefused = false;
  // NanoGPT refused the slot's `reasoning_effort`: once more without it (#2473).
  const sendOrDropEffort = async (maxTokens: number): Promise<Response> => {
    const sent = await sendWithEffortFallback(slotProvider(modelSlot), target, () => send(maxTokens), signal);
    effortRefused ||= sent.effortRefused;
    return sent.response;
  };

  // Refused for credit at the room OpenRouter's thinking was given: once more with less of it (#1856, `creditFallbackMaxTokens`).
  const { response, maxTokens: sentMaxTokens } = await sendWithCreditFallback(
    sendOrDropEffort,
    maxTokensForSlot(modelSlot, config.maxTokens, config.maxOutput, config.allowanceRatio),
    creditFallbackMaxTokens(modelSlot, config.maxTokens, config),
    signal,
  );

  if (!response.ok) {
    // Classified here, where the status still exists. The cap lives in the classifier.
    throw classifyUpstreamFailure(response.status, await response.text(), 'Model API error', modelSlot);
  }

  const data = await response.json() as {
    choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
    usage?: { prompt_tokens: number; completion_tokens: number };
  };

  const finishReason = data.choices?.[0]?.finish_reason || null;

  return {
    content: data.choices?.[0]?.message?.content || '',
    inputTokens: data.usage?.prompt_tokens || 0,
    outputTokens: data.usage?.completion_tokens || 0,
    cachedInputTokens: cachedTokensOf(data.usage),
    finishReason,
    sentMaxTokens,
    effortRefused,
  };
}

/**
 * Self-hosted model servers (by chat-completions URL) that refused `stream_options` on this
 * isolate and then streamed without it (#2260). Later requests on the same isolate leave the field
 * out for them. A self-hosted worker lives 150 s at most (`main/index.ts`), so each new one is
 * refused once and learns it again: one cheap round trip. Per server, not per model, as the browser's
 * `refusesStreamOptions` is (#108).
 *
 * Only `ollama:` and `openaiCompatible:` URLs are added: they are the operator's own server, one
 * per instance. OpenRouter, Venice and NanoGPT are retried the same way but never remembered,
 * because their URL is shared by every author on a hosted isolate and one odd answer must not
 * turn usage off for all of them.
 */
const refusesStreamOptions = new Set<string>();

/**
 * A 4xx whose body names the usage flag: the key, or its leaf alone ("unknown field
 * include_usage"). A 5xx is the server failing, not refusing, and is never retried. Nor are a
 * timeout (408) or a rate limit (429): a server that echoes the request into its error body would
 * match, and the retry could then succeed for an unrelated reason.
 *
 * **Mirrored** from `refusesStreamOptionsField` in `src/app/core/services/openai-compatible-api.service.ts`
 * (#108): an Edge Function cannot import from `src/`. `npm run check:shared-constants` compares the
 * two `return` expressions verbatim, so change both or neither.
 */
function refusesStreamOptionsField(status: number, body: string): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429
    && /stream_options|include_usage/i.test(body);
}

/**
 * Call a model with streaming. Writes content chunks to the supplied SSE
 * writer as they arrive. Returns the accumulated content + usage at the end.
 */
export async function streamToClient(
  writer: WritableStreamDefaultWriter,
  modelSlot: string,
  systemPrompt: string | null,
  userContent: string,
  messages: Array<{ role: string; content: string }> | null,
  config: { maxTokens: number; temperature: number } & SlotTuning,
  apiKey: string | null,
  openRouterPrefs?: Record<string, unknown>,
  timeoutMs = 120_000,
  signal?: AbortSignal,
  preview = false,
): Promise<CallModelResult> {
  const { modelId } = parseModelSlot(modelSlot);

  const requestMessages = messages || [
    ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
    { role: 'user', content: userContent },
  ];

  const target = resolveUpstream(modelSlot, { apiKey, openRouterPrefs, tuning: config });
  const provider = slotProvider(modelSlot);
  const post = (maxTokens: number, askUsage: boolean): Promise<Response> => {
    const body: Record<string, unknown> = {
      model: modelId,
      messages: requestMessages,
      max_tokens: maxTokens,
      ...temperatureFor(config.temperature, config),
      stream: true,
      // Asked for, and dropped only for a server that refuses it (#2260, the server twin of #108's
      // `refusesStreamOptions` in `openai-compatible-api.service.ts`). Ollama, vLLM and LM Studio
      // accept it; a bare llama.cpp shim may 400 naming it. Such a refusal is sent once more
      // without the field (`send` below), and a self-hosted server that then streams is
      // remembered for the isolate. Without it the phase's token counts read 0, which costs
      // nothing: `trackUsageIfIncluded` is a no-op for non-`included:` slots, and an
      // `included:` slot always asks and is never retried, since DeepSeek's usage is billed.
      //
      // Venice accepts it too — checked against Venice's own API reference rather than
      // assumed, because that schema is `additionalProperties: false` and so REJECTS an
      // unknown field instead of ignoring it. Every field this body sends is in it.
      ...(askUsage ? { stream_options: { include_usage: true } } : {}),
    };
    // AFTER the body is built — see UpstreamTarget.bodyExtras.
    Object.assign(body, target.bodyExtras);
    return fetchWithTimeout(target.url, {
      method: 'POST',
      headers: target.headers,
      body: JSON.stringify(body),
      timeout: timeoutMs,
      signal,
    });
  };
  // The usage retry lives inside `send`, so `sendWithCreditFallback`'s credit retry wraps it and
  // the two stay independent: each `send` gets its own refusal check.
  const send = async (maxTokens: number): Promise<Response> => {
    if (provider !== 'included' && refusesStreamOptions.has(target.url)) return post(maxTokens, false);
    const response = await post(maxTokens, true);
    if (response.ok || provider === 'included') return response;
    // A clone, so the caller can still read and classify the first response when it is not a refusal.
    if (!refusesStreamOptionsField(response.status, await response.clone().text())) return response;
    // The first response is spent: release its body before the retry.
    await response.body?.cancel().catch(() => { /* already read */ });
    if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    console.warn(`[model-calling] ${provider} server refused stream_options (HTTP ${response.status}); retrying without it — token counts will read 0`);
    const retry = await post(maxTokens, false);
    // Remembered only when the retry goes through: one failing for another reason proves nothing.
    if (retry.ok && SELF_HOSTED_SLOT_PROVIDERS.includes(provider)) refusesStreamOptions.add(target.url);
    return retry;
  };

  let effortRefused = false;
  // The same for a stream: NanoGPT refuses `reasoning_effort` before any byte of it (#2473).
  const sendOrDropEffort = async (maxTokens: number): Promise<Response> => {
    const sent = await sendWithEffortFallback(slotProvider(modelSlot), target, () => send(maxTokens), signal);
    effortRefused ||= sent.effortRefused;
    return sent.response;
  };

  // A refusal for credit comes before any byte is streamed, so the retry writes nothing twice (#1856).
  const { response, maxTokens: sentMaxTokens } = await sendWithCreditFallback(
    sendOrDropEffort,
    maxTokensForSlot(modelSlot, config.maxTokens, config.maxOutput, config.allowanceRatio),
    creditFallbackMaxTokens(modelSlot, config.maxTokens, config),
    signal,
  );

  if (!response.ok) {
    throw classifyUpstreamFailure(response.status, await response.text(), 'Model API error', modelSlot);
  }

  if (!response.body) {
    // A 2xx with nothing to read: upstream answered, and the answer is unusable.
    throw new UpstreamError('provider-unavailable', 'Empty response body from model API', 502);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulatedContent = '';
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let finishReason: string | null = null;

  while (true) {
    if (signal?.aborted) {
      try { await reader.cancel(); } catch { /* ignore */ }
      return { content: accumulatedContent, inputTokens, outputTokens, cachedInputTokens, finishReason, sentMaxTokens, effortRefused };
    }
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      const data = line.slice(6);
      try {
        const parsed = JSON.parse(data);
        if (parsed.usage) {
          inputTokens = parsed.usage.prompt_tokens || 0;
          cachedInputTokens = cachedTokensOf(parsed.usage);
          outputTokens = parsed.usage.completion_tokens || 0;
        }
        if (parsed.choices?.[0]?.finish_reason) {
          finishReason = parsed.choices[0].finish_reason;
        }
        const delta = parsed.choices?.[0]?.delta;
        if (delta?.content) {
          accumulatedContent += delta.content;
          const ok = await sendContentChunk(writer, delta.content, preview);
          if (!ok) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return { content: accumulatedContent, inputTokens, outputTokens, cachedInputTokens, finishReason, sentMaxTokens, effortRefused };
          }
        }
      } catch { /* ignore parse errors */ }
    }
  }

  return { content: accumulatedContent, inputTokens, outputTokens, cachedInputTokens, finishReason, sentMaxTokens, effortRefused };
}
