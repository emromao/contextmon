// The config file's settings on the whole of contextmon: read on every use, a bad file as the defaults.
import { expect, mock, test } from 'claude-code/testing'

import type { Config } from '../hooks/config'
import { CONTINUE_TEXT, gateText, OFF_TEXT } from '../hooks/rules'
import { compactCall, engine, start, turnEnd, typed, workflow, WORKFLOW_OK } from './engine'

test('disabled_sends_no_reminder_and_refuses_the_dialog', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { config: { cpcEnabled: false }, pct: 30 })
  await start($, clock)
  expect(b.reminders()).toBe(0)
  expect(await $.tool.call(compactCall())).toEqual({ deny: OFF_TEXT })
})

test('bad_config_file_reads_as_defaults', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { configText: '{', pct: 30 })
  await start($, clock)
  expect(b.reminders()).toBe(1)
})

test('config_change_applies_at_the_next_prompt', async ($, on) => {
  const clock = mock.clock(on)
  const config: Partial<Config> = { cpcThresholdPct: 50 }
  const b = engine(on, { config, pct: 30 })
  await start($, clock)
  expect(b.reminders()).toBe(0)
  config.cpcThresholdPct = 20
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(1)
})

test('remind_every_5_repeats_at_plus_5', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { config: { cpcRemindPts: 5 }, pct: 30 })
  await start($, clock)
  expect(b.reminders()).toBe(1)
  b.s.pct = 34
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(1)
  b.s.pct = 35
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(2)
})

test('workflow_wait_0_lets_the_workflow_start', async ($, on) => {
  engine(on, { config: { cpcWorkflowPts: 0 }, pct: 30 })
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
})

test('workflow_wait_10_gates_10_points_under', async ($, on) => {
  const config: Partial<Config> = { cpcWorkflowPts: 10 }
  engine(on, { config, pct: 11 })
  expect(await $.tool.call(workflow())).toEqual({ deny: gateText(11, 20) })
})

test('workflow_wait_5_lets_a_workflow_9_points_under_start', async ($, on) => {
  engine(on, { config: { cpcWorkflowPts: 5 }, pct: 11 })
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
})

test('veto_keeps_armed_and_continues', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { compactSkips: true })
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Yes, compact')
  await call
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.length).toBe(1)
  expect(b.marks.get('ca-1')).toEqual({ armed: 30, ended: true })
  expect(b.events.at(-1)).toBe('compact-failed')
  expect(b.continues()).toEqual([CONTINUE_TEXT])
})

test('an_absent_context_reading_reads_as_0_percent', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { noReading: true, marks: new Map<string, unknown>([['ca-1', { armed: 30 }]]) })
  await $.prompt.submit(typed())
  await clock.settle()
  expect(b.marks.get('ca-1')).toBe('idle')
})
