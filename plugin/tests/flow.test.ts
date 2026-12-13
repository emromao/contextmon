// The compact suggestion on the whole of contextmon: reminder lines past the threshold, guarded Compact dialogs,
// and compaction after the turn followed by 1 continue prompt.
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'

import { DEFAULTS } from '../hooks/config'
import { registerFlow, thresholdOf } from '../hooks/flow'
import { PRICE } from '../hooks/saved'
import { BUSY_TEXT, CONTINUE_TEXT, END_TURN_TEXT, gateText, NOT_NOW_TEXT, OFF_CHOSEN_TEXT, OFF_TEXT, SHAPE_TEXT, SUBAGENT_TEXT } from '../hooks/rules'
import { BASH_OK, bash, compactCall, engine, start, turnEnd, typed, workflow, WORKFLOW_OK } from './engine'
import { fake, settle } from './fake'

const OPTS = [{ label: 'Yes, compact', description: 'x' }, { label: 'Next boundary' }, { label: 'Not this session' }]

test('continue_turn_reaches_hooks', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Yes, compact')
  await call
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.continues()).toEqual([CONTINUE_TEXT])
  // The continue prompt's turn, as the engine raises it: the tool.call hook refuses a Compact dialog in the idle state.
  await $.turn.start({ text: CONTINUE_TEXT, turnId: 't2' } as never)
  expect(await $.tool.call(compactCall())).toEqual({ deny: NOT_NOW_TEXT })
})

test('does_not_repeat_before_plus_50k', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  await $.prompt.submit(typed())
  await $.prompt.submit({ text: 'note', wait: false, origin: { kind: 'plugin', name: 'other' } } as never)
  expect(b.reminders()).toBe(1)
  expect(b.prompts[0]!.context?.filter(c => c.includes('header "Compact"')).length).toBe(1)
  expect(b.marks.get('ca-1')).toEqual({ armed: 275000 })
  expect(b.events).toEqual(['arm'])
})

test('a_write_between_read_and_arm_sends_no_line', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { tokens: 275000 })
  b.onSet = mark => {
    b.onSet = undefined
    b.versions.set(mark, (b.versions.get(mark) ?? (b.marks.has(mark) ? 1 : 0)) + 1)
  }
  const first = await $.prompt.submit(typed())
  await clock.settle()
  expect(first.context ?? []).toEqual([])
  expect(b.events).not.toContain('arm')
  expect(b.marks.get('ca-1')).toBe(undefined)

  const second = await $.prompt.submit(typed())
  await clock.settle()
  expect(second.context?.[0]).toContain('context at 275k tokens, past your compact threshold of 200k')
  expect(b.events.filter(event => event === 'arm')).toEqual(['arm'])
})

test('task_notification_arms_and_a_prompt_at_plus_ten_repeats', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { tokens: 240000.4 })
  for (const kind of ['peer', 'task-notification']) {
    await $.prompt.submit({ text: 'note', wait: false, origin: { kind } } as never)
  }
  expect(b.prompts[0]!.context ?? []).toEqual([])
  expect(b.prompts[1]!.context?.[0]).toContain('context at 240k tokens, past your compact threshold of 200k')
  expect(b.marks.get('ca-1')).toEqual({ armed: 240000 })
  b.s.tokens = 290000
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(2)
  expect(b.marks.get('ca-1')).toEqual({ armed: 290000 })
  // The events log writes after its own awaits: settle them first.
  await clock.settle()
  expect(b.events).toEqual(['arm', 'arm'])
  for (const kind of ['bridge', 'scheduled-trigger', 'sdk']) {
    b.s.tokens += 50000
    await $.prompt.submit({ text: 'note', wait: false, origin: { kind } } as never)
  }
  expect(b.reminders()).toBe(4)
  expect(b.marks.get('ca-1')).toEqual({ armed: 390000 })
})

const SUMMARY_USAGE = { input_tokens: 10, output_tokens: 300, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 }
const summaryCost = () => 10 * PRICE.in + 2000 * PRICE.read + 300 * PRICE.out
const savedCost = (b: ReturnType<typeof engine>) => [...b.files].filter(([path]) => /\/contextmon\/saved-[^/]*\.json$/.test(path)).map(([, text]) => JSON.parse(text).cost)

test('a compaction books the cost of its own request, a summary made ahead of time too', async ($, on) => {
  const messages = [{ role: 'user' as const, text: 'before', toolUses: [] }]
  const clock = mock.clock(on)
  const b = engine(on, { compactUsage: SUMMARY_USAGE, marks: new Map<string, unknown>([['ca-1', { armed: 275000 }]]) })
  await $.session.compact({ trigger: 'precompute', messages })
  await clock.settle()
  await settle()
  // A summary made ahead of time installs nothing: the armed state stays.
  expect(b.marks.get('ca-1')).toEqual({ armed: 275000 })
  expect(savedCost(b)).toEqual([summaryCost()])
  await $.session.compact({ trigger: 'manual', messages })
  await clock.settle()
  await settle()
  expect(b.marks.get('ca-1')).toBe('idle')
  expect(savedCost(b)).toEqual([2 * summaryCost()])
})

test('the compaction this plugin starts books the cost of its request once', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { compactUsage: SUMMARY_USAGE })
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Yes, compact')
  await call
  await $.turn.complete(turnEnd())
  await clock.settle()
  await settle()
  expect(b.compacts.length).toBe(1)
  expect(savedCost(b)).toEqual([summaryCost()])
})

test('main_compaction_resets_armed_but_not_off', async ($, on) => {
  const messages = [{ role: 'user' as const, text: 'before', toolUses: [] }]
  const b = engine(on, { marks: new Map<string, unknown>([['ca-1', { armed: 275000 }]]) })
  await $.session.compact({ trigger: 'auto', agentId: 'a1', messages })
  expect(b.marks.get('ca-1')).toEqual({ armed: 275000 })
  await $.session.compact({ trigger: 'manual', messages })
  expect(b.marks.get('ca-1')).toBe('idle')
  b.marks.set('ca-1', 'off')
  await $.session.compact({ trigger: 'auto', messages })
  expect(b.marks.get('ca-1')).toBe('off')
})

test('new_session_after_clear_starts_idle', async ($, on) => {
  const b = engine(on, { marks: new Map([['ca-1', 'off']]) })
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(0)
  b.s.id = 'ca-2'
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(1)
  expect(b.marks.get('ca-2')).toEqual({ armed: 275000 })
  expect(b.marks.get('ca-1')).toBe('off')
})

test('rearms_under_threshold', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  b.s.tokens = 175000
  await $.prompt.submit(typed())
  expect(b.marks.get('ca-1')).toBe('idle')
  b.s.tokens = 275000
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(2)
})

test('reload_keeps_state', async ($, on) => {
  const clock = mock.clock(on)
  // What earlier environments of this session left in $.state: no second line, `off` kept.
  const b = engine(on, { tokens: 270000, marks: new Map<string, unknown>([['ca-1', { armed: 225000 }]]) })
  await start($, clock)
  expect(b.reminders()).toBe(0)
  b.s.tokens = 275000
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(1)
  expect(b.marks.get('ca-1')).toEqual({ armed: 275000 })
  b.marks.set('ca-1', 'off')
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(1)
  expect(await $.tool.call(compactCall())).toEqual({ deny: OFF_TEXT })
  expect(b.marks.get('ca-1')).toBe('off')
})

test('refuses_subagent', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  expect(await $.tool.call(compactCall({}, { agentId: 'a1' }))).toEqual({ deny: SUBAGENT_TEXT })
  expect(b.open.length).toBe(0)
})

test('refuses_off', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { marks: new Map([['ca-1', 'off']]) })
  await start($, clock)
  expect(await $.tool.call(compactCall())).toEqual({ deny: OFF_TEXT })
  expect(b.open.length).toBe(0)
})

test('refuses_disabled', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { marks: new Map<string, unknown>([['ca-1', { armed: 275000 }]]), config: { cpcEnabled: false }, tokens: 575000 })
  await start($, clock)
  expect(b.reminders()).toBe(0)
  expect(await $.tool.call(compactCall())).toEqual({ deny: OFF_TEXT })
  expect(b.open.length).toBe(0)
})

test('refuses_idle', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { tokens: 175000 })
  await start($, clock)
  expect(await $.tool.call(compactCall())).toEqual({ deny: NOT_NOW_TEXT })
  expect(b.open.length).toBe(0)
})

test('refuses_background_work', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { agents: [{ id: 'a1', description: 'find', type: 'Explore', status: 'running' }] })
  await start($, clock)
  expect(await $.tool.call(compactCall())).toEqual({ deny: BUSY_TEXT })
  expect(b.open.length).toBe(0)
})

test('a_postponed_ask_comes_back_at_the_first_user_prompt_after_the_turn_ended', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { tokens: 230000 })
  await start($, clock)
  // The turn still runs, a subagent's turn ended, the user stopped the turn: no line.
  await $.turn.complete({ ...(turnEnd() as object), agentId: 'a1' } as never)
  await $.turn.complete(turnEnd('aborted'))
  await clock.settle()
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(1)
  await $.turn.complete(turnEnd())
  await clock.settle()
  // Never by itself: only a user prompt carries the line.
  for (const kind of ['task-notification', 'scheduled-trigger']) await $.prompt.submit({ text: 'note', wait: false, origin: { kind } } as never)
  expect(b.reminders()).toBe(1)
  b.s.tokens = 245000
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(2)
  // The repeat is the short line, and the growth still counts from the last full line.
  const repeat = b.prompts.at(-1)!.context!.at(-1)!
  expect(repeat).toContain('context at 245k tokens, past your compact threshold of 200k. The Compact dialog rule of the last full contextmon reminder still holds')
  expect(repeat).not.toContain('header "Compact"')
  expect(b.marks.get('ca-1')).toEqual({ armed: 230000 })
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(2)
  b.s.tokens = 280000
  await $.prompt.submit(typed())
  expect(b.prompts.at(-1)!.context!.at(-1)).toContain('header "Compact"')
  expect(b.marks.get('ca-1')).toEqual({ armed: 280000 })
})

test('a_dialog_refused_for_background_work_comes_back_at_the_next_user_prompt', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { agents: [{ id: 'a1', description: 'find', type: 'Explore', status: 'running' }] })
  await start($, clock)
  expect(await $.tool.call(compactCall())).toEqual({ deny: BUSY_TEXT })
  await $.turn.complete(turnEnd())
  await clock.settle()
  // The agent ended: its notification brings no line.
  await $.prompt.submit({ text: 'done', wait: false, origin: { kind: 'task-notification' } } as never)
  expect(b.reminders()).toBe(1)
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(2)
})

test('refuses_bad_shape', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  expect(await $.tool.call(compactCall({}, { answers: { x: 'Yes, compact' } }))).toEqual({ deny: SHAPE_TEXT })
  expect(await $.tool.call(compactCall({ multiSelect: true }))).toEqual({ deny: SHAPE_TEXT })
  expect(await $.tool.call(compactCall({ options: [{ label: 'Yes' }, OPTS[1], OPTS[2]] }))).toEqual({ deny: SHAPE_TEXT })
  const two = { tool: 'AskUserQuestion', questions: [(compactCall() as { questions: unknown[] }).questions[0], { question: 'b?', header: 'Other', options: OPTS, multiSelect: false }] }
  expect(await $.tool.call(two as never)).toEqual({ deny: SHAPE_TEXT })
  expect(b.open.length).toBe(0)
})

test('yes_compacts_after_turn', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  b.marks.set('gate:ca-1', 275000)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  expect(b.open.map(d => d.header)).toEqual(['Compact'])
  b.open[0]!.answer('Yes, compact')
  expect((await call).context).toEqual([END_TURN_TEXT])
  expect((b.marks.get('pending:ca-1') as { instructions?: string }).instructions).toBe('keep the spec path; drop the discussion')
  // The model goes on: every further call of the turn is refused, and nothing compacts mid-turn.
  expect(await $.tool.call(bash('more'))).toEqual({ deny: END_TURN_TEXT })
  await clock.settle()
  expect(b.compacts.length).toBe(0)
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.map(c => c.instructions)).toEqual(['keep the spec path; drop the discussion'])
  expect(b.marks.get('ca-1')).toBe('idle')
  // The engine leaves this plugin's session.compact hook out of its own compaction: the gate mark goes here.
  expect(b.marks.get('gate:ca-1')).toBe('compacted')
  expect(b.continues()).toEqual([CONTINUE_TEXT])
  expect(b.events).toEqual(['arm', 'ask', 'yes', 'compact'])
  expect(b.marks.get('pending:ca-1')).toBeNull()
  expect((await $.tool.call(bash('next turn'))).result).toEqual(BASH_OK)
})

test('reload_keeps_pending', async ($, on) => {
  const clock = mock.clock(on)
  // A reload (/reload-plugins) after the yes: this instance's memory is empty, $.state still holds the choice.
  const b = engine(on, { marks: new Map<string, unknown>([['ca-1', { armed: 275000 }], ['pending:ca-1', { instructions: 'keep the plan', tokens: 5 }]]) })
  await start($, clock)
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.map(c => c.instructions)).toEqual(['keep the plan'])
  expect(b.marks.get('pending:ca-1')).toBeNull()
  expect(b.continues()).toEqual([CONTINUE_TEXT])
})

test('a_typed_answer_goes_to_the_model_and_compacts_nothing', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.other('no, wait: I must read the diff first')
  const r = await call
  expect(r.context).toBe(undefined)
  expect((r.result as { response?: string }).response).toBe('no, wait: I must read the diff first')
  expect(b.marks.get('pending:ca-1')).toBe(undefined)
  expect((await $.tool.call(bash('on'))).result).toEqual(BASH_OK)
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.length).toBe(0)
  expect(b.continues()).toEqual([])
  expect(b.events).toContain('other')
})

test('next_goes_on', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Next boundary')
  expect((await call).context).toEqual([NOT_NOW_TEXT])
  expect((await $.tool.call(bash('on'))).result).toEqual(BASH_OK)
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.marks.get('ca-1')).toEqual({ armed: 275000, ended: true })
  expect(b.compacts.length).toBe(0)
  expect(b.continues()).toEqual([])
  await $.prompt.submit(typed())
  expect(b.reminders()).toBe(2)
})

test('off_goes_on', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Not this session')
  expect((await call).context).toEqual([OFF_CHOSEN_TEXT])
  expect(b.marks.get('ca-1')).toBe('off')
  expect(await $.tool.call(compactCall())).toEqual({ deny: OFF_TEXT })
  expect(b.compacts.length).toBe(0)
})

test('esc_passes_through', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.fail()
  const r = await call
  expect(r.isError).toBe(true)
  expect(r.context).toBe(undefined)
  expect(b.marks.get('ca-1')).toEqual({ armed: 275000 })
  await clock.settle()
  expect(b.events.at(-1)).toBe('esc')
  expect((await $.tool.call(bash('on'))).result).toEqual(BASH_OK)
})

test('afk_is_timeout', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { config: { cpcOnTimeout: 'nothing' } })
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  // The engine closed the dialog for an away user: never a yes, the cpcOnTimeout setting (nothing) decides.
  b.open[0]!.answer('Yes, compact', { afkTimeoutMs: 60_000 })
  expect((await call).context).toEqual(['contextmon: no answer in time, no compact. Go on with the next step.'])
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.length).toBe(0)
  expect(b.events.at(-1)).toBe('timeout')
})

test('an_aborted_timeout_compaction_drops_with_a_source_neutral_toast', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { config: { cpcOnTimeout: 'compact' } })
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Yes, compact', { afkTimeoutMs: 60_000 })
  expect((await call).context).toEqual([END_TURN_TEXT])
  await $.turn.complete(turnEnd('aborted'))
  await clock.settle()
  expect(b.compacts.length).toBe(0)
  expect(b.events.at(-1)).toBe('dropped')
  expect(b.toasts).toContain('contextmon: the pending compaction was dropped: the turn ended (aborted). Ask again in the next Compact dialog.')
})

test('aborted_turn_drops', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Yes, compact')
  await call
  await $.turn.complete(turnEnd('aborted'))
  await clock.settle()
  expect(b.compacts.length).toBe(0)
  expect(b.continues()).toEqual([])
  expect(b.events.at(-1)).toBe('dropped')
  expect(b.toasts).toContain('contextmon: the pending compaction was dropped: the turn ended (aborted). Ask again in the next Compact dialog.')
  // The next user prompt carries the line again.
  expect(b.marks.get('ca-1')).toEqual({ armed: 275000, ended: true })
  expect((await $.tool.call(bash('later'))).result).toEqual(BASH_OK)
})

test('typed_prompt_drops_continue', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Yes, compact')
  await call
  await $.turn.complete(turnEnd())
  // The user typed before the timer ran: their own prompt carries the work on.
  await $.turn.start({ text: 'my own next step', turnId: 't2' } as never)
  await clock.settle()
  expect(b.compacts.length).toBe(1)
  expect(b.continues()).toEqual([])
  expect(b.events.at(-1)).toBe('dropped')
})

test('compact_failure_still_continues', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { compactFails: true })
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Yes, compact')
  await call
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.length).toBe(1)
  expect(b.events).toContain('compact-failed')
  expect(b.continues()).toEqual([CONTINUE_TEXT])
})

test('other_dialogs_untouched', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { tokens: 175000 })
  await start($, clock)
  const call = $.tool.call(compactCall({ header: 'Library' }))
  await clock.settle()
  b.open[0]!.answer('Next boundary')
  const r = await call
  expect(r.context).toBe(undefined)
  expect(r.result).toBeDefined()
  expect(b.events).toEqual([])
})

test('workflow_gate_near_the_threshold_arms_the_dialog_then_lets_the_same_call_pass', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { tokens: 185000 })
  await start($, clock)
  expect(b.reminders()).toBe(0)
  const first = (await $.tool.call(workflow())) as { deny?: string }
  expect(first.deny).toBe(gateText(185000, 200000))
  expect(b.marks.get('ca-1')).toEqual({ armed: 185000 })
  expect(b.marks.get('gate:ca-1')).toBe(185000)
  const call = $.tool.call(compactCall())
  await clock.settle()
  expect(b.open.length).toBe(1)
  b.open[0]!.answer('Next boundary')
  await call
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
  expect(b.events).toEqual(['refused', 'ask', 'next'])
})

test('workflow_gate_skips_a_resume_a_subagent_a_small_context_and_off', async ($, on) => {
  const b = engine(on, { tokens: 275000 })
  expect(await $.tool.call(workflow({ resumeFromRunId: 'wf_abc123' }))).toEqual({ result: WORKFLOW_OK })
  expect(await $.tool.call(workflow({ agentId: 'a1' }))).toEqual({ result: WORKFLOW_OK })
  b.s.tokens = 170000
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
  b.s.tokens = 275000
  b.marks.set('ca-1', 'off')
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
  expect(b.events).toEqual([])
})

test('workflow_gate_after_a_manual_compaction_passes_and_marks_the_size', async ($, on) => {
  const b = engine(on, { tokens: 275000, marks: new Map<string, unknown>([['gate:ca-1', 275000]]) })
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user' as const, text: 'before', toolUses: [] }] })
  expect(b.marks.get('gate:ca-1')).toBe('compacted')
  // A compaction just ran: a second one saves nothing, so the Workflow passes and its size becomes the mark.
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
  expect(b.marks.get('gate:ca-1')).toBe(275000)
  b.s.tokens = 324999
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
  b.s.tokens = 325000
  expect(((await $.tool.call(workflow())) as { deny?: string }).deny).toBe(gateText(325000, 200000))
})

/** A Workflow refused at 185k, then Yes and the compaction at the turn end; the context is then `after` tokens. */
async function gatedCompaction($: Engine, on: On, after: number) {
  const clock = mock.clock(on)
  const b = engine(on, { tokens: 185000 })
  await start($, clock)
  expect(((await $.tool.call(workflow())) as { deny?: string }).deny).toBe(gateText(185000, 200000))
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Yes, compact')
  await call
  b.s.tokens = after
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.length).toBe(1)
  expect(b.marks.get('gate:ca-1')).toBe('compacted')
  return b
}

test('workflow_gate_lets_the_retried_workflow_pass_when_the_compaction_left_the_context_above_the_gate_line', async ($, on) => {
  const b = await gatedCompaction($, on, 180000)
  // The continue turn makes the same Workflow call again: it passes, and its size becomes the mark.
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
  expect(b.marks.get('gate:ca-1')).toBe(180000)
  b.s.tokens = 229999
  expect(await $.tool.call(workflow())).toEqual({ result: WORKFLOW_OK })
  b.s.tokens = 230000
  expect(((await $.tool.call(workflow())) as { deny?: string }).deny).toBe(gateText(230000, 200000))
  expect(b.compacts.length).toBe(1)
})

test('workflow_gate_still_refuses_after_a_compaction_once_the_context_grew_past_the_gate_line', async ($, on) => {
  const b = await gatedCompaction($, on, 50000)
  // The next main turn ends at the size right after the compaction: that size becomes the mark.
  await $.turn.complete(turnEnd())
  expect(b.marks.get('gate:ca-1')).toBe(50000)
  b.s.tokens = 180000
  expect(((await $.tool.call(workflow())) as { deny?: string }).deny).toBe(gateText(180000, 200000))
  expect(b.marks.get('gate:ca-1')).toBe(180000)
})

test('a_failed_turn_end_clears_the_pending_mark', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Yes, compact')
  await call
  b.s.idFails = true
  await $.turn.complete(turnEnd())
  b.s.idFails = false
  await clock.settle()
  expect(b.compacts.length).toBe(0)
  expect((await $.tool.call(bash('next turn'))).result).toEqual(BASH_OK)
})

/** A mark an earlier process left in $.state, `minutes` old, then 1 finished main turn. */
async function oldMark($: Engine, on: On, minutes?: number) {
  const clock = mock.clock(on)
  const marks = new Map<string, unknown>([['ca-1', { armed: 275000 }]])
  const b = engine(on, { marks })
  const atMs = minutes === undefined ? {} : { atMs: clock.now() - minutes * 60_000 }
  marks.set('pending:ca-1', { instructions: 'keep the plan', tokens: 5, ...atMs })
  await start($, clock)
  await $.turn.complete(turnEnd())
  await clock.settle()
  return b
}

test('a_pending_mark_61_minutes_old_is_cleared_and_does_not_compact', async ($, on) => {
  const b = await oldMark($, on, 61)
  expect(b.compacts.length).toBe(0)
  expect(b.marks.get('pending:ca-1')).toBeNull()
})
test('a_pending_mark_59_minutes_old_compacts', async ($, on) => {
  const b = await oldMark($, on, 59)
  expect(b.compacts.map(c => c.instructions)).toEqual(['keep the plan'])
})
test('a_pending_mark_without_its_time_compacts', async ($, on) => {
  const b = await oldMark($, on)
  expect(b.compacts.map(c => c.instructions)).toEqual(['keep the plan'])
})

test('the threshold fits the window and the Workflow gate uses it', async ($, on) => {
  expect([200000, 1000000, 0].map(window => thresholdOf(DEFAULTS, window))).toEqual([100000, 200000, 200000])
  engine(on, { tokens: 90000, window: 200000 })
  expect(await $.tool.call(workflow())).toEqual({ deny: gateText(90000, 100000) })
})

test('the_dialog_refuses_a_context_that_dropped_under_the_gate_line_since_it_armed', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  expect(b.marks.get('ca-1')).toEqual({ armed: 275000 })
  b.s.tokens = 50000
  expect(await $.tool.call(compactCall())).toEqual({ deny: NOT_NOW_TEXT })
  expect(b.open.length).toBe(0)
  await clock.settle()
  expect(b.events.at(-1)).toBe('refused')
})

test('a_gate_armed_dialog_at_the_threshold_minus_the_workflow_wait_opens', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { tokens: 175000 })
  await start($, clock)
  expect(await $.tool.call(workflow())).toEqual({ deny: gateText(175000, 200000) })
  const call = $.tool.call(compactCall())
  await clock.settle()
  expect(b.open.map(d => d.header)).toEqual(['Compact'])
  b.open[0]!.answer('Next boundary')
  expect((await call).context).toEqual([NOT_NOW_TEXT])
})

test('a_host_compaction_spends_the_yes', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  await start($, clock)
  const call = $.tool.call(compactCall())
  await clock.settle()
  b.open[0]!.answer('Yes, compact')
  await call
  // The host compacts before the turn ends: the turn end must not summarise the summary.
  await $.session.compact({ trigger: 'auto', messages: [{ role: 'user' as const, text: 'before', toolUses: [] }] })
  expect(b.marks.get('pending:ca-1')).toBeNull()
  expect((await $.tool.call(bash('more'))).result).toEqual(BASH_OK)
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.length).toBe(1)
  expect(b.continues()).toEqual([])
  expect(b.events.at(-1)).toBe('dropped')
})

// Direct calls on this module copy: the kit skips a test's state.set hook that throws, and a test's bottom hook cannot answer a landed session.load.
// A stored yes waits for the turn end; `timers` holds the compaction the turn end starts.
function direct() {
  const f = fake()
  const hooks: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
  registerFlow(((event: string, ...rest: unknown[]) => { hooks[event] = rest.at(-1) as never }) as On)
  const d = { f, timers: [] as (() => void)[], compacts: 0, continues: 0, refuses: false, during: undefined as (() => Promise<unknown>) | undefined, ref: { plugin: 'contextmon', key: 'pending', id: 'ca-1' } as const }
  const $ = {
    ...f.$,
    state: {
      get: f.$.state.get,
      set: async (...args: unknown[]) => {
        const during = (args[0] as { key: string }).key === 'pending' ? d.during : undefined
        if (during) {
          d.during = undefined
          await during()
        }
        if (d.refuses && (args[0] as { key: string }).key === 'pending') throw new Error('state refused')
        return (f.$.state.set as (...a: unknown[]) => Promise<unknown>)(...args)
      },
    },
    clock: { ...f.$.clock, after: (_ms: number, fn: () => void) => { d.timers.push(fn) } },
    session: { ...f.$.session, compact: async () => (d.compacts++, { messages: [] }), usage: async () => ({ context: { tokens: 1000, window: 400000 } }) },
    prompt: { submit: async () => { d.continues++ } },
  }
  return { ...d, d, end: () => hooks['turn.complete']!($, turnEnd(), async () => ({})), swap: () => hooks['session.load']!($, { id: 'ca-1' }, async () => ({ id: 'ca-1' })), host: () => hooks['session.compact']!($, { trigger: 'manual' }, async () => ({ messages: [] })) }
}

test('a_refused_clear_of_the_yes_compacts_once', async () => {
  const { d, f, ref, end } = direct()
  await f.$.state.set(ref, { instructions: 'keep the plan', tokens: 5 })
  d.refuses = true
  await end()
  d.timers.shift()!()
  await settle()
  expect(d.compacts).toBe(1)
  // The stored yes outlived its compaction: a later turn end must not run it again.
  await end()
  expect(d.timers.length).toBe(0)
  d.refuses = false
  await end()
  expect(d.timers.length).toBe(0)
  expect((await f.$.state.get(ref)).value).toBeNull()
})

test('a_swap_before_the_timer_drops_the_yes', async () => {
  const { d, f, ref, end, swap } = direct()
  await f.$.state.set(ref, { instructions: 'keep the plan', tokens: 5 })
  await end()
  // /clear lands between the turn end and the timer: the compaction would hit the new conversation.
  await swap()
  d.timers.shift()!()
  await settle()
  expect([d.compacts, d.continues]).toEqual([0, 0])
  expect(f.rows.at(-1)).toEqual(expect.objectContaining({ event: 'dropped', reason: 'swap' }))
})

test('a_swap_then_a_compaction_before_the_timer_logs_the_swap', async () => {
  const { d, f, ref, end, swap, host } = direct()
  await f.$.state.set(ref, { instructions: 'keep the plan', tokens: 5 })
  await end()
  await swap()
  await host()
  d.timers.shift()!()
  await settle()
  expect([d.compacts, d.continues]).toEqual([0, 0])
  expect(f.rows.at(-1)).toEqual(expect.objectContaining({ event: 'dropped', reason: 'swap' }))
})

test('a_swap_during_the_clear_drops_the_yes', async () => {
  const { d, f, ref, end, swap } = direct()
  await f.$.state.set(ref, { instructions: 'keep the plan', tokens: 5 })
  d.during = swap
  await end()
  d.timers.shift()?.()
  await settle()
  expect([d.compacts, d.continues]).toEqual([0, 0])
})

test('a_compaction_before_the_timer_drops_the_yes', async () => {
  const { d, f, ref, end, host } = direct()
  await f.$.state.set(ref, { instructions: 'keep the plan', tokens: 5 })
  await end()
  await host()
  d.timers.shift()!()
  await settle()
  expect([d.compacts, d.continues]).toEqual([0, 0])
  expect(f.rows.at(-1)).toEqual(expect.objectContaining({ event: 'dropped', reason: 'compacted' }))
})

// Direct calls on this module copy: a test's bottom hook cannot answer a landed session.load.
test('a_landed_swap_clears_the_pending_mark_a_skipped_swap_keeps_it', async () => {
  const f = fake()
  let load!: (...args: unknown[]) => Promise<unknown>
  registerFlow(((event: string, ...rest: unknown[]) => { if (event === 'session.load') load = rest.at(-1) as never }) as On)
  const ref = { plugin: 'contextmon', key: 'pending', id: 'ca-1' } as const
  await f.$.state.set(ref, { instructions: 'keep the plan', tokens: 5 })
  await load(f.$, { messages: [] }, async () => ({ skip: 'veto' }))
  expect((await f.$.state.get(ref)).value).toEqual({ instructions: 'keep the plan', tokens: 5 })
  await load(f.$, { id: 'ca-1' }, async () => ({ id: 'ca-1' }))
  expect((await f.$.state.get(ref)).value).toBeNull()
})

// Last in the file: the headless mark stays until a prompt of a reminder origin.
test('an_sdk_prompt_turns_the_workflow_gate_off', async ($, on) => {
  engine(on)
  await $.prompt.submit({ text: 'run', wait: false, origin: { kind: 'sdk' } } as never)
  expect((await $.tool.call(workflow())).result).toEqual(WORKFLOW_OK)
})
