# Context prune on the request route: design

Status: approved by the owner, 2026-11-29; amended the same day after P1 (the
note's role, the mark on a string message: build 0.1.5). Measured the same day:
`2026-11-29-context-prune-request-route-measurements.md`; this file holds the
rules that the results changed. Amended again the same day for the second part:
the gate on the body, the first tool call that stays, the mark with
`pruneEnabled`, the settings copy in memory, the read and rerun events. Amended again the
same day after the owner's ruling on a hard guard and 1 critic read: "Guard",
"Forks", F1, F2, F4, the events and the limits. It replaces the second part
(the automatic trigger) of `2026-11-28-context-prune-design.md` and proposes to
remove the compaction route that build 0.1.3 uses. Built on Claude Code 2.1.332.
The intent, the terms, the note and the prune file of that design stay, except
where this document says otherwise.

## Why the route changes

Build 0.1.3 prunes by answering a compaction. Measurements and research on
2026-11-29 found:

1. **The compaction route breaks at a resume.** When the engine loads a
   transcript, it merges every row with one message id into 1 message, also rows
   from before earlier compactions. A kept answer then reaches the model 2, 4, 8,
   16 times, and removed tool calls of a response whose text was kept come back.
   Reproduced without contextmon; known upstream, open, not fixed in 2.1.332. The
   one workaround that holds (kept messages rebuilt from text) drops the
   thinking blocks.
2. **A prune is cold when it changes text far back.** A cache lookup finds an
   earlier entry only up to about 15 to 20 block positions before a cache mark
   (hits at 15; misses at 17, 19, 28). A cache mark right before the first
   changed block makes the same prune warm (read 60,671 / wrote 1,270, against
   read 21,267 / wrote 37,670).
3. **A seated `http.fetch` hook sees every model request of the engine** as JSON
   text and may rewrite the body. The API accepted rewritten bodies (context
   114,713 to 47,967 tokens).
4. **A replay of 30 days of transcripts** (1,717 main sessions, 74,375 requests)
   with a prompt-cache model compared the policies. With no prune the model
   predicts the real input-side cost within 0.91%.

So the prune moves into the request: the stored conversation stays whole, and
contextmon changes only what is sent.

## Terms (added)

- **Body**: the JSON of 1 model request; its `messages` are what the model reads.
- **Turn, in a body**: it starts at a user message that holds no tool result and
  is not a note of contextmon, and it ends at the next such message. The last turn of a body is the **running turn**;
  a turn before it is a **finished turn** when its last message that is no rider
  is an assistant message with no tool call and with visible text (a turn that
  ends in thinking alone, or in an empty message, is not finished).
- **Rider**: a message that the harness put beside a tool step: a `system` role
  message, or a user message whose blocks are all `<system-reminder>` text.
- **Run**: a longest sequence of tool messages and the riders between and right
  after them. It starts at an assistant message with a tool call. A prune removes
  the tool messages of a run; its `system` riders stay in context, after the note,
  and the text of a reminder-only user message joins the note message.
- **Prune point**: 1 position in the conversation. Every run before it that a
  jump took is replaced by notes; it only moves forward. A run of a turn with
  no final answer stays where it is and does not hold the cache mark.
- **Waiting tool message**: a tool message after the prune point.
- **Jump**: 1 move of the prune point. The request that carries a jump is a
  **change request**.
- **Cache mark**: a `cache_control` field on a block. The engine sets 3 in a
  request (2 in the system part, 1 on the last message); the API allows 4.

## Goals

1. Automatic: no question to the person, no model request.
2. The lowest long-run token cost at an answer quality equal to no prune. The
   owner's frame (2026-11-29): build effort is no constraint; the feature runs
   for months.
3. Every prompt and every final answer stays byte for byte, and a kept message
   keeps its thinking blocks.
4. No text is lost: the transcript stays whole, each jump writes the removed
   text to 1 readable file, and the context keeps 1 line for each removed call.
5. The same replacement in every later request, also after a reload and a resume.
6. A failure sends the request unchanged in a session that holds no stored run.
   In a pruned session a failure stops the request ("Guard").
7. The owner's settings (see "Settings").

## Non-goals (this version)

- Subagent loops: the replay has no numbers for them. The main loop only.
- A summary that a model writes. The study of 2026-12-01 measured it and the owner
  closed it: `2026-12-01-summary-idea-study.md`.
- A second stage that shrinks old notes: the replay gives 0.06 points.
- A minify of JSON in tool results. Measured 2026-12-02 on 179,752 tool results
  of 30 days of local transcripts: 123 are whole JSON with indentation, and a
  minify removes 10,862 of 188,051,073 characters (0.006%). Indentation on
  every JSON-like line is 0.275%, at most 0.09% of the input cost.
- A rolling prune (see "Approaches").
- A prune through the engine's rewind: parked by the owner.

## Anti-goals

1. In a session that holds no stored run, a model request never fails or is
   refused because of the prune: on any doubt the body goes out as the engine
   wrote it. In a pruned session the rule turns round (the owner's ruling,
   2026-11-29, "Guard"): the engine's full body never goes out, and the hook
   refuses a request that it cannot prune. A change request may wait for 2
   file writes, and the first request of a process for 1 read of the state file
   and 1 of the settings file (later requests use the copy in memory, read
   again in the background when it is older than 30 s; a change through
   `/contextmon` drops the copy, and an automatic jump reads the file once more
   before it saves, and picks again when a prune key changed);
   no other request waits for the disk.
2. A block before the prune point never changes again once it was sent.
3. No jump without the cache mark of "The cache mark": without it the same
   policy costs 22.8% more than no prune (replay).
4. The hook reads and writes the body only. It never changes the URL, the method
   or a header, and never logs content or a header value.
5. With `pruneEnabled` off and no `/contextmon prune` in the session, every
   request leaves byte for byte as today. The 1 exception: a session that holds
   whole a stored run of another session (a fork, its parent, a sibling) takes
   that run ("Forks").
6. A prompt or a final answer is never changed, moved or dropped.
7. contextmon names no other plugin, host, user, forge or home path (CLAUDE.md).

## Constraints: what the engine and the API do

Measured on 2.1.332 unless marked.

R1. Every model request of the engine raises `http.fetch` with
    `next.origin.plugin` "engine": `POST`, a URL whose path ends in
    `/v1/messages`, the body as JSON text. A hook may pass a new body to `next`.
R2. The event holds `url` and `init` only: no loop id (types). Other events
    (`tool.call`, `turn.step`, `turn.complete`) carry `agentId`, absent on the
    main loop.
R3. Measured from a seat in the `append` tier. The types say: "Where the
    organization's guard loads, only its own mods see engine requests." P4
    (measured): a hook in the `user` tier gets no engine request; a plugin that
    managed settings enable and no tier list names loaded in tier `prepend` and
    saw every request.
R4. "A hook that fails is skipped and the request goes on" (types). A
    registration can carry 1 `.catch` handler. The engine asks it when the hook
    throws, returns a wrong value or passes its time budget (10 s for a
    dispatch; the handler has 1 s, and its own engine calls are free in it).
    The handler gets `($, e, next)`, and `next.called` says if the hook already
    called `next`. It answers `{ value }`, `{ deny }`, or nothing: then the hook
    counts as absent (types).
R5. Message 1 of a body (the second) can be a `system` role message of about 21,800
    tokens. The first process sends its content as an array of 1 block, a resumed
    process as a string; the text is the same. Positions are compared by text.
R6. A cache entry lives 1 hour and lives on only when a request hits that entry
    itself. A mark held on one position in every request kept its entry warm
    past 65 minutes.
R7. A system message follows each tool result in a body, so a tool result that
    is the last message of a body must stay as sent: a replacement of it reaches
    the model before the model read the result. A tool result of a finished
    turn was read: the final answer came after it.
R8. The API accepted bodies whose old tool-result contents were replaced. A body
    with whole tool messages removed: not measured (P1).
R9. A compaction replaces the conversation; the ids of the old tool calls are
    gone from later bodies. The engine's own forks (compaction, memory) carry
    agent ids (types).
R10. Price scale of the replay: cache read 0.05x of the input price (0.025x on
    one model), 1-hour cache write 2x. 1 rewritten token costs as much as 40
    cached reads.
R11. A hook can answer a model request itself, without `next`. `{ deny: reason }`
    reads as status 403. Measured: the engine sends 0 retries, shows 1 answer
    line (`A mod's http.fetch hook stopped this request: <reason>`), starts no
    compaction, and sends the next prompt as usual, with the cache intact.
R12. An engine request can carry its body as `{ base64 }` when the bytes are
    not UTF-8 (types). When the engine sends one to `/v1/messages`: not measured.

## Approaches

**A. Request route, batch jumps (chosen by the owner, 2026-11-29).** The prune
point moves in jumps: at a turn end, after an idle gap, and inside a long turn.
Between jumps nothing old changes, so the cache stays warm.

**B. Request route, rolling.** In each request every tool message older than the
newest N is replaced. Rejected: each request rewrites the N kept messages at 2x.

**C. Compaction route with a fix.** Rejected: see "Why the route changes", 1.

**D. Both routes.** Rejected: two mechanisms, and C stays unsafe at a resume.

Replay, 30 days, input-side cost against no prune (threshold 10,000 tokens where
one applies, with the cache mark):

| Policy | Against no prune | Repeats of a pruned call |
| --- | --- | --- |
| B, N = 2 (removes a result 1 request after it was read) | -31.3% | 1,835 |
| B, N = 6 | +3.9% | 1,045 |
| B, N = 12 | +52.7% | 855 |
| A, turn-end jump only | -26.1% | 1,028 |
| A, turn-end and idle | -26.4% | 1,034 |
| A, turn-end, idle and inside-turn | -29.0% | 1,020 |
| A, the same without the cache mark | +22.8% | |

With output tokens in the total, each saving shrinks by the factor 0.80.

## Behaviour

### Settings

| Key | Type | Default | Range and meaning |
| --- | --- | --- | --- |
| `pruneEnabled` | bool | false | on: the prune runs; independent of `enabled` |
| `pruneThresholdTokens` | int | 10000 | 1000-500000: estimated tokens of waiting tool messages that start a turn-end jump |
| `pruneKeepTurns` | int | 1 | 0-10: the newest finished turns that the turn-end jump and the idle jump leave whole; 0 prunes every finished turn |
| `pruneIdle` | bool | true | on: the idle jump runs |
| `pruneInsideTurn` | bool | true | on: the jump inside a running turn runs |

All appear in `/contextmon config`, the status line of `/contextmon`, the README
table and the stable interface. Build 0.1.3 has no prune setting; the 2026-11-28
design named a threshold of 20000, and the replay sets 10000.

The idle gap follows the session's cache lifetime (5 minutes or 1 hour, read
from the engine's own mark in the body: `ttl` "1h", else 5 minutes); the value below is the 1-hour case.

Fixed values, the designer's call from the replay, not settings: the inside-turn
jump keeps the newest 4 tool messages (K) and needs waiting output of 8 times
their size (r) and of 2,000 tokens at least. K counts 2 exchanges, each a
tool-call message with the message of its results, so a call and its result
never part; the idle gap is 3,660 s (the cache
lifetime plus 60 s, because a jump on a cache that is still warm costs a rewrite
and a late jump costs nothing).

What each setting is worth (replay, threshold 10,000, K = 4, r = 8):

| Keep turns | Idle | Inside turn | Against no prune | Repeats of a pruned call | Turns whole at their end |
| --- | --- | --- | --- | --- | --- |
| 0 | on | on | -29.0% | 1,020 | 67.5% |
| 0 | off | on | -28.7% | 1,012 | 67.4% |
| 0 | on | off | -26.4% | 1,034 | 94.2% |
| 1 | on | on | -27.0% | 803 | 65.5% |
| 1 | off | on | -26.9% | 801 | 65.5% |
| 1 | on | off | -15.8% | 540 | 100.0% |
| 2 | on | on | -26.8% | 778 | 65.0% |
| 3 | on | on | -26.8% | 773 | 64.8% |

"Kept whole" binds the turn-end jump and the idle jump. The inside-turn jump
works on the running turn and moves the prune point past the kept turns too. So
with `pruneKeepTurns` 1 a short newest turn stays whole, and a long one keeps
its newest tool messages. With the inside-turn jump off, each turn-end jump
rewrites the kept turn at 2x: that is the -15.8% row. The README says both.

### Which requests the hook touches

A new `http.fetch` hook. It returns `next(e)` untouched unless all of these hold:

1. `pruneEnabled` is true, or the session holds a stored run, the tag of
   "Guard" or the flag of `/contextmon prune`, or another session holds a tag
   ("Forks"); and the prune is not turned off for this session.
2. `next.origin.plugin` is "engine", the method is `POST`, the URL path ends in
   `/v1/messages`, and the body is text that parses to an object with a
   `messages` array.
3. For a jump, for the flag of `/contextmon prune` and for the mark of a session
   with no stored run: a step of the main loop is in flight (`turn.step` with no
   `agentId`), and the body is a main-loop body. P2 (measured): the step signal
   alone is not enough, because the request of a subagent that runs beside a main
   step shows it too. The kind of a body comes from the engine's own request
   line in its first `system` block: **other** when the line holds
   `cc_is_subagent` or the body has a top-level `fallbacks` key (a compaction);
   else **main** when the line holds `cc_turn_origin=`; else **unknown**. In
   2,263 logged requests the turn origin stands on every main-loop turn request
   and on no other one. The engine writes it on its first-party route only. An
   automatic jump needs the kind main. The flag of `/contextmon prune` needs a
   kind that is not other: so the manual prune works on a route without the
   turn line, as in 0.1.5. A fork that sends the main conversation with nothing
   added can show the kind main; a jump there stores runs of the main
   conversation. Stored runs are replaced
   in every body that holds them, a fork's too: a fork carries the main
   conversation and reads the same cached prefix.

The first request of a session, side requests without tool messages and
requests of other plugins pass rule 2 or 3 with nothing to replace.

`pruneEnabled` turned off in a running session stops the automatic jumps. The
stored runs of that session stay replaced, because the full text would come
back as 1 cold request (the designer's call).

### State

- A **stored run**: the id of its first tool call, the id of its last tool call,
  its note text, which names the prune file, and the `kept` flag of "Shape of a
  replacement". An optional `drop` lists the zero-based system rider numbers omitted
  from the replacement; without it every system rider stays. A run is found in a body by those ids, so
  the state fits every later body, whatever the engine did to other messages.
- The list of stored runs lives in memory and in
  `<claude config dir>/contextmon/prune/<session id>/state.json`. A jump writes
  the prune file and the state file before the changed body goes to `next`. A
  failed write means no jump.
- After a reload or a resume the hook reads the state file at its first request.
  A state file that exists and cannot be read or parsed turns the prune off for
  the session, so that no jump writes over it.
  The memory answers from then on; a failure count or an off switch holds in
  memory also when the disk fails.
- The time of the last qualifying request (for the idle jump) is kept in
  memory. A new process does not know it.
- The flag of `/contextmon prune` is stored in the state file, so it reaches the
  next request also from another process.
- The **tag** of a pruned session is 1 small file outside the prune directory:
  "Guard".

### The rewrite, in every request that qualifies

1. For each stored run whose first and last id are both in the body: replace
   its messages by the stored note, byte for byte. A stored run that the body no
   longer holds (a compaction, the engine's own clearing) is left alone.
2. Decide at most 1 jump ("Jumps"). For a jump: build the runs of the newly
   pruned range, write the prune file and the state, replace those runs too.
3. Set the cache mark ("The cache mark").
4. Pass the new body: `next({ ...e, init: { ...e.init, body } })`. Everything
   else of `e` stays, `compress` included.

Shape of a replacement:

- A run starts at an assistant message with a tool call and ends at the user
  message that holds the results of its last call. A run is never cut inside a
  call and its result.
- The run's tool messages leave the body whole: tool calls, tool results, the
  model's text between steps and the thinking blocks of those messages. Its
  `system` riders stay, in their order, right after the note message: a rider can
  carry a prompt that a person sent into a running turn.
- In their place stands 1 note message with 1 text block, the note. The note is a
  `system` message when the message that stands directly before it in the sent
  body is a `system` message, else a `user` message. P1 (measured 2026-11-29): the
  API refuses a `user` message directly after a `system` message ("role 'system'
  must precede an 'assistant' message or end the array"), the engine puts 1
  `system` message before each assistant step, and the API accepts several
  `system` messages in a row. The text of a person inside a removed user message
  follows as further text blocks of the note message, so it can move to the end
  of its run, as in the 2026-11-28 design. The text of a reminder-only user
  message of the run follows the same way: as a message of its own it could
  stand after a `system` message.
- The jump rules take the oldest runs first, so the message before a stored
  note is the same in the request of the jump and in every later request, and
  the note keeps its role.
- **The first tool call of a body stays.** A run that starts at the first
  assistant message of the body, as the jump sees it, is stored with a `kept`
  flag. Its replacement keeps that assistant message whole and keeps the user
  message of its results; the content of the first `tool_result` there becomes
  the note (without the reminder tags), and the content of each other
  `tool_result` there becomes 1 fixed line. No note message is added; the rest
  of the run leaves as above. A stored run without the flag (a state of 0.1.5)
  keeps the note shape. Reason (measured 2026-11-29, the follow-up probes and
  the series of P3): with every tool call of the first turn removed, the API
  reads the cache only through the `system` part and writes messages 0 and 1
  again (about 20,500 tokens in the test sessions; cold in 5 of 5). With the
  first call in place the change request was warm in 8 of 9 runs. The API docs
  do not name this case.
- **A person's words stay.** The engine writes a refused tool call with a
  comment as a `tool_result` whose text holds `To tell you how to proceed, the
  user said:` and then the comment (the engine's code, 2.1.332; P16 did not
  measure it, the second part checks it in a session before the release). For
  each such result of a removed run, the note message (or the kept results
  message) holds 1 text block with the whole text after that lead.
- A cut of a text (the 80 and 200 characters of a note line) falls on a code
  point: a split character makes a body that the API refuses.
- The first line of a note says that the calls ran, that the model read their
  output, and which file to read to get the text back (2026-11-29: a session
  wrote that it had answered "without reading" files whose calls a prune had
  removed).
- A note message starts no turn. The hook knows the messages it put in, and the
  jump rules count turns as the engine sent them.
- The note and the prune file are those of the 2026-11-28 design, built from the
  body: a call's `input` from its `tool_use` block, its output from the text
  blocks of its `tool_result`. 1 file for each jump.

### Jumps

The estimate: the characters of a message's JSON divided by 2.6 (the replay's
calibration for tool output; P11 checks it). All decisions read the body after
step 1 of the rewrite.

**J1, turn end.** The body's last message starts a new turn. Candidates: the
waiting tool messages of the finished turns, without the newest
`pruneKeepTurns` finished turns. When their estimate is at or over
`pruneThresholdTokens`, the prune point jumps behind them.

**J2, idle** (`pruneIdle`). The gap since the last qualifying request of this
process is over 3,660 s. The same candidates as J1, with a floor of 1,000
tokens in place of the threshold (under that, a note can be larger than what
it replaces). The
cache has expired, so the jump only makes a rewrite smaller. A clause for the
first request of a process that resumed the session left the design: P6
measured that request as warm (read 56,088, wrote 1,092 with no prune). J2 runs only when the body's last message starts a turn.

**J3, inside a running turn** (`pruneInsideTurn`). The body's last message is a
tool result. W is the estimate of all waiting tool messages before the newest 4
tool messages (2 exchanges) of the running turn; S is the estimate of those 4. When W is at or over 8 x S and at or over 2,000, the
prune point jumps to the start of those 4. The running turn must hold 6 tool
messages or more, as for `/contextmon prune inside`: so a turn that
`pruneKeepTurns` kept does not leave at the first tool step of the next turn. This jump also covers waiting tool
messages of finished turns that `pruneKeepTurns` kept. When the running turn
holds thinking blocks, the kept part starts at a tool-call message that begins
with one (the API's rule for a tool loop); with none in reach there is no jump.

Order: J2, then J1, then J3; 1 jump in a request. No jump when the body already
holds 4 cache marks (a top-level `cache_control` counts as 1), when a write
failed, or when the body does not parse as expected. A message of a role the
code does not know ends a sequence, so it is never inside a run. A sequence of
tool messages that holds an unknown block type is no run. Both stay in context,
and that is no failure. A stored run is checked by the same rules in every body.

`/contextmon prune [n]` stays as a command with a new meaning: it sets a flag,
and the next qualifying request whose last message starts a turn jumps as J1
with no threshold and n kept turns (0 without n). It works with `pruneEnabled`
off (the measurement build has no other trigger). `/contextmon prune inside`
makes 1 jump of the J3 shape at the next request inside a running turn, with no
ratio, when that turn holds 6 tool messages or more.

### The cache mark

In every qualifying request that holds a waiting tool message and at least 1
stored run, a jump, the flag of `/contextmon prune`, or `pruneEnabled` on in a
main-loop body, the hook sets 1 cache mark: on the last block of the
message right before the first waiting tool message, as that message stood
before the jump of this request. The mark is a copy of the engine's own mark
object on the last message. A message whose content is a string that is not
empty takes the mark as 1 text block: the engine sends message 1 in both forms
(R5) and the cache reads through it (P1, measured 2026-11-29: 52,582 of 56,024
tokens read). An empty string is never changed: the mark then goes on the
nearest earlier message that can hold it. A
`system` role message with blocks can carry the mark (the engine marks one in
the first request); P3 measures a mark on one that is not the last message.

P3 (measured): with the mark a later jump, a jump inside a running turn and a
first jump after a first turn with no tool call read through the mark. The
first jump that removed every tool call of the first turn read only through the
`system` part; the rule "The first tool call of a body stays" avoids that
("Shape of a replacement").

- Between jumps the first waiting tool message does not move, so the mark stays
  on 1 position and keeps that entry alive (R6).
- In a change request the first changed block is the first waiting tool
  message. So the mark sits on the last unchanged block, where the entry of the
  earlier requests is: the unchanged part is read, and only the part after it is
  written.
- After a jump the first waiting tool message is a later one, and the mark of
  the next request sits on a new position, inside the part that the change
  request wrote. When no tool message waits, no mark is set; the next tool
  message then comes right after a message that carried the engine's own mark.
  P3 measures both cases: what the request after a jump writes, and whether the
  jump after it is warm.
- The first jump of a conversation has no earlier mark. It is warm when the
  first changed block is inside the lookup range of the engine's last-message
  entry, and cold otherwise (1 rewrite of the part before it; P3 measures it).
  Decided for the second part: with `pruneEnabled` on, a main-loop body sets
  the mark from its first waiting tool message, also with no stored run. The
  mark keeps that entry alive (R6), so a first jump late in a session is warm.
- A body that already holds 4 marks gets none, and no jump.
- A change request can leave with no answer: the API answers 429 or 529, the
  person interrupts, or the hook passes its time budget after the state was
  saved. The next body then holds the new notes and no waiting tool message
  before them. Until a body that holds the jump's notes gets an answer under
  400, the hook keeps the mark right before the jump's first note, so the next
  request still reads the unchanged part; a later jump in that window leaves the
  mark before the earlier jump's note. This is held in memory alone: after a
  process end in that window, 1 request can be cold.

### Compactions

- A compaction (manual, at the window, or the engine's idle compaction) replaces
  the conversation. The stored runs match nothing in later bodies, the hook
  changes nothing, new tool messages wait, and jumps start again. No reset code.
- The engine's idle compaction fires before the cache expires. When it runs, J2
  finds nothing. When it is off or skipped, J2 runs. They do not conflict.
- The summary request of a compaction carries the conversation. If it qualifies
  under "Which requests", it gets the same replacements, so it reads the cached
  prefix, and the summary is written from the notes. The designer's call: accept
  that; the alternative, the full text for the summary, is a cold read of the
  whole unpruned context. P5 measures which requests these are and what the
  summary loses.
- The compact suggestion reads the context from `$.session.usage()`, which
  counts what was sent. With the prune on, its reminders and its dialog come
  later. The `armLine` edit of the 2026-11-28 design is not needed: this route
  makes no compaction.

### What leaves contextmon (the owner's decision, 2026-11-29)

The compaction route of 0.1.3: the marker branch of the `session.compact` hook,
the `PreCompact` guard command, and `$.command.run` of a compaction. The pure
functions that build notes and the prune file stay and take body messages.

### Failures

F1. In a session that holds no stored run and no tag, everything before `next`
    runs in try/catch and ends in `next(e)` with the engine's body, and a hook
    that still fails counts as absent: the request goes on (R4). In a pruned
    session "Guard" answers in place of that. Apart from the one resend of F2,
    the hook calls `next` once.
F2. After a response with status 400, 413 or 422 to a changed body of a session
    that holds no stored run (the hook set the cache mark and nothing else), the
    hook sends the engine's own body once. When that one passes, the prune is
    off for the session (`status <n>`), with 1 toast that names the status.
    When it fails too, the prune stays on. In a session that holds a stored
    run there is no resend: the response goes back to the engine, and 1 toast
    in the session names the status and `/contextmon prune release`. That holds
    for the change request of the first jump too: its state is saved before it
    leaves, so the session is pruned. The hook decides the resend in its queue,
    with the state of that moment: when another request stored a run in
    between, there is no resend and no `off`.
    (P7 measured the read of the status and the second send.)
F3. 2 failures in a row of another kind (parse, write, an error) stop new jumps
    for the session, with 1 toast. The stored runs are still replaced: without
    them the full conversation would come back as 1 cold request.
F4. A pruned session that the person releases (`/contextmon prune release`)
    sends full bodies again: 1 cold request, no loss of text. P14 measures the
    case where that body is over the window.

### Guard (the owner's ruling, 2026-11-29)

**Current rule (0.2.5).** When the state file is missing or unreadable, contextmon tries the session’s transcript copy. If it still cannot apply the stored prune, it sends the engine’s request unchanged, turns pruning off for the session, shows a toast, and records the cause in a `prune-release` row. The hard guard below records the earlier design.

The owner: "if we trim once, then the session can only continue using the
trimmed session. if something happens with the trimmer, the session is blocked
until fixed."

- A session is **pruned** when its state holds a stored run and no `off`, or
  when its tag stands. A session that the person released is not pruned.
- **The rule.** In a pruned session the engine's own body goes to `next` only
  when it holds no stored run whole: a subagent's request, a side request, each
  body after a compaction. Every other body leaves with each stored run that it
  holds whole replaced, or it does not leave.
- **The answer.** A request that may not leave gets `{ deny: text }` (R11). The
  text names contextmon, the cause in 1 or 2 words, that the request was not
  sent, and `/contextmon prune release`. It holds no wording by which the
  engine knows a full window. Each refusal writes 1 `prune-block` event.
- **The causes.**

  | Cause | When |
  | --- | --- |
  | `state lost` | the tag stands, and the state file holds no run (the file or its directory is gone) |
  | `state unreadable` | the tag stands, and the state file cannot be read or parsed |
  | `tags unreadable` | the state file holds no run or cannot be read, and the tags directory exists and cannot be listed |
  | `shape` | the body is no text (R12); or it does not parse and its text holds the first or the last id of a stored run; or it holds both ids of a stored run and that run cannot be replaced (its messages form no run any more, or 2 stored runs overlap) |
  | `error` | the hook failed before it called `next` (a throw, a wrong return value, the time budget), and the body is no text or its text holds the first or the last id of a stored run; or it failed after this request saved a jump |

  With `state lost`, `state unreadable` and `tags unreadable` the hook cannot
  tell which body is free, so every model request of the session is refused, a
  subagent's too. `tags unreadable` can refuse a session that never pruned, on
  a machine where another session did: the owner's ruling goes before
  anti-goal 1 there, and the release opens the session.
- **The tag.** 1 file, `<claude config dir>/contextmon/tags/<session id>.<tool
  call id>`, with the id of the first tool call of a stored run: for the first
  stored run of the session, and for each later run that a jump stores when the
  body holds no earlier stored run (after a compaction). A jump writes the
  state file first and the tag second, both before the changed body leaves. So
  a tag stands only for a session that holds a stored run on disk. A tag that
  cannot be written does not stop the jump: the state holds the run, and each
  later request of a session with a stored run and no tag writes the tag again.
  The hook lists the tags 1 time for a session in a process. A directory that
  does not exist is an empty list, and so is a check for the directory that
  fails (it keeps a machine that never pruned open). A listing that fails is not kept: that
  request does not know the tag (`tags unreadable` when the state holds no
  run), and the next request lists again. A tool call id fits a
  tag when it is 20 to 128 letters, digits, `_` or `-`; another id is written
  as `-` (the session is tagged, and no other session finds it).
- **The `.catch` handler.** The registration carries one (R4). When the hook
  already called `next`, the handler returns that result. Else, for a model
  request, it reads the state and the tags itself and applies the rule: the
  refusal with the cause `error`, or nothing, and then the request goes on as
  in F1. So the guard holds at the first request of a process too.
- **The way out.** `/contextmon prune release`, the 1 command that opens a
  pruned session. It sets `off` to `released` for the session in memory, saves
  it in the state file, removes the session's tags, writes 1 `prune-release`
  event, and answers that the next request sends the full conversation as 1
  cold request. A state file that is unreadable is not written over: there the
  command removes the tags alone. When the save or the removal fails, or the
  state file is unreadable, the release still holds for this process, and the
  answer says that a new process can be pruned again. The command sends no model request, so it runs in a blocked
  session. The prune stays off for that session. With no stored run and no tag
  it answers that there is nothing to release.
- **What stays.** `pruneEnabled` turned off, and F3: the stored runs stay
  replaced.
- **What the guard does not hold** (the first 3 said to the owner):
  the plugin disabled, removed, without a seat, or failing while the engine
  loads it; a stored run that the body holds only in part (a rewind into a
  pruned range: the part before the rewind point leaves in full); a request on
  another route (a token count carries the conversation and reads no answer);
  a request for which the engine gives the hook no session id; 2 processes on
  1 session id (each trusts its memory).

### Forks (the owner's decision, 2026-11-29)

A fork is a copy of a conversation under a new session id. The engine names no
parent (types). Without a rule the fork would hold no stored run and send the
full text. The rule: a session takes the stored runs of other sessions that its
body holds whole. No id tells a fork from its parent or from a sibling, so the
rule holds for each of them.

- The check runs for a session that has no stored run, no `off` and no tag,
  when the tags directory holds a tag of another session. It reads each body
  that is not of the kind other, until one holds a tool call. The hook looks
  for tags of other sessions that end in the id of one of that body's tool
  calls. No such tag: the check is closed for that session in that process.
- For each session found, the hook reads its state file from disk. A state
  that is gone, unreadable or `off` gives nothing. Of the others it takes each
  stored run that forms a run in this body (the same test as for an own run)
  and that an assistant message follows (R7: the model read the results): the
  same run from 2 sessions 1 time, in the order of the body, and no run that
  overlaps one already taken. No run: the check is closed.
- The session saves those runs as its own state, then writes its tag (a tag that
  cannot be written is written again later, as after a jump), both before the
  body leaves, and writes 1 `prune-adopt` event; the rewrite goes
  on. So the first request of a fork leaves pruned and reads the cached prefix
  of its parent. The prune files stay where the other session wrote them; the
  notes name them. The rerun table is not taken. A state that cannot be saved
  means no adoption: the body leaves as the engine wrote it, and the next
  request checks again.
- Cost: until the check closes, each body of such a session is parsed 1 more
  time (58 ms for 4.7 MB, P9). With no tag of another session, nothing is
  parsed.
- A parent that is resumed after its fork pruned, and a sibling, take those
  runs the same way: 1 request that writes that part again. With
  `pruneEnabled` off this is the 1 way a session changes without a command of
  its own (anti-goal 5).

### Events

In `events.jsonl`, with the fields of today (`tokens`: the estimate of what a
jump removed):

- `prune`, with `reason` `turn-end`, `idle`, `inside` or `manual`.
- `prune-skip`, with `reason` `nothing`, `marks`, `write`, `shape` or `error`.
- `prune-status`, with `reason` `status <n>` for a pruned request refused with 400, 413 or 422.
- `prune-off`, with the reason; also when F3 stops new jumps.
- `prune-read` and `prune-rerun`, with the meaning of the 2026-11-28 design, read
  from the body: the hook checks each new tool call of a main-loop body once (by
  its id). `prune-read`: the call's input names a path under
  `contextmon/prune/`. `prune-rerun`: the same tool and input as a removed call
  (the hash and the estimated tokens of each removed call stand in the state
  file; the event carries those tokens).
- `prune-block`, with the cause of "Guard" as `reason`: 1 for each refused
  request.
- `prune-release`: the person released the session.
- `prune-adopt`, with the count of runs as `reason`: the session took stored
  runs of another session. All 3 carry `tokens` 0.

## Measure first

The first part of the plan is a measurement build (0.1.4): the hook, the
rewrite, the cache mark, the state, F1 to F4 and `/contextmon prune` as the only
trigger, and the removal of the compaction route. No automatic jump and no new
setting yet. It measures on a machine
where contextmon has a seat. The second part (J1 to J3, the settings, 0.2.0) is
planned after these rules are applied. The results stand in
`2026-11-29-context-prune-request-route-measurements.md`.

| | Question | Rule |
| --- | --- | --- |
| P1 | Does the API accept a body with whole runs removed and a note message in their place: in a finished turn, and inside a running turn with thinking on? Do the later responses still hold thinking blocks? | Refused: try the note as a text block of the message before it; still refused: keep the tool calls and replace only the result contents, and return to the owner with the lost saving |
| P2 | Which stable signal tells a main-loop request from a subagent's or a fork's (a field of the body, the tool ids of `tool.call` events)? | Pick the most direct one, and narrow the gate in the measurement build before P1, P3 and P8 (a subagent's request during a main step can take the manual flag until the second part closes the gate on that signal); none: keep the rule of "Which requests" |
| P3 | The read and write numbers of a change request and of the 2 requests after it, with the mark: for the first jump of a session, a later jump, a jump after a turn with no waiting tool message, a jump after a resume, a first jump in a session older than 1 hour, a jump with 1 kept turn over several turns, and a change request with no answer followed by the next request | A later jump that is cold: **stop**, return to the owner with the numbers |
| P4 | Does a hook without a seat see the engine's requests? | Feeds the README's seat section |
| P5 | Which requests of a compaction pass the hook, and do they qualify? What does a summary from a pruned view lose? | Report to the owner |
| P6 | After a resume: the same session id, the state file read, every stored run found (R5), and is the first request cold with no prune? | A run not found: fix the matching before the second part. The request is warm: the resume clause leaves J2 |
| P7 | Can the hook read the response status of a body it changed? What does the engine do after a 400? | Sets F2 |
| P8 | Answers after a prune: a question whose answer stands only in a removed output; 3 arms (no prune, `/contextmon prune 0`, `/contextmon prune inside` in the middle of a task), 3 kinds of question, 20 runs for each arm and kind, the fact placed where the arm's prune removes it, 1 `ANSWER:` line compared as an exact string; count the reads of the prune file | The prune arm more than 10 points under the no-prune arm: return to the owner before the second part |
| P9 | The hook's own time on a body of 400,000 tokens, with the wait behind another request in the hook's queue (it counts against the hook's 10 s) | Over 200 ms: say so and look for the cause before the second part |
| P10 | Do the engine's context reading and the compact suggestion follow the pruned size? | Feeds the README |
| P11 | The estimate (characters / 2.6) against the real token growth | Off by more than 25%: change the divisor |
| P12 | How many cache marks do bodies hold across models and request kinds? | 4 anywhere: report where; the "no jump" rule covers it |
| P13 | Which roles and block types sit between and after the tool messages of real bodies (riders), with hooks of other plugins loaded and with none? | A kind that the rider rule misses: add it or keep it in context, and say which |
| P14 | What happens when the prune turns off (F2) in a session whose full body is over the window? | Report to the owner, who decides if F2 may turn the prune off there |
| P15 | After a prune that removes the result of a tool search, do the tools that it loaded stay callable? | No: a run that holds such a result is left out |
| P16 | Where does a person's text inside a running turn sit in the body: the comment of a refused tool call, and a prompt sent while the turn runs? Does it stay in the sent body after `/contextmon prune inside`? | A text that leaves with a run: keep it in the note, or leave such a run out, and say which |

## Known limits

- An image or document block in a removed tool result is not saved: the file
  holds text.
- Thinking blocks of removed steps are not saved.
- The first tool call of a body stays in context with its input; only its
  result is replaced.
- The automatic jumps need the engine's turn line, which the engine writes on
  its first-party route only (not behind another base URL, not with the
  attribution opt-out). On another route only `/contextmon prune` jumps.
- With the prune on, the engine counts the pruned size while its stored
  conversation grows. A lost or unreadable state file blocks the session
  ("Guard"). After `/contextmon prune release` the full conversation is sent
  again; over the window that request fails. Not measured.
- A prune file is written in 1 piece, and the engine refuses a write over 4 MiB:
  a jump that large fails as a write failure. P9 notes the largest file.
- Riders stay in context. P13 measures their share of the tokens; the second
  part decides if a kind of rider can leave with its run.
- A compaction after a prune makes its summary from the pruned view: a fact that
  stood only in a removed result is not in it (P5: 0 of 3 against 3 of 3 with
  no prune). The summary names the prune file.
- A release (`/contextmon prune release`) sends the full conversation
  again as 1 cold request (P14: 347,838 tokens written in the test session).
- The note line of an agent call no longer carries the agent's id; the id is in
  the call's output in the prune file.
- A person who exports or resumes a session gets the full text; only the model
  reads the pruned view.
- A note can outlive its file (retention). The session then runs the tool again.
- A fork takes the stored runs of its parent ("Forks"). It takes none when the
  parent's tag or state file is gone, when the parent was released, or when the
  first tool call id of the run fits no tag: the full text is then sent again
  and the next jump prunes it.
- What the guard does not hold: the list in "Guard".
- A blocked session with the cause `state lost` or `state unreadable` refuses
  the requests of its subagents too. What the engine shows for a refused
  subagent or compaction request: not measured before Task 11.
- A released session stays unpruned to its end.
- A refused first jump (the API answers 400 to the first pruned body) leaves a
  pruned session that the person must release: F2 sends no full body there.
- A tag leaves only by a release. A person who deletes a prune directory
  deletes the tags of that session with it (`tags/<session id>.*`); else a
  resume of that session is blocked with `state lost` until its release.
- A fork does not log `prune-rerun` for the calls of the runs it took.
- The replay does not model answer quality, subagents, or a miss that a prune
  causes after the change request.
- The saving sits in long sessions: 10% of the sessions hold 86% to 89% of it.

## Seat (README)

The prune needs contextmon where it sees the engine's requests (R3, P4). The
README keeps its seat section and says: without that, the hook never runs and
the prune does nothing; the compact suggestion works as before. P4 (measured):
with no seat `/contextmon prune` still answers that the next request prunes;
the second part makes the command say when the hook saw no model request in
the session.

## Tests

- Pure functions: turns and runs of a body, the candidates of J1, J2 and J3 for
  each setting, the estimate, the note and file text from body blocks, the
  replacement of a stored run (byte-equal across 2 bodies), the position of the
  cache mark before and after a jump, a body with 4 marks, a body whose first
  message is a string or an array (R5), a run the body no longer holds.
- Flow, with the test engine: a request of another origin, method, URL or loop
  leaves untouched; `pruneEnabled` off leaves the body byte-equal; each jump at
  its condition and not under it; 1 jump in a request; the state file written
  before `next`; a failed write gives no jump; F2 and F3 turn the prune off;
  `/contextmon prune` jumps once; a reload reads the state.
- `settings.test.ts`, `config.test.ts`, `command.test.ts`: the 5 new keys.
- The guard: for each cause the hook answers `{ deny }`, `next` is not called
  and 1 `prune-block` event is written; a body with no stored run passes as the
  same object; a session with no stored run and no tag is never refused
  (apart from `tags unreadable`) and keeps F1 and F2; a jump of another request
  stops the resend of F2; a failure after a saved jump is refused; a state write that fails leaves no tag; no resend after a
  refused body in a pruned session; the `.catch` handler, and that the
  registration carries it; `/contextmon prune release` in each state; a fork
  takes the runs, and a lost state of the other session gives nothing.
- The tests of the removed compaction route leave with it.

## Left to the builder

File names and the split across files; the wording of toasts and the README;
how the body is walked without a second parse; the retention of state files
(with the prune files).

## Version

0.1.4 for the measurement build, 0.1.5 for the note's role and the mark on a
string message (after P1), 0.2.0 for the release. Ship as CLAUDE.md says.
