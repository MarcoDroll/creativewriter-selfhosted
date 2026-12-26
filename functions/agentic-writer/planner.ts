/**
 * Planning step: the orchestrator (Writing Model) analyzes the beat prompt
 * and identifies what research the agents should investigate.
 */

export const PLANNING_SYSTEM_PROMPT = `You are a story writing orchestrator. Analyze the beat generation request and identify what research would improve the writing.

You receive the full context: the author's style instructions (system message), story outline, always-include codex entries, and the beat prompt with surrounding scene text.

Your job: decide what ADDITIONAL context the research agents should investigate from the story's codex and scenes.

Output a JSON object with exactly this structure:
{
  "research_tasks": [
    {
      "focus": "What the agent should investigate and why",
      "entities": ["character or location name to look up in codex"],
      "scenes": ["scene title to look up for relevant context"]
    }
  ]
}

Rules:
- Each task's "focus" should describe what the agent needs to find/analyze, not just "look up X"
- "entities" are codex entry names (characters, locations, items) — the agent will get their full descriptions
- "scenes" are scene titles whose text may contain relevant prior events
- Max 4 research tasks
- Max 5 unique entities total across all tasks
- Max 3 unique scenes total across all tasks
- Do NOT request entities or scenes already visible in the system message (always-include codex entries are already there)
- If the prompt and existing context are sufficient, return {"research_tasks": []}
- Output ONLY the JSON object, no other text`;

export interface ResearchTask {
  focus: string;
  entities: string[];
  scenes: string[];
}

export interface ResearchPlan {
  tasks: ResearchTask[];
}

/**
 * What `parsePlanningOutput` returns: the plan, plus whether the planner's answer could
 * be read at all (#410). `{"research_tasks": []}` is `parsed: true` with no tasks — the
 * planner asked for nothing. Prose, a broken object, an object without a
 * `research_tasks` array, or tasks none of which has a usable `focus` are
 * `parsed: false`, also with no tasks: research is skipped either way, but only this one
 * deserves a warning. `/research` reports it as `planParsed`.
 */
export interface ParsedResearchPlan extends ResearchPlan {
  parsed: boolean;
}

const unreadable = (): ParsedResearchPlan => ({ tasks: [], parsed: false });

/**
 * A task's entity or scene names, trimmed, with non-strings and blanks dropped (#1200). This
 * runs before the per-task and global caps, so a blank takes no slot. Research matches each
 * name by substring, and a blank is a substring of every name: kept, it pulled the whole
 * codex into its task.
 */
function names(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((n: unknown): n is string => typeof n === 'string')
    .map(n => n.trim())
    .filter(n => n !== '');
}

/**
 * How many characters the scan in `findPlanObject` may read, over all the starts it tries. A
 * start whose span does not parse sends the scan to the next `{` after it, so a reply full of
 * braces could be read once per brace. `/research` refuses a plan past `MAX_PLAN_CHARS` (200,000,
 * `router.ts`, #1913), but a plan under that cap made of braces could still be read many times
 * over, so this bound stays. A planner's answer is a few thousand characters, and an inline
 * reasoning block ahead of it tens of thousands, so this is far past anything a planner sends (#949).
 */
const MAX_PLAN_SCAN_CHARS = 1_000_000;

/** What `parseJson` answers for text that is not JSON. */
const NOT_JSON = Symbol('not JSON');

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return NOT_JSON;
  }
}

/** A plan is a JSON object holding a `research_tasks` array. */
function isPlan(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Array.isArray((value as Record<string, unknown>).research_tasks);
}

/** A task the research agents can act on: an object with a non-empty string `focus`. */
function isUsableTask(t: unknown): t is Record<string, unknown> {
  return typeof t === 'object' && t !== null && typeof (t as Record<string, unknown>).focus === 'string'
    && ((t as Record<string, unknown>).focus as string).length > 0;
}

/**
 * The index just past the `}` that balances the `{` at `start`, or -1 when it does not
 * balance before `limit`. Braces inside a JSON string, escaped quotes included, are text.
 */
function balancedObjectEnd(text: string, start: number, limit: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < limit; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * The planner's plan object, found in whatever it wrapped it in (#949). First the contents
 * of the first closed ``` fence, whatever its tag (json, JSON, none), so an example plan
 * quoted in a preamble does not win over the fenced one. Then each balanced top-level `{…}` in turn, the first that is a
 * plan winning (but see below):
 * - a span that does not parse, or never balances, sends the scan to the next `{` after
 *   its start, so a brace in prose ("entities use {name} form") hides nothing after it;
 * - a span that parses but is not a plan (`{"format": "json"}`) is skipped whole, so the
 *   objects nested in it are not tried as top-level.
 * A plan with a usable task wins over one without: an unfenced example such as the prompt's
 * own `{"research_tasks": []}`, echoed in a preamble, must not stand in for the real plan
 * after it. The first plan without one is the answer only when no plan has one. A plan
 * wrapped in another object (`{"plan": {...}}`) is not read. Null when nothing is a plan.
 * Until #949 this took the first `{` to the last `}`, so a brace in the prose on either side
 * of a readable plan made it unreadable.
 */
function findPlanObject(content: string): Record<string, unknown> | null {
  let fallback: Record<string, unknown> | null = null;
  const take = (value: unknown): Record<string, unknown> | null => {
    if (!isPlan(value)) return null;
    if ((value.research_tasks as unknown[]).some(isUsableTask)) return value;
    fallback ??= value;
    return null;
  };
  const fence = content.match(/```[^\n`]*\n([\s\S]*?)```/);
  if (fence) {
    const plan = take(parseJson(fence[1].trim()));
    if (plan) return plan;
  }
  let budget = MAX_PLAN_SCAN_CHARS;
  let start = content.indexOf('{');
  while (start !== -1 && budget > 0) {
    const limit = Math.min(content.length, start + budget);
    const end = balancedObjectEnd(content, start, limit);
    budget -= (end === -1 ? limit : end) - start;
    const value = end === -1 ? NOT_JSON : parseJson(content.slice(start, end));
    const plan = take(value);
    if (plan) return plan;
    start = content.indexOf('{', value === NOT_JSON ? start + 1 : end);
  }
  return fallback;
}

/**
 * Parse the planning output JSON from the orchestrator.
 * Falls back to an empty plan, flagged `parsed: false`, on a parse failure.
 */
export function parsePlanningOutput(content: string): ParsedResearchPlan {
  try {
    const parsed = findPlanObject(content);
    if (!parsed) {
      console.warn(content.includes('{')
        ? '[Planner] No object with a research_tasks array in planning output'
        : '[Planner] No JSON found in planning output');
      return unreadable();
    }
    const asked = parsed.research_tasks as unknown[];

    // Keep the usable tasks — an object with a non-empty string `focus` — BEFORE the
    // 4-task cap, so junk entries (null, a bare string, no focus) neither take a slot
    // nor spend the entity/scene budget below.
    const tasks: ResearchTask[] = asked
      .filter(isUsableTask)
      .slice(0, 4)
      .map((t) => ({
        focus: t.focus as string,
        entities: names(t.entities).slice(0, 5),
        scenes: names(t.scenes).slice(0, 3),
      }));

    // Tasks asked for and none of them usable is a plan that could not be read, not
    // one that asked for nothing.
    if (asked.length > 0 && tasks.length === 0) {
      console.warn('[Planner] No planning task has a usable focus');
      return unreadable();
    }

    // Enforce global limits: max 5 unique entities, 3 unique scenes
    const seenEntities = new Set<string>();
    const seenScenes = new Set<string>();
    for (const task of tasks) {
      task.entities = task.entities.filter(e => {
        if (seenEntities.size >= 5) return false;
        const lower = e.toLowerCase();
        if (seenEntities.has(lower)) return true; // already counted
        seenEntities.add(lower);
        return true;
      });
      task.scenes = task.scenes.filter(s => {
        if (seenScenes.size >= 3) return false;
        const lower = s.toLowerCase();
        if (seenScenes.has(lower)) return true;
        seenScenes.add(lower);
        return true;
      });
    }

    return { tasks, parsed: true };
  } catch (err) {
    console.error('[Planner] Failed to parse planning output:', err);
    return unreadable();
  }
}
