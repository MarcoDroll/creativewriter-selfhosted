/**
 * `parsePlanningOutput` must tell "the planner asked for no research" apart from "the
 * planner's answer could not be read" (#410). Both give no tasks, and only the second
 * deserves a warning: before `parsed`, an unreadable plan skipped research while the
 * client said "No additional research needed".
 */
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { parsePlanningOutput } from './planner.ts';

const VALID = JSON.stringify({
  research_tasks: [{ focus: 'the protagonist', entities: ['Ada'], scenes: ['Opening'] }],
});

Deno.test('a plan that asks for no research is parsed, with no tasks', () => {
  assertEquals(parsePlanningOutput('{"research_tasks": []}'), { tasks: [], parsed: true });
});

Deno.test('a valid plan is parsed, with its tasks', () => {
  const plan = parsePlanningOutput(VALID);
  assertEquals(plan.parsed, true);
  assertEquals(plan.tasks, [{ focus: 'the protagonist', entities: ['Ada'], scenes: ['Opening'] }]);
});

Deno.test('a fenced plan with nothing outside the fence is parsed', () => {
  assertEquals(parsePlanningOutput('```json\n' + VALID + '\n```').parsed, true);
});

Deno.test('prose with no JSON object is not parsed (#410)', () => {
  assertEquals(parsePlanningOutput('I think the scene needs more about Ada.'), { tasks: [], parsed: false });
});

Deno.test('an empty plan is not parsed (#410)', () => {
  assertEquals(parsePlanningOutput('').parsed, false);
});

// Until #949 the parser took everything from the first `{` to the last `}`, so a brace in
// the prose around a perfectly readable plan made it unreadable and research was skipped.
const VALID_TASKS = [{ focus: 'the protagonist', entities: ['Ada'], scenes: ['Opening'] }];

Deno.test('fenced JSON followed by a stray brace is parsed, with the fence\'s tasks (#949)', () => {
  const plan = parsePlanningOutput('```json\n' + VALID + '\n```\nNote: entities use {name} form.');
  assertEquals(plan, { tasks: VALID_TASKS, parsed: true });
});

Deno.test('a brace in a preamble does not hide the plan after it (#949)', () => {
  const plan = parsePlanningOutput('Entities use {name} form.\n' + VALID);
  assertEquals(plan, { tasks: VALID_TASKS, parsed: true });
});

Deno.test('a preamble brace that never closes does not hide the plan after it (#949)', () => {
  const plan = parsePlanningOutput('Looking at {the opening scene\n' + VALID);
  assertEquals(plan, { tasks: VALID_TASKS, parsed: true });
});

Deno.test('an unfenced plan followed by a stray brace is parsed (#949)', () => {
  const plan = parsePlanningOutput(VALID + '\nNote: entities use {name} form.');
  assertEquals(plan, { tasks: VALID_TASKS, parsed: true });
});

Deno.test('braces and escaped quotes inside the plan\'s strings are text, not structure (#949)', () => {
  const focus = 'what "}" means in the {curly} letter, and the \\ seal';
  const plan = parsePlanningOutput(JSON.stringify({ research_tasks: [{ focus, entities: ['A}da'] }] }) + ' and {more}');
  assertEquals(plan, { tasks: [{ focus, entities: ['A}da'], scenes: [] }], parsed: true });
});

Deno.test('an example object in a preamble that is not a plan is passed over (#949)', () => {
  const plan = parsePlanningOutput('I will answer in {"format": "json"} as asked:\n' + VALID);
  assertEquals(plan, { tasks: VALID_TASKS, parsed: true });
});

// Only a top-level object is a candidate: a plan nested in an object that is not one is not
// read, as it was not before #949.
Deno.test('a plan nested inside an object that is not one is not taken for the plan (#949)', () => {
  const plan = parsePlanningOutput('The shape is {"example": {"research_tasks": []}}.\n' + VALID);
  assertEquals(plan, { tasks: VALID_TASKS, parsed: true });
});

Deno.test('a fenced plan wins over an example plan in the preamble (#949)', () => {
  const plan = parsePlanningOutput(
    'If nothing were needed I would send {"research_tasks": []}, but here it is:\n```json\n' + VALID + '\n```',
  );
  assertEquals(plan, { tasks: VALID_TASKS, parsed: true });
});

// The planning prompt itself quotes `{"research_tasks": []}`, so a planner may echo it before
// the real plan. Taking the echo would skip research without a warning (#949 review).
Deno.test('a plan with tasks wins over an unfenced example plan without any (#949)', () => {
  assertEquals(
    parsePlanningOutput('If nothing is needed I return {"research_tasks": []}. Here:\n' + VALID),
    { tasks: VALID_TASKS, parsed: true },
  );
  assertEquals(
    parsePlanningOutput('A task needs a focus, not {"research_tasks": [{"x": 1}]}:\n' + VALID),
    { tasks: VALID_TASKS, parsed: true },
  );
});

Deno.test('a plan without tasks is still the answer when no plan has one (#949)', () => {
  assertEquals(parsePlanningOutput('{"research_tasks": []}\nEntities use {name} form.'), { tasks: [], parsed: true });
  assertEquals(parsePlanningOutput('{"research_tasks": []} or {"research_tasks": [{"x": 1}]}'), { tasks: [], parsed: true });
});

Deno.test('a quote in a prose brace does not swallow the plan after it (#949)', () => {
  assertEquals(parsePlanningOutput('Note {he said "hi} then:\n' + VALID), { tasks: VALID_TASKS, parsed: true });
});

Deno.test('a fence tagged in capitals, or with another tag, is read (#949)', () => {
  assertEquals(parsePlanningOutput('Plan:\n```JSON\n' + VALID + '\n```\n{x}').tasks, VALID_TASKS);
  assertEquals(parsePlanningOutput('Plan:\n```javascript\n' + VALID + '\n```\n{x}').tasks, VALID_TASKS);
});

Deno.test('a fence that is not a plan, or never closes, leaves the scan to find it (#949)', () => {
  for (const body of ['null', '[1, 2]', '{"format": "json"}']) {
    assertEquals(parsePlanningOutput('```json\n' + body + '\n```\n' + VALID).tasks, VALID_TASKS, body);
  }
  assertEquals(parsePlanningOutput('```json\n' + VALID + '\n{x}').tasks, VALID_TASKS);
});

// A plan cut at the token limit never balances. The objects inside it balance, but none is a
// plan, so a cut plan still reads as unreadable rather than as one of its tasks.
Deno.test('a plan cut off mid-object is not parsed (#949)', () => {
  assertEquals(parsePlanningOutput('{"research_tasks": [{"focus": "a"}, {"focus": "b"'), { tasks: [], parsed: false });
});

// The scan restarts at the next `{` after a span that does not parse, so a reply full of
// unclosed braces is read once per brace. `/research` takes the plan from the client with no
// length cap, so the characters read over all starts are bounded (#949). n unclosed braces
// before VALID (~80 characters) cost about n × (n/2 + 80) characters: ~2.2M for 2000, past the
// 1M budget, and ~165K for 500, inside it.
Deno.test('a plan behind more unclosed braces than the scan budget covers is not parsed (#949)', () => {
  assertEquals(parsePlanningOutput('{'.repeat(2000) + VALID), { tasks: [], parsed: false });
  assertEquals(parsePlanningOutput('{'.repeat(500) + VALID), { tasks: VALID_TASKS, parsed: true });
});

Deno.test('an object without a research_tasks array is not parsed (#410)', () => {
  assertEquals(parsePlanningOutput('{}').parsed, false);
  assertEquals(parsePlanningOutput('{"tasks": [{"focus": "x"}]}').parsed, false);
  assertEquals(parsePlanningOutput('{"research_tasks": null}').parsed, false);
});

Deno.test('tasks that all lack a usable focus are not parsed (#410)', () => {
  const plan = parsePlanningOutput('{"research_tasks": [{"description": "Ada"}, {"focus": ""}]}');
  assertEquals(plan, { tasks: [], parsed: false });
});

Deno.test('junk entries take no slot under the four-task cap and spend no entity budget (#410 review)', () => {
  const junk = Array.from({ length: 4 }, () => ({ description: 'x', entities: ['A', 'B', 'C', 'D', 'E'] }));
  const plan = parsePlanningOutput(JSON.stringify({
    research_tasks: [...junk, { focus: 'the setting', entities: ['Harbour'] }],
  }));
  assertEquals(plan, { tasks: [{ focus: 'the setting', entities: ['Harbour'], scenes: [] }], parsed: true });
});

Deno.test('a lone null task is not parsed, and one among valid tasks is skipped, not fatal (#410)', () => {
  assertEquals(parsePlanningOutput('{"research_tasks": [null]}'), { tasks: [], parsed: false });
  const plan = parsePlanningOutput('{"research_tasks": [null, "Ada", {"focus": "the setting"}]}');
  assertEquals(plan.parsed, true);
  assertEquals(plan.tasks, [{ focus: 'the setting', entities: [], scenes: [] }]);
});

// A blank entity or scene is a substring of every name, so research matched it against the
// whole codex, and it spent one of the five entity (three scene) slots doing so (#1200).
Deno.test('blank entities and scenes are dropped before either budget counts them (#1200)', () => {
  const plan = parsePlanningOutput(JSON.stringify({
    research_tasks: [
      { focus: 'one', entities: ['', '  ', ' Ada ', 'Bo'], scenes: ['', ' The Harbour '] },
      { focus: 'two', entities: ['\t', 'Cy', '', 'Di', 'Ed'], scenes: ['  ', 'The Duel', 'Aftermath'] },
    ],
  }));
  assertEquals(plan.tasks, [
    { focus: 'one', entities: ['Ada', 'Bo'], scenes: ['The Harbour'] },
    { focus: 'two', entities: ['Cy', 'Di', 'Ed'], scenes: ['The Duel', 'Aftermath'] },
  ]);
});

Deno.test('blanks take no slot under the per-task caps (#1200)', () => {
  const plan = parsePlanningOutput(JSON.stringify({
    research_tasks: [{ focus: 'one', entities: ['', '', '', '', '', 'Ada'], scenes: ['', ' ', '', 'Opening'] }],
  }));
  assertEquals(plan.tasks, [{ focus: 'one', entities: ['Ada'], scenes: ['Opening'] }]);
});
