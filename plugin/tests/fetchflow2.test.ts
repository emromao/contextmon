import { expect } from 'claude-code/testing'

import type { BodyMessage } from '../hooks/body'
import { requestPrune } from '../hooks/fetchflow'
import { enterMainStep } from '../hooks/cache'
import { withBatchRule } from '../hooks/fetchflow'
import { loadState, setMemory } from '../hooks/prunestate'
import { a, answers, bodyOf, call, dispatch, eventOf, given, fetchTest, MARK, out, res, send, sent, STATE, sys, u } from './fetchhelp'

for (const status of [200, 400]) fetchTest('stored prune retries whole once: ' + status, async f => {
  const runs = [{ first: 't1', last: 't1', note: 'stored' }]
  await setMemory(f.$, { runs, fails: 0 })
  answers.push(400, status)
  expect((await send(f, SYS)).value.status).toBe(status)
  expect(sent).toHaveLength(2)
  expect(sent[1]).toBe(given[0])
  const state = await loadState(f.$)
  expect(state.runs).toEqual(status === 200 ? [] : runs)
  expect(state.off).toBe(status === 200 ? 'released' : undefined)
  expect(f.toasts).toHaveLength(1)
})

fetchTest('unparsed agent requests do not stop main jumps', async f => {
  const e = eventOf('invalid')
  Object.assign(e.init.headers, { 'x-claude-code-agent-id': 'worker' })
  for (let i = 0; i < 2; i++) await dispatch(f, e)
  expect(await loadState(f.$)).toMatchObject({ fails: 0 })
  expect((await loadState(f.$)).stopped).toBeUndefined()
  for (let i = 0; i < 2; i++) await dispatch(f, eventOf('invalid'))
  expect((await loadState(f.$)).stopped).toBe('shape')
})

fetchTest('excluded tools stay whole', async f => {
  const context_management = { edits: [{ exclude_tools: ['Bash'] }] }
  await requestPrune(f.$, { keep: 0 })
  const leave = enterMainStep(1)
  try { await dispatch(f, eventOf(JSON.stringify({ ...JSON.parse(bodyOf(SYS)), context_management }))) } finally { leave() }
  expect(out().context_management).toEqual(context_management)
  expect(JSON.stringify(out().messages)).toContain('out t1')
  await requestPrune(f.$, { keep: 0 })
  await send(f, SYS)
  expect(JSON.stringify(out().messages)).toContain('tool call ran here')
})

fetchTest('a new session forgets the previous idle clock and batch rule', async f => {
  f.files.set(STATE.split('/prune/')[0] + '/config.json', JSON.stringify({ pruneKeepTurns: 0, pruneThreshold: 500000 }))
  await send(f, [u('start')])
  const text = bodyOf([u('start')])
  expect(withBatchRule(text, 'worker', true)).not.toBeUndefined()
  f.clock.ms += 3_700_000
  f.s.id = 'second'
  await send(f, [u('p'), call('t1'), res('t1', 'x'.repeat(5000)), a('done'), u('next')])
  expect(f.rows.some(r => r.reason === 'idle')).toBe(false)
  expect(withBatchRule(text, 'worker', false)).toBeUndefined()
})

const SYS = [u('p1'), sys('S0'), call('t1'), res('t1'), sys('S1'), a('done'), u('p2')]
const AFTER_ANSWER = [u('p0'), sys(), a('a0'), ...SYS]
const roles = (messages: BodyMessage[]) => messages.map(m => m.role)

fetchTest('a_user_note_stands_before_the_system_message_preceding_its_run', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, AFTER_ANSWER)
  const m: BodyMessage[] = out().messages
  expect(roles(m)).toEqual(['user', 'system', 'assistant', 'user', 'user', 'system', 'system', 'assistant', 'user'])
  expect(out().messages[4].content[0].text.startsWith('<system-reminder>\n[contextmon prune: 1 tool call ran here, and the model read the output.')).toBe(true)
  expect(m.some((x, i) => x.role === 'system' && m[i + 1]?.role === 'user')).toBe(false)
  expect(f.events).toEqual(['prune'])
})
fetchTest('the_mark_sits_on_the_prompt_before_the_user_note', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, AFTER_ANSWER)
  expect(out().messages[3].content).toEqual([{ type: 'text', text: 'p1', cache_control: MARK }])
  expect(out().messages[5]).toEqual({ role: 'system', content: 'S0' })
  expect(f.logs.find(line => line.startsWith('contextmon: prune fetch:'))).toContain(' mark=3 ')
})
fetchTest('the_stored_user_note_keeps_its_bytes_on_the_next_request', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, AFTER_ANSWER)
  const first = out().messages
  await send(f, [...AFTER_ANSWER, a('ok'), u('p3')])
  expect(sent.length).toBe(2)
  expect(first[4].role).toBe('user')
  expect(JSON.stringify(out().messages[4])).toBe(JSON.stringify(first[4]))
  expect(out().messages[5]).toEqual({ role: 'system', content: 'S0' })
})
fetchTest('two_user_notes_in_a_row_stand_before_the_preceding_system_message', async f => {
  await setMemory(f.$, { runs: [{ first: 't1', last: 't1', note: 'N1' }, { first: 't2', last: 't2', note: 'N2' }], fails: 0 })
  const text = (m: BodyMessage) => typeof m.content === 'string' ? m.content : m.content[0]!.text
  await send(f, [u('p0'), a('ok'), u('p1'), sys('S0'), call('t1'), res('t1'), call('t2'), res('t2'), sys('S1'), a('done'), u('p2')])
  const withSys: BodyMessage[] = out().messages
  expect(roles(withSys)).toEqual(['user', 'assistant', 'user', 'user', 'user', 'system', 'system', 'assistant', 'user'])
  expect(withSys.slice(3, 7).map(text)).toEqual(['N1', 'N2', 'S0', 'S1'])
  await send(f, [u('p1'), call('t1'), res('t1'), call('t2'), res('t2'), a('done'), u('p2')])
  const plain: BodyMessage[] = out().messages
  expect(roles(plain)).toEqual(['user', 'user', 'user', 'assistant', 'user'])
  expect(plain.slice(1, 3).map(text)).toEqual(['N1', 'N2'])
})

fetchTest('a run after a system message at index one takes a user note before that message', async f => {
  await setMemory(f.$, { runs: [{ first: 't1', last: 't1', note: 'N' }], fails: 0 })
  await send(f, SYS)
  expect(out().messages.slice(1, 4)).toEqual([{ role: 'user', content: [{ type: 'text', text: 'N' }] }, sys('S0'), sys('S1')])
})
