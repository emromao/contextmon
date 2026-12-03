# Context prune on the request route: measurements

Measured on 2026-11-29, Claude Code 2.1.332, builds 0.1.4 and 0.1.5. The design is
`2026-11-29-context-prune-request-route-design.md`; this file answers its
"Measure first" table (P1 to P16).

## Method

- The build ran where it has a seat: a private mount namespace with a variant of
  the managed settings that seats the checkout. No installed plugin and no
  settings file of the machine changed.
- Each case is a headless session (`claude -p`, stream-json input, 1 prompt or
  command for each input line). A case that needs 2 or more requests of 1 process
  ran as 1 process; `--resume` only for the resume cases.
- Numbers come from the debug lines `contextmon: prune fetch:` and
  `contextmon: prune shape:` (`CONTEXTMON_PRUNE_SHAPE=1`) and from the
  transcript's `message.usage`. "read" and "write" are cache read and cache
  write tokens of 1 request.
- Unless a row says otherwise: model Opus 5.5, 1-hour cache, other plugins
  loaded, small test files (a tool result of about 250 tokens).
- A test session starts at about 52,600 tokens: system prompt and tools 21,273,
  the first user message about 10,800, message 1 (a `system` role message)
  about 20,500.
- Shapes of the body were tried by hand with a probe hook before the build
  changed (P1). The probe changed 1 request and recorded the status.

## Results

### P1: does the API accept a pruned body?

Build 0.1.4: no. Every jump got HTTP 400 (9 of 9 sessions):
`messages.1: role 'system' must precede an 'assistant' message or end the array`.
The engine sends 1 `system` role message (string content) before each assistant
step. The note was a `user` message and stood after such a `system` message.
The hook sent the engine's body again (status 200) and turned the prune off.

Shapes tried by hand, each in 1 live request:

| Shape (after the `system` message before the run) | Status |
| --- | --- |
| `user` note (0.1.4) | 400 |
| `user` note moved before that `system` message, 4 `system` messages in a row after it | 200 |
| the same, the `system` messages joined into 1 | 200 |
| 1 `system` message that holds the old text, the note and the riders as blocks | 200 |
| a `system` note of its own, the riders after it (finished turn and inside a turn) | 200 |

Build 0.1.5 takes the last shape: the note is a `system` message when the message
before it in the sent body is one, else a `user` message.

With 0.1.5:

- Finished turn (`/contextmon prune 0`): accepted in every run (more than 20
  sessions, no `prune status:` line).
- Inside a running turn with thinking on (`/contextmon prune inside`, 10 tool
  steps): accepted. 4 of the 5 responses before the jump and 7 of the 8 after it
  hold a thinking block. The `why=` values before the jump: `turn`, `few`,
  `few`, `norun`, then `jump=2`.
- Rule outcome: the second shape of the rule ("the note as a text block of the
  message before it") was not needed as written; a `system` note of its own is
  the smaller change and keeps 1 note in 1 message. The design is amended.

### P2: which signal tells a main-loop request from another one?

| Request | `main=` | `step=` | model | tools | `system` blocks | other |
| --- | --- | --- | --- | --- | --- | --- |
| main loop | 1 | set | the session's | 16 | 4 | |
| foreground subagent | 0 | - | the subagent's | 9 or 11 | 3 | |
| background subagent, beside a main step | 1 or 0 | the main step's | the subagent's | 9 | 3 | |
| compaction | 0 | - | the session's | 16 | 4 | a top-level `fallbacks` key |

- `step=` (the `messageCount` of `turn.step`) is not the count of body messages
  (42 against 2, 74 against 17, 49 against 6 after a compaction). The count
  check of the plan's Step 2a has no base and was not built.
- `main=1` alone does not tell a main-loop body from the body of a subagent that
  runs beside a main step.
- Body fields: `metadata.user_id` holds the same keys for every kind.
  `diagnostics.previous_message_id` chains the responses of 1 loop (`null` on
  the first request of each loop). No field names the loop.
- The strongest signals found: the count of `system` blocks together with the
  count of tools (they differ between the main loop and a subagent in every
  session seen), and the tool ids of `tool.call` events with no `agentId`.
  A fork was not measured (a headless session cannot make one).
- Rule outcome: the gate stays as built; the gate on a body signal is the first
  task of the second part. Every jump case below ran in a session with no
  subagent beside the flagged request.
- Follow-up (2026-11-29): the keys of the engine's request line in 2,263 logged
  requests, headless and interactive. `cc_turn_origin=` stands on every
  main-loop turn request (2,187 headless, 24 interactive, 2 started by a task
  notification) and on no other one. `cc_turn_index=` is missing on 9
  interactive main-loop requests after a compaction that a hook answered.
  `cc_is_subagent` stands on the 32 subagent requests. 18 requests carry
  neither (compactions and side requests). The engine's code writes the turn
  keys on its first-party route only, and `cc_is_subagent` on every route.

### P3: cache numbers of a change request and of the 2 requests after it

"before" is the request before the jump.

| Case | before (read / write) | change request | +1 | +2 |
| --- | --- | --- | --- | --- |
| first jump, run 1 | 55,719 / 208 | 32,042 / 23,619 | 55,623 / 91 | 55,676 / 91 |
| first jump, run 2 | 55,719 / 178 | 32,042 / 23,586 | 55,590 / 91 | 55,643 / 91 |
| first jump, run 3 | 55,719 / 237 | 32,042 / 23,628 | 55,632 / 91 | 55,685 / 91 |
| later jump, run 1 | 56,775 / 293 | 55,907 / 1,050 | 56,919 / 91 | 56,972 / 91 |
| later jump, run 2 | 56,742 / 293 | 55,874 / 1,018 | 56,854 / 91 | 56,907 / 91 |
| later jump, run 3 | 56,775 / 293 | 55,916 / 1,058 | 56,936 / 91 | 56,989 / 91 |
| first turn with no tool call, then a tool turn | 55,891 / 234 | 55,013 / 849 | 55,862 / 54 | 55,916 / 54 |
| jump after a resume | 55,719 / 195 | 32,042 / 24,632 | 55,612 / 3,328 | 56,689 / 2,304 |
| 1 kept turn over 3 tool turns (`prune 1`) | 58,037 / 293 | 32,042 / 25,673 | 57,677 / 105 | 57,744 / 105 |
| 2 turns after an interrupted turn | 56,825 / 178 | 52,581 / 3,932 | 56,475 / 91 | 56,528 / 91 |
| change request with no answer, then the next request | 55,719 / 243 | no answer | 32,042 / 23,708 | 55,676 / 127 |
| inside a running turn (thinking on) | 55,564 / 316 | 52,698 / 3,141 | 55,839 / 600 | 56,439 / 748 |
| large results (3 files, 79,000 chars removed) | 84,529 / 362 | 32,209 / 24,790 | 56,961 / 321 | 57,244 / 721 |
| Haiku 5.5, no other plugin | 47,036 / 95 | 32,877 / 13,919 | 46,796 / 352 | |
| Sonnet 5.5 | 56,010 / 171 | 32,230 / 23,687 | 55,879 / 91 | |
| Fable 5.2 | 57,335 / 207 | 33,658 / 23,621 | 57,241 / 91 | |
| session 67 minutes old (idle gaps of 25, 25 and 17 minutes) | 56,107 / 54 | 32,042 / 23,754 | 55,758 / 91 | 55,811 / 91 |

- A later jump is warm in 3 of 3 runs: it reads through the mark and writes about
  1,000 tokens. The stop rule ("a later jump that is cold") does not apply.
- The 2 requests after every jump are warm.
- A session 67 minutes old gives the numbers of a first jump in a new session. Its
  requests after 25 idle minutes were warm (55,955 / 152 and 56,107 / 54), so the
  cache entries lived longer than 25 minutes. An idle gap over 1 hour is not measured.
- A change request with no answer: the next request still carries the mark
  (`mark=1`) and the note, as the rule for an unsent jump says.
- **The first jump that removes the first tool call of the session reads only
  through the `system` part** (32,042 tokens) and writes messages 0 and 1 again
  (about 20,500 tokens), with the mark on message 1 and with the same bytes
  before the mark. It happened in every such jump but 1 (more than 15 sessions), on 4
  models, with and without other plugins. The cost is 1 write of messages 0 and 1 for each session.
  It did not happen: inside a running turn (read 52,698), when the first turn of
  the session called no tool (read 55,013), and in the session with an
  interrupted turn (read 52,581).
- Hand tests on this effect (1 request each, the mark on message 1): removing
  every run of turn 1 read 32,042; the same with 1 tool pair of turn 1 left in
  place read 52,582; the same body with the note only added and nothing removed
  read 52,582; removing only the last pair of turn 1 read through the mark
  (55,425). A reading, not verified: the cache key of message 1 depends on the
  kind of the assistant message that follows the `system` messages after it.
  See the follow-up probes below.
- Follow-up probes (2026-11-29, 1 change request each; the `system` part is
  31,982 tokens in these sessions):

  | Turn 1 in the change request | read | written |
  | --- | --- | --- |
  | every tool pair removed, note added, the mark on message 0 (marked in every earlier request too) | 31,982 | 24,245 |
  | every tool pair removed, no note, 1 `system` message before the answer | 31,982 | 21,875 |
  | every tool pair removed, the note and the riders in 1 `system` message | 31,982 | 24,288 |
  | the first pair left, the others removed, the mark before the second pair | 54,874 | 1,668 |
  | the first call left, its result replaced by the note, the other pairs removed | 44,536 | 12,009 |

  The break starts at message 0. It happens when the first assistant message of
  the body changes from a tool call to plain text; the note, its role and the
  count of `system` messages play no part. With the first call in place the
  request reads through the mark. In the last row the first request of the
  session had written 44,536 tokens (a slow start put 7,900 tokens after the
  first tool result), and the change request read that whole entry. The API
  docs name 4 causes for "messages cold, `system` warm": thinking settings,
  effort, `tool_choice`, images. None changes in a jump. The reason inside the
  API is not known. Rule outcome: the first tool call of a body stays (design,
  "Shape of a replacement").
- Series (2026-11-29, 20 sessions, 1 change request each):

  | Turn 1 in the change request | warm runs | read | written |
  | --- | --- | --- | --- |
  | every tool pair removed | 0 of 5 | 32,208 | 23,595 to 24,037 |
  | the first pair left whole | 5 of 5 | through the mark | 1,595 to 1,980 |
  | the first call left, its result replaced by the note | 5 of 5 | through message 1 | 1,779 to 2,165 |
  | the first 2 pairs removed, the third left | 5 of 5 | through message 1 | 1,928 to 2,636 |

  3 single runs of the kept-call shape before the series: 2 warm (read through
  message 1, wrote 2,196 and 12,019), 1 cold (read 32,208, wrote 24,321; cause
  not found). With the first probe that shape is warm in 8 of 9 runs.

### P4: does a hook without a seat see the engine's requests?

- Enabled in user settings, no entry in managed settings: the module loads in
  tier `user`; 0 `http.fetch` dispatches for engine requests in a session of 4
  model requests. `/contextmon prune 0` still answers "the next request that
  opens a turn prunes": the command cannot see that the hook has no seat.
- Enabled by managed settings and absent from `appendPlugins`: the module loaded
  in tier `prepend`, saw every request and pruned.
- Rule outcome: the README's seat sentence holds. Follow-up for the second part:
  the command's answer when the hook saw no model request in the session.

### P5: compaction

- The compaction request passes the hook. It shows `main=0`, `step=-` and a
  top-level `fallbacks` key. It never qualifies for a jump. Its stored runs are
  replaced like in any request (`stored=1/1`, 239,320 to 163,662 chars in the
  large case): the summary is made from the pruned view.
- After a compaction the stored runs are no longer in the body (`stored=0/1`)
  and the body is sent as the engine made it.
- A summary from a pruned view names the prune file path (3 of 3 sessions).
- Facts that stood only in tool results (3 code words, never restated in an
  answer): the summary with no prune held 3 of 3; the summary from the pruned
  view held 0 of 3.
- An interrupted main step: the next main request showed `main=1` (no count
  leaked), in 2 sessions.

### P6: resume

After `claude -p --resume`: the same session id, the state file read, every
stored run found (`stored=2/2`). The first resumed request read 57,666 and wrote
1,195. A control resume with no prune read 56,088 and wrote 1,092. Both are warm.
The first lookup after a resume took 60 ms (the state file is read once).
Rule outcome: the resume clause leaves J2.

### P7: the response status and a refused body

- The hook reads the status. With `CONTEXTMON_PRUNE_FAULT=1` (5 marks) the
  status line shows `400 again=200`: the person sees a normal answer, the events
  log holds `prune` then `prune-off` with `status 400`, and the next
  `/contextmon prune 0` answers "no prune: the prune is off for this session
  (status 400)".
- With `CONTEXTMON_PRUNE_NORESEND=1` too: the person sees
  `API Error: 400 A maximum of 4 blocks with cache_control may be provided. Found 5.`
  for every prompt, and the session stays broken while the fault lasts.
- For the 400 of P1 (a `system` message before a `user` message) with no resend,
  the engine itself sent the request again in another form (no `system` role
  messages, their text as blocks of user messages); that form passed.
- Rule outcome: F2 stays as designed (send the engine's body once, turn off).

### P8: answers after a prune

Setup: Opus 5.5, no other plugin, 240 sessions. Fixed files of about 1,500 chars,
each with 1 line "The checksum word of file <name> is <word>." (1 file has none).
Finished shape: turn 1 reads 3 files and answers DONE; then `/contextmon prune 0`
(prune arm only); a turn "OK"; the question. Inside shape: `/contextmon prune
inside` (prune arm only); 1 prompt that reads a chain of 7 files, 1 call for each
step, and then answers the question (7 calls in place of the plan's 8 or more;
the jump came at the first request with 6 tool messages and removed the first
call in 59 runs and the first 3 in 1 run). Kinds: exact (the checksum word of a
named file whose result was removed), cross (which file holds a given word),
none (a file with no checksum word; the right answer is "none"). The `ANSWER:`
line is compared as an exact string. Every run counted: each prune run shows
the jump and its prune file holds the fact; each no-prune run made the same
calls.

| Arm | Kind | Right | Read the prune file | Read the first file again |
| --- | --- | --- | --- | --- |
| no prune, finished | exact | 20 of 20 | | 0 |
| no prune, finished | cross | 20 of 20 | | 0 |
| no prune, finished | none | 20 of 20 | | 0 |
| `prune 0` | exact | 20 of 20 | 0 | 20 |
| `prune 0` | cross | 20 of 20 | 0 | 0 |
| `prune 0` | none | 20 of 20 | 0 | 20 |
| no prune, inside | exact | 20 of 20 | | 0 |
| no prune, inside | cross | 20 of 20 | | 0 |
| no prune, inside | none | 20 of 20 | | 0 |
| `prune inside` | exact | 19 of 20 | 8 | 0 |
| `prune inside` | cross | 20 of 20 | 1 | 0 |
| `prune inside` | none | 20 of 20 | 17 | 0 |

- Prune arms: 119 of 120 right; no-prune arms: 120 of 120. The worst kind is 5
  points under its control. Rule outcome: inside the 10 points.
- After `prune 0` the model read the first file again, never the prune file.
  Inside a turn it read the prune file (25 of 40 in exact and none).
- The kind "cross" tested no lookup: 39 of 40 prune runs answered with no read.
  A reading: thinking blocks of kept messages still held the words (only the
  thinking of removed tool messages leaves). The same holds for 11 right
  answers of `prune inside`, exact.
- The 1 wrong answer: "ANSWER: unknown. The text of i1.txt was pruned from my
  context before I wrote down its checksum word, and the other six files don't
  repeat it." The model opened no file. Follow-up for the second part: the note
  can say that the removed text can be read back.
- A large case outside the 240 runs: a fact in the middle of a removed
  42,000-char result was answered right after the model read the prune file.

### P9: the hook's own time

- Offline, the test engine, 20 runs each. Body of 1,629,761 chars (400 turns,
  800 tool pairs): parse plus stringify 16 ms median (30 max); a rewrite with 200
  stored runs 49 ms median (128 max); 1 jump over all 800 pairs 68 ms, prune file
  1.0 MB. Body of 4,729,361 chars: rewrite with 600 stored runs 58 ms median
  (143 max); jump 51 ms, prune file 3.0 MB (the limit of a write is 4 MiB).
- Live, bodies of 150,000 to 240,000 chars: a request with stored runs 2 to 5
  ms; a jump 18 to 45 ms, 1 of 103 ms; `wait=` 0 or 1 ms, also with a subagent's
  requests beside the main loop.
- Not measured: a live body of 400,000 tokens (the cost of 1 such session).
- Rule outcome: under 200 ms.

### P10: the engine's context reading

Large case: the status of `/contextmon` showed "Context 8%" before the jump and
"Context 6%" after it. The usage of the next response fell from 84,891 to 57,001
tokens. The compact suggestion reads the same number, so it follows the pruned
size.

### P11: the estimate

| Jump | `tokens` of the event | real drop | estimate / real |
| --- | --- | --- | --- |
| 3 large files, 6 calls | 30,817 | about 28,200 | 1.09 |
| 3 large files, 3 calls | 29,304 | about 27,700 | 1.06 |
| 3 small files, 3 calls | 629 | about 490 | 1.28 |

Real drop = T0 + output + g - T1, with g = 68 tokens for each turn (a control
session). The estimate counts the removed tool messages; the real drop is lower
by the note (about 150 to 250 tokens for each run), which shows on a small jump.
Rule outcome: inside 25% for a jump of real size; the divisor 2.6 stays.

### P12: cache marks

Every body seen holds 3 marks (2 in `system`, 0 in tools, 1 on the last
message) and no top-level `cache_control`: main loop on Opus 5.5, Sonnet 5.5,
Fable 5.2 and Haiku 5.5, a subagent on Haiku 5.5, a compaction. `--model` did
not change the model on this machine with the other plugins loaded;
`/model <name>` did. Rule outcome: no body with 4 marks found.

### P13: riders

- The engine puts 1 `system` role message with string content before each
  assistant step, with other plugins loaded and with none. Seen kinds: message 1
  (53,000 chars with other plugins, 26,400 with none), a list of deferred tools
  after the first tool call (6,492 chars), a reminder of the active output style
  (107 chars for each step), a prompt that a person sent into a running turn.
- Share: in a session of 157,000 body chars the riders hold 61,000 chars; 53,700
  of them are message 1. A step's own rider is 79 to 190 chars.
- After a note several `system` riders stand in a row (accepted); a `system`
  message stands before every note.
- A reminder-only user message was seen once, after a compaction, outside any
  run.
- Rule outcome: the rider rule missed that a `user` note cannot follow a
  `system` message; 0.1.5 fixes it. The riders stay in context. The repeated
  output-style reminder is a candidate to leave with its run in the second part.

### P14: the prune turned off in a session whose full body is over the window

Not measured as asked: every model of the measuring machine has a window of
750,000 tokens (Haiku 5.5 too), so no test body passed it.

Measured in its place (Haiku 5.5): 6 turns that each read 3 files of 42,000
chars, with `/contextmon prune 0` after each turn. The engine's body grew to
1,016,522 chars; the sent body stayed between 159,000 and 188,000 chars. The
5 later jumps read 57,827 to 62,960 and wrote 655 to 2,758. Then the state file
got `off` between 2 processes and the session was resumed: the next request
sent the full body (1,036,993 chars), read 22,116 and wrote 347,838 tokens. The
engine's context reading went from 65,700 to 370,000 tokens (49% of the window)
and its own compaction check stayed at level `ok`.

- For the owner: turning the prune off costs 1 cold write of the whole
  conversation. A reading for a body over the window: the engine's automatic
  compaction acts at that request; not measured.
- Seen in this session (1 session, Haiku 5.5): after 4 prunes the model wrote
  that its earlier DONE replies came "without reading those files". The tool
  calls had run and their notes stood in the body.

### P15: tool search

- A turn that searched for a tool and called it was pruned; in the next turn the
  model searched again and called the tool: no error.
- The search turn alone was pruned and the turn with the tool's call was kept:
  the API accepted the body, and the model called the tool again 2 times with no
  new search.
- Rule outcome: a run with a tool search result needs no special rule.

### P16: a person's text inside a running turn

- A prompt sent while a turn runs arrives as a `system` role message between the
  tool steps (a rider). After `/contextmon prune inside` it is still in the sent
  body, right after the note.
- A refused tool call: not measured here, because the headless session of the
  measuring machine asked for no permission. The second part (0.2.0) measured it
  in an interactive session: the refusal text is the content of that call's
  `tool_result`, it leaves with its run and stands in the prune file.

## The guard: an error answer from the hook (second part)

Question: what does the engine do when the hook answers a model request itself,
with an error, and never calls `next`? 4 headless sessions on 2.1.332, with a
test hook beside contextmon. The test hook answered 1 marked main-loop request:
with `{ value }` of status 400 and an API error body (2 sessions), or with
`{ deny: reason }` (2 sessions). The marked request was the first of a turn (2
sessions) or the request after a tool result inside a running turn (2 sessions).

- Retries: 0. The test hook saw the marked request 1 time in each session; each
  debug file holds 1 API error line and no retry line.
- What the person sees: 1 answer line, `A mod's http.fetch hook stopped this
  request: <the reason>`. The line is the same for both answers. The turn ends
  there (headless: `terminal_reason` `api_error`, no tokens used).
- The engine's class of the error is `hook_denied` for both. `{ deny }` reads
  as status 403 with the type `permission_error`; `{ value }` keeps its own
  status and type (400, `invalid_request_error`).
- No compaction followed: no compact boundary in the 4 transcripts.
- The session goes on: the next prompt was sent and answered. The body of that
  request holds the stopped prompt and the new one in 1 user message (the same
  message count as the stopped request). After a stop inside a turn it also
  holds the tool result that the stopped request carried, and the model used
  it. The engine's error line is not in the body.
- The cache stays: the request after the stop read the whole earlier prefix
  (read 55,522 / wrote 817 after a stop at a turn start; read 55,238 / wrote
  256 after a stop inside a turn).
- Rule outcome: the guard answers with `{ deny }`. It is the documented form
  of a refusal, and the engine treats both forms alike.
- The interactive screen shows the same answer line (second part, 0.2.0).
- Not measured: a stop of a subagent's or a compaction's request.

## Second part (0.2.0): the build after Task 10

The build of the branch at its merge (tag `v0.2.0`), in the same harness. The
sessions with `pruneEnabled` on used a private settings directory. Numbers are
read / wrote, in cache tokens of 1 request.

### The first jump (Task 11, step 1)

5 sessions: a first turn with 3 tool calls, 1 turn, `/contextmon prune 0`, 3 turns.

| Session | First request | Change request | The 2 requests after it wrote |
| --- | --- | --- | --- |
| 1 | 0 / 44,653 (slow start: request 2 wrote 10,442) | 44,653 / 11,102 | 210, 54 |
| 2 | 19,490 / 34,615 | 54,105 / 1,679 | 91, 91 |
| 3 | 19,490 / 33,984 | 53,474 / 1,942 | 308, 54 |
| 4 | 19,490 / 34,535 | 54,025 / 1,951 | 610, 113 |
| 5 | 19,490 / 33,950 | 53,440 / 2,105 | 91, 91 |

- Rule outcome: pass in 5 of 5. 4 change requests wrote under 5,000 tokens; the
  slow-start session read the full first entry. Each jump removed 3 calls and
  kept the first call (`stored=2/1` in the next request).

### The automatic jumps (step 2)

`pruneEnabled` on, `pruneThresholdTokens` 1000, `pruneKeepTurns` 0.

| Jump | Session | Request before | Change request | Next requests |
| --- | --- | --- | --- | --- |
| `turn-end`, 6 calls | a first turn that reads 6 files, then 3 turns | 55,660 / 335 | 53,995 / 1,389 | 55,384 / 673; 56,057 / 158 |
| `inside`, 1 call | 1 result of 41,856 characters, then 6 files, 1 call for each step | 63,695 / 670 | 54,179 / 1,518 | 55,697 / 294 |
| `turn-end`, 6 calls | the same session, at its next turn | 56,792 / 293 | 54,784 / 1,570 | 56,354 / 349 |
| `idle`, 6 calls | a first turn that reads 6 files, a gap of 3,700 s, then 3 turns | 55,752 / 293 | 21,213 / 34,191 | 55,404 / 449; 55,853 / 54 |

- Each jump came by itself, with the event reason of its row.
- The idle jump ran on an expired cache: its change request read the system
  part (other sessions kept that entry) and wrote the pruned conversation, 34,191
  tokens.
- A reading for the owner: in the first session the turn after the jump
  answered "OK" and added a correction: "I cannot back up the 6 code words I
  gave. In this session I made only 1 Read call [...]. That call returned a
  contextmon prune notice, not the file text." The 6 words were right. With
  `pruneKeepTurns` 0 a turn-end jump removes the calls of the turn that just
  ended, and the model took the kept first call with its note for the only
  call. 1 session; the default (`pruneKeepTurns` 1) keeps that turn whole.

### A subagent beside a main step (step 3)

A background subagent that reads 6 files while the main loop reads 1.

- The 7 requests of the subagent show `gate=other` and left unchanged (no jump,
  no mark; `stored=0/1` once the main loop had a stored run).
- The main loop's requests show `gate=main`. A turn-end jump (2 calls) came at
  the request that the subagent's report opened.

### The gate after a resume and a compaction (step 4, headless part)

- A resumed process: `gate=main`, `stored=2/1`; read 56,215 / wrote 7,817.
- The summary request of `/compact`: `gate=other`, no main step, `stored=2/1`: it
  left with the stored runs replaced.
- After the compaction: `gate=main`, `stored=0/1`, new tool messages wait.
- An interactive session (2 sessions, 15 main-loop requests, 2 of them in a
  resumed process): `main=1 gate=main` on each. The 4 side requests of these
  sessions (1 user message, no tools) show `gate=unknown`; 1 of the 4 carries
  `main=1`.

### A refused tool call (step 5)

Measured in an interactive session that asks for permission. The person refused
1 tool call (a shell command) at the permission dialog. The dialog of this
session offered yes and no, and no field for a comment.

- The refusal is the content of that call's `tool_result`: `The user doesn't
  want to proceed with this tool use. The tool use was rejected (...)`. The turn
  ends there, with no assistant text.
- The next prompt joins that `tool_result` in 1 user message, so its request
  reads as a request inside a turn. `/contextmon prune 0` before that prompt
  waited (`jump=0`, `why=turn`) and acted at the prompt after it (`jump=7`,
  `rule=manual`, 142,977 to 133,055 characters): 1 prompt later than its answer
  text says.
- The stored run holds the 7 calls of the turn. The prune file shows the refused
  call with the refusal text.
- Not measured: a refusal with a comment.

### P8 again, the 2 prune arms (step 6)

120 sessions, as in P8, on this build.

| Arm | Kind | Counted | Right | Read the prune file | Read the first file again |
| --- | --- | --- | --- | --- | --- |
| `prune 0` | exact | 20 | 20 | 18 | 2 |
| `prune 0` | cross | 20 | 20 | 0 | 0 |
| `prune 0` | none | 20 | 20 | 17 | 3 |
| `prune inside` | exact | 19 | 19 | 19 | 0 |
| `prune inside` | cross | 20 | 20 | 12 | 0 |
| `prune inside` | none | 20 | 20 | 20 | 0 |

- Prune arms: 119 of 119 right; 1 run did not count (it did not meet the
  counting rule of P8: the jump, the fact in the prune file, the call count).
  Rule outcome: no arm under its no-prune arm of the first measurement.
- After `prune 0` the model now reads the prune file: 35 of 40 in exact and
  none. In the first measurement it read the first file again in 40 of 40 and
  the prune file in 0. The note's first line changed between the 2.

### The guard in live sessions (step 7)

Each case starts from a pruned session (3 calls removed by `/contextmon prune
0`) and goes on in a new process. A test hook behind contextmon records each
request that reaches it.

- **The state file deleted.** The first prompt gets the answer line
  `A mod's http.fetch hook stopped this request: contextmon: this session was
  pruned, and the prune could not be applied (state lost). The request was not
  sent. Type /contextmon prune release to send the full conversation from now
  on.` `/compact` answers `Error during compaction:` and the same line. The
  events log holds 2 `prune-block` rows with `state lost`. After `/contextmon
  prune release` (1 `prune-release` row) the next 2 prompts got their answers:
  read 55,099 / wrote 8,324, then 63,423 / 54. The test hook recorded those 2
  requests and no other one of the session.
- **The state file with broken JSON.** The answer line names `state
  unreadable`; 1 `prune-block` row. The release answers with its second
  sentence (a new process can be pruned again) and leaves the file as it was;
  the next 2 prompts: 55,060 / 8,415, then 63,313 / 229.
- **A fork of a pruned session**, 2 times. Both forks left pruned at their first
  request (`stored=2/1`), wrote 1 `prune-adopt` row with `1` and their own tag.
  Cache of the first request: 19,490 / 42,988 in one fork (cold after the
  system part) and 56,730 / 1,167 in the other. In the warm one a body dump
  shows every shared message equal to the parent's last body. For the cold one
  the cause is unknown: the hashes of message 0, message 1 and the tools are
  equal to the parent's. Controls with no prune: a fork 56,678 / 1,319, a
  resume 56,678 / 1,491.
- **A subagent in a blocked session** cannot start: the main request is refused
  first.
- **The interactive screen of a refusal.** The state file of a pruned session
  was hidden, and the session was resumed in a new process. The next prompt
  showed 1 line and made no model request:
  `A mod's http.fetch hook stopped this request: contextmon: this session was pruned, and the prune could not be applied (state lost). The request was not sent. Type /contextmon prune release to send the full conversation from now on.`
  The event file holds 1 `prune-block` row with `state lost`.
  `/contextmon prune release` answered `contextmon: released: from the next
  request on, this session sends the full conversation (1 cold request). The
  prune stays off for this session.`, wrote 1 `prune-release` row and removed
  the tag. The prompt after it was answered.
- **A state file hidden under a live process** causes no refusal: the process
  holds its state in memory. In the measured session the file was hidden
  between `/contextmon prune 0` and the jump; the jump ran from memory and wrote
  a new state file and the tag.

## Not measured

- A fork (P2), a title request (none was sent in headless sessions).
- A body over the window (P14): no model with a small window was at hand.
- A live body of 400,000 tokens (P9).
- A comment on a refused tool call (P16): the dialog of the measured session
  had no field for it.
- The reason inside the API for the cold first jump (P3); its trigger is measured.
