import { expect, test } from 'claude-code/testing'

import { runsIn, turnsOf } from '../hooks/body'
import { planJump, USER_TEXT_LABEL, wrapNote } from '../hooks/notes'
import { replace, replaceStored } from '../hooks/replace'
import { a, call, res, sys, tcall, u } from './fetchhelp'

const messages = [u('p'), sys(), tcall('t1'), res('t1'), sys('r1'), call('t2'), res('t2', 'own'), sys('r2'), a('done')]
const run = { first: 't1', last: 't2', note: wrapNote('N') }

test('the kept pair is no waiting run', () => {
  const { messages: out, notes } = replace(messages, [{ span: { start: 2, end: 8 }, run: { ...run, kept: true } }])
  const indices = new Set(out.flatMap((m, i) => notes.has(m) ? [i] : []))
  expect([...indices]).toEqual([2, 3])
  expect(out[2]).toBe(messages[2])
  expect(out[3]!.content).toEqual([{ type: 'tool_result', tool_use_id: 't1', content: 'N' }, { type: 'text', text: 'own' }])
  expect(runsIn(out, { start: 0, end: out.length }, indices)).toEqual([])
  expect(turnsOf(out, indices).length).toBe(turnsOf(messages, new Set()).length)
})
test('a stored run with no kept flag at the first assistant message takes the note shape', () => {
  const { messages: out, notes } = replaceStored(messages, [run])
  expect([...notes.keys()]).toEqual([out[2]])
  expect(out[2]).toEqual({ role: 'system', content: [{ type: 'text', text: run.note }, { type: 'text', text: USER_TEXT_LABEL }, { type: 'text', text: 'own' }] })
})

test('a_stored_run_that_forms_no_run_counts_as_missed', () => {
  const malformed = messages.slice()
  malformed[3] = { role: 'user', content: [{ type: 'unknown' }] }
  expect(replaceStored(malformed, [run])).toMatchObject({ messages: malformed, missed: 1 })
  expect(replaceStored(messages.slice(0, 5), [run]).missed).toBe(0)
})

test('a_second_run_with_the_same_span_is_not_replaced_again', () => {
  const twice = { ...run, copies: 9 }
  expect(replaceStored(messages, [run, twice]).replaced).toEqual([run])
})

test('indexed replay finds the same first occurrence as a single stored run', () => {
  const duplicate = [...messages, ...messages]
  const single = replaceStored(duplicate, [run])
  const indexed = replaceStored(duplicate, [run, { ...run, first: 'absent' }])
  expect({ ...indexed, notes: [...indexed.notes] }).toEqual({ ...single, notes: [...single.notes] })
})

test('a rider dropped for its later copy stays when a rewind removed that copy', () => {
  const body = [u('p'), a('x'), call('t1'), res('t1'), sys('r1')]
  const full = [...body, a('done'), sys('r1')]
  const { runs } = planJump(full, [{ start: 2, end: 5 }], { name: 'p1', file: 'p1', sessionId: 's', iso: '' })
  expect(runs[0]!.drop).toEqual([0])
  const riders = (messages: typeof body) => replaceStored(messages, runs).messages.filter(m => m.role === 'system').length
  expect(riders(full)).toBe(1)
  expect(riders(body)).toBe(1)
})
