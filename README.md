# contextmon

contextmon reminds Claude to offer compaction when context use passes a threshold. It asks at a task boundary when work remains, or before a new Workflow starts. A suggestion that a turn left open comes back with your next prompt. You can compact now, wait for the next boundary, or turn off suggestions for the session. A typed answer goes to Claude as your reply and compacts nothing. With a seat, contextmon also prunes old tool output from the requests the model receives (see [Prune](#prune)).

**Task boundaries.** Offer the dialog when one task in a plan is done and the next is named, a release is installed and the next task is named, an investigation has its answer and a fix comes next, or just before a new Workflow. A merge or deploy with steps left in the same task is not a boundary; neither is finishing work with no next step.

## Install

From a checkout of the release branch or a version tag, run:

```sh
python3 tools/install.py
```

The installer requires Python 3.11+ and the `claude` CLI. It copies the plugin into a directory marketplace and installs `contextmon@claude-plugins`. The default marketplace is `$XDG_DATA_HOME/claude-plugins`, or `~/.local/share/claude-plugins` when `XDG_DATA_HOME` is unset. To use an existing shared directory, pass both flags:

```sh
python3 tools/install.py --marketplace-dir /absolute/path/to/marketplace --marketplace-name mods-test
```

If contextmon is already installed from another marketplace, the installer prepares the new folder but does not enable a second copy. Follow its instructions to uninstall the old user copy and rerun, or to switch the managed settings and start a new session. Without managed settings, the installer updates the user seat (see [Seat](#seat)); with managed settings, it prints the entries for the administrator instead of editing settings. In the seat lists, the new ID takes the place of the first `contextmon@…` entry, and any other such entry goes. A user `settings.json` that is not valid stops the installer before it changes anything. If only the settings write fails, the installed files stay, and the installer exits 1 and prints the entry to add by hand. A successful install also removes the `contextmon.old-<pid>` copies that a killed installer left.

Requirements: Claude Code 2.1.337 or newer on Linux. macOS is untested, with 2 known gaps: its `ln` has no `-T`, so `scratchpadAlias` makes no alias, and its `/tmp` is a link, so the loop handoff count takes a redirect to the real temp path, such as `/private/tmp/`, for a write. Builds that enforce the engine range leave this version off below 2.1.337, the version the checks run on. To install on an older Claude Code, pin the last tag whose range holds it: `<this repo>#v0.6.46` for 2.1.334 to 2.1.336. Windows is not supported: the mod uses POSIX paths and runs the local commands listed under [Data and privacy](#data-and-privacy). There, session start shows 1 toast and registers no `/contextmon` command, and the settings read as off, as with a broken `config.json`: no automatic prune, no compact suggestion. On a platform the engine cannot name, session start warns once and the settings stay as they are.

## Commands

- `/contextmon`: open the settings pane. The pane starts with a "Metrics" header bar. Below it, the Saved table compares costs over the last 1, 7 and 30 days. A day is a UTC calendar day, so the 1-day column empties at 00:00 UTC. `priceWeights` selects the weights. With `plan` (default), an uncached input token counts 1, a cache read 0.04, a 5-minute or 1-hour write 2, and an output token 5, based on a subscription plan’s 5-hour meter (2026-11-30, one account, one model). For API key, cloud provider or gateway sessions, `list` uses API list prices: a read counts 0.1 of the input price, or the model’s own ratio where lower (0.025 for Claude Fable 5.2 and Claude Mythos 5.2, 0.05 for Claude Opus 5.5 and Claude Sonnet 5.5), and a 5-minute write 1.25; the other weights are unchanged. Each request counts at the price of the model that answered it, over the input price of Claude Opus 5.5 ($4 per million tokens, list prices of 2026-12-10): a Claude model takes the selected weights times its input price, for example 2 for Claude Fable 5.2 and 0.5 for Claude Sonnet 5.5; a GPT model takes OpenAI’s list ratios (a cached input 0.05, a write as an input, an output 5) times its input price. A model id with a provider prefix or suffix takes the price of the model it names, and another version of a listed Claude family takes that family’s price. A model with no known price counts at the selected weights. Days already saved keep the weights they were counted with. The table has token rows and cost rows. “Tokens after cmon” is the plain token sum of every model request, rewritten or not: uncached input, cache reads, cache writes and output; its share is the part of “Tokens before cmon” that the rewrites removed, positive for a saving; “Tokens before cmon” adds the tokens the rewrites removed (tokens above the engine's body count against them). Sessions that ran a version before 0.6.15 hold no plain sum: the 2 token rows count only the sessions with a sum, so on a day with both kinds of session they read below the day's total and do not compare with the cost rows. A column with fewer days that hold a sum than days of data shows their count, for example `5k (2d)`. The cost rows are the weighted cost in US dollars, at $4 per million weighted tokens: “Cost after cmon” is the weighted cost of every request and of the summary request of each compaction for which the engine reports usage, its share the net saving over the cost before cmon, positive for a saving, and “Cost before cmon” adds the net saving to it. Most removed tokens are cache reads, the cheapest kind, so the tokens fall by a larger share than the cost. With the `plan` weights the dollars are the API value of the plan's meter, not a bill. The six rows under “Cost after cmon” make up the difference in cost, a saving positive and an added cost negative: “Text removed”, “Shared start”, “Cache rewrites”, “Fetched again”, “Compactions avoided” and “Loop handoff”; each share divides by the cost before cmon. They compare with a session with no prune. That session compacts at 245K real tokens (the 75th percentile of 498 measured compactions; the estimate is scaled by the stream's last measured ratio of real to estimated tokens) or at the context window if that is lower, and goes on at 77K tokens (the median measured size after a compaction). A subagent's session compacts at the whole window. Its body grows and drops like a sawtooth, so right after its compaction a request can count a loss. “Text removed” scales the estimated tokens to the request's real input and counts a cache read per token, or a cache write on a request after the cache lifetime. “Cache rewrites” charges the extra write of a jump request at the write price minus the read price. “Shared start” credits the write that the moved start mark avoids. “Compactions avoided” credits, per compaction of the session with no prune, a read of the context, the summary (about 4.8K tokens, the median of 2640 compactions) at the output price, and while the cache is live a write of the 52K of the 77K that is new (the first 25K stays cached). “Fetched again” charges a write per token of tool output fetched again. “Loop handoff” credits, per scout report, what the main session would have paid to run the scout's requests itself, less the scout's own cost: each request carries the main session's last context in place of the scout's, and the tokens the scout's loop added are written once, all at the main session's model. The scout's output counts more in the main session, because the scout role's 2 lines on short thinking and short tool input cut a scout's output and the main session runs without them. The factor depends on the scout's model (13 runs each, 2026-12-11 and 2026-12-12): 1.156 for a Haiku scout (12,980 to 11,230 output tokens a run), 1.181 for Opus (7,178 to 6,077) and 1.224 for Fable (8,822 to 7,207). A GPT scout showed no cut (2,515 to 2,541), so its output counts 1 time, as does a model with no measure. A scout on a pricier model than the main session can count a loss. The credit leaves out that the main session would carry those tokens on its later requests (so it reads low) and the scout's report the main session reads (so it reads high). A request that only reads removed text back counts with its whole cost under “Fetched again”. The model assumes the same requests and output with no prune: a prune can cause extra requests that then count on both sides, so the saving reads high. The compaction estimate leaves out the detail a compaction loses. Days before version 0.4.52 used another measure and count nothing. Days before version 0.4.64 priced “Text removed” against the engine's body and keep no “Compactions avoided” credit. The “Shortened” credit that a version before 0.6.52 saved counts nothing. “Subagent results cut” counts what those cuts kept out of main session requests; it adds nothing to the totals. Two more tables split the numbers into the main session and subagents; neither repeats that row. A column with fewer days of data than its span shows the count of days, for example `7 days (2)`. Each session adds its numbers to 1 file per day, `contextmon/saved-<date>-<session>.json` in the Claude config directory, and the first finished turn of a process removes files older than 30 days (or `cleanupPeriodDays` if lower). The days count up from the first day with data. The pane has no prune buttons, so a stray press cannot prune or release: use the commands below. Below the Metrics tables, a "Levels" block has rows for Pruning and Compact suggestion (off, low, medium, high, max and custom). Pressing a preset saves its settings in one write. The current level is green; settings that fit no level turn "custom" green, and a press on "custom" shows the settings. Below the 2 rows, the toggle "Show advanced" shows or hides the settings, and the config file keeps that choice as `showAdvanced`. The settings are in 9 groups: Compact suggestion, Prune, Cuts, Entry, Subagent, Cache, Cold cache, Loop handoff and Scratchpad. Every control starts 1 space after the longest setting name, and each description takes 1 line in a pane of 82 columns or more. An experimental setting ends its row with the tag `exp`. Each group starts with a header bar. An on/off setting is a button `[ On | Off ]` that toggles, its active side on green (on) or red (off), the cells beside the brackets painted too. A setting with choices shows its value as a button `<value> ▾` of the same width, wider only for a value that does not fit: a press opens its options under the row, ● and green on the current one, and a whole-number setting adds a field for another whole number in range. A press on an option saves it and closes the list. A setting changed from its default shows a yellow ● before its name. After each control, a dim line says what the setting does. An open list marks the default option with a dim "default". A red Close button sits at the top right and at the bottom. While the hook has seen no model request in the session, the last line of the pane is the yellow warning "Prune inactive". After a request, the pane shows the p95 time contextmon spent rewriting the last 200 requests or fewer, excluding queue and API wait time. Each change is saved at once to the config file, after the same range check. Where no pane can be drawn, the command prints the settings and the session's prune state as text.
- `/contextmon on`: enable suggestions and clear this session's “Not this session” choice.
- `/contextmon off`: disable suggestions without changing the threshold.
- `/contextmon prune [n]`: on the next request that opens a turn, prune finished turns while keeping the newest `n` whole (0–10, default 0).
- `/contextmon prune inside`: prune inside a running turn, at its next request that qualifies: the turn must hold 6 or more tool messages. The newest 4 tool messages stay whole.
- `/contextmon prune dry`: report what a manual prune would cut on the next main-loop request. This does not request a prune or stop automatic pruning.
- `/contextmon prune release`: stop pruning this session and send the full conversation from the next request on. The first full request is cold.

## Settings

Switch shares estimate savings against the 7-day cost before cmon. `pruneEnabled` shows the net saving from pruning, and 0% for a net loss; `pruneSubagents` shows the subagents’ part. For individual prune cuts and jumps, a `~` share splits the main session’s part according to how many tokens each jump kind or cut removed. The entry switches count each removed token once. Unmeasured switches, including `subBatchRule`, show no share.

`pruneBreakEven` estimates the rewrite cost a held jump avoids, less the reads it would have saved; it is not added to Net saved again.
`coldGuard` (off by default) asks before an idle prompt re-caches an expired context of at least `coldGuardMinTokens` tokens (default 100,000; range 10,000–1,000,000). Cancel restores the text but not attachments; a failed ask sends. The Compact suggestion level max turns it on.

**Loop handoff.** `loopHandoff` sends long read-only loops to `contextmon:scout`, leaving decisions and edits in the main session. After `loopHandoffCalls` requests with reads (default 8), the next read carries a reminder. After `loopHandoffStop` (default 20, never below the target), only Read, Grep, Glob and Bash calls made entirely of known read commands are refused. For a program with subcommands, such as `git`, `docker` or `npm`, only a known read subcommand is a read; every other one runs and counts as a write, also `npm test`. An `awk` program with `>`, `|` or `system(` counts as a write, as does in-place editing. A program that is not known runs too, and its request counts as one with reads. A new prompt, a scout report or a write in the main session starts the count again. After 3 refused requests without a scout report, reads run here again for the rest of the prompt. A scout call whose brief lacks a filled Goal, Hypothesis, Known, Checks or Stop field is refused, at most once per prompt; the fields can share a line, and a prompt that names a `.md` or `.txt` brief passes. Both settings accept 1–100; parallel reads in one request count once. `loopHandoffWrites` lists space-separated command names that always count as writes (default empty). Pruning levels set only the switch, not the target, stop or writes list. High and max enable handoff; otherwise it defaults off. A Haiku main session never hands off.

`scratchpadAlias` counts the output and cache write saved by short paths followed by `/` in tool arguments, less the cost of writing the alias instructions. The net counts under Text removed.
`shareStartCache` and `shareStartParts` split the estimated write cost avoided by reading the extended prefix on first or expired requests. Moved sections count toward Parts, the remaining block toward Cache; both count under Shared start.
`shareSubStart` counts the write cost avoided when the first request of a subagent reads its instruction blocks from the cache; it counts under Shared start too, and the 3 switches split that row by tokens.

From 0.2.17 the prune is on by default (pruneEnabled), with pruneKeepTurns 0 and pruneThreshold 5000; pruneSubagents is off by default, and from 0.4.42 the levels high and max turn it on. A config file that sets a key keeps its value.

| Key | Type | Default | Range and meaning |
| --- | --- | --- | --- |
| `priceWeights` | string | `plan` | `plan` (subscription meter) or `list` (API list prices); presets keep this setting |
| `cpcEnabled` | bool | true | off: no reminder, no dialog, no gate |
| `cpcThresholdTokens` | int | 200000 | 10000-2000000: context tokens where reminders start |
| `cpcTimeoutMin` | int | 5 | 0–50; 0: only the cache deadline applies. The dialog closes at the earlier of `cpcTimeoutMin` after opening (unless 0) and the cache deadline (last request start + cache lifetime − lead). On a 5-minute cache, the default for API key, cloud provider and gateway sessions, this is under 5 minutes from the start of the request that opened the dialog. |
| `cpcOnTimeout` | string | `compact` | `nothing` or `compact` |
| `cpcRemindTokens` | int | 50000 | 5000-500000: growth in tokens that sends the next reminder; the first user prompt after an ended turn sends a short one with no growth, and the growth still counts from the last full reminder |
| `cpcUrgencyTokens` | int | 100000 | 5000-500000: the wording steps up at 1x and 2x |
| `cpcWorkflowTokens` | int | 25000 | 0-200000 tokens; 0: a new Workflow never waits |
| `pruneEnabled` | bool | true | on: the prune runs; independent of `cpcEnabled` |
| `pruneThreshold` | int | 5000 | 1000-500000: estimated tokens of waiting tool messages that start a turn-end jump |
| `pruneKeepTurns` | int | 0 | 0-10: the newest finished turns that the turn-end jump and the idle jump leave whole; 0 prunes every finished turn |
| `pruneIdle` | bool | true | on: the idle jump runs |
| `pruneInsideTurn` | bool | true | on: the jump inside a running turn runs |
| `pruneBreakEven` | bool | true | on: a turn-end jump or a jump inside a turn on a live cache runs only when the reads it saves in the next 49 requests cover the text it writes again: the kept text after its first run is at most 50/49 (`plan`) or 50/19 (`list`) times the removed text. A refused jump waits: a later jump with more removed text, or the idle jump, takes its runs. The idle jump, a manual prune and a subagent jump stay as they are |
| `pruneSubagents` | bool | false | on: the prune also runs on subagent requests; needs `pruneEnabled` |
| `pruneSubSilent` | bool | false | Experimental. on: a subagent that writes no checkpoint in the 3 messages after the request jumps too; needs `pruneSubagents` |
| `keepPictures` | bool | false | on: a run of tool calls that holds a screenshot from a tool in `keepPictureTools` stays whole, in the main session and in subagents, while the request holds fewer than 40 of them; no level sets it; needs `pruneEnabled` |
| `keepPictureTools` | string | empty | the MCP tool names for `keepPictures`, separated by spaces, such as `mcp__shots__take`; a name that ends with `*` matches every tool that starts so; no level sets it |
| `pruneImages` | bool | false | on: a jump stores an old image as a file and leaves a note with its path; an image in the first prompt stays; needs `pruneEnabled` |
| `pruneAgentOutput` | bool | false | on: a jump moves an old subagent result to the prune file, with the notification text after it, when both hold 1000 chars or more together; a jump inside a turn does this for a result in the part it removes; needs `pruneEnabled` |
| `pruneSkills` | bool | false | on: a jump moves an old skill body to the prune file; needs `pruneEnabled` |
| `pruneRepeats` | bool | false | on: a jump removes the older copies of a repeated reminder; the newest copy stays, and a part of a system message under 40 chars stays; needs `pruneEnabled` |
| `pruneRestored` | bool | false | on: the first request after a compaction gets a note in place of the file text that the engine restored; needs `pruneEnabled` |
| `pruneRepeatParts` | bool | false | Experimental. on: a `## ` section of 200 chars or more that repeats inside one system message is sent once; needs `pruneEnabled` |
| `entryRepeats` | bool | false | on: copy 1, 11, 21, ... of the output style reminder enters the context, each with a short mark at its end, and the other copies are stored empty; independent of `cpcEnabled` and `pruneEnabled` |
| `entrySkills` | bool | false | Experimental. on: the skills block the engine adds after a compaction keeps only each skill's name and path; independent of `cpcEnabled` and `pruneEnabled` |
| `subBatchRule` | bool | false | on: the first prompt of a subagent that starts carries a rule to send independent read-only tool calls in 1 message; independent of `cpcEnabled` and `pruneEnabled` |
| `shareStartCache` | bool | false | on: the last unscoped system cache mark of a main request moves to the instruction block at the start of the first message, so a new session with the same instruction files reads that block from the cache; a request that the API refuses with status 400, 413 or 422 goes again 1 time with the mark in its old place. If that succeeds, the mark stays there for the session; independent of `cpcEnabled` and `pruneEnabled` |
| `shareStartParts` | bool | false | on: the output style, language, agent list and skill list sections leave the system message immediately after the opening user message of a main request and become the last system block, before the moved mark, so a new session reads them from the cache too; the MCP instructions stay in that message; with an output style that has a level-1 heading of its own, every section stays in place; needs `shareStartCache` |
| `shareSubStart` | bool | false | Experimental. on: a subagent request gets 1 more cache mark, on the last instruction block at the start of its first message, so the next run with the same instructions, model and account reads those blocks from the cache inside the cache lifetime; no text moves and every other mark stays; a request that already holds 4 marks, or has no task text after the instruction blocks, stays as it is; a request that the API refuses with status 400, 401, 403, 413 or 422 goes again 1 time without the mark, and if that succeeds no subagent request of the session gets it; independent of `cpcEnabled` and `pruneEnabled` |
| `loopHandoff` | bool | false | on: a long read-only loop of the main session goes to `contextmon:scout` (see Loop handoff above); independent of `cpcEnabled` and `pruneEnabled` |
| `loopHandoffCalls` | int | 8 | 1-100: the requests with reads after which the next read carries a reminder; no level sets it |
| `loopHandoffStop` | int | 20 | 1-100: the requests with reads after which more reads are refused, never below `loopHandoffCalls`; no level sets it |
| `loopHandoffWrites` | string | empty | command names, separated by spaces, that always count as writes; no level sets it |
| `coldGuard` | bool | false | on: a dialog asks before an idle prompt re-caches an expired context |
| `coldGuardMinTokens` | int | 100000 | 10000-1000000: the smallest context the dialog asks about; no level sets it |
| `scratchpadAlias` | bool | false | Experimental. on: at a session or subagent start in bypassPermissions mode, a symlink `<temp>/s<uid>/<4 to 8 hex>` points to the session's scratchpad and 1 context line asks the model to write it in place of the long path; independent of `cpcEnabled` and `pruneEnabled` |
| `showAdvanced` | bool | false | the state of the settings pane: on shows the settings below the levels; no level sets it |

### Levels

High and max pruning levels turn on experimental features.

The pane matches each row against its current settings. The defaults are Pruning medium and Compact suggestion high. Off leaves the numeric settings unchanged except for Workflow wait, which it sets to 0. High and max turn `scratchpadAlias` on, and the lower Pruning levels turn it off.

**Pruning**

| Level | Prune | Jump (tokens) | Turns kept | Idle | Inside turn | Break-even | Subagents, batch rule | Cuts enabled | Entry rules enabled | Cache settings enabled |
|---|---|---:|---:|---|---|---|---|---|---|---|
| off | off | unchanged | unchanged | off | off | off | off | none | none | none |
| low | on | 20000 | 2 | on | off | on | off | none | none | none |
| medium | on | 5000 | 0 | on | on | on | off | none | none | none |
| high | on | 5000 | 0 | on | on | on | on | images, agent results, skills, restored files | repeats | all three |
| max | on | 2500 | 0 | on | on | on | on | all six | repeats, skills | all three |

"Break-even" is `pruneBreakEven`. "Subagents, batch rule" is `pruneSubagents` and `subBatchRule`. A config file written by a low or medium preset before version 0.6.50 holds `pruneBreakEven` off, so the pane shows "custom" until the preset is pressed again. No level turns on `pruneSubSilent`.

**Compact suggestion**

| Level | Enabled | Threshold (tokens) | Timeout (min) | On timeout | Remind every (tokens) | Urgency step (tokens) | Workflow wait (tokens) | Cold cache dialog |
|---|---|---:|---:|---|---:|---:|---:|---|
| off | off | unchanged | unchanged | nothing | unchanged | unchanged | 0 | off |
| low | on | 300000 | 10 | nothing | 50000 | 100000 | 15000 | off |
| medium | on | 250000 | 5 | compact | 50000 | 100000 | 15000 | off |
| high | on | 200000 | 5 | compact | 50000 | 100000 | 25000 | off |
| max | on | 200000 | 2 | compact | 25000 | 50000 | 50000 | on |

## Prune

A prune replaces older runs of tool calls and results with short notes. Prompts and final answers stay unchanged, and system messages stay in context. The removed text goes into the prune file (see Files).

With `pruneEnabled` on:

- A **turn-end jump** runs when a new turn opens and the estimated tokens of tool messages eligible for pruning reach `pruneThreshold`.
- An **idle jump** runs when a new turn opens after more than the cache lifetime plus 60 seconds, with at least 1,000 estimated tokens eligible for pruning.
- An **inside-turn jump** keeps the newest 4 tool messages whole in a running turn with at least 6 tool messages, when the eligible messages are at least 2,000 estimated tokens and at least 8 times the size of the part of the turn that stays. A call that reads removed text back stays whole, with the messages after it, while it is among the newest 12 tool messages of the turn.

A request makes 1 jump at most. The order is: `/contextmon prune`, idle, turn end, inside turn. A request that already holds 4 cache marks makes no jump.

On a GPT model, OpenAI saves a copy only at the end of each request, and finds it again only within the 20 newest message endings. A jump on a live cache that would leave the newest saved copy farther back starts after a later request end, so the text before that point stays in context. The full jump runs when the reads of that text would cost more than the write. After a plugin reload the saved copies are unknown, and the jump runs in full.

**Kept screenshots.** With `keepPictures` on, contextmon remembers each picture that a tool in `keepPictureTools` returns, also when a script made the call. A run with such a picture stays whole, with all its other tool output, and `pruneImages` skips the picture; the other runs prune as before. When a request holds 40 or more, none is exempt: the next jump prunes them by the normal rules, its note asks for a new screenshot, and the count starts again. The pictures are remembered in memory: after a restart or a plugin reload, older screenshots prune like any other image.

“Kept whole” applies to the turn-end and idle jumps; the inside-turn jump can also prune tool messages in the kept turns. With the inside-turn jump off, each turn-end jump writes the kept turn again to the cache.

When a prune removes the run that starts at the first assistant message of the conversation, and the next message holds its results, that assistant message stays in context with its tool calls and their input. The note stands in its first result. The same holds for a run just after system messages at least 3 times the size of its first call, such as the files and skills that a compaction restores: a note before them would write them to the cache again at each jump. Both `/contextmon prune [n]` and `/contextmon prune inside` work with `pruneEnabled` off.

### What a prune keeps

| Kept | Jump types | Test |
| --- | --- | --- |
| The user's prompt text and their own text beside a tool result. That text stays with the note. | all | plugin/tests/notes.test.ts "the_replacement_is_the_note_then_the_kept_text_then_the_riders" |
| Final answers. Assistant text beside a removed call goes into the prune file. | all | plugin/tests/fetchflow.test.ts "the_flag_makes_one_jump_at_a_turn_start"; plugin/tests/notes.test.ts "the_file_holds_every_removed_part_in_order" |
| The system prompt. On a main request, `shareStartParts` with `shareStartCache` can move 4 sections from the second message, if it is a system message, into the prompt. | all | plugin/tests/startmark.test.ts "shareStartParts on with shareStartCache: a main request leaves with the sections in the system array" |
| System cache marks. On a main request, `shareStartCache` can move the last unscoped system mark to the instruction block. The engine's last message mark can give way to a prune mark (no test). On a subagent request, `shareSubStart` can add 1 mark to an instruction block of the first message. | all | plugin/tests/startmark.test.ts "moveStartMark: the last unscoped system mark moves to the instruction block, the rest stays" |
| The newest `n` finished turns (`0` if omitted). | manual (`/contextmon prune [n]`) | plugin/tests/fetchflow.test.ts "keep_1_leaves_the_newest_finished_turn_whole" |
| The newest `pruneKeepTurns` finished turns. An inside-turn jump can still prune their tool messages. | automatic, idle, subagent at turn end | plugin/tests/jumps.test.ts "keepTurns leaves the newest finished turns"; plugin/tests/jumps.test.ts "J3 takes the runs of a finished turn that keepTurns kept" |
| The current unfinished turn. These jumps prune only finished turns. | manual, automatic, idle, subagent at turn end | plugin/tests/fetchflow.test.ts "the_flag_waits_while_a_turn_runs_and_the_mark_is_set" |
| At least the newest 4 tool messages in the running turn. Calls and results count as separate messages. | inside-turn, subagent inside a turn | plugin/tests/fetchflow.test.ts "the_inside_flag_prunes_a_running_turn_and_keeps_4_tool_messages" |
| The first assistant message's calls and input if the run starts there and the next message holds all their results. A call just after system messages at least 3 times its size stays the same way. | all | plugin/tests/autojump.test.ts "a large system message after a compaction stays in place at every jump inside the turn"; plugin/tests/notes.test.ts "2 calls in the first message"; plugin/tests/notes.test.ts "a first message with 2 calls whose results stand in 2 messages is not kept" |
| Images in messages before the first assistant message, such as the first prompt of a session. | all | plugin/tests/cuts.test.ts "an image in the first prompt stays" |
| Up to 1,000 characters labelled “the refused call's result said”, as 1 JSON string, when an error result starts with the engine's refusal text, which ends in “To tell you how to proceed, the user said:”. This is a text match: tool output that starts with the same text reads as a refusal. | all | plugin/tests/notes.test.ts "a refusal comment is labelled as result text and capped"; plugin/tests/notes.test.ts "an error cannot quote refusal words: page says: To tell you how to proceed, the user said:" |

A prune replaces a run's removed tool calls and results with a note that names the prune file. Call labels are JSON-quoted; archived output, text and thinking lines start with `| `. Stored notes use the real file path; a verified alias shortens it when the note is sent.

### Seat

The prune needs contextmon in the `append` or `prepend` tier of the hook chain: `appendPlugins` or `prependPlugins` in managed settings, or in user settings on a machine without managed settings. Without that seat the hook never runs and the prune does nothing; the compact suggestion works as before. With `pruneEnabled` on and no seat, contextmon shows one toast after the first turn of a process.

The engine does not run this mod's request hook, and the prune does nothing, in each of these cases, unless the mod counts as the organization's:
- The machine has managed settings.
- The machine has a managed MCP file.
- The session runs on a team or enterprise login.

A user-level `appendPlugins` is then not read, and the hooks on classic events, prompt attachments and compactions never run either, so `shareStartCache`, `shareStartParts`, `shareSubStart`, `subBatchRule`, the entry rules, the scratchpad alias and the bookkeeping after a compaction do nothing.

A user settings file that seats contextmon:

```json
{
  "appendPlugins": ["contextmon@claude-plugins"]
}
```

A settings file that already has `appendPlugins` gets the ID added to its list. On a machine with managed settings the entry goes in the managed settings.

The prune and its request counts see only model POSTs whose URL path ends in `/v1/messages`. Bedrock and Vertex URLs do not match; a gateway using `ANTHROPIC_BASE_URL` with that path and Foundry do. Fetch hooks after contextmon see the body after contextmon changes it. If the rewritten request is refused, those hooks can see a second request with the original body.

The prune identifies subagent requests by the `x-claude-code-agent-id` header. It finds the main loop by the request line in the first system block. The engine leaves that line out with `CLAUDE_CODE_ATTRIBUTION_HEADER=0` and behind another `ANTHROPIC_BASE_URL`. Then a request counts as the main loop only when its message count and its last message match a main-loop step in flight. A side request, such as a title or a compaction, adds or changes a message, so it never matches. With `pruneEnabled` on, if the hook checked requests but found no main-loop request by the end of the process’s first main turn, it shows the warning below once.

A route that answers 401 or 403 to a pruned request (or 400 or 422 to a stored prune with no new jump) and accepts the same request whole gets the whole conversation from then on: the prune turns itself off for the session and a message says so. A successful whole retry after section deduplication alone does not turn pruning off. A main request that carries only an extra prune mark and gets a 400, 413 or 422 goes again 1 time without the mark. If that succeeds, later requests in the session omit the mark, and automatic jumps stop; manual jumps still run. If it is refused too, nothing changes. A copied mark uses the longest cache lifetime in the request unless a 5-minute mark precedes it; then it also lasts 5 minutes. `/contextmon prune` works on matching routes whose requests carry the engine's cache mark. When the hook saw no model request in the session yet, `/contextmon prune` says so: if the next prompt changes nothing, check both the seat and the route.

### Guard

When the state file is missing or unreadable, contextmon tries the session’s transcript copy. A state above the engine's size limit for that copy keeps only its oldest runs there: after a lost file, the newer runs are sent whole until the next jump. When the session's prune folder is gone too, the copy's runs and the cuts that name its files are dropped, and the full text is sent. If it still cannot apply the stored prune, it sends the engine’s request unchanged, turns pruning off for the session, shows a toast, and records the cause in a `prune-release` row.

A stored run that does not fit a parsed request stays whole for that request; fitting runs are still replaced. Turning off `pruneEnabled` or stopping new jumps does not stop replacements, and turning off `pruneEnabled` or a cut switch does not remove the cuts already stored.

| Cause | When the session releases automatically |
| --- | --- |
| `state lost` | A tag exists but there are no stored runs. |
| `state unreadable` | A tag exists but the state file cannot be read or parsed. |
| `tags unreadable` | The tags directory cannot be listed and the state has no runs or cannot be read. This can also release a session that never pruned. |
| `shape` | The body is not text, or cannot be parsed and contains a stored run's first or last tool call ID. |
| `error` | The hook failed before sending and the body is not text or contains a stored run's first or last tool call ID, or the hook failed after saving a jump. |
| `refused` | The route answered 401 or 403 to a pruned main request, or 400 or 422 to a stored prune with no new jump or to the request sent again after an undone jump, and accepted the same request whole. |

Use `/contextmon prune release` to send the full conversation again. It turns pruning off for the session and removes its tags without overwriting unreadable state. If the command reports a partial release, it still holds in the current process but may not survive a restart.

The guard does not cover a plugin that is disabled, removed, without a seat, or fails to load; a body with only part of a stored run, such as after a rewind; other routes, such as token counting; requests without a session ID; or two processes sharing a session ID. If you delete a session's prune directory, also delete its `tags/<session id>.*` files. Otherwise resuming without a usable transcript copy can trigger automatic release.

### Known limits

- The compact threshold counts context tokens. On a window smaller than twice the configured threshold, the threshold is half the window, and session start warns when the effective threshold reaches the Claude Code auto-compact point. Since Claude Code 2.1.337 the engine’s context percent counts against the auto-compact window, so contextmon uses no percent for compact suggestions.
- The dialog closes at the earlier of `cpcTimeoutMin` after opening (unless 0) and the cache deadline (last request start + cache lifetime − lead). On a 5-minute cache, the default for API key, cloud provider and gateway sessions, this is under 5 minutes from the start of the request that opened the dialog. With `cpcOnTimeout` `compact`, a dialog nobody answers compacts the session at the end of the turn, and contextmon then submits 1 continue prompt, also in an unattended session.
- After a prompt from an origin other than a typed prompt, a remote client, a task notification or a scheduled prompt (for example an SDK prompt), the Workflow gate is off until the next prompt from one of those origins: nobody may be there to answer its dialog.
- The dialog opens only while the context is at least the threshold minus `cpcWorkflowTokens`: a context that dropped below it since the reminder gets a "not now" refusal.
- A yes whose turn ends by an abort, an error or a refusal does not compact: a toast says so, and the next user prompt carries the reminder again. A conversation swap (`/resume`, `/clear`, `/branch`, a rewind) drops a yes that is still waiting. A process that ends before the turn does (a kill, a crash) drops it too: the yes lives in the process, and a resumed session does not compact from it.
- A note sends the model to a prune file under the Claude config directory. Where that directory is outside the allowed directories, each read asks for permission, and a headless run (`claude -p`) can refuse it: add a Read allow rule for `<claude config dir>/contextmon/prune/`.
- The prune reads only requests whose path ends `/v1/messages`; requests on other API routes pass unchanged.
- The API's context editing (`clear_tool_uses`) removes old tool results too. Where a request uses it, the prune and the edit remove the same text, so their savings do not add, and the Saved table does not account for the edit.
- 2 processes that run the same session ID share 1 state file: the last writer wins.
- shortcut: a stored run that does not fit a request shifts the scan order, so a cut can land on a newer copy. After a rewind, a pasted identical image may be replaced by its note.
- A jump inside a turn makes no new cut of a skill body, an image or a repeated reminder, because the turn can still use them.
- A skill body or an image inside a run that an inside-turn jump removed earlier stays until release.
- The skill block that the engine attaches after a compaction ("invoked EARLIER") is not cut.
- A route must not reuse tool call IDs within a session: the prune matches stored runs by ID. A new compaction summary retires runs no longer present and cuts from earlier requests.
- A cut image whose file is deleted cannot come back.
- An image in the first prompt of a session, or in the first prompt after a compaction, is not cut: the session's start context follows that prompt, and a cut there writes all of it to the cache again.
- With `pruneRestored` on, a file attached to the first prompt after a compaction is cut with the restored files, but file blocks after the first assistant message stay.
- A new cut of `pruneImages`, `pruneAgentOutput`, `pruneSkills` or `pruneRepeats` applies only at or after the cache mark of its request, or anywhere after the cache lifetime; `pruneRestored` cuts only at the first request after a compaction, so turning it on later cuts nothing until the next compaction.
- `pruneRepeats` was measured over 24 replies with a one-line reminder; its effect on a long session with a complex reminder is not measured.
- `pruneRepeatParts` found no repeated section in 12 measured sessions.
- The prune file holds text, including `## thinking` sections for unredacted thinking from removed assistant steps. Image and document blocks from tool results are not stored as text.
- The first assistant message of the conversation, and a tool call just after a system message at least 3 times its size, can stay in context with its tool calls and their input (see above); only the results are replaced.
- On a route without the engine's request line, the main loop is found by its step's messages (see [Seat](#seat)).
- The engine counts the pruned size while the stored conversation grows. After release, a full conversation that exceeds the context window can still fail.
- The prune file is written in one piece; a write over 4 MiB fails and the jump is skipped.
- Riders stay in context: system messages stay separate, and reminder-only user text joins the note. A system note labels the text from user messages. A user note stands before the system messages that precede its run; when they are at least 3 times the size of the run's first call, that call stays and the note goes into its result.
- Compaction summarizes the pruned view. It names the prune file but can miss facts that appeared only in removed results.
- Release sends the full conversation as one cold request and keeps pruning off for the rest of the session.
- When the API rejects the first pruned request of a session, the session stays pruned: release it if each request fails.
- A note for an agent call omits the agent ID; the ID is in the call's output in the prune file.
- Exports and resumed sessions retain the full transcript; only the model reads the pruned view.
- A note can outlive its file. The session then runs the tool again.
- A note holds the absolute path of its prune file. A session resumed where the Claude config directory has another path, such as another mount or a container, cannot read the file and runs the tool again.
- A fork adopts whole stored runs found in its conversation, even with automatic pruning off. The same rule applies to a resumed parent or sibling because the engine does not identify the parent. Notes still point to the original prune files, and rerun history is not copied. A fork adopts nothing when the other session's tag or state file is gone, when that session was released, or when the run's first tool call ID fits no tag; it then sends the full text until its next jump.
- With `pruneSubagents` on, a subagent can jump at turn end but never on an idle gap. Inside a turn, it first gets a checkpoint request beside its last tool result, once its last turn has at least 20 assistant messages, the body without the earlier turns has 92,000 estimated tokens, with each image counted as 1,600, and 2,000 tokens are removable. The next 3 assistant messages have a chance to supply at least 200 characters of plain text. A jump keeps that checkpoint and the warned result; without a checkpoint, the turn stays whole and logs `sub-nocheck` once. With `pruneSubSilent` on, a jump can run from then on, as `sub-silent`, when 2,000 tokens are removable: it keeps the warned result and all after it. This serves an agent that keeps its state in the files it writes.
- At most 1 inside jump runs per subagent turn; a later request logs `sub-limit` once. Its runs stay in memory: a new process sends a pruned subagent's full conversation as a cold request, and the rules then apply to it again. When the API rejects a subagent request that the prune changed and accepts the engine's own request, subagent requests get no new jump for the rest of the session. Release covers subagent requests too.
- The scout is read-only by its prompt. Its tool list has no Agent, Edit, Write or NotebookEdit, but a Bash command can write. The scout gets no CLAUDE.md text (`omitClaudeMd` in its agent file): put a rule that the scout must follow in the brief.
- The 245K compaction point of the session with no prune is the measure of 1 machine. An installation whose sessions compact later, for example only at the engine's own threshold near the end of a 400K or 1M window, reads "Compactions avoided" high; one that compacts earlier reads it low. A window of 77K tokens or less counts no compaction.
- Replay measurements do not account for answer quality, subagents, or cache misses caused by pruning after the change request.
- Most savings are in long sessions: 10% of sessions accounted for 86% to 89% of savings in replay.

### Benchmark

These synthetic sessions measure only the medium prune planner, not cache use or answer quality. Turns counts the finished turns, or the 1 running turn of the long single turn. The tool-heavy and small sessions end with a new prompt, and both sizes include it.

| Session | Turns | Runs replaced | Tokens removed | Size before | Size after |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tool-heavy main | 30 | 30 | 75,700 | 202,491 chars | 14,254 chars |
| Long single turn | 1 | 1 | 37,626 | 101,565 chars | 5,221 chars |
| Small session | 5 | 0 | 0 | 3,556 chars | 3,556 chars |

Run `bash tools/test.sh` to rerun `plugin/tests/bench.test.ts` with the suite.

### Audit

The tools and test runner require Python 3.11+. From a clone, run `python3 tools/audit.py` (the marketplace ships only `plugin/`).
It reads local transcripts and the events log without changing them, and prints paths with the home folder as `~`.
Use `--since ISO`, `--session ID`, `--check C1` through `C9`, `--top N`, `--json`, or `--save`.
With `--session` and a check other than C1 or C4, the audit parses only that session's transcripts and runs only that check; the header's `scope` then says how many sessions its totals cover. C1 and C4 compare with other sessions, so they, and a run with no `--check`, parse all transcripts.
C5 counts with the weights that `priceWeights` selects.
C1 rows carry `share` (re-reads per file read), `base` (the median share of runs of the same agent type with no jump and at least 10 file reads, or of all such runs of that kind when fewer than 5) and `base_runs`.
C9 counts repeat read-backs of a session's own prune files and classes each repeated line as `after_compaction`, `after_prune`, `unmatched` (an archive was written between, but not for that read) or `in_context`; `--check C9` prints the totals, and the in-context chars per local day; the days before 0.4.17 are the baseline.
`--save` appends the summary to `<claude config dir>/contextmon/audit-history.jsonl` and first prints each check's change against the last saved run; C5 compares only with the last run saved with the same weights. It does not go with `--session`.
The events log keeps its newest 8 to 16 MiB, so event-based numbers can cover less than the `--since` window.

## Entry rules

The entry rules change a row the engine adds before it is stored, so the row stays changed in later requests. They apply to subagent rows too. The skills rule logs an `entry-cut` event per change; the reminder rule logs 1 per turn and loop, with the total.
- `subBatchRule` adds 1 text block to the end of the first prompt of a subagent, on each of its requests: send the read-only tool calls that do not depend on each other in 1 message. A subagent keeps what it got at its first request, so the switch acts on the subagents that start after it changes, and the start of a subagent that runs stays the same. The list of the subagents with the rule is in memory: a subagent that goes on after a restart goes on without the rule. A fork gets no rule.
- `entryRepeats` counts the copies of each output style reminder text per session and subagent, in memory. A compaction starts the count again. A plugin instance that did not see the session start (a resume, a fork, a reload or an update) passes every row until the first main turn that asked one has ended, so the stored rows the engine asks again keep their answer. A kept copy ends in `[contextmon: 1 of 10 copies kept]`: when another plugin joins and the engine asks the stored rows again, a row with that mark passes unchanged and does not count. A copy that passed before the count started has no mark, so such a second ask can drop it. Limit: with 9 of 10 copies gone, the output style can drift.
- `entrySkills` replaces each skill's text with a note to load it again. Limit: the model gets a skill's rules back only with a Skill call.

## Cache rules

- `shareStartCache` moves 1 cache mark and no text. Measured at the first request of a new session with a new prompt: 22,450 tokens read and 16,010 written, against 13,387 and 25,074 with the mark in its old place. Limit, not measured: the system block before the instruction block loses its mark, so a new session with other instruction files can read less than before.
- `shareStartParts` moves text and no mark: 4 sections of the system message just after the opening user message go to the end of the system array. Measured on 3 sessions of 1 account with a new prompt each: the 2 starts that hit read 32,123 tokens and wrote 7,521 and 3,485, against 10,941 and 28,692 at the start that missed; the last start had no MCP server connected. The MCP instructions stay, because they differ between starts. The first request after a compaction stays as it is. Limits: the sections lose their place inside the conversation, and how well the model then follows the output style is checked on short test sessions only; a cut that removes the skill list from that message ends the move of the sections, and the next request then writes again every token after the system blocks that stayed.

## Scratchpad alias

Claude Code names a session's scratchpad `<temp>/claude-<uid>/<project slug>/<session id>/scratchpad`, about 100 characters, and the model writes that path in full in each tool call. `scratchpadAlias` makes the short symlink `<temp>/s<uid>/<the first 4 hex characters of the session id>` to it, 1 character longer while the name holds anything but a link whose own target is this scratchpad, up to 8, and adds 1 context line at each session start and subagent start that asks the model to write the link in place of the long path. It makes the scratchpad folder too: Claude Code makes it only at first use, and a link to a missing folder takes no write. At main-session start, the same checks allow prune notes to use `<temp>/s<uid>/<first 8 hex>p/`. If that name is taken, new notes keep the full path.
- Only in bypassPermissions mode, read from the event or else from `permissions.defaultMode` of the user settings: in another mode a write through the link is denied.
- The temp folder is shared, so each folder from `/` down to it must be a real folder of root's or the user's own, sticky or closed to writes by others. Both `claude-<uid>` and `s<uid>` must be real folders of the user's own, closed to every other user, and each folder below `claude-<uid>` a real folder of the user's own. A temp folder reached through a link gets no alias, and any failed check gives no alias, no line and no error. Tested on Linux.
- A scratchpad path of another shape gets no alias and, at a session start, a toast that Claude Code changed its scratchpad layout: the setting can then go off.
- Old links stay until the temp folder is cleaned.

The link needs an `ln` with `-T` (GNU coreutils or uutils). With another `ln` the option makes no alias.

## Data and privacy

contextmon sends nothing itself. It runs only local commands (`sh`, `mkdir`, `chmod`, `rm`, `find`, `ls`, `head`, `tail`, `grep`, `cut`, `id`, `ln`, `readlink`, `wc`, `sed` and `mv`). The only network requests it rewrites are the engine’s own model requests.

**Trust boundary.** Any process running as your OS user can read the config directory, including the prune files and `events.jsonl`. Prune files hold the exact text of removed tool calls and results, including any secrets a tool printed, and the images of removed tool results, such as screenshots, are stored beside them. `events.jsonl` holds event metadata, not tool output. contextmon does not encrypt these files. Root can read them, and backups and disk images of the directory contain them too. Each event write sets the `contextmon` folder to `0700` and `events.jsonl` to `0600`. Mode `700` on new prune and tags folders keeps out other ordinary OS users, not processes running as you.

Once per process, after the first turn, contextmon removes each session’s prune folder and its tags if the folder has had no write for 30 days, or `cleanupPeriodDays` when lower. The sweep keeps a prune folder and its tags while another session’s state names its ID, canonical path, or recorded short path. A fork that adopts an idle parent after the sweep reads its state but before deletion can still lose that parent. A state file that is no JSON is searched as text for those names; a state file that cannot be read stops the sweep. The same lifetime applies to `saved-*` files and to the full texts under `shorten/` that a version before 0.6.52 kept. `events.jsonl` is capped at 16 MiB.

## Files

The Claude config directory is `$CLAUDE_CONFIG_DIR` when set and non-empty, otherwise `$HOME/.claude`. A relative `$CLAUDE_CONFIG_DIR` requires an absolute `$PWD`; without one, contextmon cannot resolve its files.

- `<claude config dir>/contextmon/config.json`: settings. A key the mod does not know is ignored, and the setting it was meant for keeps its default; a settings write leaves that key in the file. The mod keeps the settings it read for 1 second. A change saved in the settings pane or by `/contextmon on` or `/contextmon off` applies at once in that session. A change made by hand or in another session applies within 1 second to tool calls and prompts, and within about 30 seconds to model requests; a prune jump reads the file first, so a switch turned off there stops the next jump. The compact suggestion's switch is `cpcEnabled`: an `enabled` key has no effect. The old keys `cpcThresholdPct`, `cpcRemindPts`, `cpcUrgencyPts` and `cpcWorkflowPts` count only while no token key is set and all 4 hold the values of 1 old level: they then read as that level's token values, and the first token key written stores them. A missing or invalid value uses its default. At session start a toast names the keys this version ignores: unknown keys, invalid values and old keys that do not convert. The `shorten…` keys of the tool output shortening, which versions before 0.6.52 had, are ignored with no toast. A missing file uses the defaults. A file that cannot be read as a JSON object turns off pruning and compact suggestions: a toast says so at session start, and a settings write fails and keeps the file. Changes take effect without a reload. Saves are last write wins across sessions: 2 sessions that save in the same instant can lose one change.
- `<claude config dir>/contextmon/audit-history.jsonl`: summaries appended by `audit.py --save`; no size cap.
- `<claude config dir>/contextmon/events.jsonl`: Events, one JSON object per line. Past 16 MiB the file is cut to its newest half. An event of a subagent carries `agent`, the subagent id; an event of the main loop has no `agent`.
- `<claude config dir>/contextmon/prune/<session id>/p<N>.md`: the text one prune removed, prune `<N>` of the session.
- `<claude config dir>/contextmon/prune/<session id>/i<N>-<n>.<ext>`: an image from jump `<N>`. Images in removed tool results are stored next to the file at every jump, whatever `pruneImages` says. An image over 16 MiB of base64 text, or with invalid base64, has no copy: the file marks it `[image: no copy kept]`. If writing an image fails, the jump is cancelled and the run stays intact. A document part has no copy: the file marks it `[document: no copy kept]`. Runs containing a tool reference or calling a tool listed in `context_management.edits[].exclude_tools` are not selected for a jump.
- `<claude config dir>/contextmon/shorten/<session id>/<tool call id>.txt`: full text behind a tool result that a version before 0.6.52 shortened; this version writes none. The first finished turn of a process removes individual files older than 30 days (or `cleanupPeriodDays` if lower), even in the current session. A full text can expire while its session still runs.
- `<claude config dir>/contextmon/*.tmp`: temp files of a write that did not finish. The first finished turn of a process removes those older than 1 day.
- `<claude config dir>/contextmon/prune/<session id>/state.json`: the session's prune state.
- `<claude config dir>/contextmon/links/`: records which session owns each short prune path.
- `<claude config dir>/contextmon/tags/`: tags for pruned sessions, written after the state is saved. A tag is written at the first jump, at a later jump whose body contains no earlier stored run, at an adoption, and for a stored run that has no tag yet.
- `<claude config dir>/contextmon/saved-<day>-<session id>.json`: daily saving counts for one session; removed after 30 days (or `cleanupPeriodDays` if lower).

### Debug switches

For tests and diagnosis only. Any shell export that sets `CONTEXTMON_PRUNE_FAULT=1` or `CONTEXTMON_PRUNE_NORESEND=1` takes effect in sessions launched from that shell. Together they make pruned requests fail rather than recover.

- `CONTEXTMON_PRUNE_SHAPE=1`: log the shape and size of model requests.
- `CONTEXTMON_PRUNE_FAULT=1`: add extra cache marks to a rewritten request to test rejection.
- `CONTEXTMON_PRUNE_NORESEND=1`: do not retry a rejected main-session request.

## Troubleshooting

| Symptom | Cause | What to do |
| --- | --- | --- |
| “contextmon: ... missed the prompt cache on 3 requests in a row.” | Three requests before cache expiry each read less than half the previous prefix of at least 20,000 tokens. | Look up the main session or subagent in the `cache-alarm` row in `events.jsonl` to see how much it read and wrote. |
| “contextmon: the stored prune could not be applied (...)” | The hook could not safely replace stored runs. It released the session. | Check the `prune-release` reason against [Guard](#guard). Continue with the full conversation. |
| “contextmon: the prune makes no new jump in this session: ...” | Two failures stopped new jumps. Earlier runs still apply. | Check the `prune-off` reason below. Start a new session if you need new jumps. |
| “contextmon: subagent requests stay whole from now on in this session: ...” | A subagent prune write failed, or the API rejected the changed request and accepted the original. | Continue with whole subagent requests. If the toast ends in `write`, check the prune directory is writable. |
| “contextmon: the API refused a jump (status ...).” | The API rejected a new jump with 400 or 422. The hook undid the jump and sent the request again with the earlier jumps only. When that request is refused with 400 or 422 too, the full conversation goes out once. When the full conversation gets a 400 or 422 too, the jump was not the cause: it stays, new jumps go on, and no message shows. | New jumps stop for this session. Start a new session to try again. |
| “contextmon: the API answered status ... to a pruned request.” | The API returned 400, 413 or 422. The request stayed pruned. | If each request fails, run `/contextmon prune release`. |
| The status or the pane says “the API refused its cache mark, so only manual jumps run”. | The API refused a request with the extra prune mark and accepted it without the mark. The hook omits the mark for the rest of the session. | Run `/contextmon prune` when you want a jump, or start a new session. |
| “contextmon: this API route refused a pruned request (status N) and accepted the full one. ...” | The route answered 401 or 403 to a pruned request, or 400 or 422 to a stored prune with no new jump or to the request sent again after an undone jump, and accepted the same request whole. The prune turned itself off for the session. | Nothing: the session goes on whole. A new session tries the prune again. |
| “contextmon: the prune checked model requests in this session but found no main-loop request” | The hook checked requests but could not identify the main loop: no request line, and no request matched a main-loop step. | Restore the request line in the first system block (see [Seat](#seat)), or turn off `pruneEnabled` to silence this warning. |
| “contextmon: the prune saw no model request in this session” | No request reached the hook by the end of the first turn. The seat may be missing or the route unsupported. | Check [Seat](#seat). Turn off `pruneEnabled` if you do not want automatic pruning or this warning. |
| “contextmon: could not save ...: ...” | Saving a setting or clearing the session’s opt-out failed. | Check the error shown and the value in `/contextmon`. For a write error, check the config directory is writable before retrying. |
| “contextmon: could not save the ... level: ...” | Saving the level’s settings or clearing the session’s opt-out failed. | Check the error shown and the selected level in `/contextmon`. For a write error, check the config directory is writable before retrying. |
| “contextmon: ... stays ...” | The typed value was not a whole number in the displayed range. | Enter a whole number between the two limits shown. |
| `/contextmon prune` says the hook saw no model request. | The hook has not seen a request yet. | Send one prompt. If nothing changes, check the seat and route in [Seat](#seat). |
| A request returns status 400 or is rejected after a prune. | The API refused the pruned request. The status alone does not say why. | If failures repeat, run `/contextmon prune release`. The next request is cold. If the full conversation exceeds the window, release alone will not fix it. Release recommends `/compact` when the measured full conversation exceeds the window. |
| The prune saved nothing. | Automatic pruning is off, eligible tool output is below `pruneThreshold`, or new jumps have stopped for this session. | Check `pruneEnabled` and `pruneThreshold` in `/contextmon`. Where no pane opens, its status text shows the session state. Check `events.jsonl` for skips, stops or release. |

### Event reasons

| Event | Reason | What to do |
| --- | --- | --- |
| `prune-warn` | `sub-check` | The subagent was asked to write a checkpoint before the jump. |
| `prune` | `manual`, `turn-end`, `idle`, `inside`, `sub-inside`, `sub-silent` or `sub-turn-end` | Normal: no action. |
| `prune-cut`, `prune-adopt` | A cut kind and count, or an adopted run count | Normal: no action. |
| `prune-read`, `prune-rerun`, `prune-cache` | Tool name or total and extra cache writes | Normal: no action. |
| `prune-gate` | The break-even gate's numbers | Normal: no action. |
| `compact-avoided` | 1 compaction credit in Saved | Normal: no action. |
| `cold-ask` | `send`, `cancel` or `error` | A dialog error allows the send; cancel returns the prompt text. |
| `entry-cut` | `skills <chars>` or `style <chars>` | The entry rules shortened attachments; no action. |
| `prune-skip` | `break-even` | Estimated cache costs outweighed the saving; no action. |
| `prune-skip` | `mark-refused <n>` | Automatic jumps stop in this session; manual jumps still run. |
| `prune-skip` | `nothing`, `run`, `marks`, `sub-limit`, `sub-nocheck` | Normal: no action. |
| `prune-skip`, `prune-off` | `write` | Check the prune directory is writable. A prune file over 4 MiB cannot be written. |
| `prune-off` | `sub write` | Check the prune directory is writable. Subagent requests stay whole for this session. |
| `prune-skip` | `timeout`: the hook ran out of time on 1 request; that request went whole and the stored prune stays. A second overrun in the process releases the session with `error` | 1 row: no action. With a release: check the speed of the disk that holds the config directory. |
| `prune-skip`, `prune-off` | `shape` or `error` | Check [Seat](#seat) for supported requests. If new jumps have stopped, use a new session to try again. |
| `prune-status`, `prune-off` | `status <n>` | If pruned requests keep failing, run `/contextmon prune release`. |
| `prune-off` | `sub status <n>` | Continue with whole subagent requests. |
| `prune-release` | No reason (manual), or a cause in [Guard](#guard) | Continue with the full conversation. Start a new session to prune again. |
| `refused` | `subagent`, `idle`, `busy` or `gate` | Normal: no action. |
| `refused` | `off` | Run `/contextmon on` if you want suggestions. |
| `refused` | `shape` | Follow the dialog instructions in the refusal. |
| `dropped` | No reason: a yes whose turn ended by an abort, an error or a refusal did not compact (a toast says so), or the continue prompt after a compaction was not sent because you typed first. `compacted`: the host or you compacted before the yes ran, so the yes was spent. `swap`: `/clear`, `/resume` or a rewind landed between the turn end and the compaction | Ask again in the next Compact dialog, or go on. |
| `compact-failed` | `veto` or `error` | The context stayed unchanged. Try `/compact` when you are ready. |

## Stable interface

- Config keys: `priceWeights`, `cpcEnabled`, `cpcThresholdTokens`, `cpcTimeoutMin`, `cpcOnTimeout`, `cpcRemindTokens`, `cpcUrgencyTokens`, `cpcWorkflowTokens`, `pruneEnabled`, `pruneThreshold`, `pruneKeepTurns`, `pruneIdle`, `pruneInsideTurn`, `pruneBreakEven`, `pruneSubagents`, `pruneSubSilent`, `keepPictures`, `keepPictureTools`, `pruneImages`, `pruneAgentOutput`, `pruneSkills`, `pruneRepeats`, `pruneRestored`, `pruneRepeatParts`, `entryRepeats`, `entrySkills`, `subBatchRule`, `shareStartCache`, `shareStartParts`, `shareSubStart`, `loopHandoff`, `loopHandoffCalls`, `loopHandoffStop`, `loopHandoffWrites`, `coldGuard`, `coldGuardMinTokens`, `scratchpadAlias`, `showAdvanced`.
- Event fields: `ts` (ISO timestamp), `session` (session ID), `event`, `tokens`, and, for the events below, `reason`. The `tokens` field counts context tokens for reminder events; for `prune` and `prune-rerun` it estimates the amount removed by the jump or by the original call's removal, respectively.
- `entry-cut`: `skills <chars>` or `style <chars>` counts the characters removed from prompt attachments: 1 row per skills block, and 1 row per turn and loop for the output style reminders.
- `cold-ask`: `send`, `cancel` or `error` records the cold-cache dialog outcome; an error lets the prompt through.
- `handoff-stop` records a stopped read-only loop; `handoff-yield` records when reads resume after 3 refused requests; `handoff-brief` records a refused incomplete scout brief. `scout-return` records the scout’s model, calls and token usage. Only `handoff-stop` has a reason: the tool name, or for Bash the program and the read subcommand of its first command, such as `kubectl logs`, never an argument.
- Reminder events: `arm`, `ask`, `yes`, `other`, `next`, `off`, `esc`, `timeout`, `refused` (reason: `subagent`, `off`, `idle`, `busy`, `shape` or `gate`), `compact`, `compact-failed` (reason: `veto` or `error`), and `dropped` (no reason, `compacted` or `swap`: a yes that did not compact, or a continue prompt not sent). `other` is a typed answer, which goes to Claude and compacts nothing.
- A `cache-alarm` row, with 1 toast, marks the third miss in a row of the main loop or of 1 subagent. A request misses when it reads less than half of the prefix that the request before it left, and that prefix held at least 20,000 tokens. A request after a gap longer than the cache lifetime (the session's for the main loop, 5 minutes for a subagent) neither counts nor ends the run. `tokens` is the cache write of the third request. The reason is `<name>: 3 misses, read <n> of <prefix>`. When the engine names causes for its latest miss, the row adds `, latest miss <causes>` and the toast carries them. That miss can come from another request.
- Prune events and reasons (`prune-read` and `prune-rerun` cover identified subagent requests too and carry the subagent ID in `agent`):
  - `prune`: `manual`, `turn-end`, `idle`, or `inside` (manual or automatic). A subagent request gives `sub-inside`, `sub-silent` or `sub-turn-end`.
  - `prune-warn`: `sub-check` when a subagent is asked to write a checkpoint.
  - `prune-dry`: `tokens` estimates what a manual prune would remove. The reason is `<n> runs`, `gate`, `stopped`, `turn`, `norun`, `nothing` or `marks`.
  - `prune-cut`: `<kind> <count>` at a jump or compaction; `tokens` estimates the text removed or counts 1,600 tokens per image.
  - `prune-skip`: `run` (once per session and process for a stored run that does not fit), `nothing`, `marks`, `break-even`, `mark-refused <n>` (the extra prune mark got status `<n>` and the same request passed without it), `sub-limit`, `sub-nocheck`, `timeout`, `shape`, `write`, or `error`.
  - `prune-status`: `status <n>` when a pruned request answers 400, 413, or 422, or answers 401 or 403 and then passes whole. A second row ends in `jump kept` when the full conversation was refused too.
  - `prune-gate`: the break-even gate of an automatic jump; `tokens` is the removed estimate and the reason is `<rule> kept <n> grown <n> head <n> from <i>/<count> [unmeasured] pass|refuse`, or `<rule> off|marks|idle` with `tokens` 0 when the gate does not run. `unmeasured`: the stream has no measured request (the first after a plugin reload or a restart), so grown is 0 and the whole kept tail counts as written again.
  - `compact-avoided`: a request whose real body passed a compaction point of a session with no prune. `tokens` is the weighted credit added to "Compactions avoided"; the reason is `ceiling <n> body <n> [expired]`, the compaction point, the tokens the request sent and whether its cache had expired.
  - `prune-cache`: after the request of a jump, in the main loop or in a subagent. `tokens` is what that request read from the cache; the reason is `write <n>, extra <m>`, the tokens it wrote and the part charged to the jump.
    [tools/breaks.py](tools/breaks.py) compares request records and reports cache breaks by cause and weighted cost.
    Run `python3 tools/breaks.py --days 3`.
    Malformed transcript rows are skipped; stderr reports their count per file. A break's cause comes from the request diff, never from the engine's latest miss cause.
  - `prune-off`: `shape`, `write`, or `error` when new jumps stop, or `status <n>` when a refused jump is undone and new jumps stop, with the status of each retry (`undone <n>`: without the new jump, `full <n>`: the full conversation), or pruning is disabled for the session after a rejected request succeeds unpruned. A reason that starts with `sub` (`sub status <n>` or `sub write`) leaves only subagent requests whole.
  - `prune-read`: the tool name when its input holds the text `/contextmon/prune/`. `tokens` is the size of the call's result in the request, 1 token for each 2.6 characters, as for a removed call: the text that the read brought back into the context. A `REPL` call returns only a receipt, `(dispatched #N)`, so its event is logged when a later `Poll` result of the same agent holds the `repl-eval` event of eval N, and `tokens` is the size of that event.
  - `prune-rerun`: the tool name when the same tool and input as a removed call are used again. Only the calls in the request body count. A call that a tool makes inside its own script is not in the body, so where the model runs its tools through such a script, a rerun needs the same script text again, and this event and the pane row "Fetched again" read low. `prune-read` still shows each read of a prune file.
  - `prune-release`: the cause listed in Guard for an automatic release, no reason for a manual release; `tokens` is 0.
  - `prune-adopt`: the number of adopted runs; `tokens` is 0.
- Prune state: a stored run’s optional `drop` lists the zero-based system rider numbers omitted from its replacement. The value `off: 'released'` means pruning is off for this session.
- Tag file name: `<session id>.<tool call id>`. Tool call IDs must be 20–128 letters, digits, `_` or `-`; other IDs are written as `-`. The content is an ISO timestamp.
- Compaction dialog header: `Compact`.

## Update

Update the checkout to the desired release, then rerun `python3 tools/install.py` with the same marketplace flags (or no flags for the default).

Then restart Claude Code: a session that runs keeps the version it loaded.

## Uninstall

1. In each open session that was pruned, run `/contextmon prune release`, then `/compact` if the conversation is long. Without the mod, the engine sends the full stored conversation, which can exceed the context window.
2. Run `claude plugin uninstall contextmon@claude-plugins` (substitute the chosen marketplace name).
3. Delete `<claude config dir>/contextmon` to remove the settings and all stored tool output.
4. Remove the contextmon seat from `appendPlugins` or `prependPlugins` in your settings; keep other entries.
5. The marketplace remains registered. Only if no other plugin uses it, run `claude plugin marketplace remove claude-plugins` (substitute the chosen name).
6. Scratchpad alias links under `<temp>/s<uid>/` remain until the temporary directory is cleared.
