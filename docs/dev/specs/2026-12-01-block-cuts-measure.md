# Block cuts: a measurement build

Status: released in 0.2.7 after the measurement. Each rule sits behind its own config key, default off. Changes after the measurement: an image in the first prompt of a session, or in the first prompt after a compaction, stays; in a system message, a repeated part under 40 chars stays. The README holds the current limits.

## Goal

The prune replaces runs of tool calls. Six kinds of text stay in the request and repeat in every later request. This build adds one rule per kind, so that a test session can measure each rule alone: the tokens it saves, and whether the model gets the text back when it needs it.

## Wire shapes (captured 2026-12-01 from live requests and transcripts)

- Image: a block `{type:"image", source:{type:"base64", media_type:"image/png", data:"..."}}` in a user message, beside a text block that holds `[Image #1]`. The engine keeps no copy of a pasted image on disk.
- Subagent result: a user message whose text starts with `<task-notification>`. Tags in order: `task-id`, `tool-use-id`, `output-file`, `status`, `summary`, `note`, `result`, `usage`. The result text is between `<result>` and `</result>`. The content is a string or a 1-element text array.
- Skill body: a text block that starts with `Base directory for this skill:`. It sits in the user message that holds the tool results of the call that loaded it (block index 1 to 3), so the prune keeps it as a kept block of the note.
- Restored file: after a compaction the first user message starts with `This session is being continued from a previous conversation`. A user message then holds pairs of text blocks: `<system-reminder>
Called the Read tool with the following input: {"file_path":...}` and `<system-reminder>
Result of calling the Read tool:
...`. The same pair also appears in the middle of a session, for a file the user attached.
- Repeated reminder: a text block that starts with `<system-reminder>`, byte-identical to a later block.
- Repeated section: a role `system` message (string content) that holds the same `## <name>` section 2 or more times.

## Config keys

All bool, default false, all need `pruneEnabled`:

| Key | Rule |
| --- | --- |
| `pruneImages` | old images go to a file |
| `pruneAgentResults` | old subagent results go to the prune file |
| `pruneSkills` | old skill bodies go to the prune file |
| `pruneRepeats` | an older copy of a repeated reminder is removed |
| `pruneRestoredFiles` | the file text restored after a compaction is removed |
| `pruneRepeatSections` | a repeated section of a system message is removed |

The keys show in the settings that `/contextmon` prints. The `/contextmon config` dialog keeps its 12 questions: the new keys are set in the file.

## Stored cuts

A new module `plugin/hooks/cuts.ts`. The prune state gains an optional list `cuts` (a state file without it reads as an empty list):

```ts
type StoredCut = { key: string; nth: number; kind: 'image' | 'agent' | 'skill' | 'repeat' | 'file'; note?: string }
```

- `key`: `<kind>:<length>:<hash>`. The hash is the FNV-1a of `reads.ts`, over the block text. For an image: over the first 2048 and the last 2048 characters of the data, and the length is the data length.
- `nth`: the zero-based number of this candidate among all candidates with the same key, in scan order. A skill loaded again after its body was cut has a higher number, so it stays.
- `note`: the text that stands in for the block. A `repeat` cut has none: the block is removed.

### Apply

`applyCuts(messages, cuts)` runs on every main-loop request, as the last step of the rewrite, after the stored runs are replaced and the cache marks are set. It scans the user messages in order and each top-level block in order (string content counts as 1 text block), finds the candidates, and applies the stored cut whose key and number match.

- It never changes the number of messages and never removes the only block of a message.
- A replaced block keeps its `cache_control`. A block with `cache_control` is never removed.
- It copies what it changes: the request object of the engine stays as it was.
- A request with any stored cut applied is sent rewritten, also when no stored run fits.
- Subagent requests get no stored cuts. Release (`off: 'released'`) also stops the cuts.

### Candidates

| Kind | A candidate is | The cut |
| --- | --- | --- |
| `image` | an image block with a base64 source in a user message | a text block with the image note |
| `agent` | a text that starts (after leading space) with `<task-notification>` and holds 1000 or more characters between the first `<result>` and the last `</result>` | the result text is replaced, the other tags stay |
| `skill` | a text block that starts with `Base directory for this skill:` | a text block with the skill note |
| `file` | a text block that starts with `<system-reminder>
Result of calling the Read tool:` | a text block with the file note |
| `repeat` | a text block that starts (after leading space) with `<system-reminder>`, is no `file` candidate and does not start with `<system-reminder>
[contextmon prune:` | the block is removed |

Note texts (`<file>` is the prune file of the jump, `b<n>` its section):

- image: `[contextmon prune: an image was here. It left the context; read <image path> to see it again.]`
- agent: `[contextmon prune: the result left the context; read <file> (section b<n>, lines L<a>-<b>) to get it back.]`
- skill: `[contextmon prune: the text of the skill in <base directory> was here. It left the context; load the skill again when you need its rules, or read <file> (section b<n>, lines L<a>-<b>).]` The base directory is the rest of the first line of the block.
- file: `<system-reminder>
[contextmon prune: the file text left the context; read the file again when you need it.]
</system-reminder>`

### When a new cut is made

**At a jump of the main loop** (`manual`, `turn-end`, `idle`; never `inside`), for the kinds `image`, `agent`, `skill`, `repeat` whose key is on. The range is in the message list after this jump's runs are replaced: from the first message this jump changed, up to the start of the oldest turn that this jump leaves whole (a kept turn or the open turn). The request already writes this range to the cache again, so a cut here adds no cache write. Messages before the range stay as they are.

- `repeat`: a candidate in the range is cut when a text block with the same text stands later in the message list, in a user message. The newest copy always stays.
- `agent` and `skill`: the removed text goes into the prune file of the jump, after the tool sections, as `## b<n> <kind> <label>` (label: the `summary` tag, or the base directory). The file is still written in one piece.
- `image`: the image goes to `<claude config dir>/contextmon/prune/<session id>/i<N>-<n>.<ext>` (`N`: the prune number; ext from the media type: png, jpg, gif, webp; another media type is not cut). Write it before the state. A failed write skips that cut. Use the engine's file API from the generated types in `plugin/.claude-plugin/types/`; when it writes text only, write the base64 text to a temp file in the same folder and decode it with `base64 -d` through `$.process.run` with the `RUN` options, then remove the temp file.
- Image blocks inside the tool results of a run that this jump removes (with `pruneImages` on): the same file write, and the prune file line reads `[image: <image path>]` in place of `[image]`. No stored cut: the run note covers it.
- The new cuts are saved in the state with the runs of the jump, in the same write.

**At the first request after a compaction**, for the kind `file` with `pruneRestoredFiles` on: a main-loop request with no assistant message, whose first user message text starts with `This session is being continued from a previous conversation`. Every `file` candidate in the request is cut, and the state is saved before the request goes out. No prune file and no tag: a lost state then sends the full text, which is safe. The `Called the Read tool` block stays, so the path stays in the context. A file the user attaches in the middle of a session is never cut.

### Repeated sections (stateless)

`dedupeSections` with `pruneRepeatSections` on: in each role `system` message, split the text at each line that starts with `## `. A section of 200 or more characters whose text equals an earlier section of the same message is removed; the first copy stays. No state: the same input gives the same output on every request. It runs on main-loop requests, and on subagent requests when `pruneSubagents` is on. Release stops it. A message with `cache_control` on a block keeps that block's mark.

## Events

`prune-cut`: 1 event per kind at a jump or at a compaction cut. `reason` is `<kind> <count>`, `tokens` the estimate of what left (characters / 2.6, rounded up). `dedupeSections` logs no event; its effect shows in the `chars=` field of the log line.

## Known limits of this build

- shortcut: a stored run that does not fit a request shifts the scan order, so a cut can land on a newer copy. Store a position anchor when a measurement shows it.
- A skill body or an image inside a run that an inside-turn jump removed earlier stays until release.
- The skill block that the engine attaches after a compaction ("invoked EARLIER") is not cut.
- A cut image whose file is deleted cannot come back.

## Tests

Each rule gets unit tests in `plugin/tests/cuts.test.ts` and one flow test through the fetch hook: the candidate rules, the range, `nth` for a skill loaded again, the newest copy of a reminder stays, the only block of a message stays, `cache_control` survives, the same request twice gives the same bytes, the state without `cuts` loads, each key off changes nothing.
