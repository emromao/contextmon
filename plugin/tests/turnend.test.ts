// contextmon's own Compact dialog: it opens when a main turn ends past the threshold, and compacts with no continue prompt.
import { expect, mock, test } from 'claude-code/testing'

import { DEFAULTS } from '../hooks/config'
import { END_TURN_TEXT, NOT_NOW_TEXT, turnEndQuestion } from '../hooks/rules'
import { compactCall, engine, slowPollClock, start, turnEnd, typed } from './engine'

const PEER = { text: 'merged', wait: false, origin: { kind: 'peer' } } as never
const KEEP = turnEndQuestion(275000, DEFAULTS).questions[0]!.options[0]!.description

test('a_turn_end_past_the_threshold_opens_the_dialog_and_a_yes_compacts_with_no_continue', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.open.map(d => d.header)).toEqual(['contextmon'])
  b.open[0]!.answer('Yes, compact')
  await clock.settle()
  expect(b.compacts.map(c => c.instructions)).toEqual([KEEP])
  expect(b.continues()).toEqual([])
  expect(b.events).toEqual(['arm', 'ask', 'yes', 'compact'])
  expect(b.marks.get('ca-1')).toBe('idle')
  // The faked compaction leaves 275k: the next turn end marks that size and asks nothing.
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.open.length).toBe(1)
  expect(b.marks.get('asked:ca-1')).toBe(275000)
  // A size under the threshold clears the mark, so the next crossing asks.
  b.s.tokens = 60000
  await $.turn.complete(turnEnd())
  b.s.tokens = 210000
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.open.length).toBe(2)
})

test('a_turn_that_a_peer_session_started_asks_too', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.prompt.submit(PEER)
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.reminders()).toBe(0)
  expect(b.open.length).toBe(1)
})

for (const onTimeout of ['compact', 'nothing'] as const)
  test(`no_answer_${onTimeout}`, { timeoutMs: 60_000 }, async ($, on) => {
    const clock = slowPollClock(on)
    const b = engine(on, { config: { cpcOnTimeout: onTimeout } })
    await start($, clock)
    await $.turn.complete(turnEnd())
    // The slowed clock asks the 0 ms timer at 1 min.
    await clock.advance(60_000)
    await clock.settle()
    expect(b.open.length).toBe(1)
    await clock.advance(270_000 - 1)
    expect(b.open[0]!.aborted).toBe(false)
    await clock.advance(1)
    await clock.settle()
    expect(b.open[0]!.aborted).toBe(true)
    expect(b.compacts.length).toBe(onTimeout === 'compact' ? 1 : 0)
    expect(b.events).toContain('timeout')
    expect(b.continues()).toEqual([])
  })

test('timeout_0_with_compact_compacts_at_the_turn_end_with_no_dialog', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { config: { cpcTimeoutMin: 0 } })
  await start($, clock)
  b.s.draft = 'and then'
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts).toEqual([])
  b.s.draft = ''
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.open).toEqual([])
  expect(b.compacts.map(c => c.instructions)).toEqual([KEEP])
  expect(b.continues()).toEqual([])
  // The faked compaction leaves 275k: no second one until the context grows.
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.length).toBe(1)
})

test('timeout_0_with_compact_takes_the_sessions_own_dialog_as_a_yes', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { config: { cpcTimeoutMin: 0 } })
  await start($, clock)
  expect((await $.tool.call(compactCall())).deny).toBe(END_TURN_TEXT)
  expect(b.open).toEqual([])
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.map(c => c.instructions)).toEqual(['keep the spec path; drop the discussion'])
  expect(b.continues().length).toBe(1)
})

test('timeout_0_with_nothing_keeps_the_dialog', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { config: { cpcTimeoutMin: 0, cpcOnTimeout: 'nothing' } })
  await start($, clock)
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.open.length).toBe(1)
  expect(b.compacts).toEqual([])
})

test('next_boundary_asks_again_after_cpcRemindTokens_of_growth', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  await $.turn.complete(turnEnd())
  await clock.settle()
  b.open[0]!.answer('Next boundary')
  await clock.settle()
  for (const [tokens, dialogs] of [[324000, 1], [325000, 2]] as const) {
    b.s.tokens = tokens
    await $.prompt.submit(typed())
    await $.turn.complete(turnEnd())
    await clock.settle()
    expect(b.open.length).toBe(dialogs)
  }
  expect(b.compacts).toEqual([])
})

test('the_sessions_own_dialog_counts_as_the_ask', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Next boundary')
  expect((await call).context).toEqual([NOT_NOW_TEXT])
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.open.length).toBe(1)
})

test('not_this_session_ends_the_dialogs', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  await $.turn.complete(turnEnd())
  await clock.settle()
  b.open[0]!.answer('Not this session')
  await clock.settle()
  expect(b.marks.get('ca-1')).toBe('off')
  b.s.tokens = 390000
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.open.length).toBe(1)
})

test('a_typed_answer_goes_to_the_prompt_box', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  await $.turn.complete(turnEnd())
  await clock.settle()
  b.open[0]!.other('fix the login first')
  await clock.settle()
  expect(b.fills).toEqual(['fix the login first'])
  expect(b.compacts).toEqual([])
})

test('a_new_prompt_closes_the_dialog_and_the_next_turn_end_asks_again', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  await $.turn.complete(turnEnd())
  await clock.settle()
  await $.prompt.submit(PEER)
  await clock.settle()
  expect(b.open[0]!.aborted).toBe(true)
  expect(b.compacts).toEqual([])
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.open.length).toBe(2)
})

const SDK = { text: 'go', wait: false, origin: { kind: 'sdk' } } as never
const none: [string, Parameters<typeof engine>[1], { reason?: string; draft?: string; sdk?: true }][] = [
  ['at_the_threshold', { tokens: 200000 }, {}],
  ['while_a_background_agent_runs', { agents: [{ status: 'running' }] }, {}],
  ['when_disabled', { config: { cpcEnabled: false } }, {}],
  ['after_an_aborted_turn', {}, { reason: 'aborted' }],
  ['while_the_user_types', {}, { draft: 'and then' }],
  ['for_an_sdk_host', {}, { sdk: true }],
]
for (const [name, o, more] of none)
  test(`no_dialog_${name}`, async ($, on) => {
    const clock = mock.clock(on)
    const b = engine(on, o)
    b.s.draft = more.draft ?? ''
    await start($, clock)
    if (more.sdk) await $.prompt.submit(SDK)
    await $.turn.complete(turnEnd(more.reason))
    await clock.settle()
    expect(b.open).toEqual([])
    expect(b.compacts).toEqual([])
  })
