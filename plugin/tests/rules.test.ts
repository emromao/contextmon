import { expect, test } from 'claude-code/testing'

import { BUSY_TEXT, CONTINUE_TEXT, END_TURN_TEXT, NOT_NOW_TEXT, OFF_CHOSEN_TEXT, OFF_TEXT, SHAPE_TEXT, SUBAGENT_TEXT, TIMEOUT_TEXT, checkShape, deadlineMs, gateDue, gateText, lineDue, outcomeOf, rearm, reminderLine } from '../hooks/rules'

const OPTS = [{ label: 'Yes, compact', description: 'keep the plan path' }, { label: 'Next boundary' }, { label: 'Not this session' }]
const Q = { question: 'Design done. Compact now?', header: 'Compact', options: OPTS, multiSelect: false }
const INPUT = { questions: [Q] }
const picked = (label: string, more: Record<string, unknown> = {}) => ({ result: { questions: [Q], answers: { [Q.question]: label }, ...more } })

test('lineDue: past the threshold, then each 10 tokens from the last line', () => {
  expect(lineDue('idle', 20, 20.1, 10)).toBe(true)
  expect(lineDue('idle', 20, 20, 10)).toBe(false)
  expect(lineDue({ armed: 23 }, 20, 32, 10)).toBe(false)
  expect(lineDue({ armed: 23 }, 20, 33, 10)).toBe(true)
  expect(lineDue('off', 20, 50, 10)).toBe(false)
  expect(lineDue('idle', 0, 90, 10)).toBe(false)
})
test('rearm: armed at or under the threshold turns idle; off stays off', () => {
  const state = { armed: 24 }
  expect(rearm(state, 20, 15)).toBe('idle')
  expect(rearm(state, 20, 20)).toBe('idle')
  expect(rearm(state, 20, 25)).toBe(state)
  expect(rearm('off', 20, 5)).toBe('off')
  expect(rearm('idle', 20, 5)).toBe('idle')
})
test('reminderLine: names the rounded threshold and escalates above 20k and 40k tokens', () => {
  const low = reminderLine(39600, 20400, 20000)
  expect(low).toContain("contextmon: context at 40k tokens, past your compact threshold of 20k. Open the Compact dialog when the user's whole task is done")
  expect(low).toContain('right before you start a Workflow; never between the steps of a task')
  expect(low).toContain('this session has a next step')
  expect(low).toContain('never when the work is complete with no next step: then give your final reply with no Compact dialog')
  expect(low).toContain('call AskUserQuestion: header "Compact"')
  expect(low.endsWith('Never in a reply that asks the user something.')).toBe(true)
  expect(reminderLine(41000, 20000, 20000)).toContain("21k tokens past your compact threshold of 20k. Open the Compact dialog when the user's whole task is done")
  expect(reminderLine(41000, 20000, 20000)).toContain('an approval or an open window is no reason to skip it there')
  expect(reminderLine(60000, 20000, 20000)).toContain("40k tokens past your compact threshold of 20k. Open the Compact dialog when the user's whole task is done")
  expect(reminderLine(61000, 20000, 20000)).toContain("41k tokens past your compact threshold of 20k. Open the Compact dialog at the first point when the user's whole task is done")
})
test('gateDue: from 5 tokens under the threshold, once until +10, never off or with the threshold at 0', () => {
  expect(gateDue('idle', 20, 14.9, undefined, 5, 10)).toBe(false)
  expect(gateDue('idle', 20, 15, undefined, 5, 10)).toBe(true)
  expect(gateDue({ armed: 30 }, 20, 30, undefined, 5, 10)).toBe(true)
  expect(gateDue('idle', 20, 24, 15, 5, 10)).toBe(false)
  expect(gateDue('idle', 20, 25, 15, 5, 10)).toBe(true)
  expect(gateDue('off', 20, 40, undefined, 5, 10)).toBe(false)
  expect(gateDue('idle', 0, 40, undefined, 5, 10)).toBe(false)
})
test('gateText: names the token counts and asks for the same call again', () => {
  const t = gateText(17400, 20000)
  expect(t).toContain('contextmon: context at 17k tokens, near your compact threshold of 20k. Before this Workflow starts, call AskUserQuestion')
  expect(t.endsWith('After the answer, make the same Workflow call again.')).toBe(true)
})
test('checkShape: refuses answers, 2 questions, multiSelect and a wrong label', () => {
  expect(checkShape({ ...INPUT, answers: { [Q.question]: 'Yes, compact' } })).toBe(SHAPE_TEXT)
  expect(checkShape({ questions: [Q, Q] })).toBe(SHAPE_TEXT)
  expect(checkShape({ questions: [{ ...Q, multiSelect: true }] })).toBe(SHAPE_TEXT)
  expect(checkShape({ questions: [{ ...Q, options: [{ label: 'Yes' }, OPTS[1], OPTS[2]] }] })).toBe(SHAPE_TEXT)
  expect(checkShape({ questions: [{ ...Q, options: [OPTS[0], OPTS[1]] }] })).toBe(SHAPE_TEXT)
  expect(checkShape(undefined)).toBe(SHAPE_TEXT)
})
test('checkShape: accepts the right shape', () => expect(checkShape(INPUT)).toBe(undefined))
test('outcomeOf: each label', () => {
  expect(outcomeOf(INPUT, picked('Yes, compact'))).toEqual({ kind: 'yes', instructions: 'keep the plan path' })
  expect(outcomeOf(INPUT, picked('Next boundary'))).toEqual({ kind: 'next' })
  expect(outcomeOf(INPUT, picked('Not this session'))).toEqual({ kind: 'off' })
})
test('outcomeOf: a typed text under Other', () =>
  expect(outcomeOf(INPUT, { result: { questions: [Q], answers: {}, response: ' keep only the spec ' } })).toEqual({ kind: 'other', instructions: 'keep only the spec' }))
test('outcomeOf: afkTimeoutMs is a timeout, never a yes', () => expect(outcomeOf(INPUT, picked('Yes, compact', { afkTimeoutMs: 60_000 }))).toEqual({ kind: 'timeout' }))
test('outcomeOf: isError, an empty response and a deny are esc', () => {
  expect(outcomeOf(INPUT, { isError: true, result: undefined })).toEqual({ kind: 'esc' })
  expect(outcomeOf(INPUT, { result: { questions: [Q], answers: {}, response: '  ' } })).toEqual({ kind: 'esc' })
  expect(outcomeOf(INPUT, { deny: 'dismissed' })).toEqual({ kind: 'esc' })
})
test('deadlineMs: the earlier of the timeout minutes and the cache lifetime less the lead', () => {
  const p = { openedAtMs: 10_000, lastRequestMs: 0 as number | undefined, timeoutMin: 10, ttlMs: 300_000, leadMs: 30_000 }
  expect(deadlineMs(p)).toBe(270_000)
  expect(deadlineMs({ ...p, timeoutMin: 0 })).toBe(270_000)
  expect(deadlineMs({ ...p, ttlMs: 3_600_000 })).toBe(610_000)
  expect(deadlineMs({ ...p, lastRequestMs: undefined, timeoutMin: 0 })).toBe(280_000)
})

test('lineDue: the repeat follows cpcRemindTokens', () => {
  expect(lineDue({ armed: 23 }, 20, 27, 5)).toBe(false)
  expect(lineDue({ armed: 23 }, 20, 28, 5)).toBe(true)
})
test('lineDue: after an ended turn, a user prompt repeats the line with no growth', () => {
  expect(lineDue({ armed: 23, ended: true }, 20, 23, 10, true)).toBe(true)
  expect(lineDue({ armed: 23, ended: true }, 20, 23, 10, false)).toBe(false)
  expect(lineDue({ armed: 23 }, 20, 23, 10, true)).toBe(false)
  expect(lineDue({ armed: 23, ended: true }, 20, 20, 10, true)).toBe(false)
})
test('reminderLine: the wording steps up at 1x and 2x cpcUrgencyTokens', () => {
  expect(reminderLine(35000, 20000, 20000)).not.toContain('no reason to skip')
  expect(reminderLine(35000, 20000, 10000)).toContain('no reason to skip')
  expect(reminderLine(45000, 20000, 10000)).toContain('wait only for background work')
})
test('reminderLine: the repeat on a user prompt is 1 short line with the rule and no dialog shape', () => {
  const short = reminderLine(275000, 200000, 100000, true)
  expect(short).toBe("contextmon: context at 275k tokens, past your compact threshold of 200k. The Compact dialog rule of the last full contextmon reminder still holds: open the dialog only where the user's whole task is done and a next step remains, or right before a Workflow.")
  expect(reminderLine(275000, 200000, 100000).length > 2.5 * short.length).toBe(true)
  expect(reminderLine(500000, 200000, 100000, true).length).toBe(short.length)
})
test('gateDue: the margin is cpcWorkflowTokens, 0 never gates', () => {
  expect(gateDue('idle', 20, 15, undefined, 5, 10)).toBe(true)
  expect(gateDue('idle', 20, 14, undefined, 5, 10)).toBe(false)
  expect(gateDue('idle', 20, 10, undefined, 10, 10)).toBe(true)
  expect(gateDue('idle', 20, 30, undefined, 0, 10)).toBe(false)
  expect(gateDue('idle', 20, 30, 25, 5, 10)).toBe(false)
  expect(gateDue('idle', 20, 30, 25, 5, 5)).toBe(true)
})
test('every text names contextmon and no other tool', () => {
  for (const t of [SUBAGENT_TEXT, OFF_TEXT, NOT_NOW_TEXT, BUSY_TEXT, SHAPE_TEXT, END_TURN_TEXT, OFF_CHOSEN_TEXT, TIMEOUT_TEXT, CONTINUE_TEXT, reminderLine(30000, 20000, 20000), gateText(18000, 20000)]) {
    expect(t.startsWith('contextmon: ')).toBe(true)
    expect(t).not.toMatch(/de[c]k/)
  }
})
