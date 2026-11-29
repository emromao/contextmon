# contextmon

contextmon reminds Claude to offer compaction when context use passes a threshold. It asks at a task boundary when work remains, or before a new Workflow starts. You can compact now, wait for the next boundary, or turn off suggestions for the session.

## Install

Replace `<this repo>` with the repository URL or local path.

```sh
claude plugin marketplace add <this repo>
claude plugin install contextmon@contextmon
```

Built on Claude Code 2.1.332.

## Commands

- `/contextmon`: show the settings (including prune settings), current context percentage, cache lifetime, and the session's prune state.
- `/contextmon on`: enable suggestions and clear this session's “Not this session” choice.
- `/contextmon off`: disable suggestions without changing the threshold.
- `/contextmon config`: answer 12 settings questions. The current value appears first; for number settings you can enter another whole number under Other. Each valid answer is saved immediately. Esc ends the dialog without undoing saved answers.
- `/contextmon prune [n]`: on the next request that opens a turn, prune finished turns while keeping the newest `n` whole (0–10, default 0).
- `/contextmon prune inside`: prune inside a running turn, at its next request that qualifies: the turn must hold 6 or more tool messages. The newest 4 tool messages stay whole.

## Settings

| Key | Type | Default | Range and meaning |
| --- | --- | --- | --- |
| `enabled` | bool | true | off: no reminder, no dialog, no gate |
| `thresholdPct` | int | 20 | 1-100: context percent where reminders start |
| `answerTimeoutMin` | int | 10 | 0-50; 0: no limit but the cache deadline |
| `onTimeout` | string | `nothing` | `nothing` or `compact` |
| `remindEveryPts` | int | 10 | 5-50: growth that sends the next reminder |
| `urgencyStepPts` | int | 20 | 5-50: the wording steps up at 1x and 2x |
| `workflowWaitPts` | int | 5 | 0, 5 or 10; 0: a new Workflow never waits |
| `pruneEnabled` | bool | false | on: the prune runs; independent of `enabled` |
| `pruneThresholdTokens` | int | 10000 | 1000-500000: estimated tokens of waiting tool messages that start a turn-end jump |
| `pruneKeepTurns` | int | 1 | 0-10: the newest finished turns that the turn-end jump and the idle jump leave whole; 0 prunes every finished turn |
| `pruneIdle` | bool | true | on: the idle jump runs |
| `pruneInsideTurn` | bool | true | on: the jump inside a running turn runs |

## Prune

A prune replaces older runs of tool calls and results with short notes. Prompts and final answers stay unchanged, and system messages stay in context. The removed text goes into the prune file (see Files).

With `pruneEnabled` on:

- A **turn-end jump** runs when a new turn opens and the estimated tokens of tool messages eligible for pruning reach `pruneThresholdTokens`.
- An **idle jump** runs when a new turn opens after more than the cache lifetime plus 60 seconds, with at least 1,000 estimated tokens eligible for pruning.
- An **inside-turn jump** keeps the newest 4 tool messages whole in a running turn with at least 6 tool messages, when the eligible messages are at least 2,000 estimated tokens and at least 8 times the size of the part of the turn that stays.

A request makes 1 jump at most. The order is: `/contextmon prune`, idle, turn end, inside turn. A request that already holds 4 cache marks makes no jump.

“Kept whole” applies to the turn-end and idle jumps; the inside-turn jump can also prune tool messages in the kept turns. With the inside-turn jump off, each turn-end jump writes the kept turn again to the cache.

When a prune removes the run that starts at the first assistant message of the conversation, and the next message holds its results, that assistant message stays in context with its tool calls and their input. The note stands in its first result. Both `/contextmon prune [n]` and `/contextmon prune inside` work with `pruneEnabled` off.

### Seat

The prune needs contextmon in the `append` or `prepend` tier of the hook chain: `appendPlugins` or `prependPlugins` in managed settings, or in user settings on a machine without managed settings. Without that seat the hook never runs and the prune does nothing; the compact suggestion works as before.

Automatic jumps need the engine's own request line, which it sends only on its first-party route, not with another base URL or the attribution opt-out. `/contextmon prune` works on every route whose requests carry the engine's cache mark. When the hook saw no model request in the session yet, `/contextmon prune` says so: if the next prompt changes nothing, contextmon has no seat.

### Known limits

- The prune file holds text, not image or document blocks from tool results or thinking blocks from removed steps.
- The first assistant message of the conversation can stay in context with its tool calls and their input (see above); only the results are replaced.
- On a route without the engine's request line, only manual jumps work.
- The engine counts the pruned size while the stored conversation grows. If the state file is lost or unreadable, the full conversation is sent again and the request fails if it exceeds the context window.
- The prune file is written in one piece; a write over 4 MiB fails and the jump is skipped.
- Riders stay in context: system messages stay separate, and reminder-only user text joins the note.
- Compaction summarizes the pruned view. It names the prune file but can miss facts that appeared only in removed results.
- `pruneEnabled` off, and a stop after a failed write or an unknown body shape, end new jumps only: the stored notes stay in place. When a pruned request is refused and the full request passes (`prune-off` with `status <n>`), the full conversation is sent again in one cold request.
- A note for an agent call omits the agent ID; the ID is in the call's output in the prune file.
- Exports and resumed sessions retain the full transcript; only the model reads the pruned view.
- A note can outlive its file. The session then runs the tool again.
- A fork with a new session ID has no stored runs. It sends the full conversation until the next jump.
- Replay measurements do not account for answer quality, subagents, or cache misses caused by pruning after the change request.
- Most savings are in long sessions: 10% of sessions accounted for 86% to 89% of savings in replay.

## Files

The Claude config directory is `$CLAUDE_CONFIG_DIR` when set and non-empty, otherwise `$HOME/.claude`.

- `<claude config dir>/contextmon/config.json`: settings. A missing or invalid value uses its default; changes take effect without a reload.
- `<claude config dir>/contextmon/events.jsonl`: Events, one JSON object per line. Past 1 MiB the file is cut to its newest half.
- `<claude config dir>/contextmon/prune/<session id>/p<N>.md`: the text one prune removed, prune `<N>` of the session.
- `<claude config dir>/contextmon/prune/<session id>/state.json`: the session's prune state.

## Stable interface

- Config keys: `enabled`, `thresholdPct`, `answerTimeoutMin`, `onTimeout`, `remindEveryPts`, `urgencyStepPts`, `workflowWaitPts`, `pruneEnabled`, `pruneThresholdTokens`, `pruneKeepTurns`, `pruneIdle`, and `pruneInsideTurn`.
- Event fields: `ts` (ISO timestamp), `session` (session ID), `event`, `tokens`, and, for the events below, `reason`. The `tokens` field counts context tokens for reminder events; for `prune` and `prune-rerun` it estimates the amount removed by the jump or by the original call's removal, respectively.
- Reminder events: `arm`, `ask`, `yes`, `other`, `next`, `off`, `esc`, `timeout`, `refused` (reason: `subagent`, `off`, `idle`, `busy`, `shape` or `gate`), `compact`, `compact-failed` (reason: `veto` or `error`), and `dropped`.
- Prune events and reasons:
  - `prune`: `manual`, `turn-end`, `idle`, or `inside` (manual or automatic).
  - `prune-skip`: `nothing`, `marks`, `shape`, `write`, or `error`.
  - `prune-off`: `shape`, `write`, or `error` when new jumps stop, or `status <n>` when pruning is disabled for the session after a rejected request succeeds unpruned.
  - `prune-read`: the tool name when its input holds the text `/contextmon/prune/`.
  - `prune-rerun`: the tool name when the same tool and input as a removed call are used again.
- Compaction dialog header: `Compact`.

## Update

```sh
claude plugin marketplace update contextmon
claude plugin update contextmon@contextmon
```

## Uninstall

```sh
claude plugin uninstall contextmon@contextmon
```
