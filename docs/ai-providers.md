# AI Provider Configuration

CreativeWriter supports multiple AI providers. You configure them in **Settings** within the app. Each provider requires an API key and has its own set of parameters.

## Providers

### OpenRouter

Aggregated access to hundreds of AI models from multiple providers.

| Field | Type | Default |
|-------|------|---------|
| `apiKey` | string | — |
| `model` | string | — |
| `temperature` | number | `0.7` |
| `topP` | number | `1.0` |
| `enabled` | boolean | `false` |
| `zeroDataRetention` | boolean | `true` |
| `denyDataCollection` | boolean | `true` |
| `ignoredProviders` | string[] | `[]` |

Privacy controls (`zeroDataRetention`, `denyDataCollection`, `ignoredProviders`) filter which upstream providers handle your requests. Entries of `ignoredProviders` that name no provider (kept as `null` by earlier builds) are dropped when settings load or are imported, and are never sent.

`temperature` and `topP` are left out of a request when the model's own entry in OpenRouter's model list does not name them (`supported_parameters`). A model that lists no parameters is sent both. Settings says so beside the two fields. A Deep Writer run follows the same list for `temperature`; it never sends `topP`.

**Models only the Batch API serves are left out** (#2901). Each row of OpenRouter's list names the API paths that serve it (`endpoints`). One that does not name `/api/v1/chat/completions`, the only path the app calls, is not offered, and neither is a "(Reasoning)" entry of it. The `endpoints` decide, not a `:batch` ending, and a row that names none stays. Such a model picked earlier stays picked, with a note under the picker that it cannot be used here; a favourite of it stays in the list with the same note. A call with it is refused before anything is sent (`model-batch-only`), and its entry in the AI log says so. Until the list has loaded the app cannot tell, so a call made before that still goes out and brings back OpenRouter's own error.

**One-click connection (hosted only):** On the hosted version, you can click "Connect with OpenRouter" to authenticate via OAuth PKCE and receive an API key automatically — no manual copy-paste needed. This option is hidden on self-hosted deployments (which typically lack the HTTPS on port 443/3000 that OpenRouter requires for callbacks).

API requests include `X-Title: Creative Writer` and `X-OpenRouter-Categories: creative-writing` headers for app attribution.

### Google Gemini

Direct access to Google's Gemini models.

| Field | Type | Default |
|-------|------|---------|
| `apiKey` | string | — |
| `model` | string | `gemini-3.5-flash-lite` |
| `temperature` | number | `0.7` |
| `topP` | number | `1.0` |
| `enabled` | boolean | `false` |
| `contentFilter` | object | All categories set to `BLOCK_NONE` |

`temperature` and `topP` are sent to older Gemini models only. Google no longer uses them on Gemini 3.5 Flash and later, so requests to those models leave them out. Settings says so beside the two fields.

Content filter categories: `harassment`, `hateSpeech`, `sexuallyExplicit`, `dangerousContent`, `civicIntegrity`. Each accepts: `BLOCK_NONE`, `BLOCK_ONLY_HIGH`, `BLOCK_MEDIUM_AND_ABOVE`, `BLOCK_LOW_AND_ABOVE`.

### Claude (Anthropic)

Direct access to Anthropic's Claude models.

| Field | Type | Default |
|-------|------|---------|
| `apiKey` | string | — |
| `model` | string | `claude-3-5-sonnet-20241022` |
| `temperature` | number | `0.7` |
| `topP` | number | `1.0` |
| `topK` | number | `0` |
| `enabled` | boolean | `false` |

### Ollama

Local AI models via Ollama.

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `baseUrl` | string | `http://localhost:11434` | |
| `model` | string | — | |
| `temperature` | number | `0.7` | |
| `topP` | number | `1.0` | |
| `maxTokens` | number | `2000` | Ollama `num_predict`. Applies to codex/research/summary calls only — **beat generation computes its own** from the beat's word count and never reads this. |
| `contextWindow` | number | `0` | Ollama `num_ctx`. **0 = omit the parameter**, so the server's default applies. See the warning below. |
| `requestTimeoutSeconds` | number | `300` | Deadline for the non-streaming calls that have one (codex state tracking, scene summaries/titles, codex assist, illustration prompts). **0 = no limit.** Beat generation is never timed out. |
| `enabled` | boolean | `false` | |

**`contextWindow` is the setting to reach for when local beats come back empty.**
Ollama's default context window is **4096 tokens and it silently truncates the prompt to fit**
([docs](https://docs.ollama.com/context-length)). Beat generation reserves at least 3000 tokens for
output, which leaves roughly a thousand for the story context, glossary and current scene — so the
model receives a prompt with most of the story cut out of it, and often answers with nothing.

Raise it here (16384 is a reasonable starting point), and — **for Deep Writer, required** — on the
server with `OLLAMA_CONTEXT_LENGTH=16384` / a Modelfile `PARAMETER num_ctx`. The two are not
interchangeable: the Deep Writer pipeline runs server-side against Ollama's OpenAI-compatible `/v1`
endpoint, which has no `options.num_ctx`, so the field above never reaches it. See
[Local AI Providers for Deep Writer](configuration.md#local-ai-providers-for-deep-writer-self-hosted).
Do not simply set it to the model's
advertised maximum: a 128k window either fails to allocate on consumer hardware or spills to system
RAM and runs an order of magnitude slower. The app deliberately does not auto-derive it for that
reason.

**Strict-JSON requests.**
Seven features need the model to answer with a JSON object rather than prose: codex state
tracking, codex AI-generate, character flesh-out, reference-document import, story-codex bootstrap,
story planning, and the illustration prompt distiller. For those calls — and only those — the app
adds Ollama's top-level [`format: "json"`](https://docs.ollama.com/capabilities/structured-outputs)
to the request, which grammar-constrains decoding so the output can only be a well-formed JSON
object. This is what makes a reasoning model usable for them: a `<think>` preamble or a ``` fence
becomes impossible rather than merely discouraged, so the `Model did not return valid JSON` failure
goes away.

It is **not configurable**, and it is never sent for prose calls (beat generation, scene titles and
summaries, codex Field-Fill, scene chat, Selection Rewrite) — constraining those would turn a paragraph
into a JSON object. Confirm which calls asked for it in the AI log: the request details show
`jsonMode`.

**Included AI honours it too** (#100). The same calls send DeepSeek's `response_format:
{"type": "json_object"}` through the `premium` function, which forwards it only when one of the
messages contains the word "json": DeepSeek refuses JSON mode with a 400 otherwise, so such a call goes
unconstrained, as before (the function logs that it dropped it). It works with thinking on and off
(probed 2026-12-21). A reply DeepSeek blanked to whitespace because the model would not write JSON is
reported as an empty answer, not as "raise Max Tokens". Every other provider ignores the flag and is
held to JSON by the prompt alone.

If a model behaves worse under the constraint (a weak model that ignores the "respond in JSON"
instruction can emit whitespace until it hits Max Tokens; the app reports that as a JSON-mode
failure rather than telling you to raise the limit), the escape hatch is the **OpenAI-Compatible**
provider, which sends no such field — point its `baseUrl` at `http://localhost:11434` and pick the
same model. Do this **together with a server-side context window** (`OLLAMA_CONTEXT_LENGTH=16384`,
or a Modelfile `PARAMETER num_ctx`): that provider has no `contextWindow` field, so switching to it
otherwise drops you back to Ollama's silently-truncating 4096-token default described above.

**Reaching Ollama from the browser:**

- **Self-hosted Docker (HTTP):** `http://localhost:11434` or `http://<LAN-IP>:11434` works directly. The Docker nginx build allows plain `http:` in `connect-src`, so the browser will not block the request.
- **Hosted SaaS (creativewriter.dev) or self-hosted behind an HTTPS reverse proxy:**
  - `http://localhost:11434` / `http://127.0.0.1:11434` **works** — loopback is a potentially-trustworthy origin, so mixed-content rules permit it, and `public/_headers` allows those two sources in `connect-src`. Ollama must run on the same machine as the browser.
  - `http://<LAN-IP>:11434` is **blocked and cannot be unblocked from our side**: mixed-content rules refuse plain HTTP from an HTTPS page regardless of CSP. Expose Ollama over HTTPS via a tunnel (Cloudflare Tunnel, ngrok) or an nginx reverse proxy with a TLS cert, then enter the `https://` URL. The app names this case specifically rather than reporting a generic connection failure — the request never leaves the browser, so the server is not where to look. Four surfaces say it, in the order an author meets them: an inline hint under the Base URL field once typing settles (`settings.api.insecureEndpointHint`), the connection test (`settings.api.insecureEndpointBlocked`), the model dropdown itself, and a failed generation (`providerError.insecure-endpoint`). The first two are suppressed against each other, so only one of them is ever on screen. The dropdown's line covers every screen that loads its own model list — scene chat, story research, AI rewrite, the story wizard — where an empty list would otherwise be the only symptom; it is **text only** (no button), because most of those selectors live inside modal overlays where navigating to Settings would mean dismissing first. It appears only when the list is empty *and* a provider load failed, and it replaces the "No AI provider configured" hint, which is untrue in that case. That line is **not specific to this failure** — see *Why a model list is empty* below.
  - **Nothing is requested from such an address.** Test Connection is disabled while either field holds one (Ollama and OpenAI-Compatible alike), with the same text as its tooltip; the gate closes on the same debounce as the hint, so a click in the moment right after pasting a URL still runs and reports the failure, and correcting a bad URL leaves the button disabled until that debounce settles. `ModelService.loadOllamaModels()` / `loadOpenAICompatibleModels()` return an empty list without fetching, which covers the auto-load-on-type and the **Load Models** button — those swallow failures into an empty list, so an ungated request there fails silently. That check reads the live URL rather than the debounced flag.
  - **This is a prediction, and it can be wrong.** A browser told to allow insecure content for the origin (Chrome's site permission, or `--unsafely-treat-insecure-origin-as-secure`) *can* reach a plain-HTTP LAN server. Such a setup is blocked in Settings by the above, while generation is not pre-gated and would still work. If that combination ever needs supporting, the fix is an explicit "I know what I'm doing" escape rather than loosening the classification, which is correct for every default browser.
- On the Ollama side (any case), set `OLLAMA_HOST=0.0.0.0:11434` so it binds to all interfaces and `OLLAMA_ORIGINS=*` so it accepts cross-origin requests from the app.

### OpenAI-Compatible

Any OpenAI-compatible API endpoint (LM Studio, vLLM, text-generation-webui, etc.).

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `baseUrl` | string | `http://localhost:1234` | |
| `apiKey` | string | — | |
| `model` | string | — | |
| `temperature` | number | `0.7` | |
| `topP` | number | `1.0` | |
| `maxTokens` | number | `2000` | |
| `requestTimeoutSeconds` | number | `300` | As for Ollama above. **0 = no limit.** Beat generation is never timed out. |
| `enabled` | boolean | `false` | |

There is no `contextWindow` here: the context length of an OpenAI-compatible server is set on the
server (LM Studio's model load settings, vLLM's `--max-model-len`), not per request. That applies to
Deep Writer too, where it is the **only** control — and where the `apiKey` above does not apply
either: the pipeline runs server-side and authenticates with the operator's
`OPENAI_COMPATIBLE_API_KEY`, never with a browser-side credential. See
[Local AI Providers for Deep Writer](configuration.md#local-ai-providers-for-deep-writer-self-hosted).

**Reaching the server from the browser** works exactly as described for Ollama above, and is
enforced by the same code: loopback over plain HTTP is fine from the hosted app, a plain-HTTP LAN
address is not, and all four surfaces listed above say so specifically.

**Token counts on a strict server.** A streamed request asks for real token counts with
`stream_options: { include_usage: true }`. A server that refuses the unknown field (a 4xx whose
body names `stream_options` or `include_usage`) is asked once more without it. When that works, the
app remembers the server, by base URL, until the page is reloaded, and stops sending the field to
it. Its token counts are then estimated. The memory is per server, not per model, so a gateway
that fronts several backends loses usage for all of them once one refuses (#108).
Deep Writer does the same on the server for `OPENAI_COMPATIBLE_BASE_URL` and `OLLAMA_BASE_URL`
(#2260); see [Local AI Providers for Deep Writer](configuration.md#token-counts-on-a-strict-server).

### Venice

Uncensored-first cloud models through Venice's OpenAI-compatible API, called **directly from the
browser** (Venice is CORS-open) — no Edge Function and no Supabase in the path.

| Field | Type | Default |
|-------|------|---------|
| `apiKey` | string | — |
| `model` | string | — |
| `temperature` | number | `0.7` |
| `topP` | number | `1.0` |
| `enabled` | boolean | `false` |

One key and one switch cover text and images. Every text call sends the one **Reasoning effort**
(see [below](#reasoning-effort)) as Venice's `reasoning_effort`, rounded down to a level the model
lists. Until #1064 the level was this block's own `reasoningEffort` field; a stored or exported
one is read once and moved.

### NanoGPT

One key for hundreds of other vendors' models through NanoGPT's OpenAI-compatible API
(`https://nano-gpt.com/api/v1`), called **directly from the browser** (CORS `*`) like Venice — no
proxy, no migration, no Supabase egress.

| Field | Type | Default |
|-------|------|---------|
| `apiKey` | string | — |
| `model` | string | — |
| `temperature` | number | `0.7` |
| `topP` | number | `1.0` |
| `enabled` | boolean | `false` |

- **Device-only**, like every provider block: never synced to Supabase.
- **One key and one switch** cover text, images and Clips.
- **The model list is NanoGPT's catalogue as listed**: `X` and `X:thinking` are separate rows. Every
  row shows its pay-as-you-go price; rows a NanoGPT subscription includes carry an "In subscription"
  badge. A row in a shape the app cannot read is left out and named in one log line; the rest of the
  list loads (#2694).
- **The connection test** is an authenticated `POST /api/check-balance` and shows the balance,
  because the model list answers any key.
- **Reasoning effort** goes to every reasoning model that takes one, because NanoGPT runs a model sent
  none at `high`: the one [Reasoning effort](#reasoning-effort), rounded to the levels the model lists,
  or as is for one that lists none. Reasoning tokens count against `max_tokens`, so the request is
  padded and then clamped.
- **Some reasoning models take no effort** (#2473), and think at NanoGPT's own level, which can be longer
  than the author's setting asks:
  - One whose `supported_parameters` leaves `reasoning_effort` out is sent none (133 of 447 reasoning rows
    on 2026-12-25). An empty or missing list counts as unknown, and the effort is sent.
  - One that refuses it all the same (HTTP 400, `error.code: unsupported_parameter` naming the field;
    `anthropic/claude-sonnet-4.5:thinking` does, though its list names it) is sent the request once more
    without it. The browser then sends that model none until the page is reloaded. Any other 400 fails
    as it is. The AI log keeps one entry, with no effort on it.
- **Temperature and Top P follow the model's declared sampling list** (`sampling_parameters`, when its
  `status` is `declared`): a field the model does not list is left out, and a listed range is held to.
  Kimi K3 lists neither and answers 400 (`param: temperature`, then `top_p`) to either (probed
  2026-12-13), so it gets neither. A `partial` or `unknown` list, or a list not yet loaded, sends both
  as before.
- **An empty prepaid balance** (HTTP 402) reads as "top up at the provider", not as a bad key
  (`provider-balance-low`).
- **Upscale** (the Studio's ⋮ menu, #1531) runs on the same key: NanoGPT's SeedVR2 at 2K or 4K, $0.01, called
  directly. Upscalers never appear in the model list.
- **Clips** run on the same key and switch: its image-to-video and text-to-video models appear in the
  Video picker (see *Video (Clips)* below).
- **Deep Writer** runs NanoGPT slots too: the key travels as `X-NanoGPT-Key`, and the browser sends
  each slot's output ceiling, because the server has no model list. It also marks a slot whose model
  refuses `temperature` (`omitTemperature: true`), and the phases then send none. A refused
  `reasoning_effort` is retried without it inside the same invocation
  (`_shared/nanogpt-effort-refusal.ts`), and the phase's answer says `effortRefused: true`, so the
  browser stops sending it to the later phases.

## Reasoning effort

One setting, `Settings.reasoningEffort`, says how hard a reasoning model thinks, on every provider
that can be told (#1064). It sits in **Settings → AI Models → Model selection**, beside the global
model choices, because it is no one provider's.

| Value | Meaning |
|-------|---------|
| `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | the level, as the providers spell it |
| `'default'` (**Model default**) | send nothing; each model chooses, which can be slow |

Default `medium`. **Per device**, like the Venice field it replaced: never synced to Supabase, and
carried in a settings export. A missing or unreadable value reads as `medium`.

| Provider | What is sent |
|----------|--------------|
| Venice | `reasoning_effort`, rounded **down** to a level the model lists (`none` only if asked and listed) |
| NanoGPT | the same, to a reasoning model that takes one (see [NanoGPT](#nanogpt)) |
| OpenRouter | for a `:reasoning` model id only (the opt-in): the marker is stripped and `reasoning: { effort }` sent, rounded down to the model's `reasoning.supported_efforts` from the OpenRouter model list once it has loaded, or `{ enabled: true }` on Model default. `none` sends `minimal`. `max_tokens` grows with the effort sent, so the answer keeps its own budget, and is held to the model's listed `top_provider.max_completion_tokens` (#1068). Where that ceiling bites, the effort's share of the smaller total goes to thinking, so the answer can get less than it asked for at high effort: a shorter answer, not a refused request. Which models have a `:reasoning` entry follows OpenRouter's own list: a row that names `reasoning` among its `supported_parameters` and is served by chat completions, plus the models that had one before the list decided it (#2861). OpenRouter gives some models no thinking budget: their row names `supported_efforts` but not `supports_max_tokens` (Claude 5 and later). From `high` up, such an entry gets the full allowance described below for plain ids, and on Model default the allowance of the model's own default effort, at least medium. The entries from before the list decided it, GPT-5.5 Pro included, get that allowance too, but only where your own setting is `high` or above (#2900): on Model default they keep medium's, and where a lower setting is rounded up to `high` because the model takes nothing less (DeepSeek V4), they keep `high`'s own share. A plain id whose listing says it thinks unasked (`reasoning.default_enabled` or `mandatory`; Kimi K3.1 Pro at `default_effort: max`) is sent no reasoning object but gets the allowance of that default effort, held to the same ceiling, so it does not spend a flat budget thinking and write nothing (#106). From `high` up that is the full allowance, the room `xhigh` and `max` get, because a model sent nothing is given no thinking budget, and an adaptive-only model (Claude Sonnet 5, which thinks at `high` unasked) has none even when sent one. At 80% a Sonnet 5 beat rewrite came back cut at `max_tokens` (#2188: 15000 → 35000 for a 3000-token answer, up to ~$0.20 more output on a call that thinks that long; billing follows the tokens generated. The larger ceiling is held against the balance first, so a low balance reaches the credit retry below sooner). This applies to the in-browser calls, the tool loop and Deep Writer, whose slot is sent only the ratio, `{ allowanceRatio, maxOutput? }`, and goes as named. OpenRouter prices a request at its `max_tokens` before running it, so that room can tip a low balance into a 402: refused with `limit_source: openrouter_credits`, the request goes once more, smaller: at what the refusal says the account can afford ("can only afford N") where that is more than the caller's own ask, else at that ask, the size it had before the room existed (`sendWithCreditFallback`; a tool loop's later rounds start at the size that went through). A `:reasoning` entry at `high` with the full allowance goes once more the same way, down to the allowance of `high`'s own share and still thinking (#2900); at any other level it is not retried. Deep Writer's server does the same for every phase, plan, research, draft, analyze and refine, inside the same invocation, and each research agent's later rounds start at the size that went through (its copy is `_shared/openrouter-credit-fallback.ts`, #1856); a refusal still standing there is `provider-balance-low` through `classifyUpstreamFailure`, the affordable-figure case included. A refusal for credit that still stands, retried or not, reaches the author as `provider-balance-low`, the copy NanoGPT's 402 has (`openRouterHttpFailure`), unless only that request is too dear for a balance that is not spent (`reason: weight_exceeds_budget`, or a refusal naming what the account can afford): that one stays uncoded, so the card keeps OpenRouter's own sentence. In the browser, the in-flight budget's 402 stays uncoded too |
| Included | `deepseek-reasoner` only: `reasoning_effort`, rounded **down** to DeepSeek's three real levels `low`, `high`, `max`, so the default `medium` sends `low`, as Venice's copy of the model gets. Model default sends nothing, which DeepSeek runs at `high`; a call asking `'off'` sends `low`. `deepseek-chat` runs with thinking off and gets nothing. The premium route refuses any other value with a 400 (#1064 slice 4; probed 2026-11-12: `low` thinks least, `max` most) |
| Claude, Gemini, Ollama, OpenAI-compatible | nothing yet |

The rules live in one place, `src/app/core/models/reasoning-policy.ts`. A call whose answer needs no
thinking (a scene title) passes `reasoning: 'off'` through `DirectAiCallService`, and each transport
sends as little as the model allows. Deep Writer's Edge Function gets the browser's per-slot
resolution in one per-slot `reasoning` map: a Venice slot on Model default gets no field
(#921), an OpenRouter `:reasoning` slot is sent its real id, its effort and an allowance
sized to it, and an Included `deepseek-reasoner` slot its DeepSeek level. The tool-assisted
beat loop sends Included no model id, so it runs `deepseek-chat` and gets no level (#885).

## Why a model list is empty

Every model-list loader in `ModelService` swallows its failure into an empty array. That is
deliberate — one dead provider must not empty the dropdown for the others — but it means the
emission alone cannot distinguish "the server is down", "the key was rejected", "the browser
refused to send it" and "this provider genuinely has no models".

So the loaders record the outcome on a side channel, `ModelService.modelLoadStatus$` (with the
synchronous `getModelLoadStatuses()` for a consumer already inside a render pass). Per provider:
`loading` | `loaded` (with a count) | `failed` — and a failure carries a `ProviderErrorCode`, so
display sites translate it via `providerError.<code>` instead of showing English. What the loaders
*emit* is unchanged; nothing rejects.

Two surfaces read it, both through the same pure `explainEmptyModelList()`, and **both only when
the list they are explaining is empty**. A partial list is not an error state: naming one dead
provider next to a working 300-model dropdown replaces a true statement with an alarming one.

- the shared **model selector**, for the one-line hint above an empty dropdown, and
- **Settings → AI Models**, whose "Load models" error line used to be one hardcoded English
  sentence about API keys regardless of what actually went wrong.

`insecure-endpoint` outranks any other failure when several providers are broken at once: it is
the only one whose remedy is unambiguous and entirely in the author's hands, and the only one
where nothing was ever sent. Only providers that could have contributed are considered —
Replicate is an image provider, so a broken Replicate key is never the reason a *text* list is
empty — and a status is dropped once its provider is no longer configured, so a stale failure
cannot be reported as the reason for a list it no longer belongs to.

**One row of an unexpected shape costs that row, not the list** (#2694, #2705). A row that throws, or has no text for its
id, is left out and named in one log line; a name, description, price or token count of a new type counts as not listed.
An answer that holds no list, or rows with none readable, is `failed`; an empty list is `loaded` with a count of 0.

**A superseded load never wins.** Editing a key or a base URL while a fetch is in flight starts a
second, independent fetch (they are deduped by `provider:credential`, so the new one is not folded
into the old), and nothing orders their completions — the browser may settle the *older* one last.
Each load therefore claims a generation, and a settled response writes its models and its status
only while it still holds the current one; disabling a provider or skipping an unreachable
endpoint claims a generation too, since both mean "what is in flight is no longer what was asked
for". A superseded failure is still logged (marked `(superseded)`) — it did happen — it just does
not overwrite the newer outcome. The caller that asked for a load still receives what came back;
the guard is about what the service *stores*.

The one thing deliberately **not** generation-gated is `loading$`, because it is a single boolean
describing every load at once: a superseded response still ends a real request, so it must still
count down. That flag is now a *count* rather than a flip — it used to go false as soon as the
first of several providers settled — and the decrement lives in `finalize`, so a response that
completes without emitting, or a caller that unsubscribes, cannot strand the spinner on.

**What it does not cover:** a provider whose *list* loads but whose *generation* then fails (a
Gemini key is never validated by a list fetch — the list is a constant), and a `0`-status failure,
which cannot distinguish a stopped server from a missing CORS header. Both report
`provider-unavailable`, which is honest rather than precise.

### Replicate

Cloud-hosted AI models via Replicate (primarily used for image generation).

| Field | Type | Default |
|-------|------|---------|
| `apiKey` | string | — |
| `model` | string | — |
| `version` | string | — |
| `enabled` | boolean | `false` |

### fal.ai

Cloud-hosted image generation models via fal.ai.

| Field | Type | Default |
|-------|------|---------|
| `apiKey` | string | — |
| `enabled` | boolean | `false` |

### Sogni

Pictures and Clips on the Sogni Supernet, paid in Spark (ADR 0026). Every render goes through the
`render-relay` Edge Function — Sogni refuses a browser — so the key transits this app's server for that one
request and is never stored or logged. There is no network setting: the REST route renders on Sogni's fast
network only. **Test connection** reads the balance through `render-relay/sogni/account`.

**Price, balance and plan** (2026-12-09): a still's exact price and ETA come from Sogni's public estimate in the
browser before you render ("About" where Sogni picks the size, an edit reads references or LoRAs are picked). The line
shows your Spark balance in USD, or your Premium Spark for GPT Image and Seedream. With a Sogni plan, the model picker
marks the open models your plan covers "In your plan", and their price line says so with the list price. Vendor models
(GPT Image, Seedream, Seedance, Wan 3, HappyWan) are never covered. While your plan's Fast allowance is used up for the day,
the mark drops and the line prices the render in Spark.

**LoRAs** (#1534): Sogni's public LoRAs, on the still and Clip models Sogni publishes them for, up to 8 per render, in
Advanced (the LoRA picker shows on the models that take them). The mature ones are tagged 18+. Image Edit and
Illustrate send none.

**Clips** (#1533): LTX 2.3 and 2.5 (sound, 3–20 s, a start frame or a start and an end frame), Wan 2.2 (no sound, up
to 10 s) and Seedance 2.0, 2.0 Mini, 2.5 and 2.5 Flash with their uncensored variants (pictures as `@Image` References,
no start frame), **HappyWan** and HappyWan Prime with their uncensored variants (sound, 2–30 s, frames or References),
and more Clip families with sound, some from References only (those need at least one Reference
before Generate). Seedance and HappyWan always need **Premium Spark**; without it Sogni's refusal reads as a low balance. A Clip is priced
from Sogni's public estimate in the browser. One that is still rendering at the relay's deadline is handed over and
collected when the Studio looks again (ADR 0029). On the hosted app a **Seedance 2.5 or 2.6 Continue** goes through a second function,
`sogni-extend`, which runs Sogni's own Extend task through its SDK (ADR 0030): a seamless join on 2.5, not measured on 2.6; self-hosted keeps the
`render-relay` route. Every **HappyWan** build continues a clip with its own extend, from the clip alone (no pictures), also
through `render-relay`; how well the join holds has not been measured yet. **Clip Upscale** enlarges any finished Clip on the device to 1080p
or 1440p (FlashVSR), from a source whose short side is 540–768 px and at most 15 s long.

| Field | Type | Default |
|-------|------|---------|
| `apiKey` | string | — |
| `enabled` | boolean | `false` |

## Feature-Specific Model Selection

Several features allow you to select a specific model override independent of the global selection:

- **Scene Title Generation** — `selectedModel` field
- **Scene Summary Generation** — `selectedModel` field
- **Scene Generation from Outline** — `selectedModel` field
- **Agentic Writer (Deep Writer)** — separate `writingModel`, `researchModel`, and `refinerModel` fields. The writing model is the orchestrator (plans research + writes). Research agents use the research model. The refiner model is used for thorough mode refinement. The Deep Writer model option appears in beat generation for all subscribers; if the writing model is not configured, an alert prompts the user to configure it in Settings > Deep Writer. Deep Writer is only available in beat generation — it is filtered out from scene chat and rewrite/polish model lists.

  **Codex-state injection** is controlled by `agenticWriter.useCodexState` (default `false`). When enabled, the `/research` phase reads tracked codex state (`codex_entry_current_state`) and injects a CURRENT CODEX STATE block into `/draft` + `/refine`. Off by default because stale tracking degrades generation quality; enable it via the Settings > Deep Writer toggle once tracked state is current.

**Staging notes** have no model setting of their own: they run on the model selected in the beat input that requests them (the global model only when the beat has none yet). The `stagingNotesGeneration.selectedModel` field was removed; settings sync strips a stored one.

## Image Generation Providers

Image generation supports six providers:

| Provider | Use Case |
|----------|----------|
| OpenRouter | Text-to-image and image-to-image via OpenRouter's image models |
| fal.ai | Direct fal.ai image generation |
| Replicate | Direct Replicate image generation |
| Venice | Every still model Venice lists: the ones that draw from text (`models?type=image`) and the ones that work from pictures (`models?type=inpaint`, sent to `/image/multi-edit`), each with the picture count, ratios, resolutions and price Venice publishes. A model Venice adds appears by itself. Where both halves share a name the picture one is shown as "… Edit" (MAI Image 2.7 Edit) |
| Sogni | A curated set of its models (`sogni-model-catalog.ts`): text-to-image, img2img and multi-reference edit families, plus the vendor models (GPT Image, up to 16 references, with 1K/2K/4K sizes in eight ratios; Seedream 5.x and its uncensored builds, up to 10). A family with a narrower guidance range than usual starts on its own default and holds a value outside it to the range. Always through the render relay; its pictures are signed links the browser downloads, nothing is parked (ADR 0026). Free Spark pays for Sogni's free-tier model only; GPT Image and Seedream need Premium Spark |
| NanoGPT | Its listed image models, text-to-image and edit, called from the browser. Five are **tested** (Seedream 5.0 Pro, Seedream 4.5, Qwen Image 3 and 3 Pro, Grok Imagine 2.0 edit); the rest take only what the listing states: references up to `max_input_images`, the shape as a size the model lists. A slow render can answer `202` with a status URL, which the app collects |

**Image-to-image** is available in the standalone Image & Video Studio for any model that takes
reference images: an OpenRouter row that publishes `input_references`, or one of the curated
endpoints in `reference-endpoint.catalog.ts` (fal, Replicate, Venice), any Venice edit model, a NanoGPT model whose
listing takes input images, or a Sogni img2img or edit family. Reference bytes are kept
per job in IndexedDB so a render can be repeated after a reload — see
`docs/adr/0005-reference-bytes-live-in-indexeddb.md`.

**Illustrate this moment** offers the same models, grouped by provider (ADR 0016): every configured
provider's models that take a reference image, **tested** ones first — their measured settings in
`reference-endpoint.catalog.ts` replace what the listing claims — and the Included route pinned on
top where the plan carries it.

Configure the providers in Settings > AI Models. The `preferredProvider` default is `openrouter`.

### Video (Clips)

The same tool renders short videos — **Clips** — from a prompt and, usually, a start frame (guide 1;
guide 2 is the end frame where the model takes one). Switch the `Stills | Video` segment above the
model picker. A Clip is made with **your own provider key** and bills you at the provider; nothing is
spent unless you tap the Generate button twice (the second tap says the price).

| Provider | Called from | Result | Cancel | Price shown |
|----------|-------------|--------|--------|-------------|
| OpenRouter | the browser, directly | downloaded with your key | none — "Stop watching", the provider may still charge | listed price per model |
| Venice | the browser, directly | the file itself (a share link for "private" models) | none | exact quote before you confirm |
| fal.ai | `proxy-fal` (your key rides in a header) | fal's CDN, downloaded straight from the browser | yes | listed price for per-second and per-clip models, otherwise "price unknown" |
| Replicate | `proxy-replicate` | Replicate's CDN, downloaded **at once** (the link lasts about an hour) | yes | none published — "price unknown" |
| NanoGPT (**paused**, see below) | the browser, directly | NanoGPT's CDN (an unsigned CloudFront link), downloaded without your key | none — "Stop watching", the provider may still charge | listed price from its catalogue for the common shapes, otherwise "price unknown" |
| Sogni | the `render-relay` Edge Function (your key rides in a header) | a signed `media.sogni.ai` link, downloaded straight from the browser (48 h) | yes — Sogni may still charge | exact, from Sogni's public estimate |

**NanoGPT Clips are paused** (#1481) until #1478 is fixed. NanoGPT now hands a finished Clip back as a link the
browser is not allowed to read, so every NanoGPT Clip was billed and never arrived. Until that is fixed the Video
picker offers no NanoGPT models, and an author whose only video key is NanoGPT is not offered the Video segment (a
Draft left in Video still opens it, with nothing to pick). A Clip started
before the pause keeps its resume and Retry download. NanoGPT **Stills** are unaffected. The way back is to delete
`NanoGptVideoProvider.clipsPaused` and its checks when #1478 lands; the NanoGPT Clip notes below describe that code.

Clips are stored **on the device you made them on** (a separate, capped store — 50 MB per clip, 1 GB
in all, at most a quarter of what the browser gives the site), never in Supabase. With an Image Archive, clips that are in
your bucket leave a full device first and are loaded again when you open them. The Studio's saved pictures go there too:
without an Archive the device keeps up to 300 MB of them, with one it keeps those used last and loads the others when they
are used. The provider list is loaded only when the Video segment is opened.

Measured behaviour these depend on (probed 2026-09-29, one cheapest clip each): both providers allow
browser access (CORS) to submit, poll and download; OpenRouter's download needs the `Authorization`
header; Venice's completed job can be fetched again, so a reload does not lose a paid clip. The app never
calls Venice's `/video/complete`: it answered 400 when first probed, and since 2026-11-27 it answers 200 and
deletes the clip, after which the job can no longer be fetched.

**End frame, negative prompt and safety on Venice and OpenRouter** (probed 2026-11-27, $1.82 in all). On
Venice, many image-to-video models take an **end frame** (the second guide picture). For most, Venice's own check
said which, and two of them were shown to end on the picture sent. Six newer ones (Seedance 2.6 and 2.6 Flash, HappyWan
and HappyWan Prime, Kling 4.5 Preview, Magi-2) are offered because Venice's model list says they take one; that was not
checked against Venice and no clip was rendered. Three more **need** both a start and an end
frame (FLUX 3 First-Last Frame, Pixverse v5.6 and C1 Transition, 2026-12-06): Generate waits until both guides are
there, and Pixverse C1 was shown to end on the picture sent ($0.13). Venice accepts a **negative prompt** on every
model without saying which ones use it, so the box appears only on model families whose makers document one:
Wan 2.x, Kling 2.5 Turbo, 2.6 and v3, Pixverse v5.6, Veo 3.1, LongCat and Ovi. Venice has no seed and no safety
setting for video. On OpenRouter, **Veo 3.1** takes a negative prompt, and **Runway Gen-4.5** gets a Safety row
that starts at its looser public-figure setting. FLUX 3 Video has a safety setting too, but OpenRouter's route
accepts only levels it does not publish (the loosest two were refused), so it is not offered yet. NanoGPT (probed
2026-11-03) allows browser access to submit and status, and its finished clip is an unsigned CloudFront
link open to any origin, fetched without the key; it **validates nothing but the prompt** — an unlisted
resolution or length is clamped and billed — so the app sends only values the model lists, and its
`last_image` end frame was proved to be the clip's last frame. The probes are in
`scripts/probes/video-*.mjs` (a dry run unless `--yes`; keys come from a `--keys` file kept outside the
repository).

**fal.ai and Replicate go through the Edge Function proxies**, so they cost Supabase invocations and egress
the browser-direct providers do not: about 33 invocations for a five-minute clip (10 for a one-minute one),
plus the start frame (up to about 1.3 MB) riding the submit. The first status look is at 5 s, then every 10 s,
and polls have their own rate-limit bucket in both proxies. To keep egress down, fal's per-model options are
read **only when you choose the model** (one small request, cached for a week) rather than for all ~200, and
Replicate's model list (about 390 KB) is cached for a week.

**Seedance on fal: References and Continue** (probed 2026-11-05). fal's Seedance reference-to-video models
(2.5, and 2.0 mini, fast and us) take **References**: up to nine pictures of people or things that appear in
the Clip, named in the prompt as `@Image1`, `@Image2` …; picking one respells `<Picture N>` tags already in the
prompt. Seedance 2.5 can also **Continue** a Clip, as its own *Extend* row: the lead clip (1.8–30 s, up to
50 MB) goes from the browser straight to fal's storage, and only the new 4–30 s comes back, picking up on the
frame after the lead's last. fal prices Seedance in tokens, so the price shows as unknown; measured, 4 s
continued from a 5 s lead cost $1.11. Seedance 2.0 offers no Continue: it refuses a lead clip that shows a
person.

**Seedance 2.5 on NanoGPT** (probed 2026-11-06) renders fresh Clips too, from text alone or from a start frame, at
the listed $0.18/s at 480p ($0.72 for 4 s, measured). NanoGPT's catalogue lists it among models that also take video,
which the app otherwise leaves out; Seedance 2.5 Turbo stays out until it is tested. A second row, *Seedance 2.5
(References)*, takes **References** (eight at most, the app's cap; two were tested) named `@Image1`, `@Image2` … in the prompt, at the same price, and no
start frame: given one beside References, the model treated it as another Reference.

**Wan 3.0 and Seedance reference models on Venice** (probed 2026-11-20) take **References**: up to nine pictures,
named `@Image1`, `@Image2` … in the prompt, and no start frame. That is Wan 3.0 Reference, Prime, Pro and Prime Pro,
and Seedance 2.5, 2.5 Flash, 2.0, 2.0 Fast and 2.0 Mini R2V; each kept a portrait's likeness. Venice's quote is the
bill and References add nothing to it: Wan 3.0 Reference is $0.33 for 5 s at 480p with two pictures or nine. Venice's
other reference-to-video models stay out until they are checked, except a new one of a family the app knows, such as
Seedance, Wan 3, HappyWan, Kling 4 and later or FLUX 3. It appears by itself, marked **Experimental**: Venice does not
publish how such a model takes its pictures, so the app sends them the way the family does, which may be wrong for it.
Venice documents a consent step for Seedance pictures that show
a face. When Venice asks, nothing is charged and the Clip fails with a note to tap **Retry**. Retry shows Venice's
policy with three checkboxes, and **Agree and render again** renders the Clip at once. The consent is kept on that
device, for any account, until Venice changes its policy or the browser's site data is cleared. It has not yet been
seen in testing: the flow follows Venice's documentation. In testing, a photo of a real person was instead refused by
Venice's content moderation, with or without the consent. A Seedance Clip that sent a picture and was refused says
so: Seedance appears to refuse photos of real people, and suggests a drawn or generated likeness instead.

**HappyWan on Venice: Continue** (from Venice's catalog and free quotes, 2026-12-17; no Clip was rendered). *HappyWan
Extend* and *HappyWan Prime Extend* show only while a clip to continue is set. They take the clip alone, 2–15 s of it (a
longer one goes as its end), and add 2–45 s. The app shows no price for them, because Venice prices the clip by reading
it: a 5 s clip and 5 s more was quoted $0.65 at 480p and $2.59 at 1080p, Prime $0.70 and $2.90, 4K $5.31.

**Flux 3 on Venice: Continue** (from Venice's catalog, its pages and free quotes, 2027-01-01; no Clip was rendered). *Flux 3
Extend* shows only while a clip to continue is set. It takes the clip alone, up to 14 s of it (a longer one goes as its last
12 s), and adds 5, 10, 15 or 20 s. The app shows Venice's price before you confirm: 5 s more was quoted $2.26 at 720p and $4.83
at 2160p, 10 s more $4.51 at 720p. The clip's own length does not change it, and your clip is not sent to ask for it: Venice
quotes this model only with a clip in hand, so the app sends a tiny grey one of its own.

**Seedance 2.5 on NanoGPT: Continue** (probed 2026-11-06). NanoGPT's Seedance 2.5 continues a Clip as its own
*Extend* row, shown only while a clip to continue is set. The lead clip (1.8–30 s, up to 4.9 MB) goes inside
the request, from the browser to `api.nano-gpt.com` (NanoGPT's main site refuses a request that large), and
the **whole** clip comes back: the lead, re-encoded at the picked resolution with its sound, then 4–30 s of new
footage, so it needs no Join. A lead over the limits is held with its reason before anything is sent; trim
it first. The price shown is NanoGPT's listed reference rate for the lead's seconds (rounded up, at least
2 s) plus the new ones: at 480p, 4 s continued from a 5 s lead cost $1.10, from a 1.8 s lead $0.66. The other
NanoGPT extend models are not offered yet (unprobed).

**Safety.** Where a model documents a safety setting — fal's `enable_safety_checker` or `safety_tolerance`,
Replicate's `disable_safety_checker` or `disable_safety_filter` (an inverted flag) — a Clip **starts at the
loosest** value the model's schema offers, and a *Safety filter* row lets you set it back to the provider's
own default. This is the one setting sent without being picked. A provider can still refuse a prompt, and a
refusal is a refusal: there is no automatic retry. NanoGPT offers no *Safety filter* row: the models in its
picker that list `enable_safety_checker` list it **off** by default, which is already the loosest setting the catalogue offers,
so the field is never sent (#963).
