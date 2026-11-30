import { expect } from 'claude-code/testing'

import type { BodyMessage } from '../hooks/body'
import { requestPrune } from '../hooks/fetchflow'
import { setMemory } from '../hooks/prunestate'
import { a, call, fetchTest, MARK, out, res, send, sent, sys, u } from './fetchhelp'

const SYS = [u('p1'), sys('S0'), call('t1'), res('t1'), sys('S1'), a('done'), u('p2')]
const AFTER_ANSWER = [u('p0'), sys(), a('a0'), ...SYS]
const roles = (messages: BodyMessage[]) => messages.map(m => m.role)

fetchTest('a_note_after_a_system_message_is_a_system_message', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, AFTER_ANSWER)
  const m: BodyMessage[] = out().messages
  expect(roles(m)).toEqual(['user', 'system', 'assistant', 'user', 'system', 'system', 'system', 'assistant', 'user'])
  expect(out().messages[5].content[0].text.startsWith('<system-reminder>\n[contextmon prune: 1 tool call ran here, and the model read the output.')).toBe(true)
  expect(m.some((x, i) => x.role === 'system' && m[i + 1]?.role === 'user')).toBe(false)
  expect(f.events).toEqual(['prune'])
})
fetchTest('the_mark_sits_on_the_message_before_the_system_message_before_the_first_note', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, AFTER_ANSWER)
  expect(out().messages[3].content).toEqual([{ type: 'text', text: 'p1', cache_control: MARK }])
  expect(out().messages[4]).toEqual({ role: 'system', content: 'S0' })
  expect(f.logs.find(line => line.startsWith('contextmon: prune fetch:'))).toContain(' mark=3 ')
})
fetchTest('a_stored_note_keeps_its_role_and_its_bytes_on_the_next_request', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, AFTER_ANSWER)
  const first = out().messages
  await send(f, [...AFTER_ANSWER, a('ok'), u('p3')])
  expect(sent.length).toBe(2)
  expect(out().messages[5]).toEqual(first[5])
  expect(out().messages[4]).toEqual({ role: 'system', content: 'S0' })
})
fetchTest('two_notes_in_a_row_follow_the_message_before_the_first', async f => {
  await setMemory(f.$, { runs: [{ first: 't1', last: 't1', note: 'N1' }, { first: 't2', last: 't2', note: 'N2' }], fails: 0 })
  const text = (m: BodyMessage) => typeof m.content === 'string' ? m.content : m.content[0]!.text
  await send(f, [u('p1'), sys('S0'), call('t1'), res('t1'), call('t2'), res('t2'), sys('S1'), a('done'), u('p2')])
  const withSys: BodyMessage[] = out().messages
  expect(roles(withSys)).toEqual(['user', 'system', 'system', 'system', 'system', 'assistant', 'user'])
  expect(withSys.slice(1, 5).map(text)).toEqual(['S0', 'N1', 'N2', 'S1'])
  await send(f, [u('p1'), call('t1'), res('t1'), call('t2'), res('t2'), a('done'), u('p2')])
  const plain: BodyMessage[] = out().messages
  expect(roles(plain)).toEqual(['user', 'user', 'user', 'assistant', 'user'])
  expect(plain.slice(1, 3).map(text)).toEqual(['N1', 'N2'])
})
