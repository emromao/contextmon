import { expect, test } from 'claude-code/testing'

import { runsIn, turnsOf } from '../hooks/body'
import { planJump, wrapNote } from '../hooks/notes'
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
test('a stored run with no kept flag at the first assistant message takes a user note before the system message', () => {
  const { messages: out, notes } = replaceStored(messages, [run])
  expect([...notes.keys()]).toEqual([out[1]])
  expect(out.slice(0, 3)).toEqual([messages[0], { role: 'user', content: [{ type: 'text', text: run.note }, { type: 'text', text: 'own' }] }, messages[1]])
})

test('a_stored_run_that_forms_no_run_counts_as_missed', () => {
  const malformed = messages.slice()
  malformed[3] = { role: 'user', content: [{ type: 'unknown' }] }
  expect(replaceStored(malformed, [run])).toMatchObject({ messages: malformed, missed: 1 })
  expect(replaceStored(messages.slice(0, 5), [run]).missed).toBe(1)
  expect(replaceStored(messages.slice(5), [run]).missed).toBe(0)
})

const pair = (id: string) => [call(id), res(id)]
const noteOf = (...ids: string[]) => planJump([u('p'), ...ids.flatMap(pair)], [{ start: 1, end: 1 + 2 * ids.length }], { file: 'p1.md', name: 'p1', sessionId: 's', iso: 'i' }).runs[0]!.note
const lost = { first: 't1', last: 'gone', note: noteOf('t1', 't2') }
const later = { first: 't3', last: 't3', note: wrapNote('M') }

test('a run whose last call the body lost ends at the last of its ids that is there', () => {
  const body = [u('p'), ...pair('t1'), ...pair('t2'), a('done'), u('next'), ...pair('t4')]
  const ids = { ...lost, ids: ['t1', 't2', 'gone'] }
  const { messages: out, missed, replaced } = replaceStored(body, [ids])
  expect({ missed, replaced }).toEqual({ missed: 0, replaced: [ids] })
  expect(out).toEqual([body[0], u(lost.note), ...body.slice(5)])
  expect(replaceStored(body, [{ ...lost, ids: ['gone'] }])).toMatchObject({ messages: body, missed: 1 })
})

test('an old run with a lost last call ends before the next stored run', () => {
  const body = [u('p'), ...pair('t1'), ...pair('t2'), ...pair('t3'), a('done')]
  expect(replaceStored(body, [lost, later])).toMatchObject({ messages: [body[0], u(lost.note), u(later.note), body[7]], missed: 0 })
  // An answer after the last call stays, and a jump of an earlier place can be stored first.
  const answered = [...body.slice(0, 5), a('answer'), ...body.slice(5)]
  expect(replaceStored(answered, [later, lost])).toMatchObject({ messages: [body[0], u(lost.note), a('answer'), u(later.note), body[7]], missed: 0 })
})

test('an old run with a lost last call stays whole at a user prompt, with no later run, or with a result past the next run', () => {
  const t1 = pair('t1'), t2 = pair('t2'), t3 = pair('t3')
  for (const body of [[u('p'), ...t1, u('stop'), ...t2, ...t3], [u('p'), ...t1, ...t2, a('answer'), u('next'), ...t3]]) {
    const { messages: out, missed, replaced } = replaceStored(body, [lost, later])
    expect({ missed, replaced }).toEqual({ missed: 1, replaced: [later] })
    expect(out).toEqual([...body.slice(0, -2), u(later.note)])
  }
  const alone = [u('p'), ...t1, ...t2]
  expect(replaceStored(alone, [lost])).toMatchObject({ messages: alone, missed: 1 })
  const crossed = [u('p'), t1[0]!, t2[0]!, t2[1]!, t3[0]!, t1[1]!, t3[1]!]
  expect(replaceStored(crossed, [lost, later])).toMatchObject({ messages: crossed, missed: 2 })
})

test('an old run with a lost last call takes only the calls its note names, in order', () => {
  const body = [u('p'), ...pair('t1'), ...pair('t2'), ...pair('t3'), a('done')]
  for (const note of [noteOf('t1'), wrapNote('no rows')]) {
    expect(replaceStored(body, [{ ...lost, note }, later])).toMatchObject({ messages: [...body.slice(0, 5), u(later.note), body[7]], missed: 1, replaced: [later] })
  }
  const other = [{ ...call('x'), content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'pwd' } }] }, res('x')]
  const foreign = [...body.slice(0, 3), ...other, ...body.slice(5)]
  expect(replaceStored(foreign, [lost, later])).toMatchObject({ messages: [...foreign.slice(0, 5), u(later.note), body[7]], missed: 1, replaced: [later] })
  // A call that the body lost inside the run leaves its row unused.
  const three = { ...lost, note: noteOf('t1', 'x', 't2') }
  expect(replaceStored(body, [three, later])).toMatchObject({ missed: 0, replaced: [three, later] })
  const single = { ...lost, note: noteOf('t1') }
  expect(replaceStored([...body.slice(0, 3), ...body.slice(5)], [single, later])).toMatchObject({ missed: 0, replaced: [single, later] })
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
