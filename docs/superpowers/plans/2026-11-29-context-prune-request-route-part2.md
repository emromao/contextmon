# Context prune on the request route, second part (0.2.0): implementation plan

> **For agentic workers:** Use the project's plan runner (recommended) or implement this plan task-by-task yourself. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The prune runs by itself: a gate on the body, 5 settings, the jumps J1 to J3, a warm first jump, and the read and rerun events. A pruned session is guarded: its full body never leaves, and a fork takes the stored runs of its parent.

**Architecture:** The seated `http.fetch` hook of 0.1.5 stays. Pure functions pick a jump from the body and the settings (`jumps.ts`); `fetchflow.ts` only wires them: settings copy in memory, gate, pick, save, replace, mark. The shape of a replacement lives in `notes.ts` and `replace.ts`.

**Tech Stack:** TypeScript 5.9.3, the Claude Code plugin API (`claude plugin test`), no dependency.

**Spec:** `docs/superpowers/specs/2026-11-29-context-prune-request-route-design.md` (amended for this part) and its results file `2026-11-29-context-prune-request-route-measurements.md`.

## Global Constraints

- contextmon names no other plugin, no host, no user, no forge and no home path, in code, tests, texts and docs.
- Checks, from the repository root: `bash tools/test.sh` and `tsc --noEmit -p plugin/tsconfig.json`. Both pass before each commit.
- A source file and a test file stay under 400 lines.
- In a session with no stored run and no tag, a failure before `next` sends the engine's body (F1). In a pruned session the engine's body leaves only when it holds no stored run whole; else each such run is replaced or the hook answers `{ deny }` (design, "Guard"; Task 9). The hook calls `next` once, apart from the resend of F2, and F2 never resends in a session that holds a stored run.
- With `pruneEnabled` off, no stored run and no flag of `/contextmon prune`, the event object goes to `next` unchanged. The 1 exception: the body holds whole a stored run of another session (Task 10).
- No request waits for the disk, except: a change request (the prune file and the state file), and the first request of a process (1 read of the state file, 1 read of the settings file, 1 listing of the tags directory), a request of a session with a stored run and no tag (the write of the tag), and the check of Task 10 (the state files of the sessions found, and 1 more parse of the body until the check closes).
- A prompt and a final answer are never changed, moved or dropped. A block before the prune point never changes once it was sent.
- 1 jump in a request. Order: flag, J2, J1, J3. No jump when the body holds 4 cache marks.
- The estimate is `estimate` of `body.ts` (JSON characters / 2.6) over the tool messages of a run, riders left out, as `planJump` counts them.
- Fixed values: J3 keeps the newest 4 tool messages, needs 6 tool messages in the running turn and W at or over 8 x S and at or over 2,000; J2 needs candidates of 1,000 tokens; the idle gap is the cache lifetime plus 60,000 ms; the settings copy is read again after 30,000 ms.
- Version `0.2.0`.

## Review Focus

1. A body of a subagent that runs beside a main step, with `pruneEnabled` on: it leaves unchanged and takes no flag (Task 1, Task 6).
2. A settings file that is missing, unreadable or holds a bad value: defaults apply, so the prune is off and the body is byte-equal (Task 2, Task 6).
3. A first assistant message with thinking, text and 2 tool calls: it stays whole, and each result is replaced (Task 4). A refused call's comment stays whole in the note (Task 4).
4. A first results message that also holds a person's text: the text stays 1 time (Task 4).
5. The kept first call is never taken as a waiting run again: no second jump on it in the next request (Task 4, Task 6).
6. In a pruned session no path hands the engine's body to `next` while it holds a stored run whole: the body that is no text, the early return, the parse failure, a stored run that is not replaced, the queue's catch, the `.catch` handler, the resend of F2 (Task 9).
7. A session with no stored run and no tag is never refused (the 1 exception: a tags directory that exists and cannot be listed), and a tag never stands without a stored run on disk: the state file is written before the tag (Task 9, Task 10).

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
- Modify: `plugin/hooks/body.ts` (new `bodyKind`)
- Modify: `plugin/hooks/fetchflow.ts` (`rewrite`: the flag branch, the mark condition and the debug line; `handleFetch`: the shape line)
- Modify: `plugin/tests/fetchhelp.ts` (`bodyOf`; new `subBodyOf`, `plainBodyOf`)
- Test: `plugin/tests/gate.test.ts` (new)

**Live facts:** the keys of the engine's request line (the text of the first `system` block) in 2,263 logged requests of 2.1.332, headless and interactive -> `cc_turn_origin=` on all 2,213 main-loop turn requests and on no other one; `cc_is_subagent=true` on the 32 subagent requests; neither on 18 compactions and side requests; `cc_turn_index=` is missing on 9 interactive main-loop requests after a compaction that a hook answered. The engine's code writes the turn keys on its first-party route only (not behind another base URL, not with the attribution opt-out), and `cc_is_subagent` on every route. A compaction body holds a top-level `fallbacks` key.

**Accepted:** a fork that sends the main conversation with nothing added can show the kind `main` (the engine's code; not measured). A jump there stores runs of the main conversation, so it is harmless. A teammate loop was not measured.

**Interfaces:**
- Produces: `export function bodyKind(body: Body): 'main' | 'other' | 'unknown'`. `line` is the string `text` of the first item of `body.system` when that is an array, else `''`. `'other'`: `line` contains `cc_is_subagent`, or `body` has an own key `fallbacks`. Else `'main'`: `line` contains `cc_turn_origin=`. Else `'unknown'`.
- Produces (rule, in `rewrite`): `open` is `main.inFlight > 0` and the kind is not `'other'`. The flag of `/contextmon prune` needs `open`, so the manual prune works on a route without the turn line, as in 0.1.5. The automatic jumps (Task 6) need the kind `'main'`.
- Produces (tests): `bodyOf` writes the system text `'x; cc_turn_origin=human;'` (was `'s'`); `subBodyOf(messages)` writes `'x; cc_is_subagent=true;'`; `plainBodyOf(messages)` writes `'s'`.

- [ ] **Step 1: Write the failing tests** in `gate.test.ts`:
  - `bodyKind`: `'main'` for `system: [{ type: 'text', text: 'a; cc_turn_origin=human; b' }]`; `'other'` for the text `'a; cc_is_subagent=true; cc_turn_origin=human;'`, and for the main case plus `fallbacks: []`; `'unknown'` for the text `'a; cc_version=1;'`, for `system: 'cc_turn_origin=human'` (a string), for no `system`, for `system: []`, and for a first block with no `text`.
  - `the flag does not jump on a subagent body beside a main step`: state file with `flag: { keep: 0 }`, `enterMainStep(1)`, dispatch `subBodyOf([u('p'), sys(), call('t1'), res('t1'), sys(), a('done'), u('next')])`. Assert: the sent event is the given event object (no mark either); the state file still holds the flag; no prune file exists.
  - `a compaction body takes no flag`: the same messages through `bodyOf` with a top-level `fallbacks: []` added to the JSON: the same asserts.
  - `a body with no turn line takes the flag`: the same messages through `plainBodyOf`: the jump runs.
- [ ] **Step 2:** Run `bash tools/test.sh`. Expected: the new tests fail (`bodyKind` is not defined).
- [ ] **Step 3:** Implement `bodyKind`. In `rewrite`: compute the kind and `open`; the flag branch gives the reason `'gate'` when `open` is false (it replaces the present `'main'` reason; `'gate'` logs no event and keeps the flag). The mark condition becomes: `canMark` and (a stored note in the body, or a jump, or a flag with `open`). Add ` gate=<kind>` after `main=` in the `prune fetch` line and in the `prune shape` line. Change `bodyOf` and add the 2 helpers.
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
export type AutoPick = { runs: Span[]; reason: 'idle' | 'turn-end' | 'inside' } | 'turn' | 'few' | 'under' | 'thinking' | 'norun'
export function autoPick(messages: readonly BodyMessage[], turns: readonly Turn[], notes: ReadonlySet<number>, rules: JumpRules, idleGap: boolean): AutoPick
```

Rules of `autoPick` (the caller checks `pruneEnabled` and the gate):

- No turn: `'turn'`. `last` is the newest turn; `finished` is `turns.slice(0, -1).filter(t => t.finished)`; "the tokens" of a set of runs or messages is 1 call of `estimate` over the list of all their messages that are no riders (1 rounding for the whole set, never a sum of rounded parts).
- **The newest turn is fresh** (`isFresh`). Candidates: the runs of `finished` without its newest `keepTurns` turns. No candidate: `'norun'`. J2: `rules.idle && idleGap` and candidates' tokens at or over 1,000 (under that, a note can be larger than what it replaces) give `{ runs: candidates, reason: 'idle' }`. J1: the candidates' tokens at or over `thresholdTokens` give `reason: 'turn-end'`; under it: `'under'`.
- **The newest turn runs** (not fresh). `rules.insideTurn` off, or the last message of the turn that is no rider is not a user tool message: `'turn'`. Fewer than 6 tool messages in the running turn: `'few'` (the rule of `/contextmon prune inside`; so a turn that `keepTurns` kept does not leave at the first tool step of the next turn). The kept part starts as in `jumpRuns`: at the 4th newest tool message of the running turn, 1 earlier when that one is a user message; with a thinking block in the turn it moves back to a tool-call message that starts with thinking, and with none in reach the result is `'thinking'`. S is the tokens of the turn's tool messages from the kept start on. The runs are those of every finished turn plus `runsIn` of the running turn before the kept start; W is their tokens. No run: `'norun'`. W at or over 8 x S and at or over 2,000 gives `reason: 'inside'`; else `'under'`.

- [ ] **Step 1: Write the failing tests** in `jumps.test.ts`. Build bodies with the helpers of `fetchhelp.ts` and tool results of a chosen size; compute the expected tokens with `estimate` itself.
  - `J1 jumps at the threshold and not 1 under`: `thresholdTokens` equal to the candidates' tokens gives `reason: 'turn-end'`; that value plus 1 gives `'under'`.
  - `keepTurns leaves the newest finished turns`: 3 finished turns with 1 run each, a fresh newest turn, threshold 1: `keepTurns` 0 gives 3 runs, 1 gives the 2 oldest, 3 gives `'norun'`.
  - `J2 needs the gap and the setting, and no threshold`: `idleGap` true and `idle` true with a threshold of 500000 gives `reason: 'idle'`; `idle` false gives `'under'`; candidates of 999 tokens with `idleGap` true give `'under'`; `idleGap` true inside a running turn gives no `'idle'`.
  - `J2 comes before J1`: both hold: `'idle'`.
  - `J3 jumps at 8 x S and at 2,000`: a running turn with 6 tool messages whose W equals 8 x S and is over 2,000 gives `reason: 'inside'` and runs that end before the newest 4 tool messages; W 1 token under 8 x S gives `'under'`; W of 1,999 with a tiny S gives `'under'`.
  - `J3 takes the runs of a finished turn that keepTurns kept`.
  - `J3 keeps a thinking start`: a turn with thinking blocks and no tool-call message that starts with thinking before the newest 4: `'thinking'`.
  - `insideTurn off gives 'turn' inside a running turn`.
  - `J3 needs 6 tool messages`: a running turn with 4 tool messages and a kept finished turn whose run is over 8 x S and over 2,000: `'few'`.
- [ ] **Step 2:** Run the tests. Expected: FAIL (`autoPick` is not defined).
- [ ] **Step 3:** Implement `autoPick` by the rules above. Share the kept-start code with `jumpRuns` in 1 local function.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: the automatic pick of a jump (J1, J2, J3)`

### Task 4: The first tool call of a body stays; what a note keeps and says

**Files:**
- Modify: `plugin/hooks/notes.ts` (`planJump`: the heading, `kept`; `shortText`: the cut on code points; `replacementFor`; new `STUB_TEXT`, `SAID_LEAD`, `unwrapNote`)
- Modify: `plugin/hooks/replace.ts` (`replace`)
- Modify: `plugin/hooks/prunestate.ts` (`StoredRun`, `isRun`)
- Test: `plugin/tests/notes.test.ts`, `plugin/tests/replace.test.ts` (new); `plugin/tests/fetchflow.test.ts` and `plugin/tests/fetchflow2.test.ts` (fixtures, see Step 3)

**Live facts:** 9 probe sessions of the kept shape (the measurements file, P3, the series) -> warm in 8 of 9 (read through message 1, wrote 1,779 to 2,196; the 2 slow-start sessions wrote 12,009 and 12,019 after a full read of the first entry); every tool pair of turn 1 removed -> cold in 5 of 5.

**Live facts:** `grep -a 'To tell you how to proceed, the user said:'` on the engine binary 2.1.332 -> the text of a refused tool call with a comment is `The user doesn't want to proceed with this tool use. [...] To tell you how to proceed, the user said:`, a newline, then the comment. Task 9 checks it in a session.

**Interfaces:**
- Produces: `StoredRun` and `RunPlan` gain `kept?: true`. `planJump` sets it on a run when no message before `run.start` in its `messages` has the role `assistant` and `messages[run.start + 1]` is a user message that holds a `tool_result` for every `tool_use` id of `messages[run.start]`. `isRun` accepts a run with or without it. A stored run without it (a state of 0.1.5) keeps the note shape.
- Produces: `export const STUB_TEXT = '[contextmon prune: removed, see the note in the first result of this message]'` and `export function unwrapNote(note: string): string` (the note without the `<system-reminder>` line before it and after it).
- Produces: `replacementFor(messages: readonly BodyMessage[], run: Span, note: string, role: 'user' | 'system', kept: boolean): { note: BodyMessage[]; riders: BodyMessage[] }`.
  - **A person's words** (both shapes): `export const SAID_LEAD = 'To tell you how to proceed, the user said:'`. For each `tool_result` block of the run whose text (text blocks joined by a newline, or the string content) contains `SAID_LEAD`, in order, 1 text block `'[the user said, at a refused tool call] ' + words`, where `words` is the whole text after the first `SAID_LEAD`, trimmed. No other result text stays.
  - **Note shape** (`kept` false): `note` is 1 message of `role` with these blocks: the note, the person's words, `keptBlocks(messages, run)`, the text of the user riders. `riders` is the run's `system` riders.
  - **Kept shape** (`kept` true; when `messages[run.start + 1]` is no user tool message, the note shape applies): `note` is `[messages[run.start], results]`. The first item is the same object. `results` is a copy of `messages[run.start + 1]` whose `tool_result` blocks keep every field but `content`: the first gets `content: unwrapNote(note)`, each other one `content: STUB_TEXT`; its other blocks stay in place; after them come the person's words of the whole run, `keptBlocks(messages, { start: run.start + 2, end: run.end })` and the text of the user riders. `riders` as in the note shape.
- Produces: `replace` passes `run.kept === true`, puts every message of `note` into its `notes` map (value: `run.first`) and pushes `note`, then `riders`.
- The heading of a note becomes: `[contextmon prune: <count> ran here, and the model read the output. The text left the context; read <file> to get it back.]`, with `<count>` as today (`1 tool call`, `N tool calls`).

- [ ] **Step 1: Write the failing tests:**
  - `notes.test.ts`, `the first call of a body stays`: `messages = [u('p'), sys(), tcall('t1'), res('t1'), sys('r1'), call('t2'), res('t2', 'own'), sys('r2'), a('done')]`, run `{ start: 2, end: 8 }`, `kept` true, note `wrapNote('N')`. Assert: `note.length === 2`; `note[0] === messages[2]`; `note[1].content` deep-equals `[{ type: 'tool_result', tool_use_id: 't1', content: 'N' }, { type: 'text', text: 'own' }]`; `riders` is `[messages[4], messages[7]]`.
  - `2 calls in the first message`: an assistant message with thinking, text and the tool calls `t1`, `t2`; a results message with both results and the text block `'mine'`. Assert: `note[0]` is the same object; the results' contents are `'N'` and `STUB_TEXT`; `'mine'` stands 1 time.
  - `kept false takes the note shape`, also for the body of the first test: 1 message of the given role whose first block is the wrapped note.
  - `a refusal comment stays whole`: a run whose second result has the text `'The user doesn\'t want to proceed with this tool use. To tell you how to proceed, the user said:\n' + C` with a comment `C` of 3,000 characters: the note message holds 1 block equal to `'[the user said, at a refused tool call] ' + C`; a result with `is_error: true` and no lead adds no block. The same in the kept shape.
  - `a cut never splits a character`: `shortText` of a `Bash` call whose command is 79 letters and then `'😀'` returns a string with no lone surrogate (it ends with the 79th letter or with the whole `'😀'`).
  - `a first message with 2 calls whose results stand in 2 messages is not kept`: `planJump` leaves `kept` unset.
  - `planJump marks the first run of a body`: 2 runs, the first at the first assistant message: `runs[0].kept === true`, `runs[1].kept` is `undefined`; with a note message of an earlier stored run and no assistant message before the run: `kept` true.
  - `the heading says that the calls ran`: `planJump` of 1 run with 2 calls and the file `F` gives a note whose second line is `[contextmon prune: 2 tool calls ran here, and the model read the output. The text left the context; read F to get it back.]`.
  - `replace.test.ts`, `the kept pair is no waiting run`: replace the run of the first test with `kept: true`; collect the indices of the output messages that are keys of `notes`; assert that they are the 2 kept messages, that `runsIn(out, { start: 0, end: out.length }, indices)` is empty, and that `turnsOf(out, indices).length` equals `turnsOf(messages, new Set()).length`.
  - `replace.test.ts`, `a stored run with no kept flag at the first assistant message takes the note shape`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Update the heading text in the present tests that hold it. The shared fixtures `T1` (`fetchflow.test.ts`) and `SYS` (`fetchflow2.test.ts`) start their first run at the first assistant message, so new jumps there take the kept shape. Each present test keeps its meaning: a test about the note message gets an earlier finished turn `u('p0'), sys(), a('a0')` in front of its body, and its indices move by 3; a test that needs a body of 1 turn keeps its body and asserts the kept shape. No assert about a note is dropped.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: the first tool call of a body stays; a note keeps a refusal comment and says that the calls ran`

### Task 5: Read and rerun, from the body

**Files:**
- Create: `plugin/hooks/reads.ts`
- Modify: `plugin/hooks/events.ts` (`EventName`)
- Modify: `plugin/hooks/prunestate.ts` (`PruneState`, `readState`)
- Test: `plugin/tests/reads.test.ts` (new), `plugin/tests/prunestate.test.ts`

**Interfaces:**
- Produces: `PruneState` gains `calls?: Record<string, number>`: the hash of each removed call and its estimated tokens. `readState` keeps the entries whose value is a whole number and drops the others; a state with no `calls` reads as before.
- Produces:

```ts
/** 8 hex characters of a 32-bit string hash over tool + '\n' + JSON.stringify(input ?? {}). */
export function callHash(tool: string, input: unknown): string
/** The hash and the tokens of every tool_use block inside the runs. Tokens: Math.ceil((JSON.stringify(input ?? {}).length + JSON.stringify(result content ?? '').length) / 2.6). */
export function removedCalls(messages: readonly BodyMessage[], runs: readonly Span[]): Record<string, number>
/** Judges the tool_use blocks of the last assistant message that holds one; each tool_use id is judged once in a process. */
export function checkCalls(messages: readonly BodyMessage[], removed: Readonly<Record<string, number>>): { reads: string[]; reruns: { tool: string; tokens: number }[] }
export function resetReads(): void
```

- A read: `JSON.stringify(input)` contains `/contextmon/prune/`. A rerun: `callHash(name, input)` is a key of `removed`; its tokens are the value.
- `EventName` gains `'prune-read' | 'prune-rerun'`.

- [ ] **Step 1: Write the failing tests:** `reads.test.ts`: a `Read` call whose `file_path` is `/c/contextmon/prune/s1/p1.md` in the last assistant message gives `reads: ['Read']`, and the same body a second time gives 2 empty lists; `removedCalls` of a run that holds `Bash` with `{ command: 'ls' }` and the result `'out t1'` gives 1 entry whose value is the formula's number; with that record, a new id with the same tool and input gives `reruns: [{ tool: 'Bash', tokens: <that number> }]`, and `{ command: 'ls -l' }` gives none; a matching call in an older assistant message is not judged; `resetReads` empties the judged ids. `prunestate.test.ts`: a state file with `calls: { ab12cd34: 7, bad: 'x' }` loads as `calls: { ab12cd34: 7 }`; `saveState` writes `calls`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: read and rerun of removed calls, from the body`

### Task 6: The flow: settings copy, automatic jumps, the mark, the events

**Files:**
- Modify: `plugin/hooks/fetchflow.ts` (`rewrite`, `saveJump`, `resetFetch`; new `requestsSeen`, `dropSettings`)
- Modify: `plugin/tests/fetchhelp.ts` (`bodyOf(messages, mark = MARK)`: the mark object of the body)
- Test: `plugin/tests/autojump.test.ts` (new)

**Interfaces:**
- Consumes: `bodyKind` and `open` (Task 1), `Config` keys (Task 2), `autoPick`, `JumpRules` (Task 3), the `notes` map of `replace` and `kept` (Task 4), `checkCalls`, `removedCalls`, `resetReads`, `PruneState.calls` (Task 5), `readConfig`, `TTL_MS`, `engineMark`.
- Produces: `export function requestsSeen(sessionId: string): { all: number; checked: number; main: number }`: for that session id in this process, the model requests that reached `rewrite`, those whose body was parsed, and those of the kind `'main'`. `rewrite` counts `all` at its start with `await $.session.id()`; a new session id starts the 3 counts at 0; another id than the counted one reads as 3 zeros.
- Produces: `export function dropSettings(): void`: the next `rewrite` reads the settings file again.

Rules:

1. **Settings copy.** The first `rewrite` of a process, and the first after `dropSettings()`, awaits `readConfig($)` and keeps the result with the time of `$.clock.now()`. A later `rewrite` uses the copy; when the copy is older than 30,000 ms it starts `readConfig` again and does not await it (the result replaces the copy).
2. **Qualify.** `rewrite` returns `undefined` when `state.off` is set, or when the state holds no run and no flag and `pruneEnabled` is false.
3. **Pick.** `checkCalls` (rule 7) runs before the pick. With a flag, the flag branch runs as today (reasons `manual` and `inside`). When there is no flag, or `jumpRuns` returned a string for the flag (never after `marks` or a failed save), and `pruneEnabled` and the kind is `'main'` and `main.inFlight > 0` and `state.stopped === undefined`: `autoPick(messages, turns, notes, rules, idleGap)` with the rules from the copy. `idleGap` is true when an earlier body of the kind `'main'` with a main step in flight was seen in this process and `now` minus its time is over the cache lifetime plus 60,000 ms; the lifetime is `TTL_MS['1h']` when `engineMark(body)` holds `ttl: '1h'`, else `TTL_MS['5m']`. Every such body sets that time, after the pick. A string result of `autoPick` becomes `why` and logs no event.
4. **Jump.** An automatic pick with runs first awaits `readConfig($)` once more, and the result replaces the copy: `pruneEnabled` false there means no jump (`why` `'off'`); a changed prune key means 1 new `autoPick` with the new rules, whose result counts. When this request cleared the flag (`nothing`), the automatic save uses the state without the flag. Runs from either pick then go the present way: no jump and `prune-skip` `marks` without `canMark`; `saveJump`; `replace`; `logEvent($, 'prune', plan.tokens, reason)` with the pick's reason. `saveJump` stores `calls` as the present record merged with `removedCalls(messages, runs)` (the messages as they stood before the replacement); after an automatic jump it keeps `state.flag`, after a flag jump it drops the flag as today.
5. **Mark.** The mark is set when `canMark` and one of: a stored note in the body, a jump, `open` with a flag, or the kind `'main'` with a main step in flight and `pruneEnabled`.
6. **A kept first call.** `unacknowledgedAt` takes the lowest index of a note message of the unsent jump (`Math.min`), so the mark stands before the kept call.
7. **Read and rerun.** For a body of the kind `'main'` with a main step in flight: `checkCalls(body.messages, state.calls ?? {})`; each read logs `prune-read` with 0 tokens and the tool name as the reason; each rerun logs `prune-rerun` with its tokens and the tool name. These calls never change the body.
8. The `prune fetch` line gains ` rule=<reason or ->`. `resetFetch` clears the copy, the time and the counts, and calls `resetReads()`.

- [ ] **Step 1: Write the failing tests** in `autojump.test.ts` (the fake engine; the settings file of the fake holds `pruneEnabled: true` unless a test says otherwise; `enterMainStep` before each dispatch):
  - `pruneEnabled off, no run, no flag: the event goes on unchanged`: the sent event is the given object; no file is written.
  - `a missing settings file means off`: the same asserts.
  - `J1 jumps at a turn end`: threshold 1000, `pruneKeepTurns` 0, 1 finished turn with a run over 1000 tokens that follows an assistant message, a fresh turn. Assert: the prune file and the state file exist before `next` runs; the state holds `calls` with 1 entry for each removed call; the sent body holds the note; the event `prune` has the reason `turn-end`.
  - `under the threshold nothing changes but the mark`: threshold 500000: no prune file; the sent body differs from the given one only by 1 `cache_control` on the message before the first waiting run.
  - `a subagent body and a body with no turn line never jump by themselves`: `subBodyOf` and `plainBodyOf` of the J1 body: the sent event is the given object.
  - `J2 jumps after the gap`: threshold 500000; dispatch 1 fresh body; move the fake clock by 3,660,001 ms; dispatch the next fresh body: reason `idle`. With 3,659,000 ms: no jump. With `bodyOf(messages, { type: 'ephemeral' })`: a jump after 360,001 ms.
  - `J3 jumps inside a turn`: a running turn with 8 tool messages where W is over 8 x S and over 2,000: reason `inside`; the newest 4 tool messages stand in the sent body.
  - `the first run keeps its call and the mark stands before it`: a jump whose run starts at the first assistant message: the stored run holds `kept: true`; the sent body holds that assistant message, a results message whose first `tool_result` content is the unwrapped note, and the `cache_control` on the message before the assistant message. The next dispatch of the same full body with 1 more turn makes no second jump for that run.
  - `an automatic jump keeps a waiting flag`: a flag `{ inside: true }` and a fresh body where J1 jumps: the state after the jump still holds the flag.
  - `a new threshold in the file counts at once`: dispatch 1 body under the threshold 500000 (the copy is read); write the threshold 1000 with `pruneKeepTurns` 3 to the settings file; dispatch a J1 body with 1 finished turn within 1 s: no jump (the new rules keep that turn).
  - `off in the file stops the next jump at once`: dispatch 1 body under the threshold (the copy is read); write `pruneEnabled: false` to the settings file; dispatch the J1 body within 1 s: no jump, no prune file.
  - `dropSettings reads the file again`: 2 dispatches in 1 s read the settings file 1 time (the test wraps `f.$.fs.read` and counts the reads of the settings path); after `dropSettings()` the next dispatch reads it again; after 30,001 ms the next dispatch starts 1 more read.
  - `a read and a rerun log 1 event each`: a main body whose last assistant message calls `Read` on a path under `/contextmon/prune/`: 1 `prune-read` event, and none at the second dispatch of that body; after a jump, a new call with the tool and input of a removed call: 1 `prune-rerun` whose tokens are the stored number.
  - `requestsSeen counts the session's requests`: 3 zeros after `resetFetch`; with `pruneEnabled` on, after 1 main body and 1 `subBodyOf` body: `{ all: 2, checked: 2, main: 1 }`; with `pruneEnabled` off and an empty state, after 2 bodies: `{ all: 2, checked: 0, main: 0 }`; a request of another origin does not count; another session id reads 3 zeros.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement the 8 rules.
- [ ] **Step 4:** Run both checks. Expected: all pass; `fetchflow.ts` is under 400 lines.
- [ ] **Step 5: Commit** `feat: the prune jumps by itself (pruneEnabled)`

### Task 7: The command says what the hook saw

**Files:**
- Modify: `plugin/hooks/command.ts` (the `command.run` hook: the prune answer, a `dropSettings()` after each `writeKey`; `configure`: the same; `status`)
- Test: `plugin/tests/command.test.ts`

**Interfaces:**
- Consumes: `requestsSeen`, `dropSettings` (Task 6), `loadState`, `PruneState`.
- Produces: `export const NO_REQUEST_TEXT = ' The hook saw no model request in this session yet: if the next prompt changes nothing, contextmon has no seat (README, "Seat").'`
- Produces: `export function sessionText(seen: { all: number; checked: number; main: number }, state: PruneState): string`: `' This session: <runs> runs replaced; <all> model requests seen; <main> main-loop bodies of <checked> checked.'`, and before the final period `'; prune off: <why>'` when `state.off ?? state.stopped` is set (a state file that could not be read shows as `prune off: state`).
- Produces: `export function pruneAnswer(text: string, seen: { all: number }): string`: `text`, plus `NO_REQUEST_TEXT` when `seen.all` is 0.

- [ ] **Step 1: Write the failing tests:** `sessionText({ all: 0, checked: 0, main: 0 }, { runs: [], fails: 0 })` is `' This session: 0 runs replaced; 0 model requests seen; 0 main-loop bodies of 0 checked.'`; with 2 runs, `off: 'status 400'` and `{ all: 3, checked: 3, main: 2 }` it is `' This session: 2 runs replaced; 3 model requests seen; 2 main-loop bodies of 3 checked; prune off: status 400.'`; `stopped: 'write'` shows as `prune off: write`. `pruneAnswer('x.', { all: 0 })` is `'x.' + NO_REQUEST_TEXT`; with `all: 1` it is `'x.'`. With the test engine, after `resetFetch()`: `/contextmon prune` answers the flagged text plus `NO_REQUEST_TEXT`, and the flag is stored; `/contextmon` answers `statusText(...)` plus `sessionText(...)` of the fresh session (the present test `status_reads_live_context_config_and_cache` follows); `/contextmon off` and an answer in the config dialog call `dropSettings` (the next `rewrite` reads the settings file again).
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement: the `command.run` hook reads `requestsSeen(await $.session.id())` and `loadState($)` for both answers.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: the command shows the session's prune state`

### Task 8: README and version

**Files:**
- Modify: `README.md` (sections Commands, Settings, Prune, Files, Stable interface)
- Modify: `plugin/.claude-plugin/plugin.json` (`version` `0.2.0`)

- [ ] **Step 1:** README. The Commands section says 12 settings questions, and that `/contextmon` also shows the prune settings and the session's prune state. The Files section stays as it is. The Settings table gains the 5 rows with the type, default and range text of the design's "Settings" table. The section "Prune (experimental)" becomes "Prune" and says, in this order: what a prune removes and keeps, and where the removed text is; the 3 jumps in 1 sentence each (turn end at the threshold, idle past the cache lifetime, inside a long turn with the newest 4 tool messages kept); that "kept whole" binds the turn-end and the idle jump while the inside-turn jump can pass the kept turns, and that with the inside-turn jump off each turn-end jump writes the kept turn again; that the first tool call of a session stays with its input; that `/contextmon prune [n]` and `/contextmon prune inside` work with `pruneEnabled` off; a subsection with the heading `Seat` that holds the seat sentence of the design's "Seat" section, and that the automatic jumps need the engine's own request line (its first-party route, no other base URL, no attribution opt-out) while `/contextmon prune` works on every route; the limits of the design's "Known limits" as a list. The Stable interface section names the 5 keys and the events `prune`, `prune-skip`, `prune-off`, `prune-read`, `prune-rerun` with their reasons.
- [ ] **Step 2:** Set the version. Run both checks and `claude plugin validate plugin`. Expected: all pass.
- [ ] **Step 3: Commit** `docs: the prune in the README; 0.2.0`

### Task 9: The guard

Design: "Guard", F1, F2, F4, R4, R11, R12. The tests run in the session `ca-1` of `fetchhelp.ts` (`STATE`, `DIR`); TAGS is `/h/.claude/contextmon/tags`.

**Files:**
- Create: `plugin/hooks/guard.ts`, `plugin/hooks/switches.ts`
- Modify: `plugin/hooks/fetchflow.ts`, `plugin/hooks/replace.ts`, `plugin/hooks/body.ts`, `plugin/hooks/prunestate.ts`, `plugin/hooks/command.ts`, `plugin/hooks/events.ts`, `README.md`, `plugin/tests/fake.ts` (what the tests below need: `$.fs.exists` and `$.fs.list` that answer for a directory from `f.files`, an `rm` with several paths, a failure for 1 path)
- Test: `plugin/tests/guard.test.ts` (new: the pure functions and the refusals), `plugin/tests/release.test.ts` (new: the tag, F2, the release, the registration), `plugin/tests/replace.test.ts`, `plugin/tests/command.test.ts`; `plugin/tests/fetchflow.test.ts`: lines 243, 292, 303 narrow the result before they read `.value`, and each present test that expects a resend after a refused change request (near lines 288 to 304) follows the new F2: no resend, no `off`.

**Interfaces:**
- `switches.ts` (moved, no change of behaviour): `export function readSwitches($): Promise<(string | undefined)[]>` (the cached read of the 3 test switches, as `handleFetch` does it now), `export function fault(text, original): string`, `export function resetSwitches(): void`; `resetFetch` calls `resetSwitches`.
- `body.ts`: `export function toolIds(messages: BodyMessage[]): string[]`: for each message with an array content, in order, the `id` of each block with `type === 'tool_use'` and a string `id`.
- `replace.ts`: `replaceStored` returns `{ messages, notes, missed: number }`. `missed` counts each stored run that got no replacement (no span from `findRun`, or left out for an overlap) while its `first` and its `last` are both in `toolIds(messages)`. `toolIds` runs only when a run got no replacement.
- `prunestate.ts`: `sessionId` becomes an export; `export async function tagsDir($): Promise<string>`: `<claude dir>/contextmon/tags`.
- `guard.ts`:
  - `export type Cause = 'state lost' | 'state unreadable' | 'tags unreadable' | 'shape' | 'error'`
  - `export const DENY = (cause: Cause): string`: `'contextmon: this session was pruned, and the prune could not be applied (<cause>). The request was not sent. Type /contextmon prune release to send the full conversation from now on.'`
  - `export function tagName(sessionId: string, toolId: string): string`: `'<sessionId>.<toolId>'`; a `toolId` that does not match `/^[A-Za-z0-9_-]{20,128}$/` is written as `-`.
  - `export async function tagsOf($): Promise<string[] | undefined>`: the entry names of `$.fs.list(tagsDir)` (read as `nextFile` reads them). `$.fs.exists(tagsDir)` false, or a rejection of `exists`: `[]`. A rejection of `list`: `undefined`, nothing kept. The list is kept in memory for the session id after a listing that worked.
  - `export function tagged(names: readonly string[] | undefined, sessionId: string): boolean | undefined`: `undefined` for `undefined`; else: a name starts with `'<sessionId>.'`.
  - `export async function writeTag($, toolId: string): Promise<void>`: `mkdir -p -m 700` of `tagsDir` with the `exitCode` check of `ensureSessionDir`, `$.fs.write` of the tag with the ISO time as content, the name added to the kept list when there is one. It rejects when a step fails.
  - `export async function dropTags($): Promise<void>`: `tagsOf`; `undefined` rejects; no tag of this session resolves; else 1 `$.process.run(['rm', '-f', '--', ...paths], RUN)`, a non-zero `exitCode` rejects; then the names leave the kept list.
  - `export function engineBody(state: PruneState, isTagged: boolean | undefined, text: string | undefined, cause: 'shape' | 'error'): 'pass' | Cause`, in this order: `state.off` set and not `'state'`: `'pass'`. `isTagged === undefined` and (`state.off === 'state'` or no stored run): `'tags unreadable'`. `state.off === 'state'`: `'state unreadable'` when tagged, else `'pass'`. No stored run: `'state lost'` when tagged, else `'pass'`. `text === undefined`: `cause`. A stored run whose `JSON.stringify(first)` or `JSON.stringify(last)` is in `text`: `cause`. Else `'pass'`.
  - `export async function mayPass($, text: string | undefined, cause: 'shape' | 'error'): Promise<'pass' | Cause>`: first the tag part, `tagged(await tagsOf($), await sessionId($))`, which counts as `false` when it rejects; then `engineBody(await loadState($), <the tag part>, text, cause)`, so the state is read last and is the newest one. It never rejects.
  - `export function resetGuard(): void` (the kept list); `resetFetch` calls it.
- `fetchflow.ts`:
  - `export function isEngineMessages(origin, e): boolean`: the engine, `POST`, the path ends in `/v1/messages`. `isModelRequest` is that and a string body.
  - `rewrite` returns `{ body: string; first?: string; pruned: boolean } | { deny: Cause } | undefined`. `pruned`: the state holds a stored run when the body leaves (a run of before, or the jump of this request).
  - `handleFetch` returns `Promise<R | { deny: string; value?: undefined }>`.
  - `export async function catchFetch<E extends { url: string; init?: Record<string, unknown> }, R>($: EngineInterface, e: E, next: ((e: E) => Promise<R>) & { called: boolean; origin: { plugin: string } }): Promise<R | { deny: string } | undefined>`
  - `export async function requestRelease($: EngineInterface): Promise<string>`
  - `function refuse($, cause: Cause): { deny: string }`: `void logEvent($, 'prune-block', 0, cause)`, then `{ deny: DENY(cause) }`. It is the 1 place that logs a refusal.
  - `FETCH_TEXT` gains `released: 'released: from the next request on, this session sends the full conversation (1 cold request). The prune stays off for this session.'`, `partly: ' The state file or a tag could not be written: a new process of this session can be pruned again.'`, `nothing: 'nothing to release: this session holds no stored run.'`
  - `let told: string | undefined`: the session id that got the toast of F2; `resetFetch` clears it.
- `events.ts`: `EventName` gains `'prune-block' | 'prune-release' | 'prune-adopt'`. Each is logged with `tokens` 0.
- `command.ts`: `parseArgs('prune release')` returns `'release'`. `HELP_TEXT` ends in `/contextmon prune [turns to keep], /contextmon prune inside or /contextmon prune release.` The hint is `[on|off|config|prune [n|inside|release]]`. In the `command.run` hook the `'release'` branch returns `{ text: await requestRelease($) }` before the on and off branch.

**The flow, fixed:**
1. `handleFetch`: a request with `isEngineMessages` and a body that is no string: `await queue(() => mayPass($, undefined, 'shape'))` (in the queue, so no jump crosses the decision); a cause returns `refuse($, cause)`, `'pass'` returns `next(e)`. Every other request that is no model request returns `next(e)` as today.
2. `rewrite`, after `loadState`: `names = await tagsOf($)`, `isTagged = tagged(names, id)`. A state with a stored run, no `off` and `isTagged === false`: `await writeTag($, state.runs[0]!.first).catch(() => undefined)` (awaited in the queue, so a release never crosses it).
3. Then, only when `state.off !== undefined || !state.runs.length`: `engineBody(state, isTagged, text, 'error')`; a cause is refused. (This gives `state lost`, `state unreadable` and `tags unreadable`.) The slot of Task 10 follows; then the present early return.
4. A body that does not parse: `fail(..., 'shape')` as today, then `engineBody(state, isTagged, text, 'shape')`: a cause is refused, `'pass'` returns `undefined`.
5. After `replaceStored`: `stored.missed > 0` is refused with `shape`. No `fail` count: it stops no jump of a later body.
6. "Nothing rewritten" stays `undefined`. The inner catch (the one that sets `messages = stored.messages`): when this request already saved a jump (`newFirst` was set before the throw), the request is refused with `error`; else as today.
7. The queue's catch: `mayPass($, text, 'error')`: a cause is refused, `'pass'` gives `undefined`.
8. Refused in `rewrite`: it returns `{ deny: cause }` and logs nothing. `handleFetch` answers `refuse($, cause)` and does not call `next`.
9. `saveJump` gets `epoch: boolean` (`stored.notes.size === 0` and no stored run was found in this body). After `saveState` resolved, with `epoch`: `await writeTag($, plan.runs[0]!.first).catch(() => undefined)`. A state write that fails takes the present catch, and no tag is written.
10. F2 in `handleFetch`, after a status 400, 413 or 422: with `pruned`, no resend: when `told` is not this session id, 1 toast `contextmon: the API answered status <n> to a pruned request. If each request fails, /contextmon prune release sends the full conversation.` and `told` is set; the response returns. Without `pruned`: first, in the queue, `(await loadState($)).runs.length > 0` (another request stored a run in between) returns the response with no resend; else F2 as today, and where it writes `off` in the queue it leaves the state alone when that state holds a stored run.
11. `catchFetch`: `next.called`: `return next(e)`. Not `isEngineMessages(next.origin, e)`: `return undefined`. Else `mayPass($, <the body when it is a string, else undefined>, 'error')`: `'pass'` returns `undefined`; a cause returns `refuse($, cause)`. `registerFetch` becomes `on('http.fetch', ...).catch(catchFetch)` (a cast to the kit's handler type where tsc asks for it).
12. `requestRelease`, in the queue: `state = await loadState($)`, `names = await tagsOf($)`. No tag of this session (a list that is `undefined` counts as a tag) and no stored run: `FETCH_TEXT.nothing`. Else `next = { ...state, off: 'released', flag: undefined }` and `await setMemory($, next)`. Then, with `ok = state.off !== 'state'`: when `state.off !== 'state'`, `await saveState($, next)`, a rejection sets `ok = false`; then `await dropTags($)`, a rejection sets `ok = false`. 1 `prune-release` event. The answer is `FETCH_TEXT.released`, plus `FETCH_TEXT.partly` when `ok` is false.

- [ ] **Step 1:** Move `fault` and the read of the test switches to `switches.ts`. Run both checks. Expected: all pass. **Commit** `refactor: the test switches leave fetchflow.ts`
- [ ] **Step 2: Write the failing tests.**
  - `replace.test.ts`: `a_stored_run_that_forms_no_run_counts_as_missed` (both ids in the body, the messages between them hold an unknown block type: `missed` is 1, the messages are unchanged); a run with 1 id in the body: `missed` is 0.
  - `guard.test.ts`: `engineBody_rules` (1 assertion for each rule, in its order); `tagName_writes_an_unfit_id_as_a_dash`; `a_lost_state_blocks` (the tag `TAGS/ca-1.-`, no state file: a model request answers `{ deny: DENY('state lost') }`, `sent` is empty, the events hold `prune-block` with `state lost`); `a_tags_directory_that_cannot_be_listed_blocks_a_session_with_no_run` (the directory exists, `list` rejects for it: `DENY('tags unreadable')` with no state file; with a stored run in the state the body leaves with the run replaced; with no tags directory the event object passes); `a_failure_after_a_saved_jump_blocks` (a call after `saveState` in the jump's request rejects: `DENY('error')`, `sent` gains nothing); `an_unreadable_state_blocks_with_a_tag_only` (`STATE` is `{`: with the tag `DENY('state unreadable')`, without it `sent.at(-1)` is the event object); `a_body_that_does_not_parse_blocks_when_it_holds_a_stored_id` (a state with 1 run `t1` to `t2`; a text that is no JSON and holds `"t2"` answers `DENY('shape')`; one without both ids passes as the same object); `a_body_that_is_no_text_blocks_in_a_pruned_session` (`eventOf({ base64: 'eA==' })` with a stored run: `DENY('shape')`; with no stored run and no tag the present test `other_requests_pass_as_the_same_object` holds); `a_stored_run_that_is_not_replaced_blocks` (`DENY('shape')`, no `prune-skip` event); `a_free_body_passes_as_the_same_object` (a state with a run whose ids the body does not hold); `a_throw_in_a_pruned_session_blocks` (request 1 replaces a stored run; then `f.$.clock.now` is set to reject, as `fetchflow.test.ts` lines 325 to 330 set a call; request 2 answers `DENY('error')` and `sent` gains nothing; the same with no stored run and no tag: the event object goes to `next`); `the_catch_handler` (`next.called`: the result of `next`; a state with a stored run whose id the body holds: `{ deny: DENY('error') }` and 1 event; a body with no stored id, a session with no stored run, a request of another origin: `undefined`).
  - `release.test.ts`: `a_jump_writes_the_state_and_the_tag` (after a first jump `STATE` holds the run and `TAGS/ca-1.-` exists); `a_failed_state_write_leaves_no_tag` (`fetchTest(..., { fails: ['mv'] })`: no tag, and the next request is not refused); `a_second_jump_writes_no_tag`; `a_jump_after_a_compaction_writes_a_tag` (ids that fit: the second tag carries the id); `a_tag_that_cannot_be_written_does_not_stop_the_jump`; `a_state_without_a_tag_gets_one`; `no_resend_in_a_pruned_session` (a stored run, the API answers 400: `next` ran 1 time, 1 toast, no `off`; a second 400 gives no second toast; the first jump's own change request with a 400: the same); `a_body_with_the_mark_alone_keeps_F2` (`pruneEnabled` on, no run, the answers 400 then 200: 2 sends, `off` is `status 400`); `a_jump_between_the_send_and_a_400_stops_the_resend` (request A leaves with the mark alone and its `next` waits; request B jumps; A gets 400: `next` ran 1 time for A, the state holds the run and no `off`); `release_opens_a_blocked_session` (the tag, no state file: after the command the request passes as the same object, the tag is gone, 1 `prune-release` event, `STATE` holds `off: 'released'`); `release_with_stored_runs` (the next body leaves unchanged); `release_keeps_an_unreadable_state_file` (its bytes stay, the tag is gone, the answer ends in `FETCH_TEXT.partly`); `a_release_that_cannot_save_holds_in_memory` (the answer ends in `FETCH_TEXT.partly`, the next request passes); `nothing_to_release`; `the_registration_carries_the_catch_handler` (`registerFetch` with an `on` that returns `{ catch }`: `catch` got `catchFetch`).
  - `command.test.ts`: `parseArgs('prune release')` is `'release'`; `/contextmon prune release` answers the text of `requestRelease` and writes no settings key.
- [ ] **Step 3:** Run the tests. Expected: FAIL.
- [ ] **Step 4:** Implement the flow above.
- [ ] **Step 5:** README: the Commands section gains `/contextmon prune release`; the section Prune gains a part "Guard" (the rule, the answer line, the 4 causes, the way out, what the guard does not hold, and that a person who deletes a prune directory deletes `tags/<session id>.*` with it); "Known limits" follows the design's list; the Files section names the tags directory; the Stable interface names `prune-block`, `prune-release`, `prune-adopt`, the `off` value `released` and the tag file name.
- [ ] **Step 6:** Run both checks and `claude plugin validate plugin`. Expected: all pass, and the validate output lists the `http.fetch` hook with its `.catch`.
- [ ] **Step 7: Commit** `feat: a pruned session never sends its full body (the guard, prune release)`

### Task 10: A session takes the stored runs of another session

Design: "Forks". Session ids in the tests: `ca-1` (own), `ca-0` (the other); tool call ids of 20 characters or more.

**Files:**
- Modify: `plugin/hooks/guard.ts`, `plugin/hooks/prunestate.ts`, `plugin/hooks/fetchflow.ts` (1 call in `rewrite`), `README.md` (the fork lines of "Known limits")
- Test: `plugin/tests/forks.test.ts` (new)

**Interfaces:**
- `prunestate.ts`: `export async function stateOf($: EngineInterface, sessionId: string): Promise<PruneState | undefined>`: the state file of another session, from disk, never from memory; `undefined` when the id does not fit, the file does not exist, or it cannot be read or parsed.
- `guard.ts`:
  - `export function relatives(names: readonly string[], ids: ReadonlySet<string>, sessionId: string): string[]`: a name is `<session>.<toolId>`, cut at its first `.`; the result holds each other session whose `toolId` is not `-` and is in `ids`, 1 time, sorted.
  - `export function adoptable(states: readonly PruneState[], messages: BodyMessage[]): StoredRun[]`: states with `off` set give nothing. A stored run counts when `findRun(messages, run.first, run.last)` gives a span and a message with the role `assistant` stands after that span. The same `first` counts 1 time (the earlier state wins). The result is sorted by the start of the span, and a run whose span shares a message with the run taken before it is left out (2 spans that only touch do not overlap).
  - `export async function adopt($, text: string, names: readonly string[], id: string): Promise<PruneState | 'failed' | undefined>`, with `let checked: string | undefined` in the module (`resetGuard` clears it):
    1. `checked === id`: `undefined`.
    2. No name of another session in `names`: `checked = id`, `undefined`.
    3. `body = parseBody(text)`. No body, `bodyKind(body) === 'other'`, or no id in `toolIds(body.messages)`: `undefined` (the check stays open).
    4. `found = relatives(names, new Set(ids), id)`. None: `checked = id`, `undefined`.
    5. `states`: `stateOf` of each found session, the `undefined` ones left out. `runs = adoptable(states, body.messages)`. None: `checked = id`, `undefined`.
    6. `state = { runs, fails: 0 }`. `await saveState($, state)`; a rejection returns `'failed'` (the check stays open). `await writeTag($, runs[0]!.first).catch(() => undefined)`. `checked = id`. `void logEvent($, 'prune-adopt', 0, String(runs.length))`. Return `state`.
- `rewrite`, in the slot of Task 9 step 3: when `!state.runs.length && state.off === undefined && isTagged === false`: `const taken = await adopt($, text, names, id)`; `'failed'` returns `undefined` from `rewrite` (the engine's body leaves unchanged, no mark, no jump); a state replaces `state`. The rest of `rewrite` runs with that state, so this request leaves with the runs replaced. `counts.checked` does not count the parse of `adopt`.

- [ ] **Step 1: Write the failing tests** (`forks.test.ts`): `adoptable_takes_whole_runs_once_in_body_order` (2 states with the same run; 1 run with its `last` absent; 2 runs that overlap; 1 run with no assistant message after it; a state with `off`: the result holds the shared run 1 time and the first of the 2 that overlap); `relatives_skips_the_own_session`; `a_fork_takes_the_runs` (the state file of `ca-0` with 2 runs, the tag `TAGS/ca-0.<id of run 1>`, a body that holds both runs and an answer after them: the sent body holds the 2 notes, `STATE` holds the 2 runs, `TAGS/ca-1.<id of run 1>` exists, 1 `prune-adopt` event with `2`; with `pruneEnabled` off); `a_body_that_lacks_the_last_id_takes_nothing` (the event object passes, and the next request reads no state file of `ca-0`); `a_lost_state_of_the_other_session_takes_nothing` (the tag of `ca-0`, no state file: the event object passes, no refusal); `a_state_write_that_fails_takes_nothing_and_checks_again` (with `pruneEnabled` on: the event object passes unchanged, and the next request takes the runs); `a_subagent_body_leaves_the_check_open`; `no_tag_of_another_session_no_check` (no state file of another session is read); `a_session_with_a_stored_run_never_takes`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. README: the fork lines of "Known limits" follow the design.
- [ ] **Step 4:** Run both checks. Expected: all pass.
- [ ] **Step 5: Commit** `feat: a fork takes the stored runs of its parent`

### Task 11: Measure and release (the main session, no coder)

- [ ] **Step 1:** With the build of this branch in the measuring harness, 5 sessions: a first jump (`/contextmon prune 0` after a first turn with tool calls). Pass: in 4 of 5 or more, the change request reads through message 1 and writes under 5,000 tokens (a slow-start session: a full read of the first entry), and the 2 requests after it are warm. Fewer: return to the owner before the release.
- [ ] **Step 2:** `pruneEnabled` on, threshold 1000: a turn-end jump by itself (event reason `turn-end`); a jump inside a long turn (`inside`); 1 session with a gap past the cache lifetime (`idle`). Each: the cache numbers of the change request and of the next request.
- [ ] **Step 3:** A background subagent beside a main step with `pruneEnabled` on: its requests show `gate=other` and leave unchanged; the main loop's show `gate=main`.
- [ ] **Step 4:** 1 interactive session: its main-loop requests show `gate=main`, also after a compaction and after a resume. List every request that is no main-loop turn with its kind. A subagent or a compaction with `gate=main`: return to the owner before the release. A fork with `gate=main` is accepted (Task 1).
- [ ] **Step 5:** In that interactive session: refuse 1 tool call with a comment. Record the text of its `tool_result`. After a prune of that run the whole comment must stand in the sent body. When it does not: return to the owner before the release.
- [ ] **Step 6:** P8 again for the 2 prune arms (the note text and the first replacement changed): 20 runs for each arm and kind. Rule: a prune arm more than 10 points under the no-prune arm of the first measurement: return to the owner.
- [ ] **Step 7:** The guard, in the harness: (a) a pruned session whose state file is deleted: the answer line names `state lost`, a test hook behind contextmon sees no request, and after `/contextmon prune release` the next prompt gets an answer (its cache numbers); (b) a state file with broken JSON: `state unreadable`; (c) a fork of a pruned session: its first request shows `stored=` over 0 and reads the cache; (d) in a blocked session, a subagent's request and a compaction: what the engine shows; (e) in the interactive session: the screen text of 1 refusal. A full body that leaves in (a), (b) or (c): return to the owner before the release.
- [ ] **Step 8:** Write the results into the measurements file. Open the PR, run both checks, merge, tag `v0.2.0`.
- [ ] **Step 9:** Return to the owner: the install and the public copy.

## Not in this plan

- Riders that leave with their run (the repeated reminder of P13): after 0.2.0 ran in real sessions and the events show its share.
- The full text for a compaction summary (P5): the design accepts the pruned view.
- A session whose full conversation is over the window when the person releases it: not measured; the design lists it as a known limit.
- A way back to the prune for a released session, and a command that removes old tags.
- A guard on a token count request, and on a stored run that the body holds only in part.
- A teammate loop, a body over the window: not measured, no rule changes.
- The retention of prune files and state files: as in 0.1.5.
- A second judging of the newest tool call after a reload (1 more `prune-read` or `prune-rerun` event).
