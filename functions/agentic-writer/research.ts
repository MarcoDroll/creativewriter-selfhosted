/**
 * Data-fetching utilities for the agentic writer research phase.
 * Provides DB access for codex entries, scenes, and story outline.
 */

import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import type { ResearchPlan } from './planner.ts';
import { coerceAliases } from '../_shared/codex-aliases.ts';

const MAX_SCENE_TEXT_LENGTH = 15_000;
/** Most scenes read up front for the tasks; the rest are fetched only if a tool call asks. */
const MAX_PRELOADED_SCENES = 12;

export interface CodexEntryData {
  id: string;
  title: string;
  content: string;
  metadata: Record<string, unknown> | null;
}

export interface SceneData {
  id: string;
  title: string;
  content: string;
}

/** A scene without its prose: what the story index holds for every scene. */
export interface SceneRef {
  id: string;
  title: string;
}

/**
 * Resolves a scene's cleaned text on demand. `null` means it could not be read (a query
 * error, or the row is gone) — distinct from `''`, a scene that is genuinely empty.
 */
export type SceneTextLoader = (sceneId: string) => Promise<string | null>;

/**
 * Pre-fetched story data cache shared across all tool calls for a pipeline run.
 * Populated once by fetchResearchData. Codex entries are searched in memory; scenes are
 * matched by title against an index, and their prose is read through `loadSceneText` only
 * when a tool call asks for it (then remembered for the rest of the run).
 *
 * Declared here, beside the loader that fills it, so the dependency runs one way:
 * `agent-tools.ts` imports from this module and never the reverse (#405).
 */
export interface StoryDataCache {
  codexEntries: CodexEntryData[];
  scenes: SceneRef[];
  loadSceneText: SceneTextLoader;
}

/**
 * Shortest name, in code points, that may be found INSIDE a longer ask, and shortest ask that
 * may be found inside a longer name (#944). Shorter ones still match exactly. A one-character
 * title ("A", "I") is inside almost every ask, so it answered any lookup that had no better
 * hit. Two rather than three because two-character names are common in Chinese and Japanese.
 *
 * MIRRORED in `src/app/stories/services/ai-tool-executor.service.ts`
 * (`MIN_CONTAINED_NAME_CHARS`); `npm run check:shared-constants` holds the two equal.
 */
export const MIN_CONTAINED_NAME_CHARS = 2;

/**
 * Shortest name, in code points, that may be found inside a longer WORD of the ask (#1909).
 * A shorter one (two or three code points) is found only where it stands as a word, so "Al"
 * no longer answers "Alice" and "Ed" no longer answers "asked". Longer names keep the plain
 * substring test, or a German genitive ("Geralts Schwert") would stop finding "Geralt".
 *
 * MIRRORED in `src/app/stories/services/ai-tool-executor.service.ts`
 * (`MIN_UNBOUNDED_NAME_CHARS`); `npm run check:shared-constants` holds the two equal.
 */
export const MIN_UNBOUNDED_NAME_CHARS = 4;

const codePoints = (s: string): number => [...s].length;

/**
 * A character that continues a word. `-` does too, so "Al" is not a word inside "Al-Rashid".
 * An apostrophe is handled apart, in `standsAsWord`. The reasoning is the one in
 * `src/app/stories/services/beat-illustration/shot-name-matching.ts`.
 */
const WORD_CHAR = /^[\p{L}\p{M}\p{N}-]$/u;
const APOSTROPHE = /^['‘’ʼ]$/u;
/**
 * Scripts written without spaces between words: a neighbour from one is a boundary, or no
 * short Chinese or Japanese name would ever be found inside an ask ("李明" in "李明的房间").
 * The price is the same blindness the rule removes elsewhere: "アル" is still found inside
 * "アルバート". Lao, Khmer, Myanmar and Tibetan are unspaced too, and not listed (#1909).
 */
const UNSPACED = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}]$/u;

/** The code point that ends just before `index`, or '' at the start. A pair stays whole. */
function codePointBefore(s: string, index: number): string {
  const pair = [...s.slice(Math.max(0, index - 2), index)];
  return pair[pair.length - 1] ?? '';
}

/** The code point that starts at `index`, or '' at the end. */
function codePointAt(s: string, index: number): string {
  const cp = s.codePointAt(index);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

const joinsWord = (ch: string): boolean => ch !== '' && !UNSPACED.test(ch) && WORD_CHAR.test(ch);

/**
 * Whether `name` occurs in `ask` as a word of its own: neither neighbour continues a word.
 * Checked by index, never by a lookbehind, which throws on Safari 16.0–16.3 (#295).
 *
 * An apostrophe BEFORE the name joins only when a word character precedes it ("D'Al"), so a
 * quoted name ("'Al'") still stands alone. One AFTER it never joins: "Al's car" is a possessive.
 */
function standsAsWord(ask: string, name: string): boolean {
  for (let at = ask.indexOf(name); at !== -1; at = ask.indexOf(name, at + 1)) {
    let before = codePointBefore(ask, at);
    if (APOSTROPHE.test(before)) before = codePointBefore(ask, at - before.length);
    if (joinsWord(before) || joinsWord(codePointAt(ask, at + name.length))) continue;
    return true;
  }
  return false;
}

/**
 * How well one name answers an ask, best first: 0 the same name, 1 a name that contains the
 * ask, 2 a name the ask contains; `null` for no match. Both sides arrive trimmed and
 * lower-cased. A blank side never matches (#1200): `x.includes('')` is always true.
 */
function nameTier(name: string, ask: string): 0 | 1 | 2 | null {
  if (name === '' || ask === '') return null;
  if (name === ask) return 0;
  if (name.includes(ask) && codePoints(ask) >= MIN_CONTAINED_NAME_CHARS) return 1;
  if (ask.includes(name)) {
    const length = codePoints(name);
    if (length >= MIN_UNBOUNDED_NAME_CHARS) return 2;
    if (length >= MIN_CONTAINED_NAME_CHARS && standsAsWord(ask, name)) return 2;
  }
  return null;
}

/**
 * The one item an ask names, best match first (#405, #944): an exact name, then a name that
 * contains the ask (the shortest, so "Ann" finds "Anna" before "Annabel"), then a name the ask
 * contains (the longest, so "Anna Kent's sister" finds "Anna Kent" before "Anna"). An item's
 * rank is its best name's, and the length compared is that name's. Remaining ties go to list
 * order, so one title held twice resolves to the same item every time.
 *
 * TWIN OF `AiToolExecutorService.findByName` in the browser: an Edge Function cannot import
 * from `src/`. One case table, `_tests_/name-lookup.cases.ts`, runs through both
 * (`_tests_/name-lookup.test.ts` here, `ai-tool-executor.service.spec.ts` there).
 */
export function findByName<T>(
  items: readonly T[],
  namesOf: (item: T) => readonly string[],
  ask: string,
): T | undefined {
  const wanted = ask.trim().toLowerCase();
  let best: T | undefined;
  let bestTier = 3;
  let bestLength = 0;
  for (const item of items) {
    for (const raw of namesOf(item)) {
      const name = raw.trim().toLowerCase();
      const tier = nameTier(name, wanted);
      if (tier === null) continue;
      const length = codePoints(name);
      const better = tier < bestTier ||
        (tier === bestTier && ((tier === 1 && length < bestLength) || (tier === 2 && length > bestLength)));
      if (better) {
        best = item;
        bestTier = tier;
        bestLength = length;
      }
    }
  }
  return best;
}

/** A codex entry's names: its title, then its aliases (comma-string or legacy array, #898). */
export function codexNames(entry: { title: string; metadata: Record<string, unknown> | null }): string[] {
  return [entry.title, ...coerceAliases(entry.metadata?.['aliases'])];
}

/**
 * Case-insensitive name matching (matches title or aliases in metadata): any of the tiers
 * `findByName` ranks. Used where every match is wanted (a task's codex entries). Aliases are
 * read through `coerceAliases`, the Edge twin of the client's (#898).
 *
 * Both sides are trimmed, and a blank one never matches (#1200). An untitled entry is still
 * found by its aliases, which `coerceAliases` has already trimmed and stripped of blanks.
 */
export function nameMatches(
  entry: { title: string; metadata: Record<string, unknown> | null },
  searchName: string,
): boolean {
  const ask = searchName.trim().toLowerCase();
  return codexNames(entry).some(name => nameTier(name.trim().toLowerCase(), ask) !== null);
}

/**
 * The scenes one planned title names (#944): the scenes titled exactly that when there are
 * any, otherwise every scene a substring tier reaches. Decided over the whole index, before
 * the preload cap, so a cap never turns an exact hit into a substring set.
 */
function scenesNamedBy(sceneIndex: readonly SceneRef[], planned: string): SceneRef[] {
  const ask = planned.trim().toLowerCase();
  const tiered = sceneIndex
    .map(scene => ({ scene, tier: nameTier(scene.title.trim().toLowerCase(), ask) }))
    .filter(t => t.tier !== null);
  const exact = tiered.filter(t => t.tier === 0);
  return (exact.length > 0 ? exact : tiered).map(t => t.scene);
}

/**
 * Strip HTML tags, beat markers, and decode common entities to produce clean text.
 */
export function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\[Beat:[^\]]*\]/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Fetch all raw data needed for the research agents based on the planning output.
 * Deduplicates entity/scene references across tasks, fetches in parallel.
 * Returns a map keyed by task index → { codexEntries, scenes }.
 */
export interface FetchResearchResult {
  /** Per-task data: task index → matched codex entries + scenes */
  taskDataMap: Map<string, { codexEntries: CodexEntryData[]; scenes: SceneData[] }>;
  /**
   * Story data for agent tool lookups. Codex entries are held in full; scenes are an
   * index (id + title) plus a loader, so a scene's prose is read only when a task or a
   * tool call actually names it.
   */
  fullCache: StoryDataCache;
}

export async function fetchResearchData(
  plan: ResearchPlan,
  storyId: string,
  userClient: SupabaseClient,
  currentSceneId?: string,
  /**
   * The run's signal (the phase watchdog's). Every read here, and every lazy scene read a
   * tool call makes later through `fullCache.loadSceneText`, is cancelled when it aborts,
   * and none is issued after it has (#405).
   */
  signal?: AbortSignal,
): Promise<FetchResearchResult> {
  const emptyResult: FetchResearchResult = {
    taskDataMap: new Map(),
    fullCache: { codexEntries: [], scenes: [], loadSceneText: () => Promise.resolve(null) },
  };

  if (plan.tasks.length === 0) return emptyResult;

  // Always fetch all codex entries and the scene index — agents may discover
  // entities/scenes beyond what the planner identified via tool calls. Scene PROSE is the
  // expensive part (a whole manuscript, read on every research run), so it is fetched only
  // for the scenes a task names, and lazily for the ones a tool call asks for later.
  const [allCodexEntries, sceneIndex] = await Promise.all([
    fetchAllCodexEntries(storyId, userClient, signal),
    fetchSceneIndex(storyId, userClient, currentSceneId, signal),
  ]);

  // The scenes each task names, decided over the whole index (#944). A blank title never
  // names a scene, and an untitled scene is never named, so neither takes a preload slot.
  const taskSceneIds = plan.tasks.map(task =>
    new Set(task.scenes.flatMap(title => scenesNamedBy(sceneIndex, title)).map(scene => scene.id))
  );

  // Bounded: a generic title ("Scene") can match dozens of scenes, and the ids ride in the
  // request URL. Scenes past the cap stay reachable through get_scene_text.
  const wantedIds = new Set(
    sceneIndex
      .filter(scene => taskSceneIds.some(ids => ids.has(scene.id)))
      .slice(0, MAX_PRELOADED_SCENES)
      .map(scene => scene.id),
  );

  const sceneText = createSceneTextLoader(storyId, userClient, signal);
  await sceneText.preload([...wantedIds]);

  // Distribute pre-matched data to each task
  const taskDataMap = new Map<string, { codexEntries: CodexEntryData[]; scenes: SceneData[] }>();
  for (let i = 0; i < plan.tasks.length; i++) {
    const task = plan.tasks[i];
    const taskEntries = allCodexEntries.filter(entry =>
      task.entities.some(name => nameMatches(entry, name))
    );
    const matched = sceneIndex.filter(scene => wantedIds.has(scene.id) && taskSceneIds[i].has(scene.id));
    const loaded = await Promise.all(matched.map(scene => sceneText.load(scene.id)));
    const taskScenes: SceneData[] = [];
    matched.forEach((scene, n) => {
      const content = loaded[n];
      if (content !== null) taskScenes.push({ id: scene.id, title: scene.title, content });
    });
    taskDataMap.set(String(i), { codexEntries: taskEntries, scenes: taskScenes });
  }

  return {
    taskDataMap,
    fullCache: { codexEntries: allCodexEntries, scenes: sceneIndex, loadSceneText: sceneText.load },
  };
}

/**
 * Fetch story outline: chapter/scene titles and summaries.
 * Lightweight structural context for research agents.
 */
export async function fetchStoryOutline(
  storyId: string,
  userClient: SupabaseClient,
): Promise<string> {
  const { data: chapters, error: chaptersError } = await userClient
    .from('chapters')
    .select('id, title, chapter_number')
    .eq('story_id', storyId)
    .order('chapter_number', { ascending: true });

  if (chaptersError) {
    console.warn('[Research] Failed to fetch chapters for outline:', chaptersError.message);
    return '';
  }
  if (!chapters || chapters.length === 0) return '';

  const { data: scenes, error: scenesError } = await userClient
    .from('scenes')
    .select('title, summary, chapter_id, scene_number')
    .eq('story_id', storyId)
    .order('scene_number', { ascending: true });

  if (scenesError) {
    console.warn('[Research] Failed to fetch scenes for outline:', scenesError.message);
  }

  const scenesByChapter = new Map<string, Array<{ title: string; summary: string | null; scene_number: number }>>();
  for (const scene of (scenes || [])) {
    const list = scenesByChapter.get(scene.chapter_id) || [];
    list.push({ title: scene.title, summary: scene.summary, scene_number: scene.scene_number });
    scenesByChapter.set(scene.chapter_id, list);
  }

  let outline = '';
  for (const chapter of chapters) {
    outline += `Chapter ${chapter.chapter_number}: ${chapter.title}\n`;
    const chapterScenes = scenesByChapter.get(chapter.id) || [];
    for (const scene of chapterScenes) {
      outline += `  - ${scene.title}`;
      if (scene.summary) outline += `: ${scene.summary}`;
      outline += '\n';
    }
  }

  return outline.trim();
}

// --- Internal fetch helpers ---

/**
 * Hands the run's signal to a query, so an abort cancels the read in flight. postgrest-js
 * then RESOLVES `{ error }` rather than throwing, so callers still see a failed read.
 */
function cancellable<B extends { abortSignal(signal: AbortSignal): B }>(query: B, signal?: AbortSignal): B {
  return signal ? query.abortSignal(signal) : query;
}

/** A read the run itself cancelled is not a failure worth a log line. */
function warnUnlessAborted(signal: AbortSignal | undefined, what: string, detail: string): void {
  if (!signal?.aborted) console.warn(`[Research] Failed to fetch ${what}:`, detail);
}

async function fetchAllCodexEntries(
  storyId: string,
  userClient: SupabaseClient,
  signal?: AbortSignal,
): Promise<CodexEntryData[]> {
  const { data: story, error: storyError } = await cancellable(
    userClient.from('stories').select('codex_id').eq('id', storyId),
    signal,
  ).single();

  if (storyError) {
    warnUnlessAborted(signal, 'story codex_id', storyError.message);
    return [];
  }
  if (!story?.codex_id) return [];

  const { data: entries, error: entriesError } = await cancellable(
    userClient.from('codex_entries').select('id, title, content, metadata').eq('codex_id', story.codex_id),
    signal,
  );

  if (entriesError) {
    warnUnlessAborted(signal, 'codex entries', entriesError.message);
    return [];
  }
  if (!entries) return [];

  return entries.map((e: CodexEntryData) => ({
    id: e.id,
    title: e.title,
    content: stripHtml(e.content || ''),
    metadata: e.metadata,
  }));
}

/** Ids and titles only — `content` is the whole manuscript and stays out of this read. */
async function fetchSceneIndex(
  storyId: string,
  userClient: SupabaseClient,
  currentSceneId?: string,
  signal?: AbortSignal,
): Promise<SceneRef[]> {
  const { data: scenes, error } = await cancellable(
    userClient.from('scenes').select('id, title').eq('story_id', storyId),
    signal,
  );

  if (error) {
    warnUnlessAborted(signal, 'scenes', error.message);
    return [];
  }
  if (!scenes) return [];

  return scenes.filter((s: SceneRef) => s.id !== currentSceneId);
}

function cleanSceneText(html: string | null): string {
  const cleaned = stripHtml(html || '');
  return cleaned.length > MAX_SCENE_TEXT_LENGTH
    ? cleaned.substring(0, MAX_SCENE_TEXT_LENGTH) + '...[truncated]'
    : cleaned;
}

/**
 * Reads scene prose on demand and remembers it for the rest of the run, so several tasks
 * (or tool rounds) naming the same scene cost one read. A failed read is not remembered:
 * a later ask tries again.
 *
 * `signal` is the run's: an abort cancels a read in flight, and once it has aborted no
 * read is issued at all — `load` answers `null` ("could not read") straight away (#405).
 */
export function createSceneTextLoader(
  storyId: string,
  userClient: SupabaseClient,
  signal?: AbortSignal,
): { load: SceneTextLoader; preload: (sceneIds: string[]) => Promise<void> } {
  const texts = new Map<string, Promise<string | null>>();

  const read = async (sceneId: string): Promise<string | null> => {
    if (signal?.aborted) return null;
    try {
      const { data, error } = await cancellable(
        userClient.from('scenes').select('content').eq('story_id', storyId).eq('id', sceneId),
        signal,
      ).maybeSingle();
      if (!error && data) return cleanSceneText(data.content);
      if (error) warnUnlessAborted(signal, 'scene text', error.message);
    } catch (err) {
      warnUnlessAborted(signal, 'scene text', (err as Error).message);
    }
    return null;
  };

  const load: SceneTextLoader = (sceneId) => {
    const known = texts.get(sceneId);
    if (known) return known;
    // The forget-on-failure runs in a `.then`, so it always lands after `texts.set` — even
    // when `read` fails before its first await.
    const pending = read(sceneId).then((text) => {
      if (text === null) texts.delete(sceneId);
      return text;
    });
    texts.set(sceneId, pending);
    return pending;
  };

  // One query for the scenes the plan names, instead of one per scene.
  const preload = async (sceneIds: string[]): Promise<void> => {
    const missing = sceneIds.filter(id => !texts.has(id));
    if (missing.length === 0) return;
    try {
      const { data, error } = await cancellable(
        userClient.from('scenes').select('id, content').eq('story_id', storyId).in('id', missing),
        signal,
      );
      if (error) {
        warnUnlessAborted(signal, 'scenes', error.message);
        return;
      }
      for (const row of (data || []) as Array<{ id: string; content: string | null }>) {
        texts.set(row.id, Promise.resolve(cleanSceneText(row.content)));
      }
    } catch (err) {
      warnUnlessAborted(signal, 'scenes', (err as Error).message);
    }
  };

  return { load, preload };
}
