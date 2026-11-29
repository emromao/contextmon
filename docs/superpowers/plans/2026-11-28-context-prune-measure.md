# Context prune, part 1: the measurement build

> **For agentic workers:** Use the project's plan runner (recommended) or implement this plan task-by-task yourself. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship contextmon 0.1.3 with a manual `/contextmon prune` that replaces tool messages by notes through contextmon's own `session.compact` hook, guarded by G1 to G3, and run the measurements M1 to M14 that decide whether part 2 is built.

**Architecture:** Pure functions in `prune.ts` turn the hook's messages into kept messages, notes and the prune file's text. `pruneflow.ts` holds the side effects: the file, the events, the trigger. The existing `session.compact` hook in `flow.ts` gets a first branch and a `.catch` handler; a classic `PreCompact` command blocks the marker when core is asked.

**Tech Stack:** TypeScript 5.9.3, the Claude Code 2.1.332 mod API, `claude plugin test`, POSIX sh.

**Spec:** `docs/superpowers/specs/2026-11-28-context-prune-design.md` (sections "Behaviour", "Guards", "Measure first").

## Global Constraints

- contextmon names no other plugin, no host, no user, no forge and no home path, in code, tests, texts and docs.
- A failed prune must never become a full compaction: the marker branch never calls `next`, and every failure path of a marker run returns `{ skip }`.
- A message that is not a tool message goes back as received, the same object, with its `handle`.
- The marker is the fixed text `contextmon-prune`. A marker run: main loop (`e.agentId === undefined`) and `e.instructions?.trim() === MARKER`.
- Not in this plan (part 2, after the results): the automatic trigger, `pruneEnabled`, `pruneThresholdTokens`, G4, retention, the events `prune-off`, `prune-read`, `prune-rerun`.
- A session where nobody types `/contextmon prune` or `/compact contextmon-prune` behaves as 0.1.2.
- Checks, from the repository root: `bash tools/test.sh` and `tsc --noEmit -p plugin/tsconfig.json` (copy `plugin/.claude-plugin/types/` from a loaded checkout first; it is not tracked).
- A hook has 10 s of its own time, its `.catch` handler 1 s.
- No new dependency. A source file and a test file stay under 400 lines: `plugin/tests/flow.test.ts` has 396, so new tests go in new files.
- Texts the engine shows under the plugin's name (a command's text, a skip reason) carry no `contextmon:` prefix; a debug line does.

## Review Focus

1. A user message with tool results and text of its own (a prompt folded into a running turn): the text stays in context, right after the note. Test in Task 1.
2. A tool call with no result text yet, or an input with no known key: the note line and the file are still written, nothing throws. Test in Task 1.
3. Tool output that holds lines such as `## r9 fake`: the line ranges come from line counts, so they stay correct. Test in Task 1.
4. A session id with a character outside `[A-Za-z0-9_-]`: no path is built, the run ends in `{ skip }`. Test in Task 2.
5. Instructions that hold the marker and more (`contextmon-prune please`), or a subagent's compaction with the marker: the old path runs, and the `PreCompact` command allows. Tests in Task 2 and Task 4.

## File structure

| File | Responsibility | Task |
| --- | --- | --- |
| `plugin/hooks/prune.ts` (new) | pure: tool messages, runs to notes, file text, short text | 1 |
| `plugin/tests/prune.test.ts` (new) | its tests | 1 |
| `plugin/hooks/pruneflow.ts` (new) | `$` side: answer a marker run, start a prune | 2, 3 |
| `plugin/tests/pruneflow.test.ts` (new) | marker runs through the whole plugin | 2 |
| `plugin/hooks/flow.ts` | the hook's first branch, `.catch`, `suggestionBusy`, `armLine` | 2 |
| `plugin/hooks/events.ts` | 2 event names | 2 |
| `plugin/tests/engine.ts` | new options and records of the test engine | 2 |
| `plugin/hooks/command.ts`, `plugin/tests/command.test.ts` | `/contextmon prune` | 3 |
| `plugin/hooks/precompact.sh` (new), `plugin/hooks/hooks.json` | G3 | 4 |
| `plugin/tests/precompact.test.sh` (new), `tools/test.sh` | G3's test | 4 |
| `plugin/.claude-plugin/plugin.json`, `README.md` | 0.1.3, the command, the seat | 4 |
| `docs/superpowers/specs/2026-11-28-context-prune-measurements.md` (new) | results M1 to M14 | 5 |

---

### Task 1: The pure prune

**Files:**
- Create: `plugin/hooks/prune.ts`
- Test: `plugin/tests/prune.test.ts`

**Interfaces:**
- Consumes: the types `SessionMessage` and `ToolUseSummary` from `'claude-code'`.
- Produces:

```ts
export const MARKER = 'contextmon-prune'
export const MAX_MESSAGES = 4096
/** M4 decides both: the role of a note, and its wrapper. */
export const NOTE_ROLE: 'user' | 'assistant' = 'user'
export const wrapNote = (text: string): string => `<system-reminder>\n${text}\n</system-reminder>`
export function isToolMessage(m: SessionMessage): boolean
export function shortText(use: ToolUseSummary, resultText?: string): string
export type PrunePlan = { messages: SessionMessage[]; fileText: string; calls: number; tokens: number }
/** undefined when no message is a tool message. */
export function planPrune(messages: readonly SessionMessage[], o: { file: string; name: string; sessionId: string; iso: string }): PrunePlan | undefined
```

Rules the tests pin:

- `isToolMessage`: an assistant message with 1 or more `toolUses`, or a user message with 1 or more `toolResults`.
- `shortText`: `input.description` when it is a string; else the first string value among `file_path`, `path`, `pattern`, `command`, `url`, `query`, in that order; else `''`. Whitespace runs become 1 space; cut to 80 characters, no ellipsis. Tool `AskUserQuestion`: `"<input.questions[0].question>" -> <result text>`, cut to 200; the result text is `resultText ?? use.text ?? ''`, and `planPrune` passes the call's result text. When `use.agentId` is set (the engine sets it on an Agent call): the text, after its cut, plus ` (agent <id>)`.
- A call's result text: `use.text`, else the `text` of the `toolResults` entry with the same `tool_use_id` in the run, else `''`.
- `planPrune` walks the messages in order. A message that is not a tool message is pushed as received. Each longest run of neighbouring tool messages becomes 1 built message `{ role: NOTE_ROLE, text: wrapNote(note), toolUses: [] }`; after it, 1 built `{ role: 'user', text, toolUses: [] }` for each removed user message whose `text` is not empty.
- The file text: line 1 `# contextmon prune <name> · session <sessionId> · <iso>`, line 2 empty. Then, per removed message in order, each section followed by 1 empty line (build an array of lines, push `''` after each section, join with `\n`): `## text` and the text, for a removed assistant message with text; then per tool call `## r<N> <tool>: <short>` (`## r<N> <tool>` when the short text is empty), `input: <JSON.stringify(input)>`, `output:`, the result text; `## user text` and the text, for a removed user message with text. `N` counts from 1 across the whole file.
- The note: `[contextmon prune: <k> tool calls removed here. Full text: <file>]` (`1 tool call` for 1), then 1 line per call `r<N> L<first>-<last> <tool>: <short>`; `first` is the 1-based line of the call's `##` heading, `last` the last line of its result text.
- `calls`: all removed calls. `tokens`: `Math.ceil(chars / 4)`, `chars` the sum over removed messages of `text.length`, plus per call `JSON.stringify(input).length` and the result text's length.

- [ ] **Step 1: Write the failing tests**

```ts
import { expect, test } from 'claude-code/testing'

import { isToolMessage, planPrune, shortText } from '../hooks/prune'

const u = (text: string, handle: string) => ({ role: 'user' as const, text, toolUses: [], handle })
const a = (text: string, handle: string) => ({ role: 'assistant' as const, text, toolUses: [], handle })
const call = (id: string, tool: string, input: Record<string, unknown>, text: string | undefined, handle: string, say = '') =>
  ({ role: 'assistant' as const, text: say, toolUses: [{ tool_use_id: id, tool, input, ...(text === undefined ? {} : { text }) }], handle })
const res = (id: string, text: string, handle: string, own = '') =>
  ({ role: 'user' as const, text: own, toolUses: [], toolResults: [{ tool_use_id: id, text, isError: false }], handle })
const O = { file: '/c/contextmon/prune/s1/p1.md', name: 'p1', sessionId: 's1', iso: '2026-11-28T00:00:00.000Z' }
const MSGS = [
  u('list xyz', 'h0'),
  call('t1', 'Bash', { command: 'ls -la xyz', description: 'list files in xyz' }, 'a\nb', 'h1', 'I check first.'),
  res('t1', 'a\nb', 'h2'),
  call('t2', 'Read', { file_path: '/w/x.ts' }, 'line1', 'h3'),
  res('t2', 'line1', 'h4', 'also check abc'),
  a('Done: 2 files.', 'h5'),
  u('next', 'h6'),
  call('t3', 'Grep', { pattern: 'foo' }, undefined, 'h7'),
  res('t3', 'hit', 'h8'),
  a('Found.', 'h9'),
]
const FILE = [
  '# contextmon prune p1 · session s1 · 2026-11-28T00:00:00.000Z', '',
  '## text', 'I check first.', '',
  '## r1 Bash: list files in xyz', 'input: {"command":"ls -la xyz","description":"list files in xyz"}', 'output:', 'a', 'b', '',
  '## r2 Read: /w/x.ts', 'input: {"file_path":"/w/x.ts"}', 'output:', 'line1', '',
  '## user text', 'also check abc', '',
  '## r3 Grep: foo', 'input: {"pattern":"foo"}', 'output:', 'hit', '',
].join('\n')
const note = (...lines: string[]) => `<system-reminder>\n${lines.join('\n')}\n</system-reminder>`

test('isToolMessage', () => {
  expect(MSGS.map(isToolMessage)).toEqual([false, true, true, true, true, false, false, true, true, false])
})
test('planPrune: runs become notes, the rest stays as received', () => {
  const p = planPrune(MSGS, O)!
  expect(p.fileText).toBe(FILE)
  expect(p.calls).toBe(3)
  expect(p.messages.length).toBe(7)
  for (const [at, from] of [[0, 0], [3, 5], [4, 6], [6, 9]] as const) expect(p.messages[at]).toBe(MSGS[from])
  expect(p.messages[1]).toEqual({ role: 'user', toolUses: [], text: note('[contextmon prune: 2 tool calls removed here. Full text: /c/contextmon/prune/s1/p1.md]', 'r1 L6-10 Bash: list files in xyz', 'r2 L12-15 Read: /w/x.ts') })
  expect(p.messages[2]).toEqual({ role: 'user', text: 'also check abc', toolUses: [] })
  expect(p.messages[5]).toEqual({ role: 'user', toolUses: [], text: note('[contextmon prune: 1 tool call removed here. Full text: /c/contextmon/prune/s1/p1.md]', 'r3 L20-23 Grep: foo') })
})
test('planPrune: nothing to prune, the estimate, odd output', () => {
  expect(planPrune([u('p', 'h0'), a('x', 'h1')], O)).toBeUndefined()
  expect(planPrune([call('t', 'Bash', {}, 'abcdef', 'h0'), res('t', 'abcdef', 'h1')], O)!.tokens).toBe(2)
  const odd = planPrune([call('t', 'X', { n: 1 }, 'x\n## r9 fake\ny', 'h0'), res('t', 'x\n## r9 fake\ny', 'h1'), call('t2', 'Y', { n: 2 }, 'z', 'h2')], O)!
  expect(odd.messages[0]!.text).toContain('r1 L3-8 X\nr2 L10-13 Y')
})
test('shortText', () => {
  const s = (tool: string, input: Record<string, unknown>, more: Record<string, unknown> = {}) => shortText({ tool_use_id: 't', tool, input, ...more } as never)
  expect(s('Bash', { command: 'x', description: 'd' })).toBe('d')
  expect(s('Grep', { query: 'q', pattern: 'p', path: '/w' })).toBe('/w')
  expect(s('Bash', { command: 'a\n  b' })).toBe('a b')
  expect(s('Bash', { command: 'x'.repeat(100) })).toBe('x'.repeat(80))
  expect(s('X', { n: 1, description: 7 })).toBe('')
  expect(s('AskUserQuestion', { questions: [{ question: 'Which directory?' }] }, { text: 'answered:\nabc' })).toBe('"Which directory?" -> answered: abc')
  expect(s('AskUserQuestion', { questions: [{ question: 'q'.repeat(300) }] }, { text: 'a' }).length).toBe(200)
  expect(s('Agent', { description: 'scan logs' }, { agentId: 'a1' })).toBe('scan logs (agent a1)')
})
```

- [ ] **Step 2: Run them to see them fail**

Run: `bash tools/test.sh`
Expected: FAIL, `prune.test.ts` cannot resolve `../hooks/prune`.

- [ ] **Step 3: Implement `plugin/hooks/prune.ts`**

A header comment in the style of `rules.ts`: pure, no `$`, no I/O. Build the file text as an array of lines, so a call's first and last line are array positions plus 1.

- [ ] **Step 4: Run both checks**

Run: `bash tools/test.sh` and `tsc --noEmit -p plugin/tsconfig.json`
Expected: every test passes; tsc prints nothing.

- [ ] **Step 5: Commit**

```bash
git add plugin/hooks/prune.ts plugin/tests/prune.test.ts
git commit -m "feat: the pure prune: tool messages to notes and a file text"
```

---

### Task 2: The hook answers a marker run

**Files:**
- Create: `plugin/hooks/pruneflow.ts`
- Modify: `plugin/hooks/flow.ts` (`context`, `armLine`, the `session.compact` hook in `registerFlow`; new export `suggestionBusy`)
- Modify: `plugin/hooks/events.ts` (`EventName`)
- Modify: `plugin/tests/engine.ts` (`engine`)
- Test: `plugin/tests/pruneflow.test.ts` (new)

Live facts: `claude plugin test` on a scratch plugin, 2.1.332 -> a hook's `{ messages }` answer reaches the test's `$.session.compact({ trigger: 'manual', instructions, messages })` call with each `handle` kept; a hook that throws is answered by its `.catch` handler, and `{ skip }` from it is the call's result; `on(...)` returns the object that has `.catch`. `claude plugin validate` on that plugin -> the line `./register.ts gating hook with .catch: session.compact`.

**Interfaces:**
- Consumes: `MARKER`, `MAX_MESSAGES`, `isToolMessage`, `planPrune` from Task 1; `claudeDir`, `RUN` from `./config`; `logEvent`, `logError` from `./events`.
- Produces, in `pruneflow.ts`:

```ts
export type SkipReason = 'nothing' | 'pending' | 'busy' | 'size' | 'write' | 'error' | 'budget'
export const SKIP_TEXT: Record<SkipReason, string> = {
  nothing: 'nothing to prune',
  pending: 'prune skipped: a compaction of the compact suggestion is pending',
  busy: 'prune skipped: an agent is running',
  size: 'prune skipped: the conversation has 4,096 entries or more',
  write: 'prune skipped: the prune file could not be written',
  error: 'prune skipped: an error, see the debug log',
  budget: 'prune skipped: the hook failed or ran out of time',
}
export function isPruneRun(e: SessionCompactInput): boolean
/** The marker branch of the session.compact hook. Never rejects, never calls next. */
export function answerPrune($: EngineInterface, e: SessionCompactInput, suggestionBusy: () => Promise<boolean>): Promise<SessionCompactResult>
/** The .catch handler's answer for a marker run. */
export function abandonPrune($: EngineInterface): SessionCompactSkipped
```

- Produces, in `flow.ts`: `export async function suggestionBusy($: EngineInterface): Promise<boolean>`: true when `pending` or `taken` is set, or `pendingOf($, id)` holds one.
- Produces, in `events.ts`: `EventName` gains `'prune' | 'prune-skip'`.

`answerPrune`, in this order, all inside 1 try:

1. `await suggestionBusy()` true: skip `pending`.
2. `$.agent.list()` has a `running` or `pending` agent: skip `busy`. A rejection is an error (no `.catch(() => [])` here).
3. `e.messages.length >= MAX_MESSAGES`: skip `size`.
4. No message is a tool message (`isToolMessage`): skip `nothing`, before any disk action.
5. The session id must match `/^[A-Za-z0-9_-]{1,128}$/` (as `cache.ts`), else throw.
6. `root = <claudeDir>/contextmon/prune`, `dir = root/<id>`. Run `['mkdir', '-p', '-m', '700', '--', root, dir]` with `RUN`; a non-zero exit throws.
7. `N`: 1 plus the highest `p<digits>.md` name in `$.fs.list(dir)`; 1 when there is none.
8. `planPrune(e.messages, { file: dir/p<N>.md, name: 'p<N>', sessionId: id, iso })`, `iso` from `$.clock.now()`.
9. `$.fs.write(file, plan.fileText)`, the last step that can fail.
10. `logEvent($, 'prune', plan.tokens)`, 1 debug line `contextmon: prune hook: trigger=<e.trigger> messages=<count> calls=<plan.calls> ms=<elapsed>` (M1, M7, M13 read it), return `{ messages: plan.messages }`.

A skip: `logEvent($, 'prune-skip', 0, reason)` and `{ skip: SKIP_TEXT[reason] }`. Steps 6, 7 and 9 have a try of their own: a failure there writes a debug line, runs `['rm', '-f', '--', file]` when the path was built (its own failure ignored), and skips `write`. The outer catch: a debug line with the error, then skip `error`.

1 module variable holds the file path of the run: cleared in the first statement of `answerPrune`, before any await, and set when the path is built. `abandonPrune` runs the same `rm` for it without awaiting, logs `prune-skip` with `budget` and returns that skip: a prune the engine did not take leaves no file. No test of the kit reaches `.catch` after a write; M4 and M7 show it live.

`flow.ts`:

- The hook's matcher stays `{ trigger: ['manual', 'auto', 'plugin'] }`, so a `precompute` never reaches the branch. The hook's first line: `if (isPruneRun(e)) return answerPrune($, e, () => suggestionBusy($))`. The marker branch does not touch `STATE` or `GATE`.
- The registration gets `.catch(($, e, next) => (isPruneRun(e) ? abandonPrune($) : next(e)))`.
- `context($)` also returns `known: boolean`: true when the usage has `tokens` or `percent`. `armLine` returns `undefined` before any state write when `known` is false and a prune stood since the last reading (`afterPrune(known)` in `pruneflow.ts`; added by the final review: without a prune an absent reading stays 0%, which resets a contextmon without a seat after a core compaction). `compactDialog` and `workflowGate` stay as they are.

`engine.ts`, in `engine(on, o)`:

- options `noReading?: boolean` (the usage's context is `{ window: 100 }` only), `listed?: string[]` (`fs.list` answers them as `{ name, kind: 'file', size: 1 }`), `writeFails?: boolean` (`fs.write` throws), `commandFails?: boolean` (Task 3);
- records on the returned object: `files` (the map `fs.write` fills, today's `temporary`), `runs: string[][]` (each `process.run` argv), `commands: string[]` (the `args` of each `command.run` for `compact`; that hook answers `{ text: '' }`, or throws with `commandFails`).

- [ ] **Step 1: Write the failing tests** in `plugin/tests/pruneflow.test.ts`

```ts
import { expect, mock, test, type Engine } from 'claude-code/testing'

import { SKIP_TEXT } from '../hooks/pruneflow'
import { engine, typed } from './engine'

const u = (text: string, handle: string) => ({ role: 'user' as const, text, toolUses: [], handle })
const MSGS = [
  u('list xyz', 'h0'),
  { role: 'assistant' as const, text: '', toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: { command: 'ls' }, text: 'a' }], handle: 'h1' },
  { role: 'user' as const, text: '', toolUses: [], toolResults: [{ tool_use_id: 't1', text: 'a', isError: false }], handle: 'h2' },
  { role: 'assistant' as const, text: 'Done.', toolUses: [], handle: 'h3' },
]
const DIR = '/h/.claude/contextmon/prune/ca-1'
const prune = ($: Engine, more: Record<string, unknown> = {}) =>
  $.session.compact({ trigger: 'manual', instructions: ' contextmon-prune ', messages: MSGS, ...more } as never) as unknown as Promise<{ messages?: { handle?: string; text: string }[]; skip?: string }>
const ran = (b: { runs: string[][] }, line: string) => b.runs.some(argv => argv.join(' ') === line)

test('marker_run_answers_without_core_and_keeps_the_suggestion_state', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { marks: new Map<string, unknown>([['ca-1', { armed: 30 }], ['gate:ca-1', 25]]) })
  const r = await prune($)
  await clock.settle()
  expect(r.messages!.map(m => m.handle)).toEqual(['h0', undefined, 'h3'])
  expect(r.messages![1]!.text).toContain(`Full text: ${DIR}/p1.md]\nr1 L3-6 Bash: ls`)
  expect(b.files.get(`${DIR}/p1.md`)!.startsWith('# contextmon prune p1 · session ca-1 · ')).toBe(true)
  expect(ran(b, `mkdir -p -m 700 -- /h/.claude/contextmon/prune ${DIR}`)).toBe(true)
  expect(b.compacts).toEqual([])
  expect(b.events).toEqual(['prune'])
  expect(b.marks.get('ca-1')).toEqual({ armed: 30 })
  expect(b.marks.get('gate:ca-1')).toBe(25)
})
test('the_file_number_is_the_first_free_one', async ($, on) => {
  mock.clock(on)
  const b = engine(on, { listed: ['p1.md', 'p7.md', 'x.md'] })
  await prune($)
  expect([...b.files.keys()]).toEqual([`${DIR}/p8.md`])
})
test('each_skip_changes_nothing', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { marks: new Map<string, unknown>([['pending:ca-1', { tokens: 1 }]]) })
  expect(await prune($)).toEqual({ skip: SKIP_TEXT.pending })
  b.marks.delete('pending:ca-1')
  expect(await prune($, { messages: [MSGS[0], MSGS[3]] })).toEqual({ skip: SKIP_TEXT.nothing })
  expect(await prune($, { messages: Array.from({ length: 4096 }, () => MSGS[1]) })).toEqual({ skip: SKIP_TEXT.size })
  b.s.id = 'a/b'
  expect(await prune($)).toEqual({ skip: SKIP_TEXT.error })
  await clock.settle()
  expect(b.files.size).toBe(0)
  expect(b.runs.some(argv => argv[0] === 'mkdir')).toBe(false)
  expect(b.compacts).toEqual([])
  expect(b.events).toEqual(['prune-skip', 'prune-skip', 'prune-skip', 'prune-skip'])
})
test('a_running_agent_skips', async ($, on) => {
  mock.clock(on)
  engine(on, { agents: [{ status: 'running' }] })
  expect(await prune($)).toEqual({ skip: SKIP_TEXT.busy })
})
test('a_failed_write_skips_and_removes_the_file', async ($, on) => {
  mock.clock(on)
  const b = engine(on, { writeFails: true })
  expect(await prune($)).toEqual({ skip: SKIP_TEXT.write })
  expect(ran(b, `rm -f -- ${DIR}/p1.md`)).toBe(true)
  expect(b.compacts).toEqual([])
})
test('any_other_compaction_takes_the_old_path', async ($, on) => {
  mock.clock(on)
  const b = engine(on, { marks: new Map<string, unknown>([['ca-1', { armed: 30 }]]) })
  await prune($, { instructions: 'contextmon-prune please' })
  await prune($, { agentId: 'a1', trigger: 'auto' })
  expect(b.compacts.length).toBe(2)
  expect(b.files.size).toBe(0)
  expect(b.marks.get('ca-1')).toBe('idle')
})
test('an_absent_context_reading_changes_no_state_and_sends_no_line', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { noReading: true, marks: new Map<string, unknown>([['ca-1', { armed: 30 }]]) })
  await $.prompt.submit(typed())
  await clock.settle()
  expect(b.marks.get('ca-1')).toEqual({ armed: 30 })
  expect(b.reminders()).toBe(0)
  expect(b.events).toEqual([])
})
```

- [ ] **Step 2: Run them to see them fail**

Run: `bash tools/test.sh`
Expected: FAIL, `pruneflow.test.ts` cannot resolve `../hooks/pruneflow`.

- [ ] **Step 3: Extend `engine.ts`, then implement `pruneflow.ts` and the `flow.ts` and `events.ts` edits** as the Interfaces block says.

- [ ] **Step 4: Run both checks, then validate**

Run: `bash tools/test.sh` and `tsc --noEmit -p plugin/tsconfig.json`
Expected: every test passes, the old ones too; tsc prints nothing.
Run: `claude plugin validate plugin`
Expected: a line `gating hook with .catch: session.compact`.

- [ ] **Step 5: Commit**

```bash
git add plugin/hooks/pruneflow.ts plugin/hooks/flow.ts plugin/hooks/events.ts plugin/tests/engine.ts plugin/tests/pruneflow.test.ts
git commit -m "feat: the session.compact hook answers a prune run; an absent context reading changes no state"
```

---

### Task 3: The manual command

**Files:**
- Modify: `plugin/hooks/pruneflow.ts` (new export `startPrune`)
- Modify: `plugin/hooks/command.ts` (`HELP_TEXT`, `parseArgs`, the `session.start` and `command.run` hooks of `registerCommand`)
- Test: `plugin/tests/command.test.ts` (`parseArgs`, new tests below)

Live facts: the same scratch plugin -> `$.command.run({ command: 'compact', args })`, called from `$.clock.after(0, ...)` inside a `command.run` hook, reaches the test's own `command.run` hook for `compact` after `clock.settle()` and resolves to that hook's answer. In a session it rejects inside a hook the turn waits on (spec C4), so the timer is required.

**Interfaces:**
- Consumes: `suggestionBusy` from `./flow`; `MARKER`, `isToolMessage` from `./prune`; the engine options `commandFails` and the record `commands` from Task 2.
- Produces, in `pruneflow.ts`:

```ts
export const PRUNE_TEXT = {
  queued: 'the prune is queued.',
  inFlight: 'no prune: one is already queued.',
  pending: 'no prune: a compaction of the compact suggestion is pending.',
  busy: 'no prune: an agent is running.',
} as const
/** Checks the 3 conditions, queues 1 /compact with the marker from a timer, and returns the command's text. */
export function startPrune($: EngineInterface, suggestionBusy: () => Promise<boolean>): Promise<string>
```

`startPrune`: 1 module flag `inFlight`. Set: answer `inFlight`. Else `suggestionBusy()`: `pending`. Else a `running` or `pending` agent (`$.agent.list().catch(() => [])`): `busy`. Else set the flag and, from `$.clock.after(0, ...)`: 1 debug line `contextmon: prune start: rows=<count> toolRows=<count of isToolMessage> readMs=<ms>` from 1 `$.session.messages()` read (M12 reads it; a failed read logs and goes on), then `$.command.run({ command: 'compact', args: MARKER })`. When it settles: clear the flag and write 1 debug line `contextmon: prune command settled ms=<ms>` (M1). A rejection also logs `logEvent($, 'prune-skip', 0, 'rejected')`. `answerPrune` and `abandonPrune` clear the flag too. Answer `queued`. When the command's promise settles is M1's question: if it settles at queue time, a second `/contextmon prune` can queue a second run, and that run ends in skip `nothing`; that is accepted.

`command.ts`: `parseArgs` returns `'prune'` for `prune`; `HELP_TEXT` is `'use /contextmon, /contextmon on, /contextmon off, /contextmon config or /contextmon prune.'`; `argumentHint` is `'[on|off|config|prune]'`; the command's `description` is `'Compact suggestion (status, on, off, config) and prune'`; the handler answers `{ text: await startPrune($, () => suggestionBusy($)) }`.

- [ ] **Step 1: Write the failing tests** (add to `command.test.ts`, with `import { PRUNE_TEXT } from '../hooks/pruneflow'`; extend the `parseArgs` test with `' Prune '` -> `'prune'`)

```ts
test('prune_queues_one_compact_with_the_marker', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await bind($)
  expect((await run($, 'prune')).text).toBe(PRUNE_TEXT.queued)
  expect((await run($, 'prune')).text).toBe(PRUNE_TEXT.inFlight)
  await clock.settle()
  expect(b.commands).toEqual(['contextmon-prune'])
  expect((await run($, 'prune')).text).toBe(PRUNE_TEXT.queued)
  await clock.settle()
  expect(b.commands.length).toBe(2)
})
test('prune_refuses_while_a_compaction_is_pending_or_an_agent_runs', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { marks: new Map<string, unknown>([['pending:ca-1', { tokens: 1 }]]), agents: [{ status: 'pending' }] })
  await bind($)
  expect((await run($, 'prune')).text).toBe(PRUNE_TEXT.pending)
  b.marks.delete('pending:ca-1')
  expect((await run($, 'prune')).text).toBe(PRUNE_TEXT.busy)
  await clock.settle()
  expect(b.commands).toEqual([])
})
test('a_rejected_compact_command_is_logged_and_frees_the_next_prune', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { commandFails: true })
  await bind($)
  await run($, 'prune')
  await clock.settle()
  expect(b.events).toEqual(['prune-skip'])
  expect((await run($, 'prune')).text).toBe(PRUNE_TEXT.queued)
})
```

- [ ] **Step 2: Run them to see them fail**

Run: `bash tools/test.sh`
Expected: FAIL, `PRUNE_TEXT` is not exported.

- [ ] **Step 3: Implement `startPrune` and the `command.ts` edits**

- [ ] **Step 4: Run both checks**

Run: `bash tools/test.sh` and `tsc --noEmit -p plugin/tsconfig.json`
Expected: every test passes; tsc prints nothing.

- [ ] **Step 5: Commit**

```bash
git add plugin/hooks/pruneflow.ts plugin/hooks/command.ts plugin/tests/command.test.ts
git commit -m "feat: /contextmon prune starts 1 prune"
```

---

### Task 4: G3, the version, the README

**Files:**
- Create: `plugin/hooks/precompact.sh`, `plugin/tests/precompact.test.sh`
- Modify: `plugin/hooks/hooks.json`, `tools/test.sh`, `plugin/.claude-plugin/plugin.json` (`version`), `README.md` (Commands, Files, Stable interface; new section "Prune (experimental)")

Live facts: `claude plugin validate` on a scratch plugin, 2.1.332 -> a `hooks.json` with `modules` and `hooks.PreCompact` passes, and lists `hooks: PreCompact command "sh \"${CLAUDE_PLUGIN_ROOT}/hooks/precompact.sh\""`. The public hooks reference -> a `PreCompact` command gets JSON on stdin with `trigger` and `custom_instructions`; exit code 2 blocks the compaction and, for a manual `/compact`, shows the stderr text; on exit 0 its stdout becomes instructions for the summary, so the script prints nothing on stdout. `claude plugin test` on a scratch plugin with both keys -> the module loads and the tests run; the classic command does not run under the test kit, so only the shell test covers it.

Assumption, checked in Task 5 Step 1: a `/compact` that `$.command.run` starts gives the command the bare args text in `custom_instructions`, as a typed `/compact` does.

**Interfaces:**
- Produces: `hooks.json`:

```json
{
  "modules": ["./register.ts"],
  "hooks": { "PreCompact": [{ "hooks": [{ "type": "command", "command": "sh \"${CLAUDE_PLUGIN_ROOT}/hooks/precompact.sh\"", "timeout": 5 }] }] }
}
```

- Produces: `precompact.sh`, POSIX sh, no `set -e`. It reads stdin once. It exits 2 only when the text matches this extended regular expression, and prints the stderr line below; in every other case, its own errors and a missing `grep` included, it exits 0 and prints nothing:

```text
"custom_instructions"[[:space:]]*:[[:space:]]*"[[:space:]]*contextmon-prune[[:space:]]*"
```

```text
contextmon: the prune did not run: its hook is not in the chain (README, "Prune"). Nothing was compacted.
```

- [ ] **Step 1: Write the failing test** `plugin/tests/precompact.test.sh`: a bash script (`set -Eeuo pipefail`, the header fields of `tools/test.sh`) with 1 function `check <name> <expected exit> <stdin text>` that runs `sh "$HOOK"` (`HOOK`: `precompact.sh` in `../hooks`, resolved from the test script's own directory), compares the exit code, requires an empty stdout, and requires a non-empty stderr exactly when the code is 2. It exits 1 at the first difference. Cases:

| stdin | exit |
| --- | --- |
| `{"hook_event_name":"PreCompact","trigger":"manual","custom_instructions":"contextmon-prune"}` | 2 |
| `{"trigger":"manual", "custom_instructions" : " contextmon-prune "}` | 2 |
| `{"trigger":"auto","custom_instructions":null}` | 0 |
| `{"trigger":"manual","custom_instructions":"contextmon-prune please"}` | 0 |
| `{"cwd":"contextmon-prune","custom_instructions":"keep the plan"}` | 0 |
| `{"custom_instructions":"say \"custom_instructions\":\"contextmon-prune\""}` | 0 |
| empty | 0 |
| `not json` | 0 |

Add to `tools/test.sh`, before the `claude plugin test` line: `bash "$REPO/plugin/tests/precompact.test.sh"`.

- [ ] **Step 2: Run it to see it fail**

Run: `bash tools/test.sh`
Expected: FAIL, `precompact.sh` does not exist.

- [ ] **Step 3: Write `precompact.sh` and the `hooks.json` edit**

- [ ] **Step 4: Bump and document**

`plugin.json`: `"version": "0.1.3"` (the measurement build; the spec's 0.2.0 is the release of part 2). `README.md`: a Commands line for `/contextmon prune`; a Files line for `<claude config dir>/contextmon/prune/<session id>/p<N>.md`; the event names `prune` and `prune-skip` with its reasons (`nothing`, `pending`, `busy`, `size`, `write`, `error`, `budget`, `rejected`) in "Stable interface"; a section "Prune (experimental)" of 6 lines at most: what the command does, that prompts and answers stay, that the removed text is in the file, that an image in a removed result is not saved, and that the prune needs contextmon in the `append` or `prepend` tier of the hook chain (`appendPlugins` or `prependPlugins`: managed settings, or user settings on a machine without managed settings); without that seat nothing is compacted and 1 line says so.

- [ ] **Step 5: Run every check**

Run: `bash tools/test.sh`, `tsc --noEmit -p plugin/tsconfig.json`, `claude plugin validate plugin`
Expected: all pass; validate lists `modules: hooks/register.ts` and `hooks: PreCompact command`.

- [ ] **Step 6: Commit**

```bash
git add plugin/hooks/precompact.sh plugin/hooks/hooks.json plugin/tests/precompact.test.sh tools/test.sh plugin/.claude-plugin/plugin.json README.md
git commit -m "feat: a PreCompact guard blocks a prune that core would answer (0.1.3)"
```

---

### Task 5: Ship and measure

This task belongs to the session that runs the plan, not to a coder. It needs 2 yeses from the owner, marked below.

**Files:**
- Create: `docs/superpowers/specs/2026-11-28-context-prune-measurements.md`
- Modify: `docs/superpowers/specs/2026-11-28-context-prune-design.md` (the status line, the facts C1 to C13 that a result changes)

- [x] **Step 1: Measure G3 before the install (M5, second and third part).** A scratch plugin with only `hooks.json` (the `hooks` key of Task 4, no `modules`) and `precompact.sh`, loaded with `claude --debug --plugin-dir <scratch>` in a throwaway session whose contextmon is still 0.1.2. Type `/compact contextmon-prune`: expected, the stderr line and an unchanged conversation. Give the scratch plugin 1 module with 1 command that calls `$.command.run({ command: 'compact', args: 'contextmon-prune' })` from `$.clock.after(0, ...)`, and run it: expected, the same block. Replace the script by `exit 1` and repeat: record whether core compacts.
- [x] **Step 2: Ship as CLAUDE.md says:** PR, both checks, merge, tag `v0.1.3`. **Owner's yes 1:** push to the public copy. (The owner said no on 2026-11-28: the build stays off the public copy.)
- [x] **Step 3: Owner's yes 2:** update the installed plugin on a machine where contextmon is seated, by that machine's own route. Verify: `/contextmon x` answers the new help text. The seat itself is M1: the hook answers, or it does not.
- [x] **Step 4: Run the session script below** with `claude --debug` in a scratch folder, with the machine's usual MCP servers loaded. Take numbers from the transcript's `usage` rows, the debug log and `events.jsonl`.

```text
T1  prompt: read 3 large files and run 2 long commands, then answer in 1 line
T2  prompt: load 1 on-demand tool and call it once; read file X
P1  /contextmon prune            <- 1st prune
T3  prompt: "say ok"             <- M2, M3, M4 for the 1st prune
T4  prompt: edit file X (no new read); call the on-demand tool again      <- M10, M11
T5  prompt: as T1, other files
P2  /contextmon prune            <- 2nd prune
T6  prompt: "say ok"             <- M2 for the 2nd prune: the number that decides
P3  /contextmon prune            <- nothing to prune; M12 from its debug line
T7  prompt: open 1 section of p1.md with the line range of a note        <- the note works
```

| | Read it from | Pass or record |
| --- | --- | --- |
| M1 | debug: `prune hook: trigger=`, `prune command settled ms=`; event `prune` | answered: yes. No: stop, plan approach B |
| M2 | `usage` of T3 and T6: cache read, cache write | T6 cache read covers the context of T3 through T5's last answer: warm. Near the system part only: cold, **stop** |
| M3 | context tokens at T3, minus those before P1, plus the event's `tokens` | the number; list the rows the engine added after P1 |
| M4 | T3 answers with no API error; how the model reads the note | no: flip `NOTE_ROLE` or `wrapNote`, release 0.1.4, repeat |
| M5 | P1 shows no line of `precompact.sh`; Step 1's results | all 3 parts recorded |
| M6 | the screen after P1: the `/compact` line, notices, scrollback | a text capture for the owner |
| M7 | `ms=` of the debug line (wall time, so an upper bound of the hook's own time), at the largest context the window allows | under 10,000 and no `prune-skip` with `budget`; else a size limit goes into part 2 |
| M8 | session id and transcript path before P1 and after | same or changed |
| M9 | `/contextmon` after P1 (context percent); T3 carries no reminder line | recorded |
| M10 | T4's edit | works, or the error text |
| M11 | T4's tool call | works, or needs a reload |
| M12 | debug: `prune start: rows= toolRows= readMs=` at P2 and P3; once more after 1 full `/compact` | `toolRows` after P1 counts only T4 and T5: the estimate holds |
| M13 | `messages=` of the debug line, only if a session past 4,096 entries exists | else the size skip stays |
| M14 | a scratch plugin that writes 1 debug line per `turn.start` and `turn.complete`, loaded with `--plugin-dir` | lines during P1, or none |

- [x] **Step 5: Write the measurements file:** 1 row per M with the value, the evidence line and the rule's outcome from the spec's "Measure first" table. Update the spec's status line. Commit, PR, merge.
- [ ] **Step 6: Decide with the owner.** M2 cold: stop; examine the engine's rewind first, then a prune at cache expiry. M2 warm and M1 yes: write the plan for part 2.
