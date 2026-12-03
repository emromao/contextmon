# Context prune: measurements

Run on 2026-11-29 (UTC) with build 0.1.3, installed and seated (tier `append`),
on Claude Code 2.1.332, model Opus 5.5, 1-hour cache, MCP servers and on-demand
tools loaded. The session ran the script of the plan (T1 to T7, P1 to P3), then 1
full `/compact` and a 4th prune. Numbers come from the transcript's `usage`
rows, the debug log and `events.jsonl`. The spec's rules are in "Measure first".

## Results

| | Value | Evidence | Outcome |
| --- | --- | --- | --- |
| M1 | The hook answers. `trigger=manual`. `$.command.run` settles after the compaction. | `prune hook: trigger=manual messages=27 calls=15 ms=45`; `session.compact (manual): a hook's 11 messages stand (...); core never ran`; `prune command settled ms=681`, 624 ms after the hook's line | Approach A holds |
| M2 | 1st prune: cold for the messages. 2nd prune: warm. | Next request after P1: cache read 16,069, cache write 32,948 (before P1: read 47,578, write 1,819). After P2: read 47,518, write 5,749 (before P2: read 68,811, write 501) | Mixed: see "M2 in detail" |
| M3 | The engine added about 421 tokens net at P1. | P1: 49,731 before, 49,019 at T3, event `tokens` 1,133. P2: 69,583 before, 53,269 at T6, event `tokens` 8,211 | Small; see "The estimate" |
| M4 | The note shape is accepted. | T3 and T6 answered `ok` with no API error; at T7 the model opened lines 13 to 16 of `p2.md` from a note entry and quoted its first line | No flip of `NOTE_ROLE` or `wrapNote` |
| M5 | G3 is silent when the module answers, blocks when the module is skipped, and is skipped when its command fails. | P1 and P2: no `PreCompact` line (core never ran). The installed build loaded in tier `user`: `PreCompact:manual [...] completed with status 2`, `Compaction blocked by PreCompact hook`, 0 `compact_boundary`. A guard made to exit 1: core compacted | G3 holds; a guard that cannot run stays the residual case |
| M6 | 4 lines on the screen, then the notes in the scrollback. | See "The screen" | For the owner to judge |
| M7 | 45 ms and 42 ms in the hook at 27 and 41 messages; the command settled in 681 ms and 662 ms. | The 2 debug lines of M1, for P1 and P2 | Not measured at 400,000 tokens: open |
| M8 | Same session id, same transcript file. | 1 `.jsonl` file with the same name before P1 and after 2 prunes and 1 full compaction | The file path is stable |
| M9 | The context reading is 0% after a prune, until the next response. T3 carries no reminder line. | `/contextmon` after P1: `Context 0%`; the T3 user row is `say ok` only | Confirms C11 |
| M10 | Works. | T4: "The edit replaced `apple` with `pear` in `x.txt` 1 time, with no new read of the file." | No README line needed |
| M11 | Works, with no reload. | T4: "Both calls worked, and NO tool reload was needed." | No reload cost in M3 |
| M12 | Yes: `$.session.messages()` still returns removed messages. The read took 5 to 8 ms. | `prune start: rows=27 toolRows=19` (P1), `rows=68 toolRows=38` (P2), `rows=97 toolRows=38` (P3), `rows=107 toolRows=41` (after the full compaction) | The estimate becomes the growth of `$.session.usage()` since a stored baseline |
| M13 | Not measured. | No session past 4,096 entries exists | The size skip stays |
| M14 | None. | The debug log has no `turn.start`, `turn.complete` or `prompt.submit` dispatch line between a prune's start and its `settled` line (read from the engine's own dispatch lines, with no scratch plugin) | No guard needed |
| M15 | Prune arm 3 of 3, no-prune arm 3 of 3: 0 points apart. | 6 headless runs, 1 question (a code word on line 24 of a 41-line command output), the `ANSWER:` line compared as an exact string. 2 of the 3 prune runs read the prune file; 1 answered with no read | Inside the 10 points |

## M2 in detail

The request's system and tools part did not change at either prune (the same
shape hash in every request of the session). The difference is in the messages.

- 1st prune. The next request read 16,069 tokens and wrote 32,948. The session's
  first request read 14,248 and wrote 31,168, and C9 gives 16,071 and 32,592 for a
  core compaction. So the 1st prune wrote every message again, as a core
  compaction does. Its first replaced run sat directly after the first prompt.
- 2nd prune. The next request read 47,518 of 53,269 tokens and wrote 5,749. The
  read covers the conversation up to the first run that P2 replaced (in T4); the
  5,749 are the messages after it, the rewrite the design expects.
- Likely cause of the 1st (not proven): at a compaction the engine runs the
  session-start hooks again with source `compact` and replaces the attachments
  of the session's start by their output, so the head of the message list changes
  once. At P2 the 5 attachments had the same sizes as at P1 and the head was read
  from the cache.
- What follows. A prune pays 1 full rewrite of the kept context at the first
  compaction of a session, and only the rewrite after the first replaced run from
  then on. A session-start hook whose `compact` output differs from run to run
  makes every prune cold on that machine.
- By the plan's rule (T6 decides) M2 is warm. The 1st-prune cost was not in the
  expected-gain table.

## The estimate

The event's `tokens` was 1,133 at P1 and 8,211 at P2, but the context fell by
16,314 tokens across P2. The estimate under-counts by about half here, or the
engine also dropped hidden thinking of the removed steps. Not separated.

After a prune the transcript gains: the `compact_boundary` row, the notes, the
`/compact` command rows, 4 `SessionStart:compact` hook rows and 1 additional
context row (17,519 bytes of rows on this machine; they replace the rows of the
session's start).

## The screen

```text
> /contextmon prune
  contextmon: the prune is queued.
> /compact contextmon-prune
  Compacted (ctrl+o to see full summary)
```

Each note then shows in the scrollback as a `<system-reminder>` block: the
header line with the prune file's path, then 1 line for each removed call
(`r13 L79-82 <tool>: <short text>`). The status line shows 0 context until the
next response. A prune with no work prints `Not compacted · nothing to prune`.

## Other facts

- A headless session runs the prune: `/contextmon prune` sent to a resumed
  headless session wrote a `prune` event (C8).
- The session ran its tools through a scripting tool that returns little text, so
  the removed output was small (prune files of 5,680 and 33,958 bytes). Larger
  prunes, and M7 at 400,000 tokens, are not measured.
- After the full `/compact`, the summary referenced the prune file `p2.md`.
