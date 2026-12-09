// The Compact dialog's own deadline: the earlier of cpcTimeoutMin and the cache lifetime from the last
// model request less its lead; at it, cpcOnTimeout compacts (as a yes) or does nothing.
import { expect, test } from 'claude-code/testing'

import { CONTINUE_TEXT, END_TURN_TEXT, TIMEOUT_TEXT } from '../hooks/rules'
import { compactCall, engine, slowPollClock, start, turnEnd } from './engine'

// No model request and no cache lines: 5 min from the open less the 30 s lead, under a 10 min timeout and with none.
for (const min of [10, 0])
  test(`timeout_nothing_min_${min}`, { timeoutMs: 60_000 }, async ($, on) => {
    const clock = slowPollClock(on)
    const b = engine(on, { config: { cpcOnTimeout: 'nothing', cpcTimeoutMin: min } })
    await start($, clock)
    const call = $.tool.call(compactCall())
    await clock.settle()
    await clock.advance(270_000 - 1)
    expect(b.open[0]!.aborted).toBe(false)
    await clock.advance(1)
    await clock.settle()
    expect(b.open[0]!.aborted).toBe(true)
    expect(await call).toEqual({ deny: TIMEOUT_TEXT })
    expect(b.marks.get('ca-1')).toEqual({ armed: 275_000 })
    expect(b.events.at(-1)).toBe('timeout')
    await $.turn.complete(turnEnd())
    await clock.advance(60_000)
    expect(b.compacts.length).toBe(0)
    expect(b.continues()).toEqual([])
  })

// A main model request at 0 s, the dialog at 60 s, no timeout of its own, a 5m cache: it closes 4.5 min after the request.
test('timeout_counts_from_last_request', { timeoutMs: 60_000 }, async ($, on) => {
  const clock = slowPollClock(on)
  const b = engine(on, { config: { cpcOnTimeout: 'nothing', cpcTimeoutMin: 0 } })
  await start($, clock)
  // The turn.step hook notes the last model request; the stream's own end does not matter here.
  const step = $.turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 })
  await (async () => {
    for await (const _ of step);
  })().catch(() => undefined)
  await clock.settle()
  await clock.advance(60_000)
  const call = $.tool.call(compactCall())
  await clock.settle()
  await clock.advance(210_000 - 1)
  expect(b.open[0]!.aborted).toBe(false)
  await clock.advance(1)
  await clock.settle()
  expect(b.open[0]!.aborted).toBe(true)
  expect(await call).toEqual({ deny: TIMEOUT_TEXT })
})

test('timeout_minutes_first', { timeoutMs: 60_000 }, async ($, on) => {
  const clock = slowPollClock(on)
  const b = engine(on, { config: { cpcOnTimeout: 'nothing', cpcTimeoutMin: 2 } })
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  await clock.advance(120_000)
  await clock.settle()
  expect(b.open[0]!.aborted).toBe(true)
  expect(await call).toEqual({ deny: TIMEOUT_TEXT })
})

test('timeout_compact', { timeoutMs: 60_000 }, async ($, on) => {
  const clock = slowPollClock(on)
  const b = engine(on, { config: { cpcOnTimeout: 'compact' } })
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  await clock.advance(270_000)
  await clock.settle()
  expect(await call).toEqual({ deny: END_TURN_TEXT })
  await $.turn.complete(turnEnd())
  // The slowed clock asks the 0 ms compaction timer at 1 min.
  await clock.advance(60_000)
  await clock.settle()
  expect(b.compacts.map(c => c.instructions)).toEqual(['keep the spec path; drop the discussion'])
  expect(b.marks.get('ca-1')).toBe('idle')
  expect(b.continues()).toEqual([CONTINUE_TEXT])
})

const row = (h: number, m: number) => `"cache_creation":{"ephemeral_1h_input_tokens":${h},"ephemeral_5m_input_tokens":${m}}`

test('one_hour_cache_waits_the_timeout_row', { timeoutMs: 60_000 }, async ($, on) => {
  const clock = slowPollClock(on)
  const b = engine(on, { cacheLines: row(900, 0), config: { cpcOnTimeout: 'nothing', cpcTimeoutMin: 10 } })
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  await clock.advance(270_000)
  await clock.settle()
  expect(b.open[0]!.aborted).toBe(false)
  await clock.advance(599_999 - 270_000)
  await clock.settle()
  expect(b.open[0]!.aborted).toBe(false)
  await clock.advance(1)
  await clock.settle()
  expect(b.open[0]!.aborted).toBe(true)
  expect(await call).toEqual({ deny: TIMEOUT_TEXT })
})

test('mixed_row_closes_as_5m', { timeoutMs: 60_000 }, async ($, on) => {
  const clock = slowPollClock(on)
  const b = engine(on, { cacheLines: row(900, 40), config: { cpcOnTimeout: 'nothing' } })
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  await clock.advance(270_000)
  await clock.settle()
  expect(b.open[0]!.aborted).toBe(true)
  expect(await call).toEqual({ deny: TIMEOUT_TEXT })
})
