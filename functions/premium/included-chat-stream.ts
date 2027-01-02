/**
 * The Included chat stream without DeepSeek's envelope (#2512). DeepSeek wraps every token in ~290 bytes of `id`,
 * `model`, `system_fingerprint` and nulls, and each one left Supabase as metered egress. Here a frame keeps what the
 * client reads, still in the OpenAI shape, so app versions already installed read it as before.
 *
 * The one reader is `openAiSseStream` (`src/app/core/services/openai-sse-stream.util.ts`): `choices[0].delta`
 * (`content`, the reasoning fields, `tool_calls`), `choices[0].finish_reason`, `usage`, a top-level `error` and
 * `[DONE]`. A field it starts to read has to be kept here too. Its spec reads every stream of
 * `included-chat-stream.cases.ts` raw and rewritten and expects the same of both.
 *
 * - **What is no plain chat frame goes on as it came**: a keep-alive comment, `[DONE]`, a garbled line, a frame with an
 *   `error`. Nothing is ever added, so a stream that just closes still looks cut off to the client (#1931).
 * - **Nothing waits for a later read.** The text frames of one read become one frame, and it goes out with that read.
 *   Only a line whose end has not come yet is held.
 * - **Order is kept**: what is pending goes out before any other line.
 *
 * Imports nothing: Karma bundles this file as well as Deno running it.
 */

/**
 * The most of an unfinished line this holds, in characters. A frame is a few hundred, and a whole 8000-token reply in
 * one would be ~32,000. A longer line goes through as it comes, to its end, and no usage is read from it.
 */
export const MAX_HELD_LINE_CHARS = 256 * 1024;

type Json = Record<string, unknown>;

/** A frame's `usage`: the two counts the charge is made of, among everything else DeepSeek reports. */
export interface ReportedUsage { prompt_tokens?: number; completion_tokens?: number; [field: string]: unknown }

/** What the client reads of one frame's choice. */
interface ChatDelta {
  thought: string;
  prose: string;
  toolCalls?: unknown[];
  finishReason?: unknown;
}

export class IncludedChatStream {
  /** The last `usage` a frame carried, whatever else was in it: what the reply is charged by. */
  usage: ReportedUsage | undefined;

  /** The line whose end has not come yet. */
  private held = '';
  /** That line got too long to hold, and the rest of it goes through as it comes. */
  private passing = false;
  /** The text frames of this read, not written yet. */
  private pending: { thought: string; prose: string } | undefined;
  /** The last frame was rewritten, its closing blank line included, so the one that follows upstream is dropped. */
  private blankWritten = false;

  /** One read of DeepSeek's body, as the client is to get it. Empty when it only brought part of a line. */
  push(text: string): string {
    let out = '';
    let rest = text;
    if (this.passing) {
      const lineEnd = text.indexOf('\n') + 1;
      if (!lineEnd) return text;
      this.passing = false;
      out = text.slice(0, lineEnd);
      rest = text.slice(lineEnd);
    }

    const lines = (this.held + rest).split('\n');
    this.held = lines.pop() ?? '';
    for (const line of lines) out += this.readLine(line, '\n');
    out += this.writePending();

    if (this.held.length > MAX_HELD_LINE_CHARS) {
      out += this.held;
      this.held = '';
      this.passing = true;
      this.blankWritten = false;
    }
    return out;
  }

  /** What is left when the body has ended or broken off: a last line with no newline. */
  end(): string {
    const last = this.held;
    this.held = '';
    return last ? this.readLine(last, '') + this.writePending() : '';
  }

  private readLine(line: string, newline: '\n' | ''): string {
    const frame = jsonFrame(line);
    // Before anything is decided about the frame: one that goes on as it came is charged too.
    if (isObject(frame?.['usage'])) this.usage = frame['usage'] as ReportedUsage;

    const delta = frame && chatDelta(frame);
    if (!delta) {
      const dropped = this.blankWritten && !line.trim();
      this.blankWritten = false;
      return dropped ? '' : this.writePending() + line + newline;
    }

    this.blankWritten = true;
    const { thought, prose, toolCalls, finishReason } = delta;
    const usage = isObject(frame['usage']) ? frame['usage'] : undefined;
    if (toolCalls || finishReason || usage) {
      const fields = { ...textFields(thought, prose), ...(toolCalls ? { tool_calls: toolCalls } : {}) };
      const choices = (frame['choices'] as unknown[]).map(() => ({ delta: fields, ...(finishReason ? { finish_reason: finishReason } : {}) }));
      return this.writePending() + dataLine({ choices, ...(usage ? { usage } : {}) });
    }

    // Thinking and prose never come to share a frame here: app versions before 4.10 dropped the prose of one that held
    // both, and today's reads the thinking first, whichever came first.
    const before = (thought && this.pending?.prose) || (prose && this.pending?.thought) ? this.writePending() : '';
    this.pending = { thought: (this.pending?.thought ?? '') + thought, prose: (this.pending?.prose ?? '') + prose };
    return before;
  }

  /** The pending text as one frame. Frames that said nothing still make one, so the client hears of every read. */
  private writePending(): string {
    if (!this.pending) return '';
    const { thought, prose } = this.pending;
    this.pending = undefined;
    return dataLine({ choices: [{ delta: textFields(thought, prose) }] });
  }
}

const dataLine = (frame: Json): string => `data: ${JSON.stringify(frame)}\n\n`;

const textFields = (thought: string, prose: string): Json =>
  ({ ...(thought ? { reasoning_content: thought } : {}), ...(prose ? { content: prose } : {}) });

/** The JSON object of a `data:` line, by the client's line rules, or `undefined` for any other line. */
function jsonFrame(line: string): Json | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(5));
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined; // `[DONE]`, or garbled
  }
}

/** What a frame says, or `undefined` for one this does not know well enough to rewrite. */
function chatDelta(frame: Json): ChatDelta | undefined {
  const choices = frame['choices'];
  if (frame['error'] || !Array.isArray(choices) || choices.length > 1) return undefined;
  const choice: unknown = choices.length ? choices[0] : {};
  if (!isObject(choice)) return undefined;
  const delta = choice['delta'] ?? {};
  if (!isObject(delta)) return undefined;

  // As the client's `reasoningDeltaText` picks it: the first spelling that says something.
  const thought = delta['reasoning_content'] || delta['thinking'] || delta['reasoning'] || '';
  const prose = delta['content'] || '';
  if (typeof thought !== 'string' || typeof prose !== 'string') return undefined;
  const toolCalls = delta['tool_calls'];
  return {
    thought, prose,
    ...(Array.isArray(toolCalls) && toolCalls.length ? { toolCalls } : {}),
    ...(choice['finish_reason'] ? { finishReason: choice['finish_reason'] } : {}),
  };
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
