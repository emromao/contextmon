# Context prune: design

Status: the "Measure first" step ran on 2026-11-29 with build 0.1.3; its results
are in `2026-11-28-context-prune-measurements.md`. The second part waits for the
operator's decision. Built on Claude Code 2.1.332. Two critics read the
first draft on 2026-11-28; their findings are folded in.

## Intent

A long session spends most of its context on tool calls and tool outputs that the
session no longer reads. contextmon removes them, automatically, when the answer
they led to has arrived. The person's prompts and the model's final answers stay
as written. The removed text goes to a file that the session can open again.

Why: every later request re-sends the whole context. In a replay of 30 days of one
operator's transcripts (1,703 sessions, 13,298 turns, 84,213 requests), tool calls
and tool outputs were 86.5% of the conversation text; prompts 9.0%, final answers
4.2%, model text between tool calls 0.4%.

## Terms

- **Step**: 1 model request of the main loop: an assistant message with tool calls,
  and the tool results that answer it.
- **Turn**: everything from a prompt to the final text answer. A turn has 0 or more
  steps.
- **Tool message**: an assistant message with at least 1 tool call, or a user
  message with at least 1 tool result.
- **Prune**: 1 operation that replaces tool messages with notes.
- **Seat**: a place in the `prepend` or `append` tier of the engine's hook chain.

## Goals

1. Automatic: no question to the person, no model request.
2. The count runs over a sequence of turns: tool messages wait, across turns, until
   their estimated size passes a threshold. 1 large turn passes it alone.
3. Every prompt and every final answer stays byte for byte.
4. No text is lost: each prune writes the removed text to 1 readable file, and the
   context keeps 1 line for each removed tool call. (Images: see "Known limits".)
5. Its own switch, off by default. The compact suggestion keeps its behaviour.

## Non-goals (this version)

- A summary that a model writes; a merge of prompts or answers.
- A choice of which tool calls to keep (by relevance, by size, or "the newest
  turn stays").
- A prune inside a running turn: the engine compacts only between turns.
- Subagent transcripts, headless sessions.

## Anti-goals

1. **A failed prune must never become a full compaction.** The prune starts a real
   compaction; when contextmon's hook does not answer it, the engine's core would
   summarize the whole conversation. Every failure path ends in "nothing changed".
2. A prompt or a final answer is never changed, moved or dropped.
3. A prune never changes a message that an earlier prune already settled: only
   positions that still hold tool messages change.
4. With the prune off, the compact suggestion (reminders, dialog, Workflow gate,
   its compaction) behaves exactly as in 0.1.2. With it on, it changes only as
   "Working with the compact suggestion" says.
5. A prune never repeats without end: failures are counted and turn it off.
6. contextmon names no other plugin, host, user, forge or home path (CLAUDE.md).

## Constraints: what the engine does (measured on 2.1.332 unless marked)

C1. Only a seated mod can answer a compaction. The engine's built-in guard mod
    sits in `prepend` and sends `session.compact` past the `user` tier (the debug
    log says the event was "bypassed ... (tier user); beneath runs"). Hooks in
    `append` receive the event.
C2. A mod gets a seat through `prependPlugins` / `appendPlugins`: in managed
    settings on a machine that has managed settings; in user settings only on a
    machine with none (the key is ignored in project, local and `--settings`).
C3. `$.session.compact()` leaves the caller's own `session.compact` hook out of the
    chain (debug log: `session.compact nested in <caller>`).
C4. `$.command.run({ command: 'compact', args })` runs a real `/compact`: queued,
    run once the session is idle, and the caller's own hook is in the chain. It
    rejects inside a hook the turn waits on, past a Stop, or past a host's limit
    (types), so it is called from `$.clock.after`. The transcript shows a
    `/compact <args>` line.
C5. A `session.compact` hook may return `{ messages }` in core's place. A message
    passed back with its engine `handle` "stands as the engine has it"; one without
    is built from `role`, `text` and tool blocks (types). It may return `{ skip }`:
    the conversation stays as it is and one line says why (types).
C6. The hook reads each tool call's `tool`, `input` and `text` (the result's text
    blocks joined), and each message's `text` (types). Hidden thinking and image
    blocks are not in that shape. A user message can hold text beside tool
    results: a prompt or notification folded into a running turn (reference).
C7. A hook has 10 s of its own time per dispatch; `$` calls and `next` do not
    count. Past it, or when it throws, its `.catch` handler is asked (1 s), else
    `next(e)` runs in its place (types). For this hook, `next(e)` is the full
    compaction of anti-goal 1.
C8. A headless session refuses `$.session.compact`. `$.command.run` works there:
    a headless `/contextmon prune` pruned (measured, M15).
C9. Core compaction is cold for the conversation: after one, cache read fell from
    56,420 to 16,071 tokens and the next request wrote 32,592. The 16,071 is the
    system prompt and tools, which stayed cached.
C10. A classic `PreCompact` hook gets `trigger` and `custom_instructions` and can
    block a compaction; core then answers `{ skip }`. Classic hooks run as core,
    beneath every hooks module. A blocking hook that itself fails is skipped
    (types).
C11. After any compaction, `$.session.usage().context` has no `tokens` and no
    `percent` until the next response (types). contextmon's `context()` reads
    that as 0%.
C12. `$.session.messages()` returns the newest 4,096 entries (types). Whether
    `e.messages` of the hook has the same limit: unknown. It also returns the
    messages a prune removed (measured, M12).
C13. The reference says of a compaction that "the prefix starts over", and that
    tools loaded on demand stay declared "until a compaction". After a
    hook-answered compaction a tool loaded on demand was called again with no
    reload (measured, M11).

Measured on 2026-11-29 (the measurements file): the first hook-answered
compaction of a session is cold for the messages, as C9, and the second read the
kept prefix from the cache; the engine adds about 400 tokens net; the screen
shows the `/compact` line and a "Compacted" line.

## Approaches

**A. One plugin (chosen).** contextmon starts the compaction with
`$.command.run({ command: 'compact', args: MARKER })` and answers it in its own
`session.compact` hook when `e.instructions` is the marker. Smallest: no second
plugin, no signal between plugins. Trade-offs: each prune shows 1 `/compact` line;
the two halves (C1 for a seated hook, C4 for the caller's hook in the chain) were
measured separately, not together.

**B. Two plugins (fallback).** A second small plugin calls
`$.session.compact({ instructions: MARKER })`; contextmon, a different plugin,
stays in the chain and answers. This full path was measured. Costs: a second
plugin to install and enable, a signal between the two.

Rejected:

- A proxy that rewrites requests on the wire: works only where such a proxy exists.
- Keys typed into the terminal by an outside tool: a dependency.
- A model-written summary for each prune: a model request and seconds per prune;
  the operator chose "the answer as written".
- A cut of large tool results when they are appended: the model then never reads
  the full output. A different feature.
- A prune only when the prompt cache has expired anyway: it never costs a cache
  rewrite, but it waits for an idle period, and the tool messages travel with
  every request until then. It is the fallback if M2 finds the cache cold.

The operator left the choice to the designer; A is the designer's call. The plan
moves to B only if measurement M1 fails.

## Behaviour

### Settings

| Key | Type | Default | Range and meaning |
| --- | --- | --- | --- |
| `pruneEnabled` | bool | false | on: the prune runs; independent of `enabled` |
| `pruneThresholdTokens` | int | 20000 | 1000-500000: estimated tokens of waiting tool messages that start a prune |

Both appear in `/contextmon config`, the status line of `/contextmon`, the README
table and the stable interface. The default threshold is a placeholder, the
designer's call; M2 and M3 set the released value.

### When a prune starts

In the existing `turn.complete` hook, after `next(e)`, for the main loop only.
All of these hold:

1. `reason` is `answer`, the session is interactive, `pruneEnabled` is true, and
   the prune is not turned off for this session (see G4).
2. No prune is queued or running (1 in-flight flag).
3. No compaction of the compact suggestion is pending for this turn. If one is,
   it runs and the prune does nothing: the full compaction removes the tool
   messages anyway.
4. No agent is `running` or `pending` (`$.agent.list()`, the check the Compact
   dialog already makes): a prune would remove the calls that hold their handles.
5. The estimate of the waiting tool messages is at or over
   `pruneThresholdTokens`. Estimate (designer's call): over `$.session.messages()`,
   the characters of every tool message (its text, each tool call's input as JSON,
   each result's `text`), divided by 4. No state is kept: an earlier prune removed
   its tool messages, so what is still there is what waits. This read runs after
   `next(e)` and must not delay the other `turn.complete` hooks (M12 decides
   whether it holds or a baseline from `$.session.usage()` replaces it).

Then, from `$.clock.after(0, ...)`: `$.command.run({ command: 'compact', args:
MARKER })`. `MARKER` is the fixed text `contextmon-prune`.

The count does not reset at a final answer. It ends at a prune or at any other
compaction.

A person who types `/compact contextmon-prune` gets a prune now, under the
threshold too. That is accepted, not a feature to document.

### The manual command

`/contextmon prune` starts 1 prune now: conditions 2 to 4 above, no threshold,
no `pruneEnabled`. It is the only trigger of the measurement build, so a session
where nobody types it behaves as 0.1.2. It stays in the released version
(designer's call).

### What the hook answers

The existing `session.compact` hook gets a first branch: main loop, `trigger` not
`precompute`, and `e.instructions?.trim() === MARKER`. Every other compaction
takes the existing path unchanged.

The command is queued, so the world can change between the trigger and the hook.
The branch checks again and returns `{ skip }` when a compaction of the compact
suggestion is pending or taken, when an agent is running or pending, or when
`e.messages` holds 4,096 entries or more (C12, until M13 clears it).

Then, over `e.messages` in order:

- A message that is not a tool message is **kept**: passed back as received, with
  its `handle`.
- Each longest run of neighbouring tool messages is **replaced by 1 note**: a
  message the hook builds, at the run's place.
- A removed user message with text of its own (C6): that text stays in context,
  as a built user message right after the note. It can be the person's words.
- No tool message at all: `{ skip: 'nothing to prune' }`.

The hook does not call `next` in this branch, so core makes no summary request.
It does not touch the compact suggestion's state or its Workflow gate mark.

### The note

```text
[contextmon prune: 3 tool calls removed here. Full text: <dir>/p2.md]
r1 L12-53 Bash: list files in xyz
r2 L60-2370 Bash: tomcat logs 09:00 to 10:00
r3 L2380-2392 AskUserQuestion: "Which directory?" -> "abc"
```

- 1 header line with the absolute path of the prune file.
- 1 line for each removed tool call: a reference `rN` (numbered within the file),
  the line range of its section in the file, the tool name, and a short text.
- Short text (designer's call): `input.description` when it is a string; else the
  first string value among `file_path`, `path`, `pattern`, `command`, `url`, `query`;
  cut to 80 characters. For a question to the person, the question and the answer
  from the result text, cut to 200 characters: the person's decision must stay in
  context. For an agent call, the line also keeps the agent's id.
- The role of the note message (`user` or `assistant`) and any wrapper tag are
  left to M4: the shape that the engine accepts and that the model reads as
  harness information, not as the person's words.

### The prune file

1 file for each prune: `<claude config dir>/contextmon/prune/<session id>/p<N>.md`,
`N` the first free number. The session id is checked as `cache.ts` checks it
before it enters a path. It holds every removed run in order:

```text
# contextmon prune p2 · session <id> · <ISO time>

## text
I check the logs first.

## r1 Bash: list files in xyz
input: {"command":"ls -la xyz","description":"list files in xyz"}
output:
...the result as the model read it...

## user text
...text of a removed user message, also kept in context...

## r2 Bash: tomcat logs 09:00 to 10:00
...
```

- `## text`: the text of a removed assistant message (model text between steps).
- `## rN ...`: 1 tool call, its input as JSON and its result text. The note's line
  range covers this section, so 1 Read call with offset and limit opens it.
- The directory is created with mode 0700 before the first write (`$.fs.write`
  takes no mode); the text is as sensitive as the transcript. The file is written
  with `$.fs.write`, not through a process argument.
- The file is written before the hook returns. A prune that ends in `{ skip }`
  removes the file it wrote.
- Old prune directories are removed at session start: after 30 days, or after
  the person's transcript retention when contextmon can read it and it is
  shorter (designer's call).

### Guards (anti-goals 1 and 5)

G1. The whole branch runs in try/catch; any error (the file write included)
    returns `{ skip: <reason> }`.
G2. The hook has a `.catch` handler: for the marker it returns `{ skip }`, for any
    other compaction `next(e)`. It covers a throw outside G1 and the 10 s budget.
G3. hooks.json gains a classic `PreCompact` command hook. It blocks only when the
    input's `custom_instructions` is exactly the marker; on any other input, and on
    any error of its own, it allows. When contextmon's module answers, core is
    never asked and this hook does not run. When the module is not seated, not
    loaded or skipped, core runs, the hook blocks, and nothing is compacted. It
    runs for every compaction of core, with the prune on or off. Residual risk:
    the engine skips a blocking hook that fails or times out (C10); M5 measures
    that case.
G4. Each attempt has an outcome, held in `$.state` for the session (a reload
    clears module variables): **stood**, **nothing**, or **failed** (the hook did
    not answer, `$.command.run` rejected, or a skip for `write`, `error`, `budget`,
    `busy` or `size`). 2 failed attempts in a row turn the prune off for this
    session, with 1 toast that names the reason. A hook that never answers reads
    as "the prune needs a seat".

### Working with the compact suggestion

- The prune runs at turn end only. The Workflow gate and the reminders measure
  the context at their own moments and so see the pruned context.
- A yes in the Compact dialog wins over a prune at the same turn end, at the
  trigger and again in the hook.
- A prune leaves the suggestion's state and gate mark as they are (the existing
  hook resets them after a compaction; the marker branch returns before that).
- **One edit to existing code.** After a prune the context reading is absent
  (C11). Today `armLine` reads that as 0%, turns an armed state idle, and sends a
  fresh reminder one prompt later whatever the growth. So after a prune stood, and until the next reading, `armLine` treats an
  absent reading as "no reading" and changes nothing. Without a prune it reads
  0% as before: a contextmon without a seat never hears a core compaction (C1),
  and that 0% is what turns its armed state idle.
- Expected visible effect: the context grows slower, so reminders and the dialog
  come later.

### Events

New event names in `events.jsonl`, same fields as today (`tokens`: the estimate of
what was removed, or of what waited):

- `prune`: a prune stood.
- `prune-skip`: with `reason` `nothing`, `write`, `error`, `budget`, `busy`, `size`,
  `pending`, `rejected` or `unanswered`.
- `prune-off`: G4 turned the prune off for the session.
- `prune-read`: a tool call of the main loop whose input names a path under
  `contextmon/prune/`.
- `prune-rerun`: a tool call of the main loop with the same tool and input as a
  removed call (a set of hashes per session).

`prune-read` and `prune-rerun` together give the rate at which a session needs
removed output again. The only number so far is weak: in the replay, 33 of 184
sessions with a full compaction later read their own transcript. Both events
count only a session that asks for removed output. A model that does not know
what it lost asks for nothing and answers worse, so M15 measures the answers.

## Measure first

The first part of the plan builds the marker branch, guards G1 to G3 and the
manual command `/contextmon prune`: no automatic trigger and no setting yet. It
measures on a machine where contextmon is seated, with `claude --debug`. A seat
is given to the installed plugin only, so this build is installed the normal
way (Ship in CLAUDE.md). The automatic trigger, the settings and G4 are the
second part, planned after the rules below are applied.

| | Question | Rule |
| --- | --- | --- |
| M1 | Does contextmon's own hook answer a compaction it started with `$.command.run`? Which `trigger` does it see? When does `$.command.run` settle against the compaction (G4 needs it)? | No answer: approach B |
| M2 | After a prune, does the next request read the kept prefix from the cache? Measure the 1st and the 2nd prune of a session, with MCP servers and on-demand tools loaded. | Cold: **stop**. The second part is not built; return to the operator with the numbers. The operator's order of fallbacks (2026-11-28): first the engine's rewind, if a plugin can drive it; then a prune at cache expiry |
| M3 | How many tokens does the engine add after a hook-answered compaction (session-start hooks with source `compact`, re-attached files, reminders made again)? | Set the default so that a prune removes at least 4 times that |
| M4 | Which note shape does the engine accept, and does the next request succeed (two neighbouring messages of one role, a kept answer whose tool steps are gone)? | Pick the accepted shape |
| M5 | Does G3 stay silent when the module answers, block when the module is skipped (load the build unseated once), and what happens when its command fails? | G3 must hold before release |
| M6 | What does the person see: the `/compact` line, a "compacted" notice, folded scrollback? | Report to the operator; the operator decides whether it is acceptable |
| M7 | Does a 400,000-token prune stay inside the 10 s budget? | No: skip over a size limit |
| M8 | Does a prune change the session id or the transcript file? | Feeds the file path |
| M9 | Is the context reading absent after a prune, and does the `armLine` edit hold? | Confirms C11 |
| M10 | After a prune, does an edit of a file read before it still work without a new read? | No: say so in the README; count it in M3 |
| M11 | Do tools loaded on demand stay loaded after a prune (C13)? | No: count the reload in M3 |
| M12 | After a prune and after a full compaction, does `$.session.messages()` still return removed messages? What does the read cost at 400,000 tokens? | Yes, or slow: the estimate becomes the growth of `$.session.usage()` since a stored baseline |
| M13 | Is `e.messages` limited to 4,096 entries? | Yes: the size skip stays; no: remove it |
| M14 | Does the `/compact` run raise `turn.start` or `turn.complete` for contextmon's own hooks? | Yes: guard them against the marker run |
| M15 | After a prune, does the model still answer a question whose answer stands only in a removed tool output? 2 arms (prune, no prune), 3 runs for each question, 1 `ANSWER:` line compared as an exact string; count the runs that read the prune file. | The prune arm is more than 10 points under the no-prune arm (designer's call): the second part is not built; return to the operator with the numbers. The candidates then: "the newest turn stays", or the removed text that matches the next prompt is added to that prompt |

## Expected gain

From the replay, with the rule "prune 1 turn when its tool steps pass the
threshold". Cost units: input 1, cache read 0.1, cache write 1.25. Limits of this
table: the multi-turn count of this design was not replayed (it triggers at
least as often); a 1-hour cache write costs 2, not 1.25; and the cold column
understates long sessions, because a cold prune rewrites all the kept context,
not only what waited.

| Threshold | Prunes per day | Saved, cache warm | Saved, every prune cold |
| --- | --- | --- | --- |
| 5,000 | 137 | 31.4% | 4.6% |
| 10,000 | 82 | 27.3% | 11.9% |
| 20,000 | 38 | 20.4% | 13.9% |
| 40,000 | 12 | 11.7% | 9.9% |

A hook-answered prune makes no model request. Its costs are the tokens of M3,
the rewrite of the messages after the first replaced run, and a later read-back.
If the cache is cold, a prune of R tokens that keeps K tokens pays back only
after about 19 x K / R later requests (1-hour cache); that is why M2 stops the
release.

## Known limits

- An image or document block in a removed tool result is not saved: the file
  holds text. The README says so.
- Hidden thinking of removed steps is not saved.
- The newest turn is pruned with the others: a follow-up question about output
  just shown needs 1 read of the prune file. `prune-read` and `prune-rerun` show
  how often; "the newest turn stays" is the answer if the rate is high.
- A note can outlive its file (retention). The session then runs the tool again.
- A mod seated above contextmon that rewrites `instructions` defeats the marker.

## Seat (README)

The prune needs contextmon in the `append` or `prepend` tier (C1, C2). The README
gets a section with both ways (managed settings; user settings on a machine
without managed settings) and says that without a seat the prune turns itself
off (G4) and the compact suggestion works as before.

## Tests

- Pure functions (in the style of `rules.ts`): which messages are tool messages,
  runs to notes, a removed user message's text kept, the note text, the file text
  with correct line ranges, the estimate, the short text of a tool call.
- Flow, with the test engine: each trigger condition off in turn, 1 prune in
  flight at most, the dialog's yes wins at the trigger and in the hook, the busy
  skip, the marker branch returns kept messages with their handles and does not
  reset the suggestion's state, every failure returns `{ skip }` and removes its
  file, G4 turns the prune off after 2 failures, a compaction without the marker
  takes the old path, `armLine` with an absent reading changes nothing.
- The PreCompact command: blocks the exact marker, allows everything else and bad
  input.
- `settings.test.ts`, `config.test.ts`, `command.test.ts`: the 2 new keys.

## Left to the builder

File names and the split of the new code across files; the exact wording of the
note header, toasts and README; the retention mechanism; how `N` is found; how
the PreCompact command matches the marker without a new dependency.

## Version

0.2.0 for the release. The measurement build of "Measure first" ships as 0.1.3. Ship as CLAUDE.md says.
