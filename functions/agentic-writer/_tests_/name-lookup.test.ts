/**
 * Deno tests for how the research phase resolves a name to ONE codex entry or scene, and
 * which scenes a task's planned titles preload (#944).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net \
 *     supabase/functions/agentic-writer/_tests_/name-lookup.test.ts
 *
 * The lookups used to take the FIRST two-way substring match, so a short name shadowed a
 * longer one (or the reverse) depending on list order. The cases come from
 * `name-lookup.cases.ts`, which the browser's `AiToolExecutorService` spec runs too: the two
 * copies of the ranking must agree.
 */

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { fetchResearchData } from '../research.ts';
import type { CodexEntryData, StoryDataCache } from '../research.ts';
import { executeAgentToolCall } from '../agent-tools.ts';
import type { ResearchPlan } from '../planner.ts';
import { NAME_LOOKUP_CASES } from './name-lookup.cases.ts';

function cacheFor(candidates: Array<{ title: string; aliases?: string }>): StoryDataCache {
  const codexEntries: CodexEntryData[] = candidates.map((c, i) => ({
    id: `e${i}`,
    title: c.title,
    content: `entry ${i}`,
    metadata: c.aliases === undefined ? null : { aliases: c.aliases },
  }));
  return {
    codexEntries,
    scenes: candidates.map((c, i) => ({ id: `s${i}`, title: c.title })),
    loadSceneText: id => Promise.resolve(`text of ${id}`),
  };
}

for (const c of NAME_LOOKUP_CASES) {
  Deno.test(`get_codex_entry: ${c.name}`, async () => {
    const out = await executeAgentToolCall('get_codex_entry', { name: c.ask }, cacheFor(c.candidates));
    const answered = /\nentry (\d+)/.exec(out)?.[1];
    assertEquals(answered === undefined ? null : Number(answered), c.expected, out);
  });

  if (c.candidates.some(x => x.aliases !== undefined)) continue;
  Deno.test(`get_scene_text: ${c.name}`, async () => {
    const out = await executeAgentToolCall('get_scene_text', { title: c.ask }, cacheFor(c.candidates));
    const answered = /\ntext of s(\d+)$/.exec(out)?.[1];
    assertEquals(answered === undefined ? null : Number(answered), c.expected, out);
  });
}

// --- Preload: which scenes a task's planned titles read up front ---

interface Row { id: string; title: string }

/** Records the ids the batched preload asks for; serves the scene index and the codex. */
function fakeClient(
  scenes: Row[],
  codex: CodexEntryData[] = [],
): { client: SupabaseClient; preloaded: () => string[] | undefined } {
  let preloaded: string[] | undefined;
  const builder = (table: string) => {
    let ids: string[] | undefined;
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      in(_col: string, vals: string[]) { ids = vals; preloaded = vals; return chain; },
      abortSignal() { return chain; },
      single() { return Promise.resolve({ data: table === 'stories' ? { codex_id: 'codex-1' } : null, error: null }); },
      maybeSingle() { return chain.single(); },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        const data = table === 'codex_entries'
          ? codex
          : table !== 'scenes'
          ? []
          : ids
            ? scenes.filter(s => ids!.includes(s.id)).map(s => ({ id: s.id, content: `<p>${s.title}</p>` }))
            : scenes.map(s => ({ id: s.id, title: s.title }));
        return Promise.resolve({ data, error: null }).then(resolve, reject);
      },
    };
    return chain;
  };
  return { client: { from: builder } as unknown as SupabaseClient, preloaded: () => preloaded };
}

function plan(scenes: string[]): ResearchPlan {
  return { tasks: [{ focus: 'f', entities: [], scenes }] } as unknown as ResearchPlan;
}

Deno.test('a planned title that names a scene exactly preloads that scene alone', async () => {
  const { client, preloaded } = fakeClient([
    { id: 's39', title: 'Scene 39' },
    { id: 's3', title: 'Scene 3' },
  ]);
  const result = await fetchResearchData(plan(['scene 3']), 'story', client);

  assertEquals(preloaded(), ['s3']);
  assertEquals(result.taskDataMap.get('0')!.scenes.map(s => s.id), ['s3']);
});

Deno.test('a planned title with no exact scene still preloads every scene it partly names', async () => {
  const { client, preloaded } = fakeClient([
    { id: 'a', title: 'The Duel' },
    { id: 'b', title: 'Aftermath of the Duel' },
    { id: 'c', title: 'Harbour' },
  ]);
  await fetchResearchData(plan(['Duel']), 'story', client);

  assertEquals(preloaded(), ['a', 'b']);
});

Deno.test('one exact planned title does not narrow another planned title', async () => {
  const { client, preloaded } = fakeClient([
    { id: 's3', title: 'Scene 3' },
    { id: 's39', title: 'Scene 39' },
    { id: 'd', title: 'The Duel' },
    { id: 'd2', title: 'The Duel, Part Two' },
  ]);
  await fetchResearchData(plan(['Scene 3', 'Duel']), 'story', client);

  assertEquals(preloaded(), ['s3', 'd', 'd2']);
});

Deno.test('an exact planned title wins even when more than the preload cap partly match', async () => {
  const many: Row[] = Array.from({ length: 20 }, (_, n) => ({ id: `m${n}`, title: `Duel ${n + 100}` }));
  const { client, preloaded } = fakeClient([...many, { id: 'exact', title: 'Duel' }]);
  const result = await fetchResearchData(plan(['duel']), 'story', client);

  assertEquals(preloaded(), ['exact']);
  assertEquals(result.taskDataMap.get('0')!.scenes.map(s => s.id), ['exact']);
});

Deno.test('a one-character scene title is not preloaded for every planned title', async () => {
  const { client, preloaded } = fakeClient([
    { id: 'i', title: 'I' },
    { id: 'h', title: 'The Harbour' },
  ]);
  await fetchResearchData(plan(['The Harbour in winter']), 'story', client);

  assertEquals(preloaded(), ['h']);
});

Deno.test('a one-character entity does not pull in every codex entry that holds the letter', async () => {
  const codex: CodexEntryData[] = [
    { id: 'e', title: 'Elara', content: 'y', metadata: null },
    { id: 'a', title: 'A', content: 'z', metadata: null },
  ];
  const { client } = fakeClient([], codex);
  const p = { tasks: [{ focus: 'f', entities: ['a'], scenes: [] }] } as unknown as ResearchPlan;
  const { taskDataMap } = await fetchResearchData(p, 'story', client);

  assertEquals(taskDataMap.get('0')!.codexEntries.map(e => e.id), ['a']);
});

Deno.test('a one-character codex title is not pulled into every task', async () => {
  const codex: CodexEntryData[] = [
    { id: 'i', title: 'I', content: 'x', metadata: null },
    { id: 'e', title: 'Elara', content: 'y', metadata: null },
  ];
  const { client } = fakeClient([], codex);
  const p = { tasks: [{ focus: 'f', entities: ['Elara in winter'], scenes: [] }] } as unknown as ResearchPlan;
  const { taskDataMap } = await fetchResearchData(p, 'story', client);

  assertEquals(taskDataMap.get('0')!.codexEntries.map(e => e.id), ['e']);
});

Deno.test('a blank entity or planned title does not name an untitled entry or scene', async () => {
  const codex: CodexEntryData[] = [{ id: 'u', title: ' ', content: 'x', metadata: null }];
  const { client, preloaded } = fakeClient([{ id: 's', title: '' }], codex);
  const p = { tasks: [{ focus: 'f', entities: [''], scenes: ['  '] }] } as unknown as ResearchPlan;
  const { taskDataMap } = await fetchResearchData(p, 'story', client);

  assertEquals(taskDataMap.get('0')!.codexEntries, []);
  assertEquals(preloaded(), undefined);
});
