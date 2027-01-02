/**
 * Research agents: independent model calls with tool access that investigate
 * story data and return focused briefs.
 *
 * Tool calls use a data cache populated once by fetchResearchData: codex lookups are
 * in-memory, and a scene's prose is read on first ask (then remembered) so the whole
 * manuscript is never downloaded.
 *
 * KNOWN RESIDUAL with weak/local models: a model that "calls" a tool by writing
 * `<tool_call>…` into `content` instead of emitting a `tool_calls` array is
 * indistinguishable from one writing prose, so that markup lands in the brief. It is
 * not detected or stripped — the brief is advisory context for the draft, and a
 * heuristic that deletes model output is worse than a stray tag.
 */

import { fetchWithTimeout, isTimeoutError } from '../_shared/timeout.ts';
import {
  creditFallbackMaxTokens, maxTokensForSlot, parseModelSlot, resolveUpstream, slotProvider, temperatureFor,
  ModelProviderConfigError,
} from '../_shared/model-calling.ts';
import { sendWithCreditFallback } from '../_shared/openrouter-credit-fallback.ts';
import { sendWithEffortFallback } from '../_shared/nanogpt-effort-refusal.ts';
import type { SlotTuning } from '../_shared/model-calling.ts';
import { UpstreamError } from '../_shared/api-errors.ts';
import { classifyUpstreamFailure } from '../_shared/upstream-classify.ts';
import type { ResearchTask } from './planner.ts';
import { AGENT_TOOLS, executeAgentToolCall } from './agent-tools.ts';
import { getResearchAgentConfig } from './pipeline-prompts.ts';
import { escapeXml } from './research.ts';
import type { CodexEntryData, SceneData, StoryDataCache } from './research.ts';
import { cachedTokensOf } from '../_shared/usage-tokens.ts';

const MAX_TOOL_ROUNDS = 4;

/**
 * Most tool calls of one round run at once, per agent. A round's calls are independent
 * lookups, so they run together rather than one read after another (#405) — but a model
 * may ask for a dozen scenes in one round while every task's agent does the same, and the
 * old sequential loop was the only thing bounding the PostgREST reads that adds up to.
 */
const MAX_PARALLEL_TOOL_CALLS = 4;

/** Sent before the last round so it answers rather than asking for another tool (#417). */
const LAST_ROUND_INSTRUCTION =
  'The tool budget is spent. Do not call any more tools. Write the research brief now from the data you have.';
/** What a classified research failure calls itself in its relayed sentence. */
const RESEARCH_LABEL = 'Research agent API error';
/**
 * Rounds are sequential per task while tasks run in parallel, so a local server
 * that serialises requests spends this budget one round at a time — research is
 * the phase most likely to time out against a local model.
 */
const TIMEOUT_RESEARCH_AGENT_MS = 25_000;

export const RESEARCH_AGENT_SYSTEM_PROMPT = `You are a story research assistant. Investigate the topic below using the provided data and tools.

Instructions:
- Use the pre-fetched data as your starting point
- Use tools to fetch additional data you discover is relevant (e.g., a character mentioned in a scene, a location referenced in a codex entry)
- Focus ONLY on what is relevant to the research task — do not summarize everything
- Prioritize NEW details not obvious from the codex entry alone: prior interactions, emotional arcs, unresolved tensions, characteristic speech patterns
- Note connections, contradictions, or important details between sources
- Flag any entities or scenes you couldn't look up
- Keep your brief concise: 200-500 words
- Output ONLY the research brief, no preamble or meta-commentary`;

export interface ResearchBrief {
  focus: string;
  brief: string;
  inputTokens: number;
  outputTokens: number;
  /** The part of `inputTokens` served from the provider's prompt cache, summed over rounds (#473). */
  cachedInputTokens?: number;
  /** The round that produced `brief` stopped at `max_tokens` (`finish_reason === 'length'` only). */
  truncated: boolean;
  finishReason: string | null;
  /** NanoGPT refused the slot's `reasoning_effort` and the agent went on without it (#2473). */
  effortRefused?: boolean;
  /** The last allowed round still asked for a tool, so `brief` is not a real answer (#415). */
  toolLoopExhausted: boolean;
}

/**
 * Run a single research agent with tool access.
 * Codex lookups are in-memory; get_scene_text costs one query the first time a scene is asked for.
 */
export async function runResearchAgent(
  modelSlot: string,
  task: ResearchTask,
  rawData: { codexEntries: CodexEntryData[]; scenes: SceneData[] },
  storyOutline: string,
  storyDataCache: StoryDataCache,
  apiKey: string | null,
  openRouterPrefs?: Record<string, unknown>,
  signal?: AbortSignal,
  /** Per-slot effort (Venice, NanoGPT) and ceiling (NanoGPT) — see `SlotTuning` (#107). */
  tuning: SlotTuning = {},
): Promise<ResearchBrief> {
  const { modelId } = parseModelSlot(modelSlot);
  // Round-invariant — the loop below used to rebuild url/headers per round.
  const target = resolveUpstream(modelSlot, { apiKey, openRouterPrefs, tuning });
  let totalInputTokens = 0;
  let totalCachedInputTokens = 0;
  let totalOutputTokens = 0;

  /**
   * Tool definitions are sent on every round (see the request body below). A model
   * with no tool template answers the FIRST call with a 400 — see the retry at
   * round 0.
   */
  let toolsEnabled = true;

  /**
   * Set once OpenRouter refused a round for credit at the padded total (#1856): the size that went
   * through, which every later round of this agent starts at rather than being refused first, as
   * the browser's tool loop does (`creditCap`, ai-tool-executor.service.ts). Per agent, not per
   * fan-out: the agents run at once, so a shared cap would only spare the ones not yet started.
   */
  let creditCap: number | undefined;
  /** Set once NanoGPT refused `reasoning_effort`; `target` then carries none for the later rounds (#2473). */
  let effortRefused = false;
  /** The `max_tokens` the last round went out with, for the truncation warning. */
  let sentMaxTokens = 0;

  // Build initial user message with pre-fetched data
  let userContent = `Research task: ${task.focus}\n`;

  if (rawData.codexEntries.length > 0) {
    userContent += '\n--- Pre-fetched Codex Entries ---\n';
    for (const entry of rawData.codexEntries) {
      userContent += `[${entry.title}]`;
      const role = (entry.metadata as { storyRole?: string } | null)?.storyRole;
      if (role) userContent += ` (${role})`;
      userContent += `\n${entry.content}\n\n`;
    }
  }

  if (rawData.scenes.length > 0) {
    userContent += '\n--- Pre-fetched Scenes ---\n';
    for (const scene of rawData.scenes) {
      userContent += `[Scene: ${scene.title}]\n${scene.content}\n\n`;
    }
  }

  if (storyOutline) {
    userContent += `\n--- Story Outline ---\n${storyOutline}\n`;
  }

  const messages: Array<{ role: string; content?: string; tool_calls?: unknown[]; tool_call_id?: string; name?: string }> = [
    { role: 'system', content: RESEARCH_AGENT_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ];

  const finish = (brief: string, finishReason: string | null, toolLoopExhausted = false): ResearchBrief => ({
    focus: task.focus,
    brief,
    inputTokens: totalInputTokens,
    cachedInputTokens: totalCachedInputTokens,
    outputTokens: totalOutputTokens,
    truncated: finishReason === 'length',
    finishReason,
    effortRefused,
    toolLoopExhausted,
  });

  // Agent tool loop — max MAX_TOOL_ROUNDS tool rounds + 1 final answer round
  for (let round = 0; round < MAX_TOOL_ROUNDS + 1; round++) {
    if (signal?.aborted) return finish('', null);
    // `tools` stays declared: dropping it would leave tool-shaped turns in the conversation, which
    // some backends reject outright (see the round-0 retry below). A plain instruction is accepted by
    // OpenAI-style backends, but a strict chat template can refuse a `user` turn straight after a `tool`
    // one, so a rejection of this round is retried once without it (below).
    const lastRoundInstruction = round === MAX_TOOL_ROUNDS;
    if (lastRoundInstruction) messages.push({ role: 'user', content: LAST_ROUND_INSTRUCTION });
    const agentConfig = getResearchAgentConfig();
    const send = (maxTokens: number): Promise<Response> => {
      const body: Record<string, unknown> = {
        model: modelId,
        messages,
        max_tokens: maxTokens,
        ...temperatureFor(agentConfig.temperature, tuning),
        stream: false,
        ...(toolsEnabled ? { tools: AGENT_TOOLS } : {}),
      };
      // AFTER the body is built — bodyExtras overwrites `model` for `included:` slots.
      Object.assign(body, target.bodyExtras);
      return fetchWithTimeout(target.url, {
        method: 'POST',
        headers: target.headers,
        body: JSON.stringify(body),
        timeout: TIMEOUT_RESEARCH_AGENT_MS,
        signal,
      });
    };
    // Every send of this round goes through here, the two retries below included.
    const postRound = async (): Promise<Response> => {
      // Through the helper, not raw: this body is built here rather than by `callModel`,
      // so it does not inherit the Venice reasoning headroom automatically. Research is
      // the phase most likely to time out and runs up to 5 rounds per task, so a 1500-token
      // budget eaten by hidden thinking is the worst place to leave unpadded.
      const padded = maxTokensForSlot(modelSlot, agentConfig.maxTokens, tuning.maxOutput, tuning.allowanceRatio);
      // Refused for credit at the room OpenRouter's thinking was given: once more with less of it
      // (#1856, `creditFallbackMaxTokens`), and later rounds start at the size that went through.
      const sent = await sendWithCreditFallback(
        async maxTokens => {
          // Refused for its `reasoning_effort` (NanoGPT): once more without it (#2473).
          const attempt = await sendWithEffortFallback(slotProvider(modelSlot), target, () => send(maxTokens), signal);
          effortRefused ||= attempt.effortRefused;
          return attempt.response;
        },
        creditCap !== undefined ? Math.min(creditCap, padded) : padded,
        creditFallbackMaxTokens(modelSlot, agentConfig.maxTokens, tuning),
        signal,
      );
      if (sent.maxTokens < padded) creditCap = sent.maxTokens;
      sentMaxTokens = sent.maxTokens;
      return sent.response;
    };

    let response = await postRound();

    if (lastRoundInstruction && (response.status === 400 || response.status === 422)) {
      // Without the instruction this round is the one the loop always sent: it may end on an unanswered
      // tool call (flagged, and warned about by the client) but the three rounds of work are kept.
      const rejectedBody = await response.text();
      // A refusal is not the instruction's fault: the retry is the same prompt minus one sentence, so it is
      // refused again and only costs a second upstream request (#1122). Classified on the uncut body — the
      // policy's name and a moderation word land past char 200 in OpenRouter's envelope (#466, #1120).
      // The cost of reading the classifier's wide window here: a 4xx that quotes the prompt (a provider
      // echoing the offending input, an operator's server echoing the request) with a moderation word in it
      // ("she flagged down a cab") now skips a retry that a strict chat template might have accepted. That
      // retry only ever rescued an exhausted brief, so the loss is one brief, not the run.
      // Nor is a throttle: a 400/422 whose first 200 chars say "rate limit" would be refused again the
      // moment it was resent, so it answers `rate-limited` (429) at once (#1923). No provider is known to
      // throttle this way (OpenRouter answers 429, which never enters this branch). The same echo trade
      // applies, in the 200-char head only: a prompt quoting "rate limit" there loses one brief.
      const refusal = classifyUpstreamFailure(response.status, rejectedBody, RESEARCH_LABEL, modelSlot);
      if (refusal.code === 'policy-blocked' || refusal.code === 'moderation' || refusal.code === 'rate-limited') {
        throw refusal;
      }
      const rejected = rejectedBody.substring(0, 200);
      console.warn(
        `[ResearchAgent] Last round rejected with the answer-now instruction (${response.status}: ${rejected}); retrying once without it`,
      );
      messages.pop();
      response = await postRound();
    }

    if (!response.ok) {
      // Uncut for the classifier, whose policy rung reads past 200 chars (#466); capped for the logs.
      const errorBody = await response.text();
      const errorText = errorBody.substring(0, 200);
      // A local model with no tool template rejects the tool definitions outright.
      // Retry that round once without them: the loop then degenerates to a single
      // prose brief off the pre-fetched data — degraded, but not a stub.
      //
      // Round 0 ONLY, and that scope is the point rather than a simplification. A
      // later-round failure means the model DID emit tool_calls, so `messages`
      // already holds an assistant turn with tool_calls plus tool-role replies;
      // re-issuing without `tools` declared leaves tool-shaped turns in the
      // conversation, which some backends reject outright — a second, different
      // error this regex would not catch. Let those take the throw-and-log path.
      const looksLikeToolRejection = round === 0 && toolsEnabled
        && /tool|function[_ ]?call/i.test(errorText);
      const failure = classifyUpstreamFailure(response.status, errorBody, RESEARCH_LABEL, modelSlot);
      // Only a failure the classifier could not name (`provider-message`, where a tool-template 400 lands)
      // can be a tool rejection. Anything it did name would refuse the resend too, even when its body says
      // "tool calls": a throttle (#2106), a content refusal (`policy-blocked`, `moderation`), a key or
      // balance failure (`api-key-invalid`, `provider-unavailable`, `provider-balance-low`) (#2111). The
      // resend would only cost a second upstream request, a second DeepSeek call on an `included:` slot,
      // so the classified failure is thrown at once. A provider that rejects the tool definitions keeps
      // its second chance and its brief.
      // The echo trade the last round makes above (#1122, #1923) applies here, with a higher price: the
      // lost retry may be the only brief a tool-less local model would ever give. A 4xx that echoes the
      // prompt loses it when the prompt says "rate limit" in the 200-char head, or a moderation word or
      // the policy's name anywhere in the classifier's 4000-char window ("she flagged down a cab").
      if (!looksLikeToolRejection || failure.code !== 'provider-message') throw failure;
      console.warn(
        `[ResearchAgent] Model rejected tool definitions (${response.status}: ${errorText}); retrying once without tools`,
      );
      toolsEnabled = false;
      response = await postRound();
      if (!response.ok) {
        const retryBody = await response.text();
        // Classify on the RETRY's body — that is the failure that actually stopped us —
        // then carry the ORIGINAL error in the message. The regex is deliberately broad
        // (a backend that merely mentions `tool_choice` in an unrelated 400 the classifier
        // cannot name spends one wasted request here), and without this the wasted retry
        // would also *replace* the real reason with whatever the second, differently-shaped
        // request tripped.
        const classified = classifyUpstreamFailure(response.status, retryBody, RESEARCH_LABEL, modelSlot);
        throw new UpstreamError(
          classified.code,
          `${classified.message} [after retry without tools; original: ${errorText}]`,
          classified.status,
        );
      }
    }

    const data = await response.json() as {
      choices?: Array<{
        message?: {
          content?: string;
          tool_calls?: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
        finish_reason?: string;
      }>;
      usage?: { prompt_tokens: number; completion_tokens: number };
    };

    totalInputTokens += data.usage?.prompt_tokens || 0;
    totalCachedInputTokens += cachedTokensOf(data.usage);
    totalOutputTokens += data.usage?.completion_tokens || 0;

    const choice = data.choices?.[0];
    const assistantMessage = choice?.message;

    if (!assistantMessage) return finish('', choice?.finish_reason ?? null);

    // If model wants to use tools and we haven't exhausted rounds
    // Check tool_calls array presence — some providers return finish_reason='stop' with tool_calls
    if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0 && round < MAX_TOOL_ROUNDS) {
      // Add assistant message with tool calls
      messages.push({
        role: 'assistant',
        content: assistantMessage.content || undefined,
        tool_calls: assistantMessage.tool_calls,
      });

      // Execute the round's tool calls (codex from the cache; a scene's prose is read once,
      // on first ask) — together, a batch at a time, and answered in the order asked (#405).
      const results = await runToolCalls(assistantMessage.tool_calls, storyDataCache);
      assistantMessage.tool_calls.forEach((toolCall, n) => {
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          name: toolCall.function.name,
          content: results[n],
        });
      });

      // Continue loop for next model call
      continue;
    }

    // Model finished (stop or exhausted tool rounds) — return brief
    const toolLoopExhausted = (assistantMessage.tool_calls?.length ?? 0) > 0;
    const result = finish(assistantMessage.content || '', choice?.finish_reason ?? null, toolLoopExhausted);
    if (toolLoopExhausted) {
      console.warn(
        `[ResearchAgent] Brief for "${task.focus}" ended on a pending tool call after ${MAX_TOOL_ROUNDS} tool rounds; `
        + `brief is ${result.brief.length ? 'preamble only' : 'empty'}`,
      );
    }
    if (result.truncated) {
      console.warn(
        `[ResearchAgent] Brief for "${task.focus}" truncated: finish_reason=length, `
        + `maxTokens=${sentMaxTokens}, `
        + `outputTokens=${data.usage?.completion_tokens ?? 'unknown'}`,
      );
    }
    return result;
  }

  // Should not reach here, but safety fallback
  return finish('', null);
}

/**
 * Runs one round's tool calls, `MAX_PARALLEL_TOOL_CALLS` at a time, and returns their
 * results in `toolCalls` order whatever order they finish in — every call gets its reply,
 * or the provider rejects the next round over an unanswered `tool_call_id`.
 * `executeAgentToolCall` never throws, and unparseable arguments become `{}` here, so one
 * call cannot take its siblings' results down with it.
 */
async function runToolCalls(
  toolCalls: ReadonlyArray<{ function: { name: string; arguments: string } }>,
  storyDataCache: StoryDataCache,
): Promise<string[]> {
  const results: string[] = [];
  for (let start = 0; start < toolCalls.length; start += MAX_PARALLEL_TOOL_CALLS) {
    const batch = toolCalls.slice(start, start + MAX_PARALLEL_TOOL_CALLS);
    results.push(...await Promise.all(batch.map(toolCall => {
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(toolCall.function.arguments);
      } catch {
        args = {};
      }
      return executeAgentToolCall(toolCall.function.name, args, storyDataCache);
    })));
  }
  return results;
}

/**
 * Failures no other research agent can make up for, and no retry of the same request
 * fixes. When EVERY agent failed and the first one failed for one of these reasons,
 * `runResearchAgents` stops pretending it produced research and rethrows.
 */
const HARD_RESEARCH_FAILURES: ReadonlySet<string> = new Set(['rate-limited', 'api-key-invalid']);

/**
 * Run all research agents concurrently and return their briefs.
 *
 * **`Promise.allSettled`, and the choice is load-bearing.** These tasks fan out with a
 * plain `.map()`, so `Promise.all` rejects on the FIRST failure and discards the
 * already-resolved briefs of every sibling — turning "one fewer brief" into "the whole
 * research phase dies before /draft runs". The per-agent swallow that used to be here
 * was protecting exactly that property; it just also swallowed the case where *nothing*
 * succeeded, answering HTTP 200 with `briefCount: 0` for a rejected API key.
 *
 * So: partial failure degrades exactly as before, total failure speaks up.
 */
export async function runResearchAgents(
  modelSlot: string,
  tasks: ResearchTask[],
  rawDataMap: Map<string, { codexEntries: CodexEntryData[]; scenes: SceneData[] }>,
  storyOutline: string,
  storyDataCache: StoryDataCache,
  apiKey: string | null,
  openRouterPrefs?: Record<string, unknown>,
  signal?: AbortSignal,
  tuning: SlotTuning = {},
): Promise<ResearchBrief[]> {
  const promises = tasks.map(async (task, index) => {
    const taskKey = String(index);
    const rawData = rawDataMap.get(taskKey) || { codexEntries: [], scenes: [] };
    try {
      return await runResearchAgent(
        modelSlot,
        task,
        rawData,
        storyOutline,
        storyDataCache,
        apiKey,
        openRouterPrefs,
        signal,
        tuning,
      );
    } catch (err) {
      if (!(err instanceof ModelProviderConfigError)) {
        const errMsg = isTimeoutError(err) ? 'timed out' : (err as Error).message || 'unknown error';
        console.error(`[ResearchAgent] Agent for "${task.focus}" failed: ${errMsg}`);
      }
      // Rejected rather than swallowed — the caller below decides, because only it can
      // see whether any sibling succeeded.
      throw err;
    }
  });

  const settled = await Promise.allSettled(promises);
  const briefs: ResearchBrief[] = [];
  const failures: unknown[] = [];
  for (const result of settled) {
    if (result.status === 'fulfilled') briefs.push(result.value);
    else failures.push(result.reason);
  }

  // A provider/config error is not a per-agent runtime failure — swallowing it is
  // exactly how "unset OLLAMA_BASE_URL" used to answer 200 with empty briefs. It is
  // rethrown even when siblings succeeded, because it is a fact about the instance
  // rather than about this task. `validateCommonBody` resolves all four slots up front
  // so this should be unreachable; rethrow rather than rely on that.
  const configError = failures.find(err => err instanceof ModelProviderConfigError);
  if (configError) throw configError;

  // Nothing came back at all. Search ALL the failures, exactly as the config-error
  // check above does — an earlier version looked only at `failures[0]` on the theory
  // that a total failure is homogeneous, and that theory does not hold: the tasks share
  // one rate-limit budget, so one hitting 429 while a sibling's content trips a 400 is
  // an ordinary outcome. Whether the hard failure lands at index 0 then decides between
  // reporting it and answering 200 with `briefCount: 0` — the very bug this replaced.
  const hardFailure = failures.find(err =>
    isTimeoutError(err) || (err instanceof UpstreamError && HARD_RESEARCH_FAILURES.has(err.code)));
  if (briefs.length === 0 && hardFailure) throw hardFailure;

  return briefs;
}

/**
 * Consolidate research briefs into an XML block for the writing call.
 */
export function consolidateResearchBriefs(briefs: ResearchBrief[]): string {
  // An exhausted brief is whatever the model wrote beside an unanswered tool call ("Let me look
  // that up."), not research — the client already warns about it (#415), so keep it out of the draft.
  const nonEmpty = briefs.filter(b => !b.toolLoopExhausted && b.brief.trim().length > 0);
  if (nonEmpty.length === 0) return '';

  let xml = '<research-context>\n';
  for (const brief of nonEmpty) {
    xml += `<research focus="${escapeXml(brief.focus)}">\n${escapeXml(brief.brief.trim())}\n</research>\n`;
  }
  xml += '</research-context>';
  return xml;
}
