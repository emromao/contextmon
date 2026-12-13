// The config file's settings on the whole of contextmon: read at most once a second, with passive settings for a broken file.
import { expect, mock, test } from 'claude-code/testing'

import type { Config } from '../hooks/config'
import { CONTINUE_TEXT, gateText, OFF_TEXT } from '../hooks/rules'
import { compactCall, engine, start, turnEnd, typed, workflow, WORKFLOW_OK } from './engine'

test('disabled_sends_no_reminder_and_refuses_the_dialog', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { config: { cpcEnabled: false }, tokens: 275000 })
  await start($, clock)
  expect(b.reminders()).toBe(0)
  expect(await $.tool.call(compactCall())).toEqual({ deny: OFF_TEXT })
})

test('broken_config_uses_passive_settings_and_sends_no_reminder', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { configText: '{', tokens: 275000 })
  await start($, clock)
  expect(b.reminders()).toBe(0)
})

test('config_change_applies_at_the_next_prompt', async ($, on) => {
  const clock = mock.clock(on)
  const config: Partial<Config> = { cpcThresholdTokens: 200000 }
  const b = engine(on, { config, tokens: 175000 })
  await start($, clock)
  expect(b.reminders()).toBe(0)
  config.cpcThresholdTokens = 150000
  // A change from outside this process reads after 1 s.
  await clock.advance(1000)
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(1)
})

test('remind_every_25k_repeats_at_plus_25k', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { config: { cpcRemindTokens: 25000 }, tokens: 275000 })
  await start($, clock)
  expect(b.reminders()).toBe(1)
  b.s.tokens = 295000
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(1)
  b.s.tokens = 300000
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(2)
})

test('workflow_wait_0_lets_the_workflow_start', async ($, on) => {
  engine(on, { config: { cpcWorkflowTokens: 0 }, tokens: 275000 })
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
})

test('workflow_wait_50k_gates_45k_under', async ($, on) => {
  const config: Partial<Config> = { cpcWorkflowTokens: 50000 }
  engine(on, { config, tokens: 155000 })
  expect(await $.tool.call(workflow())).toEqual({ deny: gateText(155000, 200000) })
})

test('workflow_wait_25k_lets_a_workflow_45k_under_start', async ($, on) => {
  engine(on, { config: { cpcWorkflowTokens: 25000 }, tokens: 155000 })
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
  expect(b.marks.get('ca-1')).toEqual({ armed: 275000, ended: true })
  expect(b.events.at(-1)).toBe('compact-failed')
  expect(b.continues()).toEqual([CONTINUE_TEXT])
})

test('an_absent_context_reading_reads_as_0_tokens', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { noReading: true, marks: new Map<string, unknown>([['ca-1', { armed: 275000 }]]) })
  await $.prompt.submit(typed())
  await clock.settle()
  expect(b.marks.get('ca-1')).toBe('idle')
})

test('64k tokens on a 400k auto-compact window do not cross the default threshold', async ($, on) => {
  const b = engine(on, { tokens: 64000 })
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(0)
})
