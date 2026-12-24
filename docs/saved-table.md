# How the Saved table counts

The pane of `/contextmon` shows this table. The numbers are estimates.

## Weights and prices

`priceWeights` selects the weights. With `plan` (default), an uncached input token counts 1, a cache read 0.04, a 5-minute or 1-hour write 2, and an output token 5, based on a subscription plan’s 5-hour meter (2026-11-30, one account, one model). For API key, cloud provider or gateway sessions, `list` uses API list prices: a read counts 0.1 of the input price, or the model’s own ratio where lower (0.025 for Claude Fable 5.2 and Claude Mythos 5.2, 0.05 for Claude Opus 5.5 and Claude Sonnet 5.5), and a 5-minute write 1.25; the other weights are unchanged. Each request counts at the price of the model that answered it, over the input price of Claude Opus 5.5 ($4 per million tokens, list prices of 2026-12-10): a Claude model takes the selected weights times its input price, for example 2 for Claude Fable 5.2 and 0.5 for Claude Sonnet 5.5; a GPT model takes OpenAI’s list ratios (a cached input 0.05, a write as an input, an output 5) times its input price. A model id with a provider prefix or suffix takes the price of the model it names, and another version of a listed Claude family takes that family’s price. A model with no known price counts at the selected weights. Days already saved keep the weights they were counted with.

## Token rows

The table has token rows and cost rows. “Tokens after cmon” is the plain token sum of every model request, rewritten or not: uncached input, cache reads, cache writes and output; its share is the part of “Tokens before cmon” that the rewrites removed, positive for a saving; “Tokens before cmon” adds the tokens the rewrites removed (tokens above the engine's body count against them). Sessions that ran a version before 0.6.15 hold no plain sum: the 2 token rows count only the sessions with a sum, so on a day with both kinds of session they read below the day's total and do not compare with the cost rows. A column with fewer days that hold a sum than days of data shows their count, for example `5k (2d)`.

## Cost rows

The cost rows are the weighted cost in US dollars, at $4 per million weighted tokens: “Cost after cmon” is the weighted cost of every request and of the summary request of each compaction for which the engine reports usage, its share the net saving over the cost before cmon, positive for a saving, and “Cost before cmon” adds the net saving to it. Most removed tokens are cache reads, the cheapest kind, so the tokens fall by a larger share than the cost. With the `plan` weights the dollars are the API value of the plan's meter, not a bill. The six rows under “Cost after cmon” make up the difference in cost, a saving positive and an added cost negative: “Text removed”, “Shared start”, “Cache rewrites”, “Fetched again”, “Compactions avoided” and “Loop handoff”; each share divides by the cost before cmon.

### The session with no prune

They compare with a session with no prune. That session compacts at 245K real tokens (the 75th percentile of 498 measured compactions; the estimate is scaled by the stream's last measured ratio of real to estimated tokens) or at the context window if that is lower, and goes on at 77K tokens (the median measured size after a compaction). A subagent's session compacts at the whole window. Its body grows and drops like a sawtooth, so right after its compaction a request can count a loss.

### Text removed, cache rewrites, shared start

“Text removed” scales the estimated tokens to the request's real input and counts a cache read per token, or a cache write on a request after the cache lifetime. “Cache rewrites” charges the extra write of a jump request at the write price minus the read price. “Shared start” credits the write that the moved start mark avoids.

### Compactions avoided and fetched again

“Compactions avoided” credits, per compaction of the session with no prune, a read of the context, the summary (about 4.8K tokens, the median of 2640 compactions) at the output price, and while the cache is live a write of the 52K of the 77K that is new (the first 25K stays cached). “Fetched again” charges a write per token of tool output fetched again.

### Loop handoff

“Loop handoff” credits, per scout report, what the main session would have paid to run the scout's requests itself, less the scout's own cost: each request carries the main session's last context in place of the scout's, and the tokens the scout's loop added are written once, all at the main session's model. The scout's output counts more in the main session, because the scout role's 2 lines on short thinking and short tool input cut a scout's output and the main session runs without them. The factor depends on the scout's model (13 runs each, 2026-12-11 and 2026-12-12): 1.156 for a Haiku scout (12,980 to 11,230 output tokens a run), 1.181 for Opus (7,178 to 6,077) and 1.224 for Fable (8,822 to 7,207). A GPT scout showed no cut (2,515 to 2,541), so its output counts 1 time, as does a model with no measure. A scout on a pricier model than the main session can count a loss. The credit leaves out that the main session would carry those tokens on its later requests (so it reads low) and the scout's report the main session reads (so it reads high).

## Limits of the estimate

A request that only reads removed text back counts with its whole cost under “Fetched again”. The model assumes the same requests and output with no prune: a prune can cause extra requests that then count on both sides, so the saving reads high. The compaction estimate leaves out the detail a compaction loses.

## Older days

Days before version 0.4.52 used another measure and count nothing. Days before version 0.4.64 priced “Text removed” against the engine's body and keep no “Compactions avoided” credit. The “Shortened” credit that a version before 0.6.52 saved counts nothing.

## Tables and files

“Subagent results cut” counts what those cuts kept out of main session requests; it adds nothing to the totals. Two more tables split the numbers into the main session and subagents; neither repeats that row. A column with fewer days of data than its span shows the count of days, for example `7 days (2)`. Each session adds its numbers to 1 file per day, `contextmon/saved-<date>-<session>.json` in the Claude config directory, and the first finished turn of a process removes files older than 30 days (or `cleanupPeriodDays` if lower). The days count up from the first day with data.
