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

- `/contextmon`: show the settings, current context percentage, and cache lifetime.
- `/contextmon on`: enable suggestions and clear this session's “Not this session” choice.
- `/contextmon off`: disable suggestions without changing the threshold.
- `/contextmon config`: answer seven settings questions. The current value appears first; for number settings you can enter another whole number under Other. Each valid answer is saved immediately. Esc ends the dialog without undoing saved answers.
- `/contextmon prune`: replace the tool calls and results in context by short notes, once (experimental; see Prune).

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

## Prune (experimental)

`/contextmon prune` compacts through contextmon's own hook: each run of tool calls and results becomes a note, and your prompts and Claude's answers stay as they were.
The removed text is saved in the prune file (see Files); an image in a removed result is not saved.
The prune needs contextmon in the `append` or `prepend` tier of the hook chain: `appendPlugins` or `prependPlugins` in managed settings, or in user settings on a machine without managed settings.
Without that seat nothing is compacted, and one line says so.

## Files

The Claude config directory is `$CLAUDE_CONFIG_DIR` when set and non-empty, otherwise `$HOME/.claude`.

- `<claude config dir>/contextmon/config.json`: settings. A missing or invalid value uses its default; changes take effect without a reload.
- `<claude config dir>/contextmon/events.jsonl`: Events, one JSON object per line. Past 1 MiB the file is cut to its newest half.
- `<claude config dir>/contextmon/prune/<session id>/p<N>.md`: the text one prune removed, prune `<N>` of the session.

## Stable interface

- Config keys: `enabled`, `thresholdPct`, `answerTimeoutMin`, `onTimeout`, `remindEveryPts`, `urgencyStepPts`, and `workflowWaitPts`.
- Event fields: `ts` (ISO timestamp), `session` (session ID), `event`, `tokens` (context tokens), and `reason` on 3 events: `refused` (`subagent`, `off`, `idle`, `busy`, `shape` or `gate`), `compact-failed` (`veto` or `error`) and `prune-skip` (`nothing`, `pending`, `busy`, `size`, `write`, `error`, `budget` or `rejected`). Event names: `arm`, `ask`, `yes`, `other`, `next`, `off`, `esc`, `timeout`, `refused`, `compact`, `compact-failed`, `dropped`, `prune`, and `prune-skip`.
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
