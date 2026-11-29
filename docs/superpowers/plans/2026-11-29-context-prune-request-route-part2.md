# Context prune on the request route, second part (0.2.0): implementation plan

> **For agentic workers:** Use the project's plan runner (recommended) or implement this plan task-by-task yourself. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The prune runs by itself: a gate on the body, 5 settings, the jumps J1 to J3, a warm first jump, and the read and rerun events.

**Architecture:** The seated `http.fetch` hook of 0.1.5 stays. Pure functions pick a jump from the body and the settings (`jumps.ts`); `fetchflow.ts` only wires them: settings copy in memory, gate, pick, save, replace, mark. The shape of a replacement lives in `notes.ts` and `replace.ts`.

**Tech Stack:** TypeScript 5.9.3, the Claude Code plugin API (`claude plugin test`), no dependency.

**Spec:** `docs/superpowers/specs/2026-11-29-context-prune-request-route-design.md` (amended for this part) and its results file `2026-11-29-context-prune-request-route-measurements.md`.

## Global Constraints

- contextmon names no other plugin, no host, no user, no forge and no home path, in code, tests, texts and docs.
- Checks, from the repository root: `bash tools/test.sh` and `tsc --noEmit -p plugin/tsconfig.json`. Both pass before each commit.
- A source file and a test file stay under 400 lines.
- A failure before `next` sends the engine's body (F1). The hook calls `next` once, apart from the resend of F2.
- With `pruneEnabled` off, no stored run and no flag of `/contextmon prune`, the event object goes to `next` unchanged.
- No request waits for the disk, except: a change request (the prune file and the state file), and the first request of a process (1 read of the state file, 1 read of the settings file).
- A prompt and a final answer are never changed, moved or dropped. A block before the prune point never changes once it was sent.
- 1 jump in a request. Order: flag, J2, J1, J3. No jump when the body holds 4 cache marks.
- The estimate is `estimate` of `body.ts` (JSON characters / 2.6) over the tool messages of a run, riders left out, as `planJump` counts them.
- Fixed values: J3 keeps the newest 4 tool messages, needs W at or over 8 x S and at or over 2,000; the idle gap is the cache lifetime plus 60,000 ms; the settings copy is read again after 30,000 ms.
- Version `0.2.0`.

## Review Focus

1. A body of a subagent that runs beside a main step, with `pruneEnabled` on: it leaves unchanged and takes no flag (Task 1, Task 6).
2. A settings file that is missing, unreadable or holds a bad value: defaults apply, so the prune is off and the body is byte-equal (Task 2, Task 6).
3. A first assistant message with thinking, text and 2 tool calls: it stays whole, and each result is replaced (Task 4).
4. A first results message that also holds a person's text: the text stays 1 time (Task 4).
5. The kept first call is never taken as a waiting run again: no second jump on it in the next request (Task 4, Task 6).

---

### Task 0: Split `fetchflow.ts` (mechanical)

**Files:**
- Create: `plugin/hooks/replace.ts`, `plugin/hooks/jumps.ts`
- Modify: `plugin/hooks/fetchflow.ts` (`Replacement`, `replace`, `replaceStored`, `Turn`, `jumpRuns` leave; imports)

**Interfaces:**
- Produces: `replace.ts` exports `type Replacement = { span: Span; run: StoredRun }`, `replace(messages: BodyMessage[], replacements: Replacement[]): { messages: BodyMessage[]; notes: Map<BodyMessage, string> }`, `replaceStored(messages: BodyMessage[], runs: StoredRun[])` (same return). `jumps.ts` exports `type Turn = Span & { finished: boolean; runs: Span[] }` and `jumpRuns(messages, turns, notes, flag)` with its present signature and result.

- [ ] **Step 1:** Move the 5 items, bodies unchanged, and import them in `fetchflow.ts`.
- [ ] **Step 2:** Run both checks. Expected: every test passes (164), `tsc` exit 0, no test file changed.
- [ ] **Step 3: Commit** `refactor: the replacement and the jump pick leave fetchflow.ts`

### Task 1: The gate on the body

**Files:**
- Modify: `plugin/hooks/body.ts` (new `isMainBody`; `shapeOf` unchanged)
- Modify: `plugin/hooks/fetchflow.ts` (`rewrite`: the flag branch and the debug line; `handleFetch`: the shape line)
- Modify: `plugin/tests/fetchhelp.ts` (`bodyOf`; new `subBodyOf`)
- Test: `plugin/tests/gate.test.ts` (new)

**Live facts:** saved bodies of 2.1.332 (the measuring machine, names of the keys in the first `system` block's text) -> main loop: `cc_version, cc_entrypoint, cch, [cc_prev_req], cc_prompt_id, cc_turn_origin, cc_prompt_index, cc_turn_index`; subagent: `cc_version, cc_entrypoint, cch, cc_is_subagent, [cc_prev_req], cc_prompt_id`; compaction: `cc_version, cc_entrypoint, cch, cc_prev_req` and a top-level `fallbacks` key. The keys stand as `name=value;` pairs in 1 line.

**Accepted (assumptions, checked in Task 9):** the bodies above come from headless sessions; an interactive main-loop body is assumed to carry the same line. A fork or a side request was not measured: a fork carries the main conversation, so a jump there stores runs of the main conversation; a side request holds no tool message, so it has no run. When the assumption fails, the gate stays closed and no jump runs (the doubt rule); Task 7 shows the count of main-loop bodies in the status.

**Interfaces:**
- Produces: `export function isMainBody(body: Body): boolean`: true when `body.system` is an array, its first item is an object with a string `text` that contains `cc_turn_index=` and does not contain `cc_is_subagent`, and `body` has no own key `fallbacks`.
- Produces (tests): `bodyOf` writes the system text `'x; cc_turn_index=0;'` (was `'s'`); `subBodyOf(messages)` is `bodyOf` with the system text `'x; cc_is_subagent=1;'`.

- [ ] **Step 1: Write the failing tests** in `gate.test.ts`:
  - `isMainBody`: true for `system: [{ type: 'text', text: 'a; cc_turn_index=3; b' }]`; false for the text `'a; cc_is_subagent=1; cc_turn_index=3;'`; false for `'a; cc_is_subagent=1;'`; false for the true case plus `fallbacks: []`; false for `system: 'cc_turn_index=3'` (a string), for no `system`, for `system: []`, and for a first block with no `text`.
  - `the flag does not jump on a subagent body beside a main step`: state file with `flag: { keep: 0 }`, `enterMainStep(1)`, dispatch `subBodyOf([u('p'), sys(), call('t1'), res('t1'), sys(), a('done'), u('next'), sys()])`. Assert: the sent event is the given event object; the state file still holds the flag; no prune file exists.
- [ ] **Step 2:** Run `bash tools/test.sh`. Expected: the new tests fail (`isMainBody` is not defined).
- [ ] **Step 3:** Implement `isMainBody`. In `rewrite`: `const gate = isMainBody(body)`; the flag branch gives the reason `'gate'` after `'main'` and before `jumpRuns`; `'gate'` logs no event and keeps the flag. The mark condition becomes: `canMark` and (a stored note in the body, or a jump, or a flag with `main.inFlight > 0 && gate`); so a flagged body that is no main-loop body gets no mark. Add ` gate=${gate ? 1 : 0}` after `main=` in the `prune fetch` line and in the `prune shape` line. Change `bodyOf` and add `subBodyOf`.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: a jump needs a main-loop body`

### Task 2: The 5 settings

**Files:**
- Modify: `plugin/hooks/config.ts` (`Config`, `DEFAULTS`, `RANGES`, `checked`)
- Modify: `plugin/hooks/command.ts` (`QUESTIONS`, `optionsFor`, `valueFrom`, `statusText`, the file's first comment line)
- Test: `plugin/tests/config.test.ts`, `plugin/tests/command.test.ts`

**Interfaces:**
- Produces: `Config` gains `pruneEnabled: boolean` (default `false`), `pruneThresholdTokens: number` (default `10000`, range 1000 to 500000), `pruneKeepTurns: number` (default `1`, range 0 to 10), `pruneIdle: boolean` (default `true`), `pruneInsideTurn: boolean` (default `true`). `checked` treats the 3 new booleans as `enabled` and the 2 numbers through `RANGES`.

- [ ] **Step 1: Write the failing tests:**
  - `config.test.ts`: `parseConfig(undefined)` holds the 5 defaults; `checked('pruneThresholdTokens', 999)` is `undefined`, 1000 is 1000, 500000 is 500000, 500001 is `undefined`, 1000.4 is 1000; `checked('pruneKeepTurns', -1)` and 11 are `undefined`, 0 is 0, 10 is 10; `checked('pruneEnabled', 'yes')` is `undefined`; `parseConfig('{"pruneEnabled":"yes","pruneKeepTurns":3}')` gives `pruneEnabled: false`, `pruneKeepTurns: 3`.
  - `command.test.ts`: `QUESTIONS.map(q => q.key)` ends with `['pruneEnabled', 'pruneThresholdTokens', 'pruneKeepTurns', 'pruneIdle', 'pruneInsideTurn']`; `valueFrom('pruneThresholdTokens', '20000')` is 20000; `valueFrom('pruneKeepTurns', '0')` is 0; `statusText` of the defaults ends with `' Prune off: jump at 10000 tokens; 1 newest turns whole; idle on; inside turn on.'`.
  - Present tests that list every key or count the questions follow the new set: the full-config object of `config.test.ts` gains the 5 defaults, and `config_dialog_writes_each_answer` of `command.test.ts` answers 12 questions.
- [ ] **Step 2:** Run the tests. Expected: FAIL on the new keys.
- [ ] **Step 3:** Implement. The questions, in this order after the present 7: `'Prune: on or off?'`; `'Prune: how many tokens of waiting tool output start a jump at a turn end?'` with the presets 5000, 10000, 20000; `'Prune: how many of the newest finished turns stay whole?'` with the presets 0, 1, 2; `'Prune after an idle gap past the cache lifetime: on or off?'`; `'Prune inside a long running turn: on or off?'`. The 3 on/off questions use the options and the parsing of `enabled`. The 2 number questions follow the rule that `optionsFor` and `valueFrom` use for the present number keys: the current value, then the presets that differ from it, so 4 labels at most. `statusText` appends 1 sentence in the form of the test. The first comment line of `command.ts` says 12 settings questions.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: the 5 prune settings`

### Task 3: The automatic pick (pure)

**Files:**
- Modify: `plugin/hooks/jumps.ts` (new `JumpRules`, `AutoPick`, `autoPick`)
- Test: `plugin/tests/jumps.test.ts` (new)

**Interfaces:**
- Consumes: `Turn`, `jumpRuns` (Task 0); `estimate`, `isFresh`, `isRider`, `isToolMessage`, `runsIn`, `startsWithThinking` of `body.ts`.
- Produces:

```ts
export type JumpRules = { thresholdTokens: number; keepTurns: number; idle: boolean; insideTurn: boolean }
export type AutoPick = { runs: Span[]; reason: 'idle' | 'turn-end' | 'inside' } | 'turn' | 'under' | 'thinking' | 'norun'
export function autoPick(messages: readonly BodyMessage[], turns: readonly Turn[], notes: ReadonlySet<number>, rules: JumpRules, idleGap: boolean): AutoPick
```

Rules of `autoPick` (the caller checks `pruneEnabled` and the gate):

- No turn: `'turn'`. `last` is the newest turn; `finished` is `turns.slice(0, -1).filter(t => t.finished)`; "the tokens" of a set of runs or messages is 1 call of `estimate` over the list of all their messages that are no riders (1 rounding for the whole set, never a sum of rounded parts).
- **The newest turn is fresh** (`isFresh`). Candidates: the runs of `finished` without its newest `keepTurns` turns. No candidate: `'norun'`. J2: `rules.idle && idleGap` gives `{ runs: candidates, reason: 'idle' }`. J1: the candidates' tokens at or over `thresholdTokens` give `reason: 'turn-end'`; under it: `'under'`.
- **The newest turn runs** (not fresh). `rules.insideTurn` off, or the last message of the turn that is no rider is not a user tool message: `'turn'`. The kept part starts as in `jumpRuns`: at the 4th newest tool message of the running turn, 1 earlier when that one is a user message, at the first tool message when the turn holds fewer than 4; with a thinking block in the turn it moves back to a tool-call message that starts with thinking, and with none in reach the result is `'thinking'`. S is the tokens of the turn's tool messages from the kept start on. The runs are those of every finished turn plus `runsIn` of the running turn before the kept start; W is their tokens. No run: `'norun'`. W at or over 8 x S and at or over 2,000 gives `reason: 'inside'`; else `'under'`.

- [ ] **Step 1: Write the failing tests** in `jumps.test.ts`. Build bodies with the helpers of `fetchhelp.ts` and tool results of a chosen size; compute the expected tokens with `estimate` itself.
  - `J1 jumps at the threshold and not 1 under`: `thresholdTokens` equal to the candidates' tokens gives `reason: 'turn-end'`; that value plus 1 gives `'under'`.
  - `keepTurns leaves the newest finished turns`: 3 finished turns with 1 run each, a fresh newest turn, threshold 1: `keepTurns` 0 gives 3 runs, 1 gives the 2 oldest, 3 gives `'norun'`.
  - `J2 needs the gap and the setting, and no threshold`: `idleGap` true and `idle` true with a threshold of 500000 gives `reason: 'idle'`; `idle` false gives `'under'`; `idleGap` true inside a running turn gives no `'idle'`.
  - `J2 comes before J1`: both hold: `'idle'`.
  - `J3 jumps at 8 x S and at 2,000`: a running turn with 6 tool messages whose W equals 8 x S and is over 2,000 gives `reason: 'inside'` and runs that end before the newest 4 tool messages; W 1 token under 8 x S gives `'under'`; W of 1,999 with a tiny S gives `'under'`.
  - `J3 takes the runs of a finished turn that keepTurns kept`.
  - `J3 keeps a thinking start`: a turn with thinking blocks and no tool-call message that starts with thinking before the newest 4: `'thinking'`.
  - `insideTurn off gives 'turn' inside a running turn`.
- [ ] **Step 2:** Run the tests. Expected: FAIL (`autoPick` is not defined).
- [ ] **Step 3:** Implement `autoPick` by the rules above. Share the kept-start code with `jumpRuns` in 1 local function.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: the automatic pick of a jump (J1, J2, J3)`

### Task 4: The first tool call of a body stays; the note's first line

**Files:**
- Modify: `plugin/hooks/notes.ts` (`planJump`: the heading; `replacementFor`; new `STUB_TEXT`)
- Modify: `plugin/hooks/replace.ts` (`replace`)
- Test: `plugin/tests/notes.test.ts`, `plugin/tests/replace.test.ts` (new); `plugin/tests/fetchflow.test.ts` and `plugin/tests/fetchflow2.test.ts` (fixtures, see Step 3)

**Interfaces:**
- Produces: `export const STUB_TEXT = '[contextmon prune: removed, see the note in the first result of this message]'`.
- Produces: `replacementFor(messages: readonly BodyMessage[], run: Span, note: string, role: 'user' | 'system'): { note: BodyMessage[]; riders: BodyMessage[] }`.
  - **Note shape** (as today): `note` is 1 message of `role` with the note block, `keptBlocks(messages, run)` and the text of the user riders; `riders` is the run's `system` riders.
  - **Kept shape**, when no message before `run.start` in `messages` has the role `assistant` and `messages[run.start + 1]` is a user tool message: `note` is `[messages[run.start], results]`. The first item is the same object. `results` is a copy of `messages[run.start + 1]` whose `tool_result` blocks keep every field but `content`: the first gets `content: note`, each other one `content: STUB_TEXT`; its other blocks stay in place; after them come `keptBlocks(messages, { start: run.start + 2, end: run.end })` and the text of the user riders. `riders` as in the note shape.
- Produces: `replace` puts every message of `note` into its `notes` map (value: `run.first`) and pushes `note`, then `riders`.
- The heading of a note becomes: `[contextmon prune: <count> ran here, and the model read the output. The text left the context. Full text: <file>]`, with `<count>` as today (`1 tool call`, `N tool calls`).

- [ ] **Step 1: Write the failing tests:**
  - `notes.test.ts`, `the first call of a body stays`: `messages = [u('p'), sys(), tcall('t1'), res('t1'), sys('r1'), call('t2'), res('t2', 'own'), sys('r2'), a('done')]`, run `{ start: 2, end: 8 }`. Assert: `note.length === 2`; `note[0] === messages[2]`; `note[1].content` deep-equals `[{ type: 'tool_result', tool_use_id: 't1', content: NOTE }, { type: 'text', text: 'own' }]`; `riders` is `[messages[4], messages[7]]`.
  - `2 calls in the first message`: an assistant message with thinking, text and the tool calls `t1`, `t2`; a results message with both results and the text block `'mine'`. Assert: `note[0]` is the same object; the results' contents are `NOTE` and `STUB_TEXT`; `'mine'` stands 1 time.
  - `a run after an assistant message takes the note shape`: 1 message of the given role, as before this task.
  - `the heading says that the calls ran`: `planJump` of 1 run with 2 calls gives a note whose second line is `[contextmon prune: 2 tool calls ran here, and the model read the output. The text left the context. Full text: F]`.
  - `replace.test.ts`, `the kept pair is no waiting run`: replace the run of the first test; collect the indices of the output messages that are keys of `notes`; assert that they are the 2 kept messages, that `runsIn(out, { start: 0, end: out.length }, indices)` is empty, and that `turnsOf(out, indices).length` equals `turnsOf(messages, new Set()).length`.
  - `replace.test.ts`, `a second run of the same body gets a note message`: 2 runs, the first at the first assistant message: the second replacement is 1 message whose first block is the note text.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Update the heading text in the present tests that hold it. The shared fixtures `T1` (`fetchflow.test.ts`) and `SYS` (`fetchflow2.test.ts`) start their first run at the first assistant message, so the kept shape now applies to them. Each present test keeps its meaning: a test about the note message gets an earlier finished turn `u('p0'), sys(), a('a0')` in front of its body, and its indices move by 3; a test that needs a body of 1 turn keeps its body and asserts the kept shape. No assert about a note is dropped.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: the first tool call of a body stays, and the note says that the calls ran`

### Task 5: Read and rerun, from the body

**Files:**
- Create: `plugin/hooks/reads.ts`
- Modify: `plugin/hooks/events.ts` (`EventName`)
- Test: `plugin/tests/reads.test.ts` (new)

**Interfaces:**
- Produces:

```ts
/** 8 hex characters of a 32-bit string hash over tool + '\n' + JSON.stringify(input ?? {}). */
export function callHash(tool: string, input: unknown): string
/** Adds the hash of every tool_use block inside the runs to the removed set of this process. */
export function rememberRemoved(messages: readonly BodyMessage[], runs: readonly Span[]): void
/** Judges the tool_use blocks of the last assistant message that holds one; each tool_use id is judged once in a process. Returns tool names. */
export function checkCalls(messages: readonly BodyMessage[]): { reads: string[]; reruns: string[] }
export function resetReads(): void
```

- A read: `JSON.stringify(input)` contains `/contextmon/prune/`. A rerun: `callHash(name, input)` is in the removed set.
- `EventName` gains `'prune-read' | 'prune-rerun'`.

- [ ] **Step 1: Write the failing tests** in `reads.test.ts`: a `Read` call whose `file_path` is `/c/contextmon/prune/s1/p1.md` in the last assistant message gives `reads: ['Read']`, and the same body a second time gives 2 empty lists; after `rememberRemoved` of a run that holds `Bash` with `{ command: 'ls' }`, a new id with the same tool and input gives `reruns: ['Bash']`, and `{ command: 'ls -l' }` gives none; a matching call in an older assistant message is not judged; `resetReads` empties both sets.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: read and rerun of removed calls, from the body`

### Task 6: The flow: settings copy, automatic jumps, the mark, the events

**Files:**
- Modify: `plugin/hooks/fetchflow.ts` (`rewrite`, `resetFetch`; new `requestsSeen`)
- Modify: `plugin/tests/fetchhelp.ts` (`bodyOf(messages, mark = MARK)`: the mark object of the body)
- Test: `plugin/tests/autojump.test.ts` (new)

**Interfaces:**
- Consumes: `isMainBody` (Task 1), `Config` keys (Task 2), `autoPick`, `JumpRules` (Task 3), the `notes` map of `replace` (Task 4), `checkCalls`, `rememberRemoved`, `resetReads` (Task 5), `readConfig`, `TTL_MS`, `engineMark`.
- Produces: `export function requestsSeen(sessionId: string): { all: number; main: number }`: the model requests that reached `rewrite` for that session id in this process, and those of them with `open`. `rewrite` counts at its start with `await $.session.id()`; a new session id starts both counts at 0; another id than the counted one reads as `{ all: 0, main: 0 }`.

Rules:

1. **Settings copy.** The first `rewrite` of a process awaits `readConfig($)` and keeps the result with the time of `$.clock.now()`. A later `rewrite` uses the copy; when the copy is older than 30,000 ms it starts `readConfig` again and does not await it (the result replaces the copy; a failure keeps the old copy).
2. **Qualify.** `rewrite` returns `undefined` when `state.off` is set, or when the state holds no run and no flag and `pruneEnabled` is false.
3. **Pick.** `open` is `main.inFlight > 0 && isMainBody(body)`. With a flag, the flag branch runs as today (reasons `manual` and `inside`). `checkCalls` (rule 7) runs before the pick. When there is no flag, or `jumpRuns` returned a string for the flag (never after `marks` or a failed save), and `pruneEnabled && open && state.stopped === undefined`: `autoPick(messages, turns, notes, rules, idleGap)` with the rules from the copy. `idleGap` is true when an earlier main-loop body was seen in this process and `now` minus its time is over the cache lifetime plus 60,000 ms; the lifetime is `TTL_MS['1h']` when `engineMark(body)` holds `ttl: '1h'`, else `TTL_MS['5m']`. Every body with `open` sets that time, after the pick. A string result of `autoPick` becomes `why` and logs no event.
4. **Jump.** Runs from either pick go the present way: no jump and `prune-skip` `marks` without `canMark`; `saveJump`; `replace`; `logEvent($, 'prune', plan.tokens, reason)` with the pick's reason. After a saved jump: `rememberRemoved(messages, runs)` with the messages as they stood before the replacement.
5. **Mark.** The mark is set when `canMark` and one of: a stored note in the body, a jump, or `open` with a flag or with `pruneEnabled`.
6. **A kept first call.** `unacknowledgedAt` takes the lowest index of a note message of the unsent jump (`Math.min`), so the mark stands before the kept call.
7. **Read and rerun.** With `open`: `checkCalls(body.messages)`; each name logs `prune-read` or `prune-rerun` with 0 tokens and the tool name as the reason. These calls never change the body.
8. The `prune fetch` line gains ` rule=${reason ?? '-'}`. `resetFetch` clears the copy, the time, the counter, and calls `resetReads()`.

- [ ] **Step 1: Write the failing tests** in `autojump.test.ts` (the fake engine; the settings file of the fake holds `pruneEnabled: true` unless a test says otherwise; `enterMainStep` before each dispatch):
  - `pruneEnabled off, no run, no flag: the event goes on unchanged`: the sent event is the given object; no file is written.
  - `a missing settings file means off`: the same asserts.
  - `J1 jumps at a turn end`: threshold 1000, `pruneKeepTurns` 0, 1 finished turn with a run over 1000 tokens that follows an assistant message, a fresh turn. Assert: the prune file and the state file exist before `next` runs; the sent body holds the note; the event `prune` has the reason `turn-end`.
  - `under the threshold nothing changes but the mark`: threshold 500000: no prune file; the sent body differs from the given one only by 1 `cache_control` on the message before the first waiting run.
  - `a subagent body never jumps`: `subBodyOf` of the J1 body: the sent event is the given object.
  - `J2 jumps after the gap`: threshold 500000; dispatch 1 fresh body; move the fake clock by 3,660,001 ms; dispatch the next fresh body: reason `idle`. With 3,659,000 ms: no jump. With `bodyOf(messages, { type: 'ephemeral' })`: a jump after 360,001 ms.
  - `J3 jumps inside a turn`: a running turn where W is over 8 x S and over 2,000: reason `inside`; the newest 4 tool messages stand in the sent body.
  - `the first run keeps its call and the mark stands before it`: a jump whose run starts at the first assistant message: the sent body holds that assistant message, a results message whose first `tool_result` content is the note, and the `cache_control` on the message before the assistant message. The next dispatch of the same full body with 1 more turn makes no second jump for that run.
  - `the settings copy is read once and again after 30 s`: 2 dispatches in 1 s read the settings file 1 time (the test wraps `f.$.fs.read` and counts the reads of the settings path); a change of the file to `pruneEnabled: false`, 30,001 ms and 2 dispatches: the second of them leaves unchanged.
  - `a read and a rerun log 1 event each`: a main body whose last assistant message calls `Read` on a path under `/contextmon/prune/`: 1 `prune-read` event, and none at the second dispatch of that body; after a jump, a new call with the tool and input of a removed call: 1 `prune-rerun`.
  - `requestsSeen counts model requests of the session`: `{ all: 0, main: 0 }` after `resetFetch`; after 1 main body and 1 `subBodyOf` body: `{ all: 2, main: 1 }`; a request of another origin does not count; another session id reads 0 and 0.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement the 8 rules.
- [ ] **Step 4:** Run both checks. Expected: all pass; `fetchflow.ts` is under 400 lines.
- [ ] **Step 5: Commit** `feat: the prune jumps by itself (pruneEnabled)`

### Task 7: The command says what the hook saw

**Files:**
- Modify: `plugin/hooks/command.ts` (the `command.run` hook: the prune answer; `status`)
- Test: `plugin/tests/command.test.ts`

**Interfaces:**
- Consumes: `requestsSeen` (Task 6), `loadState`, `PruneState`.
- Produces: `export const NO_REQUEST_TEXT = ' The hook saw no model request in this session yet: if the next prompt changes nothing, contextmon has no seat (README, "Seat").'`
- Produces: `export function sessionText(seen: { all: number; main: number }, state: PruneState): string`: `' This session: <runs> runs replaced; <all> model requests seen, <main> of the main loop.'`, and before the final period `'; prune off: <why>'` when `state.off ?? state.stopped` is set (a state file that could not be read shows as `prune off: state`).
- Produces: `export function pruneAnswer(text: string, seen: { all: number }): string`: `text`, plus `NO_REQUEST_TEXT` when `seen.all` is 0.

- [ ] **Step 1: Write the failing tests:** `sessionText({ all: 0, main: 0 }, { runs: [], fails: 0 })` is `' This session: 0 runs replaced; 0 model requests seen, 0 of the main loop.'`; with 2 runs, `off: 'status 400'` and `{ all: 3, main: 2 }` it is `' This session: 2 runs replaced; 3 model requests seen, 2 of the main loop; prune off: status 400.'`; `stopped: 'write'` shows as `prune off: write`. `pruneAnswer('x.', { all: 0 })` is `'x.' + NO_REQUEST_TEXT`; with `all: 1` it is `'x.'`. With the test engine, after `resetFetch()`: `/contextmon prune` answers the flagged text plus `NO_REQUEST_TEXT`, and the flag is stored; `/contextmon` answers `statusText(...)` plus `sessionText(...)` of the fresh session (the present test `status_reads_live_context_config_and_cache` follows).
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement: the `command.run` hook reads `requestsSeen(await $.session.id())` and `loadState($)` for both answers.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: the command shows the session's prune state`

### Task 8: README and version

**Files:**
- Modify: `README.md` (sections Commands, Settings, Prune, Files, Stable interface)
- Modify: `plugin/.claude-plugin/plugin.json` (`version` `0.2.0`)

- [ ] **Step 1:** README. The Commands section says 12 settings questions, and that `/contextmon` also shows the prune settings and the session's prune state. The Files section stays as it is. The Settings table gains the 5 rows with the type, default and range text of the design's "Settings" table. The section "Prune (experimental)" becomes "Prune" and says, in this order: what a prune removes and keeps, and where the removed text is; the 3 jumps in 1 sentence each (turn end at the threshold, idle past the cache lifetime, inside a long turn with the newest 4 tool messages kept); that "kept whole" binds the turn-end and the idle jump while the inside-turn jump can pass the kept turns, and that with the inside-turn jump off each turn-end jump writes the kept turn again; that the first tool call of a session stays with its input; that `/contextmon prune [n]` and `/contextmon prune inside` work with `pruneEnabled` off; the seat sentence of the design's "Seat" section; the limits of the design's "Known limits" as a list. The Stable interface section names the 5 keys and the events `prune`, `prune-skip`, `prune-off`, `prune-read`, `prune-rerun` with their reasons.
- [ ] **Step 2:** Set the version. Run both checks and `claude plugin validate plugin`. Expected: all pass.
- [ ] **Step 3: Commit** `docs: the prune in the README; 0.2.0`

### Task 9: Measure and release (the main session, no coder)

- [ ] **Step 1:** With the build of this branch in the measuring harness, 3 sessions each: a first jump (`/contextmon prune 0` after a first turn with tool calls). Pass: the change request reads through message 1 and writes under 5,000 tokens; the 2 requests after it are warm.
- [ ] **Step 2:** `pruneEnabled` on, threshold 1000: a turn-end jump by itself (event reason `turn-end`); a jump inside a long turn (`inside`); 1 session with a gap past the cache lifetime (`idle`). Each: the cache numbers of the change request and of the next request.
- [ ] **Step 3:** A background subagent beside a main step with `pruneEnabled` on: its requests show `gate=0` and leave unchanged; the main loop's show `gate=1`. 1 interactive session: its main-loop requests show `gate=1` (the assumption of Task 1); gate 0 there: return to the owner before the release.
- [ ] **Step 4:** P8 again for the 2 prune arms (the note text and the first replacement changed): 20 runs for each arm and kind. Rule: a prune arm more than 10 points under the no-prune arm of the first measurement: return to the owner.
- [ ] **Step 5:** Write the results into the measurements file. Open the PR, run both checks, merge, tag `v0.2.0`.
- [ ] **Step 6:** Return to the owner: the install and the public copy.

## Not in this plan

- Riders that leave with their run (the repeated reminder of P13): after 0.2.0 ran in real sessions and the events show its share.
- The full text for a compaction summary (P5): the design accepts the pruned view.
- A fork, a body over the window, a refused tool call with a comment: not measured, no rule changes.
