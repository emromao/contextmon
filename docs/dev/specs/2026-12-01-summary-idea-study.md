# Summaries in place of old prompts and final answers: a study

Date: 2026-12-01. Status: **closed by the owner for now, nothing built.** The
prune keeps every prompt and every final answer byte for byte (design Goal 3,
Anti-goal 6), and "a summary that a model writes" stays a Non-goal.

Design: `2026-11-29-context-prune-request-route-design.md`. Measurements:
`2026-11-29-context-prune-request-route-measurements.md`.

## The idea

The model answered a prompt after it read the full prompt. Later turns need only
enough of the old prompt and the old answer to keep the thread. So: replace each
old prompt and each old final answer by a short summary, and add 1 line that
names the file with the original text, as the prune notes do.

- Sketch 1: at the next request, prompt N and answer N are summaries.
- Sketch 2: inside a long turn, the prompt of the running turn becomes a
  summary, and a progress summary stands for the removed steps.
- Expected: prompts are small, answers are larger and are the better target.

## Variants

| ID | Rule |
| --- | --- |
| V0 | Today: policy A of the design, with the cache mark. Prompts and answers whole. |
| V1 | "Lag 0": at the first request of turn N+1, answer N (or prompt N and answer N) is a summary. The whole answer N was never input, so it was never written to the cache. |
| T | As V1, but only the thinking blocks of answer N leave. The answer text stays whole. |
| V2 | At each jump of V0, the answers or prompts of the finished turns older than the newest k leave together with the tool runs. |
| V2f | As V2, but only an item that stands at or after the first block that the jump changes anyway. |
| V2-roll | An answer leaves at each turn end, with no wait for a jump. |
| V3 | Sketch 2: the prompt of the running turn leaves at an inside-turn jump. |

Summary source: M, mechanical, the first 300 and the last 300 characters of the
item. S, the model ends each final answer with a short marked summary (60 output
tokens). H, the hook asks a small model. Summary size in the replay: 0 tokens
(upper bound), 90 (S: 60 plus 30 for the file line), 180 (M: 150 plus 30). An
item at or under the summary size stays whole.

## Method

1. **Replay.** The replay of the design, extended: the same frozen corpus of 30
   days of main sessions (2,044 of 2,046 segments matched), the same cache model
   and the same price scale (cache read 0.05x of the input price, 1-hour write
   2x). No model request. Cost is the modelled input-side cost; "total" adds the
   output tokens.
2. **Hand count.** 15 sessions drawn with a seed from 150 sessions with 8 to 40
   typed prompts. For each turn N of 3 or more: what does the turn need from
   earlier turns? R0 nothing, R1 a detail of turn N-1, R2 a detail of turn N-2
   or older that the M cut keeps, R3 one that the M cut loses.
3. **Counts over transcripts.** 465 interactive sessions with 3 or more turns:
   4,138 turns, 4,089 final answers, 3,651 pairs of answer N and prompt N+1.
4. **2 critic reads**: cost and API rules, answer quality and behaviour.

## Result 1: prompts, answers and thinking are 5.5% of the input cost

Share of the modelled input cost by part of the context:

| Part | No prune | V0 |
| --- | ---: | ---: |
| Fixed session start | 34.4% | 47.6% |
| Tool runs that stay | 58.9% | 33.8% |
| Other (unplaced) | 3.4% | 11.4% |
| Final answer text | 1.70% | 2.98% |
| Notes | 0 | 1.65% |
| Thinking of final answers | 0.71% | 1.21% |
| Prompt, attached text | 0.56% | 0.86% |
| Prompt, typed text | 0.30% | 0.46% |

Sizes in tokens (5,325 answers, 5,357 prompts):

| Item | p50 | p90 | p99 | mean |
| --- | ---: | ---: | ---: | ---: |
| Final answer text | 436 | 1,081 | 2,029 | 513 |
| Thinking of a final answer | 48 | 465 | 1,885 | 181 |
| Prompt, typed | 33 | 1,339 | 8,775 | 540 |
| Prompt, attached | 0 | 2,180 | 7,451 | 580 |

The typed tail holds pastes that carry no mark. The count over transcripts gives
p50 43, p90 305 and p99 2,071 characters for a typed prompt, and 72.8% under 100
characters.

## Result 2: only 2 placements are cheaper than V0

Modelled input cost over the 30 days. A positive percent is cheaper than V0.

| Variant | Input cost | Against V0 | With output |
| --- | ---: | ---: | ---: |
| No prune | 4,511.65 | -37.07% | -27.67% |
| V0 | 3,291.40 | 0 | 0 |
| V1, answers, size 90 | 3,169.92 | +3.69% | +2.62% |
| V1, answers, size 180 | 3,177.91 | +3.45% | +2.57% |
| V1, answers of 300 tokens or more, size 90 | 3,171.04 | +3.66% | +2.59% |
| V1, answers, size 90, thinking stays | 3,206.20 | +2.59% | +1.79% |
| V1, prompts and answers, size 90 | 3,437.25 | -4.43% | -3.45% |
| T | 3,255.10 | +1.10% | +0.82% |
| V2f, k=1, answers, size 0 / 90 / 180 | 3,247.93 / 3,250.52 / 3,253.11 | +1.32% / +1.24% / +1.16% | +0.99% / +0.79% / +0.87% |
| V2f, k=2, answers, size 0 / 90 / 180 | 3,272.28 / 3,273.45 / 3,274.62 | +0.58% / +0.55% / +0.51% | +0.43% / +0.27% / +0.38% |
| V2f, k=1, prompts and answers, size 90 | 3,249.30 | +1.28% | +0.82% |
| V2, k=1, answers, size 0 / 90 / 180 | 3,356.02 / 3,367.75 / 3,368.60 | -1.96% / -2.32% / -2.35% | -1.47% / -1.87% / -1.75% |
| V2, k=2 or 3, answers | 3,393.63 to 3,412.05 | -3.11% to -3.67% | -2.32% to -2.82% |
| V2, k=1, prompts, size 0 / 90 / 180 | 3,583.26 / 3,447.83 / 3,420.30 | -8.87% / -4.75% / -3.92% | -6.62% / -3.68% / -2.92% |
| V2-roll, answers | 3,494.48 to 3,509.62 | -6.17% to -6.63% | -4.60% to -5.09% |

Why V2 loses: an item that stands before the first block of the jump moves the
cache mark back, and the request writes again what it read from the cache
before. At the 5,550 change requests of V0, V2 moved the mark back at 811, and
the written tokens rose from 31,800,623 to 44,844,978 (5,730 to 8,080 for each
change). V2f takes only the items after the mark: 0 of its changes wrote more
than V0.

Why prompts lose: a prompt stands before its turn's tool runs and answer, so its
change is always early. Prompts stay whole in every variant that saves.

Why V1 saves most: answer N was output, never input. A summary at the first
request of turn N+1 changes no cached block, and the whole answer is never
written at the write price.

Where V1 (answers, size 90) saves its 121.48: 11.11 in the 1,408 segments under
5 turns, 63.25 in the 280 segments of 5 to 20 turns, 47.12 in the 29 segments
over 20 turns. V2f k=1 size 90 saves 40.88, T saves 36.31.

Thinking blocks of old final answers stay in the sent context. For Opus 5.5
(1,816 pairs), the context grew by a median of 1,288 tokens from the last
request of turn N to the first of turn N+1, against 908.5 output tokens. The
residual is 45 tokens with the full output and 596 with the text alone. This is
a reading from usage rows, not a proof for each block.

## Result 3: V1 removes the text that the next prompt leans on

Hand count, 9 sessions judged in full and 1 turn of a 10th:

| R0 | R1 | R2 | R3 | Unresolved |
| ---: | ---: | ---: | ---: | ---: |
| 2 | 85 | 2 | 1 | 6 |

85 of 90 judged turns need a detail of the turn right before. 3 of 90 need an
older detail, and the M cut loses 1 of the 3.

Counts over the 3,651 pairs:

- 77.5% of next prompts are under 100 characters.
- 16.9% reply by number or label. In 6.8% of all pairs the numbered line of
  answer N lies in the part that M cuts (22 of 24 drawn cases confirmed by hand).
- 11.2% are an approval. 261 of the 355 approvals after a long answer follow an
  answer with no question mark, so the approved thing stands in the body.
- Of 360 prompts that use a label of an answer, 346 point 1 turn back.
- M keeps 33.4% of the identifiers of a long answer (paths, code spans, hashes,
  numbers). The cut middle holds table rows in 21.2% of long answers and a code
  fence in 25.3%.

After a prune the final answer is the only place in the context that says what
the removed tool runs found (design R7, measurement P5).

Read back: 1 read of the prune file costs about 3,700 input-token units. 1 cut
answer saves about 12 units for each later request. The gain of V1 over V2f k=1
is 1 answer for 1 turn, 73 to 290 units. So V1 loses money when 2% to 7.8% of
turns read back, and the hand count says 94% of turns need the detail.

## The critics

- V1: rejected. It removes the answer that the person replies to.
- V3: rejected. It replaces the task in work. S has no final answer to use
  inside a turn. H puts another model's claim of progress into the record that
  the model reasons from. Each new summary rewrites the running turn.
- V2: only as V2f, answers only, the newest finished turn whole.
- S: it changes the visible answer and the transcript, and costs 60 output
  tokens an answer (6.1 over the 30 days). H: a model request, against design
  Goal 1.
- Prompts: the wrong target. M changes 4.9% of them, and those hold the specs
  and the standing rules.

## Verdict

1. V1 on the answer text: no. The 3.69% is the largest number, and the hand
   count says the next turn needs that text.
2. V2f k=1 on answers: 87 of 90 judged turns need nothing older than the newest
   turn. It saves 1.2% to 1.3%. Not built.
3. T (thinking only, lag 0): 1.10%, the answer text stays whole. Not built.
4. V2, V2-roll, V3 and every prompt variant: no. They cost more than V0.
5. The next saving is in the fixed session start and the tool runs that stay:
   81.4% of the input cost of V0 together.

## Not verified

- No request with a changed final answer, or with the thinking blocks of a kept
  answer removed, was sent. The API can refuse it. V2f and T need that probe
  before any build.
- The replay code is scratch code and is not in this repository. Its tables were
  read, its code was not reviewed line by line.
- The hand count covers 90 turns of 15 drawn sessions, and 6 more turns stayed
  unresolved.
- How many of the 85 details a 90-token summary from a model keeps: not
  measured.
- The quality of T: not measured. Measurement P8 shows that the model answers
  from thinking blocks of kept messages.
