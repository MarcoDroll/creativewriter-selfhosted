/**
 * One case table for the name lookups that exist twice (#944): the Deep Writer's
 * `get_codex_entry` / `get_scene_text` (`findByName` in `../research.ts`) and the browser's beat
 * tools `lookup_codex` / `lookup_scene` (`AiToolExecutorService`). An Edge Function cannot
 * import from `src/`, so the ranking is written twice; this table is what holds the two copies
 * together. `name-lookup.test.ts` runs it here under Deno, and
 * `src/app/stories/services/ai-tool-executor.service.spec.ts` runs it through the browser copy
 * under Karma. Keep this file free of imports, or Karma can no longer bundle it.
 *
 * The ranking, best first: an exact title or alias (trimmed, case-insensitive); then a name
 * that contains the ask, shortest name first; then a name the ask contains, longest name first,
 * and only a name of at least two characters. A name of two or three characters must stand as
 * a word there (#1909). Remaining ties go to list order. A blank name or ask never matches.
 */
export interface NameLookupCase {
  name: string;
  /** Candidates in list order. `aliases` is the stored comma-string. */
  candidates: Array<{ title: string; aliases?: string }>;
  ask: string;
  /** Index of the candidate that must answer, or `null` for none. */
  expected: number | null;
}

export const NAME_LOOKUP_CASES: NameLookupCase[] = [
  {
    name: 'an exact title wins over an earlier title that contains the ask',
    candidates: [{ title: 'Annabel' }, { title: 'Anna' }],
    ask: 'anna',
    expected: 1,
  },
  {
    name: 'an exact title wins over an earlier title the ask contains',
    candidates: [{ title: 'Anna' }, { title: 'Anna Kent' }],
    ask: ' Anna Kent ',
    expected: 1,
  },
  {
    name: 'an exact title wins in either list order (Scene 3 / Scene 39)',
    candidates: [{ title: 'Scene 3' }, { title: 'Scene 39' }],
    ask: 'Scene 39',
    expected: 1,
  },
  {
    name: 'of two titles containing the ask, the shorter (closer) one answers',
    candidates: [{ title: 'Annabel' }, { title: 'Annie' }],
    ask: 'Ann',
    expected: 1,
  },
  {
    name: 'a title containing the ask beats an earlier title the ask contains',
    candidates: [{ title: 'Scene 3' }, { title: 'Scene 3 Dawn Patrol' }],
    ask: 'Scene 3 Dawn',
    expected: 1,
  },
  {
    name: 'of two titles the ask contains, the longer (more specific) one answers',
    candidates: [{ title: 'Anna' }, { title: 'Anna Kent' }],
    ask: 'the sister of Anna Kent',
    expected: 1,
  },
  {
    name: 'a one-character title is never found inside a longer ask',
    candidates: [{ title: 'A' }, { title: 'I' }],
    ask: 'A night in Paris',
    expected: null,
  },
  {
    name: 'a one-character title still answers exactly',
    candidates: [{ title: 'Interlude' }, { title: 'I' }],
    ask: 'i',
    expected: 1,
  },
  {
    name: 'a two-character title is found inside a longer ask',
    candidates: [{ title: 'Al' }],
    ask: "Al's car",
    expected: 0,
  },
  {
    name: 'a one-character ask is never found inside a longer title',
    candidates: [{ title: 'Elara' }, { title: 'Marta' }],
    ask: 'a',
    expected: null,
  },
  {
    // #1909: a name under MIN_UNBOUNDED_NAME_CHARS must stand as a word in the ask.
    name: 'a two-character title is never found inside a longer word',
    candidates: [{ title: 'Al' }],
    ask: 'Alice',
    expected: null,
  },
  {
    name: 'a three-character title is never found inside a longer word',
    candidates: [{ title: 'Ann' }],
    ask: "Annabel's horse",
    expected: null,
  },
  {
    name: 'a short title is found where it stands as a word, after an occurrence inside a word',
    candidates: [{ title: 'Ed' }],
    ask: 'she asked Ed',
    expected: 0,
  },
  {
    name: 'a short title joined by a hyphen is part of a longer name, not a word',
    candidates: [{ title: 'Al' }],
    ask: 'Al-Rashid',
    expected: null,
  },
  {
    name: 'a short title after an apostrophe is part of a longer name, not a word',
    candidates: [{ title: 'Al' }],
    ask: "D'Al the elder",
    expected: null,
  },
  {
    name: 'a short title in single quotes stands as a word',
    candidates: [{ title: 'Al' }],
    ask: "the character 'Al'",
    expected: 0,
  },
  {
    // Phone keyboards type the curly apostrophe.
    name: 'a short title after a curly apostrophe is part of a longer name, not a word',
    candidates: [{ title: 'Al' }],
    ask: 'D\u2019Al the elder',
    expected: null,
  },
  {
    name: 'a short title before a curly possessive stands as a word',
    candidates: [{ title: 'Al' }],
    ask: 'Al\u2019s car',
    expected: 0,
  },
  {
    // U+1D504 is a letter outside the BMP: each neighbour is read as a whole code point,
    // not as half of a surrogate pair, so it continues the word on either side.
    name: 'a letter outside the BMP continues the word on either side of a short title',
    candidates: [{ title: 'Al' }],
    ask: '\u{1D504}Al and Al\u{1D504}',
    expected: null,
  },
  {
    // A combining mark is part of the word it follows: Devanagari vowel signs are marks.
    name: 'a short title followed by a combining mark is inside a longer word',
    candidates: [{ title: '\u0930\u093E\u092E' }],
    ask: '\u0930\u093E\u092E\u093E\u092F\u0923',
    expected: null,
  },
  {
    // Han, Hiragana, Katakana and Thai are written without spaces: a neighbour from one of
    // them is a boundary, or no short CJK name would ever be found inside an ask.
    name: 'a two-character CJK title is found inside an unspaced CJK ask',
    candidates: [{ title: '\u674E\u660E' }],
    ask: '\u674E\u660E\u7684\u623F\u95F4',
    expected: 0,
  },
  {
    // The price of the exemption, accepted: a short Katakana name is found inside a longer one.
    name: 'a two-character Katakana title is found inside an unspaced Katakana ask',
    candidates: [{ title: '\u30A2\u30EB' }],
    ask: '\u30A2\u30EB\u30D0\u30FC\u30C8',
    expected: 0,
  },
  {
    name: 'a two-character Hiragana title is found inside an unspaced Hiragana ask',
    candidates: [{ title: '\u3086\u304D' }],
    ask: '\u3086\u304D\u306E\u3072',
    expected: 0,
  },
  {
    name: 'a two-character Thai title is found inside an unspaced Thai ask',
    candidates: [{ title: '\u0E19\u0E01' }],
    ask: '\u0E19\u0E01\u0E1A\u0E34\u0E19',
    expected: 0,
  },
  {
    name: 'a title of four characters or more is still found inside a longer word',
    candidates: [{ title: 'Anna' }],
    ask: "Annabelle's horse",
    expected: 0,
  },
  {
    // The word rule stops at short names, or a German genitive would stop matching.
    name: 'a long title is found inside a genitive',
    candidates: [{ title: 'Geralt' }],
    ask: 'Geralts Schwert',
    expected: 0,
  },
  {
    // U+20BB7 is one code point but two UTF-16 units: the minimum counts code points.
    name: 'a one-code-point title outside the BMP is never found inside a longer ask',
    candidates: [{ title: '\u{20BB7}' }],
    ask: '\u{20BB7}\u91CE\u5BB6',
    expected: null,
  },
  {
    name: 'of two equally short titles containing the ask, the first answers',
    candidates: [{ title: 'Anne' }, { title: 'Anna' }],
    ask: 'ann',
    expected: 0,
  },
  {
    name: 'of two equally long titles the ask contains, the first answers',
    candidates: [{ title: 'Kent' }, { title: 'Anna' }],
    ask: 'Anna Kent',
    expected: 0,
  },
  {
    name: 'two candidates with one title resolve to the first',
    candidates: [{ title: 'Interlude' }, { title: 'interlude' }],
    ask: 'INTERLUDE',
    expected: 0,
  },
  {
    name: 'a blank title never answers a non-blank ask',
    candidates: [{ title: '' }, { title: 'The Duel' }],
    ask: 'The Duel at dawn',
    expected: 1,
  },
  {
    name: 'a blank ask finds nothing, not even an untitled candidate',
    candidates: [{ title: '  ' }, { title: 'The Duel' }],
    ask: '   ',
    expected: null,
  },
  // Aliases: codex only; scene lookups run only the cases above, which have none.
  {
    name: 'an exact alias wins over an earlier title that contains the ask',
    candidates: [{ title: 'Annabel Kent' }, { title: 'Anna Marsh', aliases: 'Ann, the Widow' }],
    ask: 'Ann',
    expected: 1,
  },
  {
    name: 'an exact alias and an exact title tie, and the first in the list answers (alias first)',
    candidates: [{ title: 'Anna Marsh', aliases: 'Ann' }, { title: 'Ann' }],
    ask: 'ann',
    expected: 0,
  },
  {
    name: 'an exact alias and an exact title tie, and the first in the list answers (title first)',
    candidates: [{ title: 'Ann' }, { title: 'Anna Marsh', aliases: 'Ann' }],
    ask: 'ann',
    expected: 0,
  },
  {
    name: 'an entry is ranked by the name that matched, not by its title',
    candidates: [{ title: 'Annabel', aliases: 'Bel' }, { title: 'Mira', aliases: 'Anni' }],
    ask: 'Ann',
    expected: 1,
  },
  {
    name: 'a one-character alias is never found inside a longer ask',
    candidates: [{ title: 'Ivo', aliases: 'I' }],
    ask: 'I went home',
    expected: null,
  },
  {
    name: 'an untitled entry is still found by its alias',
    candidates: [{ title: '', aliases: 'White Wolf' }],
    ask: 'white wolf',
    expected: 0,
  },
];
