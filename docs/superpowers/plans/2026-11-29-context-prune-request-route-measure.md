# Context prune on the request route: measurement build (0.1.4) Implementation Plan

> **For agentic workers:** Use the project's plan runner (recommended) or implement this plan task-by-task yourself. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build 0.1.4: an `http.fetch` hook that replaces stored runs of tool messages in each model request, with `/contextmon prune [n]` and `/contextmon prune inside` as the only triggers, and measure P1 to P16 of the design with it.

**Architecture:** Pure functions read and rewrite the request body (`body.ts`) and build notes and the prune file (`notes.ts`). A small state module keeps the stored runs in memory and in a file (`prunestate.ts`). One hook module (`fetchflow.ts`) wires them: it replaces stored runs, makes at most 1 manual jump, sets 1 cache mark and passes the body on. The compaction route of 0.1.3 is removed.

**Tech Stack:** TypeScript 5.9.3, the Claude Code mod API (`claude-code`, `claude-code/testing`), `claude plugin test`.

**Spec:** `docs/superpowers/specs/2026-11-29-context-prune-request-route-design.md` ("Measure first" names this build). The note and the prune file: `docs/superpowers/specs/2026-11-28-context-prune-design.md`.

## Global Constraints

- contextmon names no other plugin, no host, no user, no forge and no home path, in code, tests, texts and docs.
- Checks, from the repository root: `bash tools/test.sh` and `tsc --noEmit -p plugin/tsconfig.json` (TypeScript 5.9.3). Both pass at the end of every task.
- The hook reads and writes the body only: never the URL, the method or a header. It logs numbers, role letters, block type names and key names only: no content, no header value.
- A request with nothing to replace, no flag and no mark leaves with `next(e)`, the same object: byte for byte as the engine wrote it.
- No automatic jump and no new setting in this build. The only triggers are `/contextmon prune [n]` and `/contextmon prune inside`.
- A rider (a `system` role message, or a user message of `<system-reminder>` text only) is never removed: it can carry a prompt that a person sent into a running turn.
- Tests of plugin functions that take the hook-side `$` use the hand-made engine of `plugin/tests/fake.ts` (Task 3), as `config.test.ts` does with its own; the test kit's `$` is not an `EngineInterface`.
- A source file stays under 400 lines, and so does its test file.
- A text block of a user tool message always stays in context, a `<system-reminder>` one too: `keptBlocks` keeps every text block.
- Fixed values: the estimate of a span is `Math.ceil(sum of the characters of JSON.stringify(message) / 2.6)`; 2 failures in a row stop new jumps; a body with 4 cache marks gets no jump and no mark; the inside jump keeps the newest 4 tool messages.
- Commit once per task, do not push. The commit message ends with the session's `Co-Authored-By` line.

## Review Focus

1. A message whose `content` is a string is never changed, by a replacement or by the cache mark, and a marked message is replaced by a copy. Test: `set_mark_skips_string_content_thinking_and_empty_text_and_copies` (Task 1).
2. A body where a call and its result are not both inside a sequence, at the jump and at every later replacement: no run, the body stays. Tests: `an_unpaired_sequence_is_no_run`, `find_run_checks_the_pairs_again` (Task 1).
3. Two model requests that pass the hook at once: 1 jump at most, and both get the same replacements. Test: `two_requests_at_once_make_one_jump` (Task 4).
4. A request outside a main-loop step (a fork, a side request) while the flag waits: no jump, the flag stays. Test: `a_request_outside_a_main_step_keeps_the_flag` (Task 4). Known gap of this build: a subagent's or a fork's request that runs during a main step passes this gate. P2 names the signal that closes it. Task 6 (Step 2a) narrows it with a count check before P1, P3 and P8, and the second plan closes it.
5. A person's text and a rider inside a pruned run: both are still in the sent body, after the note. Test: `the_flag_makes_one_jump_at_a_turn_start` (Task 4).
6. A state file that exists and is broken or unreadable: the prune is off for the session, and no jump writes over the file. Tests: `a_broken_state_file_turns_the_prune_off`, `an_unreadable_state_file_turns_the_prune_off_and_a_failed_move_rejects` (Task 3).

---

### Task 1: The body's shape (`body.ts`)

**Files:**
- Create: `plugin/hooks/body.ts`
- Test: `plugin/tests/body.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:

```ts
export type Block = { type: string; [key: string]: unknown }
export type BodyMessage = { role: string; content: string | Block[]; [key: string]: unknown }
export type Body = { messages: BodyMessage[]; [key: string]: unknown }
/** Message indexes, end exclusive. */
export type Span = { start: number; end: number }

export function parseBody(text: string): Body | undefined
export function blocksOf(m: BodyMessage): Block[]
export function isToolMessage(m: BodyMessage): boolean
export function isRider(m: BodyMessage): boolean
export function startsWithThinking(m: BodyMessage): boolean
export function turnsOf(messages: readonly BodyMessage[], notes: ReadonlySet<number>): Span[]
export function isFinished(messages: readonly BodyMessage[], turn: Span): boolean
export function isFresh(messages: readonly BodyMessage[], turn: Span): boolean
export function runsIn(messages: readonly BodyMessage[], span: Span, notes: ReadonlySet<number>): Span[]
export function findRun(messages: readonly BodyMessage[], first: string, last: string): Span | undefined
export function keptBlocks(messages: readonly BodyMessage[], run: Span): Block[]
export function ridersOf(messages: readonly BodyMessage[], run: Span): BodyMessage[]
export function estimate(messages: readonly BodyMessage[], span: Span): number
export function countMarks(body: Body): number
export function engineMark(body: Body): unknown
export function markTarget(messages: readonly BodyMessage[], index: number): number | undefined
export function setMark(messages: BodyMessage[], index: number, mark: unknown): number | undefined
export function shapeOf(body: Body): { keys: string; roles: string; riders: string; blocks: string; marks: string; model: string; tools: string; system: string }
```

Rules (each is 1 pure function, no `$`):

- `parseBody`: `JSON.parse`; a non-array object whose `messages` is an array of objects, each with a string `role` and a `content` that is a string or an array; anything else, and bad JSON, is `undefined`.
- `blocksOf`: a string content is `[{ type: 'text', text }]`; an array is returned as it is.
- `isToolMessage`: role `assistant` with a block of type `tool_use`, or role `user` with a block of type `tool_result`.
- `isRider`: role `system`; or role `user` with at least 1 block, where every block is of type `text` and its text starts with `<system-reminder>` after leading white space.
- `startsWithThinking`: role `assistant` and the first block is of type `thinking` or `redacted_thinking`.
- `turnsOf`: a turn starts at a message of role `user` that is no tool message, no rider and whose index is not in `notes`; it ends before the next turn start, the last one at `messages.length`. Messages before the first turn start are in no turn.
- `isFinished`: the last message of the turn that is no rider is an assistant message with no `tool_use` block and with at least 1 `text` block whose text is not empty after a trim: a turn that ends in thinking alone, or in an empty message, is not finished.
- `isFresh`: every message of the turn after its first is a rider (the request that opens a turn).
- `runsIn`: inside `span`, each longest sequence that starts at an assistant tool message and continues over tool messages and riders; an index in `notes` ends a sequence. The sequence ends after its last user tool message plus the riders that directly follow it; assistant tool messages after that point are outside. A sequence is a run only when the set of its `tool_use` ids equals the set of its `tool_result` `tool_use_id` values, and when its tool messages hold no block type outside this list: `text`, `thinking`, `redacted_thinking` and `tool_use` in an assistant message; `tool_result` and `text` in a user message. Any other sequence is left out, so its text stays in context.
- `findRun`: `start` is the index of the assistant message that holds a `tool_use` block with id `first`; the core end is the index of the user message that holds a `tool_result` with `tool_use_id` `last`; the end moves over the riders that directly follow. `undefined` when one id is missing, when `start` is not before the core end, when a message in between is neither a tool message nor a rider, or when the `tool_use` ids and the `tool_result` ids of the span are not the same set, or when a tool message of the span holds a block type outside the list of `runsIn` (a stored run is checked by the same rules in every body).
- `keptBlocks`: for each user tool message in the run, in order, each block of type `text`, as `{ type: 'text', text }` (no other key).
- `ridersOf`: the riders of the run, in order, the same objects.
- `estimate`: `Math.ceil(sum of JSON.stringify(message).length / 2.6)` over the span.
- `countMarks`: the count of blocks with an own `cache_control` key in `body.system` (when an array), `body.tools` (when an array) and every message's blocks (top level only), plus 1 when the body has an own top-level `cache_control` key (automatic caching counts against the same limit of 4).
- `engineMark`: from the last message backwards, and in a message from its last block backwards, the first `cache_control` value; `undefined` when no message block has one.
- `markTarget`: from `index` down to 0, the first message whose content is an array with a markable block: a block that is not of type `thinking` or `redacted_thinking` and is not a `text` block with empty text. A `system` role message with blocks counts; a string content never does. `undefined` when no such message exists, and for an index under 0.
- `setMark`: at `markTarget(messages, index)`: that message and its last markable block are copied, the copy of the block gets `cache_control: mark`, and the copy replaces `messages[i]`; the object that was there is not changed. Returns `i`, or `undefined` with no target.
- `shapeOf`: `keys`: the body's own key names, sorted, joined with `,`. `roles`: 1 letter for each message: `u` a user message that is no tool message and no rider, `r` a user tool message, `m` a user rider, `a` an assistant message with no tool call, `k` an assistant tool message that `startsWithThinking`, `c` another assistant tool message, `s` a `system` message, `?` another role. `riders`: `<count>/<sum of JSON.stringify(message).length>` over the riders. `blocks`: `<type>:<count>` over all message blocks (a string content counts as 1 `text`), sorted by type, joined with `,`. `marks`: `s<count of marked blocks in body.system>`, `,t<count of marked entries in body.tools>`, then `,<message index>.<block index>` for each marked message block in order. `model`: `body.model` when it is a string, else `-`. `tools`: the length of `body.tools` when it is an array, else `-`. `system`: the count of blocks when `body.system` is an array, `str` when it is a string, else `-`.

- [ ] **Step 1: Write the failing tests** in `plugin/tests/body.test.ts`, with these helpers and tests:

```ts
import { expect, test } from 'claude-code/testing'
import { blocksOf, countMarks, engineMark, estimate, findRun, isFinished, isFresh, isRider, isToolMessage, keptBlocks, markTarget, parseBody, ridersOf, runsIn, setMark, shapeOf, startsWithThinking, turnsOf, type BodyMessage } from '../hooks/body'

const u = (text: string): BodyMessage => ({ role: 'user', content: [{ type: 'text', text }] })
const a = (text: string): BodyMessage => ({ role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text }] })
const call = (id: string, say = ''): BodyMessage => ({ role: 'assistant', content: [...(say ? [{ type: 'text', text: say }] : []), { type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] })
const res = (id: string, own = ''): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'out ' + id }] }, ...(own ? [{ type: 'text', text: own }] : [])] })
const sys = (text = 'note'): BodyMessage => ({ role: 'system', content: text })
const rem = (): BodyMessage => u('<system-reminder>\nx\n</system-reminder>')
const NONE = new Set<number>()
//            0        1      2          3         4      5          6         7      8       9          10         11                    12       13
const MSGS = [u('p1'), sys(), call('t1'), res('t1'), sys(), call('t2'), res('t2'), rem(), a('A1'), u('p2'), call('t3'), res('t3', 'also abc'), a('A2'), u('p3')]

test('parse_body_takes_only_a_messages_object', () => {
  expect(parseBody('{"messages":[{"role":"user","content":"x"}],"model":"m"}')?.messages.length).toBe(1)
  for (const bad of ['', 'x', '[]', '{}', '{"messages":3}', '{"messages":[{"role":1,"content":"x"}]}', '{"messages":[{"role":"user","content":3}]}']) expect(parseBody(bad)).toBeUndefined()
})
test('string_content_is_read_as_one_text_block', () => {
  expect(blocksOf(sys('abc'))).toEqual([{ type: 'text', text: 'abc' }])
})
test('tool_messages_riders_and_thinking', () => {
  expect(MSGS.map(isToolMessage)).toEqual([false, false, true, true, false, true, true, false, false, false, true, true, false, false])
  expect(MSGS.map(isRider)).toEqual([false, true, false, false, true, false, false, true, false, false, false, false, false, false])
  expect([a('A'), call('t1'), u('p')].map(startsWithThinking)).toEqual([true, false, false])
  expect(isRider(u('  \n<system-reminder>x</system-reminder>'))).toBe(true)
})
test('turns_start_at_a_prompt_and_skip_notes', () => {
  expect(turnsOf(MSGS, NONE)).toEqual([{ start: 0, end: 9 }, { start: 9, end: 13 }, { start: 13, end: 14 }])
  expect(turnsOf(MSGS, new Set([9]))).toEqual([{ start: 0, end: 13 }, { start: 13, end: 14 }])
})
test('a_finished_turn_ends_with_an_answer_and_a_fresh_turn_holds_only_riders', () => {
  expect(turnsOf(MSGS, NONE).map(t => isFinished(MSGS, t))).toEqual([true, true, false])
  expect(isFinished([u('p'), call('t1'), res('t1'), sys()], { start: 0, end: 4 })).toBe(false)
  expect(isFinished([u('p'), a('A'), sys()], { start: 0, end: 3 })).toBe(true)
  expect(isFresh(MSGS, { start: 13, end: 14 })).toBe(true)
  expect(isFresh([u('p'), sys(), rem()], { start: 0, end: 3 })).toBe(true)
  expect(isFresh(MSGS, { start: 9, end: 13 })).toBe(false)
})
test('a_run_takes_its_riders_and_ends_after_the_last_result', () => {
  expect(runsIn(MSGS, { start: 0, end: 9 }, NONE)).toEqual([{ start: 2, end: 8 }])
  expect(runsIn(MSGS, { start: 9, end: 13 }, NONE)).toEqual([{ start: 10, end: 12 }])
  expect(runsIn([u('p'), call('t1'), res('t1'), call('t2')], { start: 0, end: 4 }, NONE)).toEqual([{ start: 1, end: 3 }])
  expect(runsIn([u('p'), call('t1'), res('t1'), rem(), call('t2'), res('t2')], { start: 0, end: 6 }, new Set([3]))).toEqual([{ start: 1, end: 3 }, { start: 4, end: 6 }])
})
test('an_unpaired_sequence_is_no_run', () => {
  expect(runsIn([u('p'), call('t1'), res('t9'), a('A')], { start: 0, end: 4 }, NONE)).toEqual([])
})
test('a_sequence_with_an_unknown_block_type_is_no_run', () => {
  const odd: BodyMessage = { role: 'assistant', content: [{ type: 'server_tool_use', id: 's1', name: 'web_search', input: {} }, { type: 'tool_use', id: 't1', name: 'Bash', input: {} }] }
  expect(runsIn([u('p'), odd, res('t1'), a('A')], { start: 0, end: 4 }, NONE)).toEqual([])
  const pic: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }, { type: 'image', source: {} }] }
  expect(runsIn([u('p'), call('t1'), pic, a('A')], { start: 0, end: 4 }, NONE)).toEqual([])
  expect(findRun([u('p'), call('t1'), pic, a('A')], 't1', 't1')).toBeUndefined()      // a stored run is checked by the same list
})
test('a_turn_that_ends_in_thinking_alone_or_in_an_empty_message_is_not_finished', () => {
  const think: BodyMessage = { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }] }
  expect(isFinished([u('p'), call('t1'), res('t1'), think], { start: 0, end: 4 })).toBe(false)
  expect(isFinished([u('p'), { role: 'assistant', content: [] }], { start: 0, end: 2 })).toBe(false)
  expect(isFinished([u('p'), { role: 'assistant', content: '  ' }], { start: 0, end: 2 })).toBe(false)
  expect(isFinished([u('p'), { role: 'assistant', content: 'A' }], { start: 0, end: 2 })).toBe(true)
})
test('find_run_by_its_first_and_last_id', () => {
  expect(findRun(MSGS, 't1', 't2')).toEqual({ start: 2, end: 8 })
  expect(findRun(MSGS, 't3', 't3')).toEqual({ start: 10, end: 12 })
  expect(findRun(MSGS, 't1', 't3')).toBeUndefined()
  expect(findRun(MSGS, 't1', 'gone')).toBeUndefined()
  expect(findRun(MSGS, 't2', 't1')).toBeUndefined()
})
test('find_run_checks_the_pairs_again', () => {
  expect(findRun([u('p'), call('t1'), res('t9'), call('t2'), res('t2'), a('A')], 't1', 't2')).toBeUndefined()
})
test('kept_text_riders_and_the_estimate', () => {
  expect(keptBlocks(MSGS, { start: 10, end: 12 })).toEqual([{ type: 'text', text: 'also abc' }])
  expect(keptBlocks(MSGS, { start: 2, end: 8 })).toEqual([])
  const riders = ridersOf(MSGS, { start: 2, end: 8 })
  expect(riders.length).toBe(2)
  expect(riders[0]).toBe(MSGS[4])
  expect(riders[1]).toBe(MSGS[7])
  expect(estimate(MSGS, { start: 0, end: 1 })).toBe(Math.ceil(JSON.stringify(MSGS[0]).length / 2.6))
})
test('marks_are_counted_and_the_engine_mark_is_the_last_one', () => {
  const mark = { type: 'ephemeral', ttl: '1h' }
  const marked: BodyMessage = { role: 'user', content: [{ type: 'text', text: 'x', cache_control: mark }] }
  const body = { system: [{ type: 'text', text: 's', cache_control: mark }, { type: 'text', text: 's2', cache_control: mark }], tools: [{ name: 't' }], messages: [u('p'), marked, sys()] }
  expect(countMarks(body)).toBe(3)
  expect(engineMark(body)).toEqual(mark)
  expect(engineMark({ messages: [u('p')] })).toBeUndefined()
})
test('set_mark_skips_string_content_thinking_and_empty_text_and_copies', () => {
  const blocks: BodyMessage = { role: 'system', content: [{ type: 'text', text: 'blocks' }] }
  const msgs = [u('p'), blocks, sys('text only')]
  expect(markTarget(msgs, 2)).toBe(1)
  expect(setMark(msgs, 2, { type: 'ephemeral' })).toBe(1)
  expect(msgs[2]).toEqual(sys('text only'))
  expect(msgs[1]).not.toBe(blocks)                       // a copy replaced the entry
  expect(blocks.content).toEqual([{ type: 'text', text: 'blocks' }])
  expect((msgs[1]!.content as { cache_control?: unknown }[])[0]!.cache_control).toEqual({ type: 'ephemeral' })
  const think: BodyMessage[] = [u('p'), { role: 'assistant', content: [{ type: 'text', text: 'A' }, { type: 'text', text: '' }, { type: 'thinking', thinking: 't', signature: 's' }] }]
  expect(setMark(think, 1, {})).toBe(1)
  expect((think[1]!.content as object[]).map(b => 'cache_control' in b)).toEqual([true, false, false])
  expect(markTarget([sys('a')], 0)).toBeUndefined()
  expect(markTarget(msgs, -1)).toBeUndefined()
  expect(setMark([sys('a')], 0, {})).toBeUndefined()
})
test('the_shape_of_a_body_holds_names_and_counts_only', () => {
  const last: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'secret', cache_control: {} }] }
  expect(shapeOf({ model: 'm', system: [{ type: 'text', text: 's', cache_control: {} }], messages: [u('p'), sys(), call('t1'), last] }))
    .toEqual({ keys: 'messages,model,system', roles: 'uscr', riders: '1/34', blocks: 'text:2,tool_result:1,tool_use:1', marks: 's1,t0,3.0', model: 'm', tools: '-', system: '1' })
})
test('a_top_level_cache_control_counts_as_a_mark', () => {
  expect(countMarks({ cache_control: {}, system: [{ type: 'text', text: 's', cache_control: {} }], messages: [u('p')] })).toBe(2)
})
```

- [ ] **Step 2: Run the tests and see them fail**

Run: `bash tools/test.sh`
Expected: FAIL, the module `../hooks/body` is not found.

- [ ] **Step 3: Implement the 18 functions in `plugin/hooks/body.ts`** by the rules above. `setMark` must leave the input message objects untouched and replace the array entry.

- [ ] **Step 4: Run both checks**

Run: `bash tools/test.sh && tsc --noEmit -p plugin/tsconfig.json`
Expected: every test passes, `tsc` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add plugin/hooks/body.ts plugin/tests/body.test.ts
git commit -m "feat: read the shape of a model request body"
```

### Task 2: Notes and the prune file from body runs (`notes.ts`)

**Depends on:** Task 1

**Files:**
- Create: `plugin/hooks/notes.ts`
- Test: `plugin/tests/notes.test.ts`

**Interfaces:**
- Consumes: `Block`, `BodyMessage`, `Span`, `blocksOf`, `isRider`, `keptBlocks`, `ridersOf`, `estimate` from `./body`.
- Produces:

```ts
export const wrapNote: (text: string) => string            // the same text as in prune.ts of 0.1.3
export type Call = { id: string; tool: string; input: Record<string, unknown>; result: string }
export function shortText(call: Call): string
export type RunPlan = { first: string; last: string; note: string }
export type JumpPlan = { runs: RunPlan[]; fileText: string; calls: number; tokens: number }
export function planJump(messages: readonly BodyMessage[], runs: readonly Span[], o: { file: string; name: string; sessionId: string; iso: string }): JumpPlan
/** What stands in a run's place: the note message with the run's kept text, then the run's riders. */
export function replacementFor(messages: readonly BodyMessage[], run: Span, note: string): BodyMessage[]
```

`plugin/hooks/prune.ts` and its test stay untouched in this task: the compaction route uses them until Task 5 deletes both.

Rules:

- `shortText`: as `prune.ts` does today (`input.description`, else the first string among `file_path`, `path`, `pattern`, `command`, `url`, `query`; white space collapsed; 80 characters), and for `AskUserQuestion` `"<first question>" -> <result>` cut to 200. No agent suffix.
- `planJump`: the file text starts with `# contextmon prune <name> · session <sessionId> · <iso>` and an empty line. Then, for each run in order and each message of the run in order:
  - an assistant message: each text block gives `## text`, its lines, an empty line; a `thinking` or `redacted_thinking` block gives nothing; each `tool_use` block gives a section `## r<N> <label>`, `input: <JSON of input>`, `output:`, the result's lines, an empty line. `N` counts from 1 through the whole file. The label is `<name>: <shortText>`, or `<name>` when the short text is empty; white space in the name is collapsed as in the short text, so a label is 1 line. A call with no `input` writes `input: {}`.
  - the result of a call: the `tool_result` block with its id anywhere in the run; its text is the string content, or the text blocks of an array content joined with a line break, with `[<type>]` on a line of its own for each other block; an absent result is the empty string.
  - a user tool message: each text block gives `## user text`, its lines, an empty line (the text also stays in context).
  - a rider gives nothing: it stays in context.
- The note of a run: `wrapNote` of the heading `[contextmon prune: <1 tool call | N tool calls> removed here. Full text: <file>]` and 1 line `r<N> L<first>-<last> <label>` for each call of that run; the line range is the section's lines in the file, 1-based, without the empty line after it. In the note, each `<` of a label is written as `&lt;` (the file keeps the label as it is), so a label cannot close the wrapper of `wrapNote`.
- `RunPlan.first` is the id of the first `tool_use` block of the run's first message; `RunPlan.last` is the `tool_use_id` of the last `tool_result` block of the run's last user tool message.
- `calls` is the count of sections; `tokens` is, summed over the runs, `Math.ceil(characters of JSON.stringify of the run's tool messages / 2.6)`: riders stay, so they do not count.
- `replacementFor`: `[{ role: 'user', content: [{ type: 'text', text: note }, ...keptBlocks(messages, run)] }, ...ridersOf(messages, run)]`.

- [ ] **Step 1: Write the failing tests** in `plugin/tests/notes.test.ts` (reuse the helpers `u`, `a`, `call`, `res`, `sys` of Task 1's test, copied):

```ts
const O = { file: '/c/contextmon/prune/s1/p1.md', name: 'p1', sessionId: 's1', iso: '2026-11-29T00:00:00.000Z' }
const MSGS = [u('list xyz'), call('t1', 'I check first.'), res('t1'), sys('hook says hi'), call('t2'), res('t2', 'also check abc'), a('Done.'), u('next')]

test('the_file_holds_every_removed_part_in_order', () => {
  const plan = planJump(MSGS, [{ start: 1, end: 6 }], O)
  expect(plan.fileText.split('\n')).toEqual([
    '# contextmon prune p1 · session s1 · 2026-11-29T00:00:00.000Z', '',
    '## text', 'I check first.', '',
    '## r1 Bash: ls', 'input: {"command":"ls"}', 'output:', 'out t1', '',
    '## r2 Bash: ls', 'input: {"command":"ls"}', 'output:', 'out t2', '',
    '## user text', 'also check abc', '',
  ])
  expect(plan.calls).toBe(2)
  expect(plan.fileText).not.toContain('hook says hi')
})
test('the_note_lists_each_call_with_its_line_range', () => {
  const [run] = planJump(MSGS, [{ start: 1, end: 6 }], O).runs
  expect(run).toEqual({ first: 't1', last: 't2', note: wrapNote('[contextmon prune: 2 tool calls removed here. Full text: /c/contextmon/prune/s1/p1.md]\nr1 L6-9 Bash: ls\nr2 L11-14 Bash: ls') })
})
test('two_runs_share_one_file_and_one_numbering', () => {
  const more = [...MSGS, call('t3'), res('t3'), a('Found.')]
  const plan = planJump(more, [{ start: 1, end: 6 }, { start: 8, end: 10 }], O)
  expect(plan.runs.map(r => [r.first, r.last])).toEqual([['t1', 't2'], ['t3', 't3']])
  expect(plan.runs[1]!.note).toContain('1 tool call removed here')
  expect(plan.runs[1]!.note).toContain('\nr3 L19-22 Bash: ls')
  const chars = (indexes: number[]) => indexes.reduce((n, i) => n + JSON.stringify(more[i]).length, 0)
  expect(plan.tokens).toBe(Math.ceil(chars([1, 2, 4, 5]) / 2.6) + Math.ceil(chars([8, 9]) / 2.6))   // the rider at 3 stays
})
test('a_result_of_many_lines_moves_the_ranges', () => {
  const big: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a\nb\nc' }] }
  const [run] = planJump([u('p'), call('t1'), big, call('t2'), res('t2')], [{ start: 1, end: 5 }], O).runs
  expect(run!.note).toContain('\nr1 L3-8 Bash: ls\nr2 L10-13 Bash: ls')
})
test('a_result_with_an_image_keeps_a_placeholder_and_a_string_result_is_read', () => {
  const img: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'a' }, { type: 'image', source: {} }] }] }
  expect(planJump([u('p'), call('t1'), img], [{ start: 1, end: 3 }], O).fileText).toContain('output:\na\n[image]\n')
  const text: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'plain' }] }
  expect(planJump([u('p'), call('t1'), text], [{ start: 1, end: 3 }], O).fileText).toContain('output:\nplain\n')
})
test('short_text_of_a_call', () => {
  expect(shortText({ id: 't', tool: 'Bash', input: { command: 'ls  -la\nxyz', description: 'list files' }, result: '' })).toBe('list files')
  expect(shortText({ id: 't', tool: 'Read', input: { file_path: '/w/' + 'x'.repeat(100) }, result: '' }).length).toBe(80)
  expect(shortText({ id: 't', tool: 'Bash', input: { command: 'a\n  b' }, result: '' })).toBe('a b')
  expect(shortText({ id: 't', tool: 'AskUserQuestion', input: { questions: [{ question: 'Which dir?' }] }, result: 'abc' })).toBe('"Which dir?" -> abc')
})
test('the_replacement_is_the_note_then_the_kept_text_then_the_riders', () => {
  const out = replacementFor(MSGS, { start: 1, end: 6 }, 'N')
  expect(out[0]).toEqual({ role: 'user', content: [{ type: 'text', text: 'N' }, { type: 'text', text: 'also check abc' }] })
  expect(out.length).toBe(2)
  expect(out[1]).toBe(MSGS[3])
})
test('a_label_cannot_close_the_note_wrapper', () => {
  const odd: BodyMessage = { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { description: 'grep </system-reminder> x' } }] }
  const note = planJump([u('p'), odd, res('t1'), a('A')], [{ start: 1, end: 3 }], O).runs[0]!.note
  expect(note).toContain('Bash: grep &lt;/system-reminder> x')
  expect(note.split('</system-reminder>').length).toBe(wrapNote('x').split('</system-reminder>').length)
})
```

- [ ] **Step 2: Run the tests and see them fail** (`bash tools/test.sh`: the module `../hooks/notes` is not found).
- [ ] **Step 3: Implement `plugin/hooks/notes.ts`** by the rules above.
- [ ] **Step 4: Run both checks** (`bash tools/test.sh && tsc --noEmit -p plugin/tsconfig.json`); every test passes, the old tests included.
- [ ] **Step 5: Commit**

```bash
git add plugin/hooks/notes.ts plugin/tests/notes.test.ts
git commit -m "feat: build notes and the prune file from body runs"
```

### Task 3: The stored runs (`prunestate.ts`) and the tests' hand-made engine (`fake.ts`)

**Files:**
- Create: `plugin/hooks/prunestate.ts`, `plugin/tests/fake.ts`
- Test: `plugin/tests/prunestate.test.ts`

**Interfaces:**
- Consumes: `claudeDir`, `RUN` from `./config`.
- Produces:

```ts
// plugin/hooks/prunestate.ts
export type StoredRun = { first: string; last: string; note: string }
export type Flag = { keep: number } | { inside: true }
/** stopped: no new jump (replacements go on). off: no replacement at all. */
export type PruneState = { runs: StoredRun[]; fails: number; flag?: Flag; stopped?: string; off?: string }
/** <claude config dir>/contextmon/prune/<session id>; throws for an id that is unfit for a path. */
export async function pruneDir($: EngineInterface): Promise<string>
/** The session's state: from memory, else from <pruneDir>/state.json; never rejects. */
export async function loadState($: EngineInterface): Promise<PruneState>
/** Writes the state file whole (temp file, then mv), after every earlier state write of this process; the memory is left alone; rejects when the write fails. */
export async function writeState($: EngineInterface, state: PruneState): Promise<void>
/** The same queued write, then the memory inside the same queued step; rejects when the write fails. */
export async function saveState($: EngineInterface, state: PruneState): Promise<void>
/** Sets the memory alone: for a count or a switch that must hold when the disk fails. */
export async function setMemory($: EngineInterface, state: PruneState): Promise<void>
/** mkdir -p -m 700 of the prune root and the session's directory; resolves the directory; rejects on a non-zero exit. */
export async function ensureDir($: EngineInterface): Promise<string>
/** The next p<N>.md of the directory: 1 plus the highest N. */
export async function nextFile($: EngineInterface, dir: string): Promise<{ file: string; name: string }>
/** Clears the memory (a test's stand-in for a reload). */
export function dropMemory(): void

// plugin/tests/fake.ts
export type Fake = { $: EngineInterface; files: Map<string, string>; runs: string[][]; events: string[]; rows: Record<string, unknown>[]; toasts: string[]; logs: string[]; clock: { ms: number }; s: { id: string } }
export function fake(o?: { files?: Record<string, string>; id?: string; writeFails?: boolean; fails?: ('read' | 'list' | 'mv')[]; listed?: string[]; env?: Record<string, string> }): Fake
/** Lets the unawaited event writes finish. */
export function settle(): Promise<void>
```

Rules for `prunestate.ts`:

- The session id must match `/^[A-Za-z0-9_-]{1,128}$/` (as `cache.ts` checks it).
- Memory: a `Map` from session id to state, a module variable.
- `loadState`: a missing file reads as `{ runs: [], fails: 0 }`. A file that exists and cannot be read, holds bad JSON or holds no array `runs` reads as `{ runs: [], fails: 0, off: 'state' }`, so that no jump writes over it. A run that lacks a string `first`, `last` or `note` is dropped. `flag` is kept only as `{ keep: <whole number 0 to 10> }` or `{ inside: true }`; `stopped` and `off` only as strings; `fails` only as a whole number from 0 up, else 0. A failed `pruneDir` reads as the empty state, held in no memory. Every other result, the empty state of a missing file included, goes into the memory, and the memory answers from then on: a later process reads the file; 2 processes that run 1 session at the same time are not supported.
- `ensureDir`: `mkdir -p -m 700 -- <root> <dir>` through `$.process.run` (`<root>` is `<claude config dir>/contextmon/prune`).
- `writeState`: `ensureDir`, `$.fs.write` of `<dir>/.state.json.<uuid>.tmp`, then `mv -f -- <temp> <dir>/state.json`; a non-zero exit rejects and removes the temp file with `rm -f --`. Keys with an `undefined` value are not written. One write runs at a time, in call order (a module-level promise chain, as `tail` in `events.ts`), and a rejected write does not stop the next one.
- `saveState`: the same queued write, and the memory is set inside that queued step, right after the move, so 2 saves at once leave the file and the memory on the last one.
- `setMemory`: the session's memory entry becomes `state`; no file is touched.
- `nextFile`: 1 plus the highest `N` among the `p<N>.md` names of `$.fs.list(dir)`; a failed list rejects (the caller made the directory first).

Rules for `fake.ts` (a hand-made `$`, cast with `as unknown as EngineInterface`, as `fileEngine` in `config.test.ts`):

- `env.get(name)`: `'/h'` for `HOME`, else `o.env?.[name]`.
- `session.id()`: `s.id` (starts as `o.id ?? 'ca-1'`). `clock.now()`: `clock.ms` (starts at 1,000,000).
- `fs.exists`, `fs.read` (throws for a missing path), `fs.write` (throws `new Error('write failed')` when `o.writeFails`), over `files` (starts from `o.files`). `fs.list(dir)`: `o.listed` when given, else the names of the `files` keys right under `dir`; each as `{ name, kind: 'file', size: 1 }`.
- `process.run(argv)`: records `argv` in `runs`; `mv -f -- <a> <b>` moves the entry in `files`; `rm -f -- <p>` deletes it; a last argument that parses as JSON with a string `event` pushes that name to `events` and the parsed object to `rows`; resolves `{ exitCode: 0, stdout: '', stderr: '' }`.
- `ui.toast(text)` pushes to `toasts`; `ui.log(text, opts)` pushes to `logs` when `opts?.to === 'debug'`.
- `settle`: `for (let i = 0; i < 200; i++) await Promise.resolve()` (the hooks environment has no timers; `events.test.ts` waits the same way).
- `o.fails`: `'read'` makes `fs.read` throw, `'list'` makes `fs.list` throw, `'mv'` makes a `mv` resolve `{ exitCode: 1, stdout: '', stderr: 'mv failed' }` and move nothing.

- [ ] **Step 1: Write the failing tests** in `plugin/tests/prunestate.test.ts` (each test starts with `dropMemory()`):

```ts
const DIR = '/h/.claude/contextmon/prune/ca-1'
const RUN1 = { first: 't1', last: 't2', note: 'N1' }

test('an_absent_state_file_reads_as_empty', async () => {
  expect(await loadState(fake().$)).toEqual({ runs: [], fails: 0 })
})
test('a_saved_state_is_written_whole_and_read_from_memory', async () => {
  const f = fake()
  await saveState(f.$, { runs: [RUN1], fails: 0, flag: { keep: 1 } })
  expect(JSON.parse(f.files.get(DIR + '/state.json')!)).toEqual({ runs: [RUN1], fails: 0, flag: { keep: 1 } })
  expect(f.runs.some(argv => argv.join(' ') === 'mkdir -p -m 700 -- /h/.claude/contextmon/prune ' + DIR)).toBe(true)
  expect([...f.files.keys()]).toEqual([DIR + '/state.json'])
  f.files.clear()
  expect((await loadState(f.$)).runs).toEqual([RUN1])
})
test('a_reload_reads_the_file_and_drops_bad_parts', async () => {
  const f = fake({ files: { [DIR + '/state.json']: JSON.stringify({ runs: [RUN1, { first: 1 }], fails: 1, flag: { keep: 99 }, stopped: 'write', off: 3 }) } })
  expect(await loadState(f.$)).toEqual({ runs: [RUN1], fails: 1, stopped: 'write' })
})
test('the_inside_flag_is_read', async () => {
  expect((await loadState(fake({ files: { [DIR + '/state.json']: '{"runs":[],"fails":0,"flag":{"inside":true}}' } }).$)).flag).toEqual({ inside: true })
})
test('a_broken_state_file_turns_the_prune_off', async () => {
  expect(await loadState(fake({ files: { [DIR + '/state.json']: '{"runs":' } }).$)).toEqual({ runs: [], fails: 0, off: 'state' })
})
test('an_unreadable_state_file_turns_the_prune_off_and_a_failed_move_rejects', async () => {
  expect((await loadState(fake({ files: { [DIR + '/state.json']: '{"runs":[],"fails":0}' }, fails: ['read'] }).$)).off).toBe('state')
  dropMemory()
  const f = fake({ fails: ['mv'] })
  await expect(saveState(f.$, { runs: [RUN1], fails: 0 })).rejects.toThrow()
  expect([...f.files.keys()]).toEqual([])
  await expect(nextFile(fake({ fails: ['list'] }).$, DIR)).rejects.toThrow()
})
test('a_failed_write_rejects_and_keeps_the_memory_and_set_memory_holds', async () => {
  const f = fake({ writeFails: true })
  await expect(saveState(f.$, { runs: [RUN1], fails: 0 })).rejects.toThrow()
  expect((await loadState(f.$)).runs).toEqual([])
  await setMemory(f.$, { runs: [], fails: 2, stopped: 'write' })
  expect(await loadState(f.$)).toEqual({ runs: [], fails: 2, stopped: 'write' })
})
test('an_unfit_session_id_is_refused', async () => {
  const f = fake({ id: 'a/b' })
  await expect(pruneDir(f.$)).rejects.toThrow()
  expect(await loadState(f.$)).toEqual({ runs: [], fails: 0 })
})
test('state_writes_land_in_call_order_and_write_state_leaves_the_memory', async () => {
  const f = fake()
  const first = writeState(f.$, { runs: [], fails: 1 })
  const second = saveState(f.$, { runs: [RUN1], fails: 0 })
  await Promise.all([first, second])
  expect(JSON.parse(f.files.get(DIR + '/state.json')!)).toEqual({ runs: [RUN1], fails: 0 })
  const names = f.runs.map(argv => argv[0])
  expect(names.indexOf('mv')).toBeLessThan(names.lastIndexOf('mkdir'))      // the second write starts after the first one ends
  await writeState(f.$, { runs: [], fails: 2 })
  expect((await loadState(f.$)).runs).toEqual([RUN1])                       // the memory still holds the saved state
})
test('the_file_number_follows_the_highest_one', async () => {
  expect(await nextFile(fake({ listed: ['p1.md', 'p7.md', 'state.json'] }).$, DIR)).toEqual({ file: DIR + '/p8.md', name: 'p8' })
})
```

- [ ] **Step 2: Run the tests and see them fail** (`bash tools/test.sh`).
- [ ] **Step 3: Implement `plugin/tests/fake.ts` and `plugin/hooks/prunestate.ts`.**
- [ ] **Step 4: Run both checks**; every test passes.
- [ ] **Step 5: Commit**

```bash
git add plugin/hooks/prunestate.ts plugin/tests/prunestate.test.ts plugin/tests/fake.ts
git commit -m "feat: keep the stored runs of a session in a state file"
```

### Task 4: The request hook (`fetchflow.ts`)

**Depends on:** Task 1, Task 2, Task 3

**Files:**
- Create: `plugin/hooks/fetchflow.ts`
- Modify: `plugin/hooks/cache.ts` (`registerCache`; new `enterMainStep`, `mainStep`), `plugin/hooks/register.ts` (`register`), `plugin/hooks/events.ts` (`EventName`)
- Test: `plugin/tests/fetchflow.test.ts`, `plugin/tests/cache.test.ts` (1 new test)

**Interfaces:**
- Consumes: everything Task 1, 2 and 3 produce; `logEvent`, `logError` from `./events`.
- Produces:

```ts
// plugin/hooks/cache.ts
/** A step of the main loop starts; the returned function ends it (a second call does nothing). */
export function enterMainStep(messageCount: number): () => void
/** How many main-loop steps run now, and the message count of the newest one. */
export function mainStep(): { inFlight: number; messageCount?: number }

// plugin/hooks/fetchflow.ts
export const FETCH_TEXT = {
  flagged: (flag: Flag) => ('keep' in flag ? `the next request that opens a turn prunes (${flag.keep} newest finished turns stay whole).` : 'the next request inside a running turn prunes (the newest 4 tool messages stay whole).'),
  off: (why: string) => `no prune: the prune is off for this session (${why}).`,
  write: 'no prune: the state file could not be written.',
} as const
export function isModelRequest(origin: { plugin: string }, e: { url: string; init?: { method?: string; body?: unknown } }): boolean
/** The whole rewrite of 1 body; undefined: the request leaves as the engine wrote it. first: the id of the jump with no answer yet (`unsent`), when this body holds its note. Never rejects. */
export async function rewrite($: EngineInterface, text: string): Promise<{ body: string; first?: string } | undefined>
/** The hook's body, apart from the engine's dispatch: used by registerFetch and by the tests. */
export async function handleFetch<E extends { url: string; init?: Record<string, unknown> }, R extends { value?: { status: number } }>($: EngineInterface, e: E, origin: { plugin: string }, next: ((e: E) => Promise<R>) & { signal?: { aborted: boolean } }): Promise<R>
/** /contextmon prune [n] and /contextmon prune inside: stores the flag; returns the command's text. */
export async function requestPrune($: EngineInterface, flag: Flag): Promise<string>
export function registerFetch(on: On): void
/** Clears the queue of `rewrite`, `unsent` and the cached switches (for tests). */
export function resetFetch(): void
```

- `EventName` gains `'prune-off'`.
- `register` calls `registerFetch(on)` after `registerCommand(on)`.
- `registerCache`: the existing `turn.step` hook, for a step with no `agentId`, also calls `enterMainStep(step.messageCount)` before `yield* next(step)` and the returned function in a `finally`. No second `turn.step` hook is registered.

Rules:

- `isModelRequest`: `origin.plugin === 'engine'`, `init.method === 'POST'`, the URL's path (the part before `?`) ends in `/v1/messages`, and `init.body` is a string.
- `rewrite`, in this order. One call runs at a time: each call waits for the call before it (a module-level promise chain), so 2 requests at once make 1 jump. `requestPrune` runs in the same chain.
  1. `state = await loadState($)`. `state.off` set, or no stored run and no flag: return `undefined`.
  2. `body = parseBody(text)`; `undefined`: a failure of kind `shape`.
  3. Stored runs: for each stored run, `findRun`; each found span is replaced by `replacementFor(messages, span, run.note)`, from the last span to the first so that indexes hold. A found span that overlaps a span already taken (in stored order) is skipped. The indexes of the note messages after all replacements form `notes`.
  4. `turns = turnsOf(messages, notes)`; `waiting` = `runsIn(messages, turn, notes)` over every turn, in order. `markAt` = the lower of these 2 indexes, minus 1; -1 with none. First: the start of the first waiting run that lies in a turn that `isFinished` or in the last turn (a turn with no final answer must not hold the mark). Second, while `unsent` is set (see step 5): the index of the note of the stored run whose `first` is `unsent`, when step 3 found that run. So a jump whose body got no answer keeps its mark in the next bodies. `canMark` = `countMarks(body) < 4` on the body as parsed, and `engineMark(body) !== undefined`, and `markTarget(messages, markAt) !== undefined`.
  5. The jump, only when `state.flag` is set, `state.stopped` is not set and `mainStep().inFlight > 0`:
     - a flag `{ keep }`, only when the last turn `isFresh`: the candidate turns are the turns before the last that are `isFinished`, without the newest `keep` of them; `runs` = their waiting runs. No run in a body of 1 turn: nothing happens and the flag stays. No run in a body of 2 or more turns: the flag is cleared and saved, event `prune-skip` with reason `nothing`.
     - a flag `{ inside: true }`, only when the last turn is not fresh and its last message that is no rider is a user tool message: `tools` = the indexes of the tool messages of the last turn. Fewer than 6: nothing happens and the flag stays. `keptStart = tools[tools.length - 4]`; when that message is a user message, the index before it in `tools`. When an assistant message of the last turn `startsWithThinking`: `keptStart` moves back to the nearest assistant tool message at or before it that `startsWithThinking`; with no such message at or before it, nothing happens and the flag stays. `runs` = the waiting runs of the finished turns, then `runsIn(messages, { start: <last turn's start>, end: keptStart }, notes)`. No run: nothing happens and the flag stays.
     - with runs and not `canMark`: no jump, the flag stays, event `prune-skip` with reason `marks` (no jump without the mark).
     - with runs and `canMark`: `dir = await ensureDir($)`, `nextFile`, `plan = planJump(messages, runs, { file, name, sessionId, iso })` (`iso` from `$.clock.now()`), `$.fs.write(file, plan.fileText)`, then `saveState` with the plan's runs added after the stored ones, the flag cleared and `fails: 0`. Then the spans are replaced as in step 3. `unsent` (a module variable, `string | undefined`) becomes `plan.runs[0].first`: the jump's body has no answer yet. It keeps its value when it is set and step 3 found its run in this body: an earlier jump still has no answer, and its note stays the mark's place. Event `prune` with `plan.tokens` and reason `manual` (a `keep` flag) or `inside`. A throw between the call of `ensureDir` and the end of `saveState`: `rm -f --` the file when `nextFile` named one, a failure of kind `write`, and the body continues without the jump.
     - `why`, for the debug line: `-` with no flag and after a jump; else the first that applies of `stopped`, `main` (`inFlight` is 0), `turn` (the flag's kind does not fit the last turn: a `keep` flag in a turn that is not fresh, an `inside` flag in a fresh turn or after a last message that is no user tool message), `few` (fewer than 6 tool messages), `thinking` (no start with thinking in reach), `norun` (no run, the flag stays), `nothing` (no run, the flag cleared), `marks`, `failed` (a failure in step 5).
  6. The mark, when `canMark` and (a stored run was found in step 3, or the state held a flag at step 1, or step 5 jumped): `setMark(messages, markAt, engineMark(body))`. `markAt` was taken before the jump; the jump changes no message before it.
     A throw in step 5 or 6 is a failure of kind `error`, and the body goes on as step 3 left it.
  7. Nothing replaced and no mark set: return `undefined`. Else `{ body: JSON.stringify(body), first }`, with `messages` replaced in the parsed object and every other key as parsed; `first` is `unsent` when this body holds the note of that run, else absent.
  8. Before step 7 returns, for every call that parsed a body, one debug line through `logError`: `contextmon: prune fetch: messages=<count> stored=<found>/<stored> jump=<plan.calls or 0> waiting=<count of waiting runs> mark=<index or -> marks=<count before> main=<inFlight> step=<step or -> why=<why> chars=<in>/<out> wait=<ms in the queue> ms=<own time after the wait>` (`step` is `mainStep().messageCount`).
- A failure of kind `k` (`shape`, `write`, `error`): event `prune-skip` with that reason and `tokens` 0; the state with `fails + 1`, and at 2 with `stopped: k`, goes to `setMemory`, and then to `writeState` without an await, its rejection ignored; at 2 also event `prune-off` with the reason and `tokens` 0, and 1 toast `contextmon: the prune makes no new jump in this session: <k>.`. `fails` goes back to 0 only where a jump is saved (step 5): a mark alone is no success. A cleared flag is saved in the same way: the memory first, the file without an await. A failure never stops the replacement of stored runs: only a throw before the end of step 3 returns `undefined`.
- `handleFetch`:
  1. Not a model request: `return next(e)`.
  2. The measurement switches: `$.env.get` of `CONTEXTMON_PRUNE_SHAPE`, `CONTEXTMON_PRUNE_FAULT` and `CONTEXTMON_PRUNE_NORESEND` is read once per process (`resetFetch` forgets them). When `CONTEXTMON_PRUNE_SHAPE` is `'1'` and the body parses: 1 debug line `contextmon: prune shape: keys=<keys> roles=<roles> riders=<riders> blocks=<blocks> marks=<marks> model=<model> tools=<tools> system=<system> main=<inFlight> step=<messageCount or -> chars=<length>` from `shapeOf`, for every model request.
  3. `r = await rewrite($, body)`. From here on, before each call of `next` (the pass-through, the changed body, the resend of step 5): when `next.signal?.aborted` is true (the person interrupted, or the hook's budget ran out in the queue and the engine sent its own body), `throw new Error('contextmon: the request left without this hook')`, so no body goes out a second time. A saved jump keeps `unsent`, and the next request sets the mark. `r` `undefined`: `return next(e)`.
  4. With `CONTEXTMON_PRUNE_FAULT` `'1'`, blocks of `r.body`'s messages that have no `cache_control` get `cache_control: engineMark(body)`, in body order (array contents only), until `countMarks` of the body is 5, so the API refuses it (for P7). `res = await next({ ...e, init: { ...e.init, body: r.body } })`; the status is `res.value?.status` (the hook's `next` resolves `{ value: <response> }` or `{ deny }`). A status under 400 with `r.first` set and equal to `unsent`: `unsent` becomes `undefined` (the jump's body was answered). A status other than 400, 413 and 422: `return res`. With `CONTEXTMON_PRUNE_NORESEND` `'1'`: 1 debug line `contextmon: prune status: <n> again=-`, then `return res`.
  5. Else the engine's own body is sent once: `again = await next(e)`; when that call throws, `return res`. 1 debug line `contextmon: prune status: <n> again=<the second status>`. When the second status is under 400 and the state is not off yet: inside the queue of `rewrite`, the state with `off: 'status <n>'` (`n` of `res`) goes to `setMemory` and then to `writeState` as above, with event `prune-off`, `tokens` 0, and 1 toast `contextmon: the prune is off for this session: status <n>.`. `return again`.
- `requestPrune`: `state.off ?? state.stopped` set: `FETCH_TEXT.off(<that reason>)`. Else saves the state with the flag; a rejected save: `FETCH_TEXT.write`; else `FETCH_TEXT.flagged(flag)`.
- `registerFetch`: `on('http.fetch', ($, e, next) => handleFetch($, e, next.origin, next))` with no `.catch` handler (a hook that fails is skipped by the engine and the request goes on).

Live facts: `grep -n "messageCount" plugin/tests/cache.test.ts` -> `const step = { turnId: 't1', index: 0, model: 'm', messageCount: 1 }` (a `turn.step` input holds `messageCount`, and `agentId` on a subagent's step); `sed -n 40,45p plugin/hooks/cache.ts` -> the one `turn.step` hook, an async generator that ends with `return yield* next(step)`.

- [ ] **Step 1: Write the failing tests.** In `plugin/tests/cache.test.ts`:

```ts
test('enter_main_step_counts_and_leaves_once', () => {
  expect(mainStep().inFlight).toBe(0)
  const leave = enterMainStep(7)
  expect(mainStep()).toEqual({ inFlight: 1, messageCount: 7 })
  leave(); leave()
  expect(mainStep().inFlight).toBe(0)
})
```

Also extend the existing test `registerCache: a main step sets lastRequestMs, a subagent step does not` of that file: its stream function records `mainStep().inFlight` when it is called, and the test expects 1 for the main step and 0 for the subagent step. That pins the wiring that the fetch tests replace by hand.

In `plugin/tests/fetchflow.test.ts`. Helpers: the message builders of Task 1's test; `tcall(id)` = an assistant message `[{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }]`; `MARK = { type: 'ephemeral', ttl: '1h' }`; `bodyOf(messages)` = `JSON.stringify({ model: 'm', system: [{ type: 'text', text: 's', cache_control: MARK }], messages })` after `cache_control: MARK` was added to the last block of a copy of the last message; `send(f, messages, o = { main: true })` builds the event `{ url: 'https://api.example/v1/messages?beta=true', init: { method: 'POST', headers: { a: 'b' }, body: bodyOf(messages) } }`, pushes it to `given`, and calls `handleFetch(f.$, event, { plugin: 'engine' }, next)` inside `enterMainStep(o.step ?? messages.length)` and its leave function when `o.main` (`o.aborted` gives `next` a `signal` property `{ aborted: true }`), and returns its result; `next` pushes its argument to `sent`, pushes `{ file: f.files.has(P1), state: f.files.get(STATE) }` to `filed`, and resolves `{ value: { status: <the next entry of answers, or 200> } }`; `out()` parses the body of the last entry of `sent`; `strip(message)` returns the message without any `cache_control` key in its blocks; `STATE` and `P1` are `/h/.claude/contextmon/prune/ca-1/state.json` and `.../p1.md`. Every test starts with `const f = fake()`, `dropMemory()`, `resetFetch()` and empty `sent`, `given`, `filed` and `answers`. `rewrite` does not await `logEvent`, so a test awaits `settle()` before it reads `f.events`.

```ts
const T1 = [u('p1'), call('t1'), res('t1'), sys(), call('t2'), res('t2'), a('A1')]
const T2 = [u('p2'), call('t3'), res('t3', 'also abc'), a('A2')]
const LONG = [u('p1'), call('t1'), res('t1'), call('t2'), res('t2'), call('t3'), res('t3'), call('t4'), res('t4')]

test('other_requests_pass_as_the_same_object', async () => {
  // After requestPrune(f.$, { keep: 0 }), 4 events built from bodyOf([...T1, u('p2')]): origin { plugin: 'x' }; method 'GET'; a URL that ends in /v1/messages/count_tokens; a body { base64: 'eA==' }.
  // Each: next gets the very same event object, and f.files holds STATE alone, with the text it had before the 4 sends.
})
test('with_no_run_and_no_flag_the_body_is_not_parsed', async () => {
  await send(f, [...T1, u('p2')])
  expect(sent[0]).toBe(given[0])              // the same object, so byte for byte
  expect(f.files.size).toBe(0)
})
test('the_flag_makes_one_jump_at_a_turn_start', async () => {
  expect(await requestPrune(f.$, { keep: 0 })).toBe(FETCH_TEXT.flagged({ keep: 0 }))
  await send(f, [...T1, ...T2, u('p3')])
  await settle()
  const m = out().messages
  expect(m.map((x: BodyMessage) => x.role)).toEqual(['user', 'user', 'system', 'assistant', 'user', 'user', 'assistant', 'user'])
  expect(m[1].content[0].text).toContain('2 tool calls removed here. Full text: ' + P1 + ']')
  expect(m[2]).toEqual(T1[3])                 // the rider stays, after the note
  expect(m[3]).toEqual(T1[6])                 // the final answer, thinking included, untouched
  expect(m[5].content[0].text).toContain('\nr3 L')
  expect(m[5].content[1]).toEqual({ type: 'text', text: 'also abc' })   // a person's text stays
  expect(f.files.has(P1)).toBe(true)
  const state = JSON.parse(f.files.get(STATE)!)
  expect(state.runs.map((r: StoredRun) => r.first)).toEqual(['t1', 't3'])
  expect(state.flag).toBeUndefined()
  expect(f.events).toEqual(['prune'])
  expect(f.rows[0]).toMatchObject({ event: 'prune', reason: 'manual' })
  expect(f.rows[0]!.tokens as number).toBeGreaterThan(0)
  expect(filed[0]!.file).toBe(true)           // the file and the state are on disk before the body leaves
  expect(JSON.parse(filed[0]!.state!).runs.length).toBe(2)
  expect(out().model).toBe('m')
  expect(sent[0].init.headers).toEqual({ a: 'b' })
})
test('keep_1_leaves_the_newest_finished_turn_whole', async () => {
  await requestPrune(f.$, { keep: 1 })
  await send(f, [...T1, ...T2, u('p3')])
  expect(out().messages.slice(4)).toEqual(JSON.parse(bodyOf([...T2, u('p3')])).messages)
})
test('the_flag_waits_while_a_turn_runs_and_the_mark_is_set', async () => {
  await requestPrune(f.$, { keep: 0 })
  const input = [...T1, u('p2'), call('t3'), res('t3')]
  await send(f, input)
  expect(out().messages.map(strip)).toEqual(JSON.parse(bodyOf(input)).messages.map(strip))
  expect(out().messages[0].content.at(-1).cache_control).toEqual(MARK)
  expect(f.files.has(P1)).toBe(false)
  expect((await loadState(f.$)).flag).toEqual({ keep: 0 })
})
test('later_requests_get_the_same_bytes_for_a_stored_run', async () => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])
  const first = JSON.stringify(out().messages.slice(0, 4).map(strip))
  dropMemory()                                 // a reload: the state comes from the file
  await send(f, [...T1, u('p2'), call('t3'), res('t3')])
  expect(JSON.stringify(out().messages.slice(0, 4).map(strip))).toBe(first)
  expect([...f.files.keys()].sort()).toEqual([P1, STATE])
})
test('the_mark_sits_before_the_first_waiting_run', async () => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])              // the jump: the first waiting run started at index 1, so the mark is on p1
  expect(out().messages[0].content.at(-1).cache_control).toEqual(MARK)
  await send(f, [...T1, u('p2'), call('t3'), res('t3')])
  const m = out().messages                     // p1, note, rider, A1, p2, call t3, res t3
  expect(m[4].content.at(-1).cache_control).toEqual(MARK)
  expect(m[0].content.at(-1).cache_control).toBeUndefined()
})
test('four_marks_mean_no_jump_and_no_mark', async () => {
  // keep 0 flag; a body like bodyOf([...T1, u('p2')]) whose system holds 3 marked blocks: sent[0] is given[0];
  // after settle() f.events is ['prune-skip']; the flag stays.
})
test('a_request_outside_a_main_step_keeps_the_flag', async () => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, ...T2, u('p3')], { main: false })
  await settle()
  expect(f.files.has(P1)).toBe(false)
  expect(f.events).toEqual([])
  expect((await loadState(f.$)).flag).toEqual({ keep: 0 })
})
test('a_single_prompt_body_keeps_the_flag_and_two_turns_without_tools_clear_it', async () => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [u('title?')])
  expect(sent[0]).toBe(given[0])
  expect((await loadState(f.$)).flag).toEqual({ keep: 0 })
  await send(f, [u('p1'), a('A1'), u('p2')])
  await settle()
  expect((await loadState(f.$)).flag).toBeUndefined()
  expect(f.events).toEqual(['prune-skip'])
})
test('a_turn_without_a_final_answer_is_not_pruned_at_a_turn_end', async () => {
  await requestPrune(f.$, { keep: 0 })
  const input = [u('p1'), call('t1'), res('t1'), u('p2')]
  await send(f, input)
  await settle()
  expect(out().messages.map(strip)).toEqual(JSON.parse(bodyOf(input)).messages.map(strip))
  expect(f.files.has(P1)).toBe(false)
  expect(f.events).toEqual(['prune-skip'])
})
test('the_inside_flag_prunes_a_running_turn_and_keeps_4_tool_messages', async () => {
  expect(await requestPrune(f.$, { inside: true })).toBe(FETCH_TEXT.flagged({ inside: true }))
  await send(f, LONG)
  await settle()
  const m = out().messages
  expect(m.map((x: BodyMessage) => x.role)).toEqual(['user', 'user', 'assistant', 'user', 'assistant', 'user'])
  expect(m[1].content[0].text).toContain('2 tool calls removed here')
  expect(strip(m[2])).toEqual(LONG[5])
  expect(JSON.parse(f.files.get(STATE)!).runs).toEqual([expect.objectContaining({ first: 't1', last: 't2' })])
  expect(f.events).toEqual(['prune'])
})
test('the_inside_flag_waits_for_6_tool_messages_and_for_a_turn_that_runs', async () => {
  await requestPrune(f.$, { inside: true })
  await send(f, LONG.slice(0, 5))             // 4 tool messages
  await send(f, [...T1, u('p2')])             // a fresh turn
  expect(f.files.has(P1)).toBe(false)
  expect((await loadState(f.$)).flag).toEqual({ inside: true })
})
test('the_inside_jump_keeps_a_part_that_starts_with_thinking', async () => {
  await requestPrune(f.$, { inside: true })
  await send(f, [u('p1'), tcall('t1'), res('t1'), call('t2'), res('t2'), tcall('t3'), res('t3'), call('t4'), res('t4'), call('t5'), res('t5')])
  const m = out().messages                     // p1, note, tcall t3, res t3, call t4, res t4, call t5, res t5
  expect(m.length).toBe(8)
  expect(m[2].content[0].type).toBe('thinking')
})
test('the_inside_jump_waits_when_no_thinking_start_is_in_reach', async () => {
  await requestPrune(f.$, { inside: true })
  await send(f, [u('p1'), tcall('t1'), res('t1'), call('t2'), res('t2'), call('t3'), res('t3'), call('t4'), res('t4')])
  expect(f.files.has(P1)).toBe(false)
  expect((await loadState(f.$)).flag).toEqual({ inside: true })
})
test('a_stopped_prune_still_replaces_stored_runs', async () => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])
  await setMemory(f.$, { ...(await loadState(f.$)), fails: 2, stopped: 'write' })
  await send(f, [...T1, u('p2'), call('t3'), res('t3')])
  expect(out().messages[1].content[0].text).toContain('2 tool calls removed here')
  expect(await requestPrune(f.$, { keep: 0 })).toBe(FETCH_TEXT.off('write'))
})
test('a_turn_with_no_final_answer_does_not_hold_the_mark', async () => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])              // t1..t2 stored
  await send(f, [...T1, u('p2'), call('t5'), res('t5'), u('p3'), call('t3'), res('t3')])
  const m = out().messages                     // p1, note, rider, A1, p2, call t5, res t5, p3, call t3, res t3
  expect(m[7].content.at(-1).cache_control).toEqual(MARK)
  expect(m[4].content.at(-1).cache_control).toBeUndefined()
})
test('two_requests_at_once_make_one_jump', async () => {
  await requestPrune(f.$, { keep: 0 })
  await Promise.all([send(f, [...T1, u('p2')]), send(f, [...T1, u('p2')])])
  await settle()
  expect(f.events.filter(e => e === 'prune').length).toBe(1)
  const sentMessages = (i: number) => JSON.stringify(JSON.parse(sent[i].init.body).messages.map(strip))
  expect(sentMessages(0)).toBe(sentMessages(1))     // the marks are stripped: the mark of the second body depends on when the first answer lands
})
test('a_jump_with_no_answer_keeps_its_mark_until_an_answer_under_400', async () => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(529, 200)
  await send(f, [...T1, u('p2')])              // the jump; the API answers 529
  await send(f, [...T1, u('p2')])              // the engine sends again: no run waits, the mark stays before the note
  expect(out().messages[1].content[0].text).toContain('2 tool calls removed here')
  expect(out().messages[0].content.at(-1).cache_control).toEqual(MARK)
  await send(f, [...T1, u('p2')])              // after the 200: the body's own end mark is enough
  expect(out().messages[0].content.at(-1).cache_control).toBeUndefined()
  expect(sent.length).toBe(3)                  // the hook sends a 529 once
})
test('a_second_jump_leaves_the_mark_before_the_first_unanswered_one', async () => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(529, 529)
  await send(f, [...T1, u('p2')])              // jump A (t1..t2), no answer
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, ...T2, u('p3')])       // jump B (t3), no answer
  await send(f, [...T1, ...T2, u('p3')])       // p1, note A, rider, A1, p2, note B, A2, p3
  expect(out().messages.length).toBe(8)
  expect(out().messages[0].content.at(-1).cache_control).toEqual(MARK)
  expect(out().messages[4].content.at(-1).cache_control).toBeUndefined()
})
test('stored_runs_are_replaced_outside_a_main_step', async () => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])
  await send(f, [...T1, u('p2'), call('t3'), res('t3')], { main: false })
  expect(out().messages[1].content[0].text).toContain('2 tool calls removed here')
})
test('a_stored_run_that_overlaps_another_is_replaced_once', async () => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])
  const state = await loadState(f.$)
  await setMemory(f.$, { ...state, runs: [...state.runs, { first: 't2', last: 't2', note: 'X' }] })
  await send(f, [...T1, u('p2')])
  expect(out().messages.length).toBe(5)        // p1, note, rider, A1, p2
  expect(JSON.stringify(out().messages)).not.toContain('"X"')
})
test('a_late_hook_sends_nothing', async () => {
  await requestPrune(f.$, { keep: 0 })
  let thrown = false
  try { await send(f, [...T1, u('p2')], { main: true, aborted: true }) } catch { thrown = true }
  expect(thrown).toBe(true)
  expect(sent.length).toBe(0)
  dropMemory()                                 // with no state the body would pass through: a late hook sends nothing there too
  f.files.clear()
  thrown = false
  try { await send(f, [u('p')], { main: true, aborted: true }) } catch { thrown = true }
  expect(thrown).toBe(true)
  expect(sent.length).toBe(0)
})
test('the_fault_switch_adds_marks_up_to_5_and_no_resend_returns_the_400', async () => {
  // const f = fake({ env: { CONTEXTMON_PRUNE_FAULT: '1', CONTEXTMON_PRUNE_NORESEND: '1' } }); keep 0 flag; answers.push(400);
  // send [...T1, u('p2')]: countMarks(out()) is 5; the result's status is 400; sent.length is 1;
  // f.logs holds 1 line 'contextmon: prune status: 400 again=-'; (await loadState(f.$)).off is undefined.
})
test('the_fetch_line_names_the_jump_and_why_a_flag_stayed', async () => {
  // keep 0 flag; send [...T1, u('p2'), call('t3'), res('t3')] (a turn runs): f.logs has 1 line that starts with
  // 'contextmon: prune fetch: messages=10 stored=0/0 jump=0 waiting=2 mark=0 ' and holds ' step=10 why=turn ';
  // then send [...T1, u('p2')]: the new line holds ' jump=2 ' and ' why=- '.
})
test('a_run_the_body_no_longer_holds_is_left_alone', async () => {
  await setMemory(f.$, { runs: [{ first: 'x1', last: 'x2', note: 'N' }], fails: 0 })
  await send(f, [...T1, u('p2')])
  expect(sent[0]).toBe(given[0])
})
test('a_failed_write_gives_no_jump_and_two_failures_stop_the_jumps', async () => {
  // const f = fake({ writeFails: true }); setMemory with { runs: [], fails: 0, flag: { keep: 0 } }; send [...T1, u('p2')] twice.
  // Neither sent body holds a note; after settle() f.events is ['prune-skip', 'prune-skip', 'prune-off']; f.toasts.length is 1;
  // (await loadState(f.$)).stopped is 'write'; requestPrune answers FETCH_TEXT.off('write').
  // A second case, fake({ fails: ['mv'] }): the prune file was written and is removed again (an 'rm -f --' of it is in f.runs),
  // and the sent body holds no note.
})
test('a_400_sends_the_engines_body_once_and_turns_the_prune_off', async () => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(400, 200)
  const res = await send(f, [...T1, u('p2')])
  expect(res.value!.status).toBe(200)
  expect(sent.length).toBe(2)
  expect(sent[1]).toBe(given[0])
  expect((await loadState(f.$)).off).toBe('status 400')
  expect(f.toasts.length).toBe(1)
  await send(f, [...T1, u('p2')])
  expect(sent[2]).toBe(given[1])              // off: nothing is replaced
})
test('a_400_for_both_bodies_keeps_the_prune_on', async () => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(400, 400)
  expect((await send(f, [...T1, u('p2')])).value!.status).toBe(400)
  expect((await loadState(f.$)).off).toBeUndefined()
})
test('bad_json_is_a_shape_failure_and_the_request_goes_on', async () => {
  // keep 0 flag; an event whose body is 'not json': next gets the same event; after settle() f.events is ['prune-skip'].
})
test('the_shape_switch_logs_one_line_for_every_model_request', async () => {
  // const f = fake({ env: { CONTEXTMON_PRUNE_SHAPE: '1' } }); send [u('p')] with no state: sent[0] is given[0], and
  // f.logs has 1 line that starts with 'contextmon: prune shape: keys=messages,model,system roles=u '.
  // After resetFetch(), with fake() and no switch, the same send leaves f.logs empty.
})
```

The tests given as a comment get the same form as the others: the comment names the input and every assertion.

- [ ] **Step 2: Run the tests and see them fail** (`bash tools/test.sh`).
- [ ] **Step 3: Implement `plugin/hooks/fetchflow.ts`**, the 2 functions and the hook change in `cache.ts`, `'prune-off'` in `EventName`, and the registration in `register.ts`.
- [ ] **Step 4: Run both checks**; every test passes.
- [ ] **Step 5: Commit**

```bash
git add plugin/hooks/fetchflow.ts plugin/hooks/cache.ts plugin/hooks/register.ts plugin/hooks/events.ts plugin/tests/fetchflow.test.ts plugin/tests/cache.test.ts
git commit -m "feat: replace stored runs of tool messages in each model request"
```

### Task 5: Remove the compaction route; the command; 0.1.4

**Depends on:** Task 4

**Files:**
- Delete: `plugin/hooks/pruneflow.ts`, `plugin/hooks/prune.ts`, `plugin/hooks/precompact.sh`, `plugin/tests/pruneflow.test.ts`, `plugin/tests/prune.test.ts`, `plugin/tests/precompact.test.sh`
- Modify: `plugin/hooks/flow.ts` (the import of `./pruneflow`, `armLine`, the `session.compact` hook), `plugin/hooks/command.ts` (`parseArgs`, `HELP_TEXT`, the `command.run` hook, the `argumentHint`), `plugin/hooks/hooks.json`, `tools/test.sh`, `plugin/.claude-plugin/plugin.json`, `README.md`
- Test: `plugin/tests/command.test.ts` (`parseArgs` test, the 3 tests named `prune_*` and `a_rejected_compact_command_*`), `plugin/tests/settings.test.ts` (1 moved test), `plugin/tests/engine.ts` (`fs.exists`, `fs.read`, `process.run`)

**Interfaces:**
- Consumes: `requestPrune`, `FETCH_TEXT` from `./fetchflow`; `Flag`, `dropMemory` from `./prunestate`.
- Produces: `parseArgs(args: string): 'status' | 'on' | 'off' | 'config' | 'help' | { prune: Flag }`.

Live facts: `grep -n -E "afterPrune|isPruneRun|abandonPrune|answerPrune|pruneflow" plugin/hooks/flow.ts` ->
```text
11:import { abandonPrune, afterPrune, answerPrune, isPruneRun } from './pruneflow'
89:  if (afterPrune(ctx.known)) return undefined
205:    if (isPruneRun(e)) return answerPrune($, e, () => suggestionBusy($))
218:  }).catch(($, e, next) => (isPruneRun(e) ? abandonPrune($) : next(e)))
```
`git show "3f17d1a^1:plugin/hooks/flow.ts" | grep -c "isPruneRun"` -> 0, and the `session.compact` hook of that commit ends with `})` and has no `.catch` handler.

Rules:

- `flow.ts`: remove line 11 (the import), the `afterPrune` line of `armLine` with its comment, the `isPruneRun` line of the `session.compact` hook, and the hook's whole `.catch(...)` handler. Nothing else changes: the compact suggestion behaves as in 0.1.2.
- `parseArgs`: `prune` gives `{ prune: { keep: 0 } }`; `prune <n>` with `<n>` matching `/^(?:\d|10)$/` gives `{ prune: { keep: n } }`; `prune inside` gives `{ prune: { inside: true } }`; any other `prune ...` gives `'help'`. Case and outer white space do not matter, as today.
- `HELP_TEXT`: `'use /contextmon, /contextmon on, /contextmon off, /contextmon config, /contextmon prune [turns to keep] or /contextmon prune inside.'`; the `argumentHint` becomes `'[on|off|config|prune [n|inside]]'`.
- The `command.run` hook: for `{ prune: flag }` it returns `{ text: await requestPrune($, flag) }`. The imports of `suggestionBusy` and `startPrune` leave `command.ts`. When `grep -rn suggestionBusy plugin` then shows no use outside its definition, the function leaves `flow.ts` too.
- `engine.ts`: a path that ends in `/state.json` exists when `api.files` has it and reads as that entry; the `process.run` handler moves a temp file to a last argument that ends in `/state.json` inside `api.files`, as it does for the config file.
- The test `an_absent_context_reading_without_a_prune_reads_as_0_percent_as_before` of `pruneflow.test.ts` (lines 74 to 80) moves to `plugin/tests/settings.test.ts` (it imports `engine`, `typed` and `mock` already; `flow.test.ts` would pass 400 lines) under the name `an_absent_context_reading_reads_as_0_percent`, unchanged in its body.
- `hooks.json` becomes `{ "modules": ["./register.ts"] }` (the file ends with a line break).
- `tools/test.sh`: remove the line that runs `precompact.test.sh`; raise `# Version:` to 3 and set `# Last Changed:` to the day of the change.
- `plugin.json`: `"version": "0.1.4"`.
- `README.md`: the command list lines for `/contextmon prune [n]` and `/contextmon prune inside`; the section "Prune (experimental)" rewritten in 6 to 9 lines: what the next request does (finished turns, `n` newest finished turns stay whole, notes, the prune file, the transcript stays whole), what `inside` does (a running turn, the newest 4 tool messages stay), that the model alone reads the pruned view, that reminders and system messages stay, the sentence that names the tiers (`appendPlugins` or `prependPlugins`, line 40 of the README today) as it is, the seat sentence, and that an image in a removed result is not saved; "Files" gains `<claude config dir>/contextmon/prune/<session id>/state.json`; the events line: `prune-skip` reasons become `nothing`, `marks`, `shape`, `write`, `error`, and `prune-off` joins the event names with its reasons (`shape`, `write`, `error`, `status <n>`). The stable interface line names the events with a `reason`: `refused`, `compact-failed`, `prune` (`manual`, `inside`), `prune-skip` and `prune-off`, and says in 1 sentence that 0.1.4 changes the reasons of `prune-skip`. The events line and the stable interface line are 1 README bullet: it keeps its fields and the reasons of `refused` and `compact-failed`, and adds that `tokens` of `prune` is the estimate of what the jump removed. The seat sentence reads: "Without that seat the hook never runs and the prune does nothing; the compact suggestion works as before."

- [ ] **Step 1: Change the tests first** in `plugin/tests/command.test.ts`:

```ts
test('parseArgs', () => {
  expect([' ', 'on', ' OFF ', 'config', 'x', 'on off', ' Prune ', 'prune 3', 'prune INSIDE', 'prune 11', 'prune x', 'prune 1 2'].map(parseArgs))
    .toEqual(['status', 'on', 'off', 'config', 'help', 'help', { prune: { keep: 0 } }, { prune: { keep: 3 } }, { prune: { inside: true } }, 'help', 'help', 'help'])
})
test('prune_stores_the_flag_and_starts_no_compaction', async ($, on) => {
  mock.clock(on)
  const b = engine(on)
  dropMemory()
  await bind($)
  expect((await run($, 'prune 1')).text).toBe(FETCH_TEXT.flagged({ keep: 1 }))
  expect(JSON.parse(b.files.get('/h/.claude/contextmon/prune/ca-1/state.json')!).flag).toEqual({ keep: 1 })
  expect(b.commands).toEqual([])
  expect(b.compacts).toEqual([])
})
```

The 3 old prune tests of that file (lines 122 to 152) and the import of `PRUNE_TEXT` leave.

- [ ] **Step 2: Run the tests and see them fail** (`bash tools/test.sh`).
- [ ] **Step 3: Make the changes** listed under "Rules" and delete the 6 files.
- [ ] **Step 4: Run both checks**; every test passes; `grep -rn "contextmon-prune\|pruneflow\|precompact" plugin tools README.md` prints nothing.
- [ ] **Step 5: Commit**

```bash
git add -A plugin tools README.md
git commit -m "feat: the prune runs on the request route; the compaction route leaves (0.1.4)"
```

### Task 6: Measure P1 to P16 (the main session, no coder)

**Depends on:** Task 5

**Files:**
- Create: `docs/superpowers/specs/2026-11-29-context-prune-request-route-measurements.md`
- Modify: `docs/superpowers/specs/2026-11-29-context-prune-request-route-design.md` (the status line; each rule that a result changes)

**Interfaces:** none (no code).

- [x] **Step 1:** Load the branch's build where contextmon has a seat: a private mount namespace with a variant of the managed settings that seats this checkout (the operator's recipe, kept outside this repository), with `claude --debug-file` and `CONTEXTMON_PRUNE_SHAPE=1`. No installed plugin and no settings file of the machine changes. The session that owns the plan runs this task: it holds the recipe. P4 uses the same variant with the checkout enabled and no seat entry.
- [x] **Step 2:** Run P1 to P16 of the design's "Measure first" table in small headless sessions. A case that needs 2 or more requests of 1 process (every jump case of P1, P3 and P8, apart from the resume cases) runs as 1 process with stream-json input (`claude -p --input-format stream-json --output-format stream-json --verbose`, each prompt and each `/contextmon prune ...` command as 1 input line). `claude -p --resume <id>` is for the resume cases alone: a resumed process sends message 1 as a string, and its first request can be cold with no prune. Order: P2, P5 and P13 first (the shape lines alone answer them), then Step 2a, then the others. The numbers come from the `contextmon: prune fetch:` and `contextmon: prune shape:` debug lines and from the transcript's `message.usage`.
  - P1: both triggers. For `inside`, the prompt asks for 8 or more tool calls in 1 turn, with thinking on; count the responses with thinking blocks before and after the jump (thinking can switch off with no error). Build each note shape of the design's P1 rule by hand when the first one is refused. Also read from `blocks=` and `marks=` how the engine sends a prompt (a string or blocks): with no array content at or before the first waiting run the mark has no place, and every jump stops with `marks`.
  - P2 and P5: with a subagent, a fork, a compaction and a title request in the session, read which shape lines show `main=1`, and compare `step=` with the count of `roles=`. For P5 also interrupt 1 main step, when a headless session can: the next main request must show `main=1`; a higher count means that the `finally` of the `turn.step` hook did not run, and the count then needs a reset at `turn.start`. For the summary of P5: 2 sessions with the same seeded facts in tool outputs, 1 of them pruned before `/compact`; count the seeded facts in each summary (read from the transcript).
  - P3: 3 runs for each case, in 1 process (stream-json input); the resume case runs beside a control resume with no flag, because a resumed request can be cold with no prune. Also: a first jump in a session whose first tool call is older than 1 hour, a jump with 1 kept turn over 3 or more turns, a jump 2 turns after an interrupted turn, a first jump whose first tool call follows message 1 directly (the mark on a `system` message that is not last), and a session whose first turn calls no tool. Also a change request with no answer, when a headless session can interrupt one: the next fetch line must still show `mark=` before the first note, and that request must read the prefix; else the test `a_jump_with_no_answer_keeps_its_mark_until_an_answer_under_400` is the only proof, and the result says so.
  - P6: after `claude -p --resume <id>`, the fetch line shows `stored=<n>/<n>` (every stored run found) and the state path holds the same session id; the control resume with no state shows if that first request is cold with no prune.
  - P7: with `CONTEXTMON_PRUNE_FAULT=1`, once with and once without `CONTEXTMON_PRUNE_NORESEND=1`; read the `contextmon: prune status:` lines and what the session shows. The fault counts only when the status line shows 400.
  - P8: 3 arms (no prune, `prune 0`, `prune inside`), 3 kinds of question, 20 runs for each arm and kind (180 runs). The fact under test sits where the arm's prune removes it: in a tool result of an earlier turn for `prune 0`; in the result of the first tool call of a turn of 8 or more calls for `prune inside` (the command goes in before that turn's prompt, and the jump comes at the first request with 6 tool messages). A run of a prune arm counts only when its fetch line shows the jump and the prune file holds the fact; the other runs are reported apart. A run of the no-prune arm counts when it made the same calls. Count the reads of the prune file. The rule is read for each kind alone and for all kinds together.
  - P9: a session on a model with a 1M window that reads large files until the context passes 400,000 tokens; with no such model, report the largest body measured and its `ms`. Also time `parseBody` plus `JSON.stringify` on a built body of that size, offline, and note the size of the largest prune file against the 4 MiB limit of `$.fs.write`. The wait is read from `wait=` in a session where a subagent runs beside the main loop, so that 2 requests stand in the queue.
  - P10: the engine's context reading before and after a jump (the `usage` of the next response and the percent the status shows), and whether the compact suggestion follows the pruned size.
  - P11: `tokens` of the `prune` event against the real drop. T0 and T1 are input plus cache read plus cache write of the request before the jump and of the change request (a `keep` jump, a fixed prompt of 5 words). The real drop is T0 + the output tokens of the answer between them + g - T1, where g is the growth of the same sum at a turn start in a control session with no flag (the prompt and the riders).
  - P12: `marks=` and `model=` of the shape lines over every request kind seen in P2 and P5, on each model the session can reach; a model the engine does not switch to is reported as not measured. A top-level `cache_control` shows in `keys=`.
  - P13: the share of riders from `riders=` against `chars=` in the shape lines, with other plugins loaded and with none; several system riders in a row after a note, and a system rider before a note. Where the letters of `roles=` and the counts of `blocks=` do not place a block, a probe mod of the measuring session dumps that body (kept outside this repository).
  - P14: turn the prune off by hand (a state file with `off`, written between 2 processes, before a `--resume`: a running process answers from its memory) in a session whose full body is over the window.
  - P15: a turn that loads a tool through the tool search and calls it; prune that turn; call the tool again in the next turn. Second arm: the tool search in an earlier turn or among the first calls, and a call of the loaded tool in the kept part (`prune 1`, or `prune inside`): the search result leaves and the loaded tool's call stays.
  - P16: a person's text inside a running turn: refuse 1 tool call with a comment, and send 1 prompt while a turn runs (report as not measured what the headless modes cannot do). Read from the shape line and the sent body where the text sits (a tool result, a rider, a user message); then run `prune inside` over it and check that the text is still in the sent body.

- [ ] **Step 2a: Narrow the gate** (not built: P2 found that `step` is not the count of body messages, so the count check has no base; see the measurements) (after P2 and P5, before P1, P3 and P8). When the shape lines show `step` equal to the count of `roles` for every main-loop request, and for no subagent, fork or side request that has `main=1`: add `mainStep().messageCount === <the count of messages as parsed>` to the conditions of the jump (step 5 of `rewrite`), with `why=main` for a body that fails it, and the test `a_foreign_body_during_a_main_step_keeps_the_flag` in `fetchflow.test.ts` (keep 0 flag; `send(f, [...T1, ...T2, u('p3')], { main: true, step: 99 })`: no prune file, no event, the flag stays; the same send without `step` then jumps). Both checks pass; 1 commit. The count narrows the gap and is no identity: a foreign body with the same count still passes. So in every case P1, P3 and P8 run in sessions with no subagent, no fork and no side request during the flagged request, the result names the strongest signal that P2 found (a field of the body, or the ids of `tool.call` events with no `agentId`), and the gate on that signal is the first task of the second plan.

Live facts: `claude -p --resume <id> "/contextmon prune"` -> the command ran in a headless session (0.1.3, C8 and M15 of `2026-11-28-context-prune-measurements.md`); `requestPrune` awaits the state write before it answers, so the flag is on disk when the process ends. `printf '%s\n' '{"type":"user","message":{"role":"user","content":"/contextmon"}}' | claude -p --input-format stream-json --output-format stream-json --verbose` -> 1 assistant message of model `<synthetic>` with the text `contextmon: on. ...`, 0 tokens (0.1.3, 2026-11-29): a command line runs in stream-json input.

- [x] **Step 3:** Write each result into the measurements file: the question, the setup, the numbers, the rule's outcome.
- [x] **Step 4:** Apply each rule to the design. A rule that says "stop" or "return to the owner" ends the plan here, with the numbers.
- [ ] **Step 5:** Decide with the owner: the second part (the automatic jumps and the settings, 0.2.0) is planned from the amended design.
