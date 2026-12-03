import { expect, test } from 'claude-code/testing'

import type { BodyMessage } from '../hooks/body'
import { requestPrune } from '../hooks/fetchflow'
import { moveStartMark } from '../hooks/startmark'
import { settle } from './fake'
import { a, answers, call, fetchTest, given, MARK, out, res, send, sent, sys, u } from './fetchhelp'

const block = (text: string) => ({ type: 'text', text })
const RULES = '<system-reminder>rules'
const SYSTEM = [block('x; cc_turn_origin=human;'), { ...block('shared'), cache_control: { ...MARK, scope: 'global' } }, { ...block('early'), cache_control: MARK }, { ...block('last'), cache_control: MARK }]
function request(o: { system?: unknown; first?: Record<string, unknown>; extra?: Record<string, unknown> } = {}): string {
  return JSON.stringify({ model: 'm', system: o.system ?? SYSTEM, messages: [{ role: 'user', content: [o.first ?? block(RULES), block('p1')] }], ...o.extra })
}

test('moveStartMark: the last unscoped system mark moves to the instruction block, the rest stays', () => {
  expect(JSON.parse(moveStartMark(request())!)).toEqual({
    model: 'm',
    system: [SYSTEM[0], SYSTEM[1], SYSTEM[2], block('last')],
    messages: [{ role: 'user', content: [{ ...block(RULES), cache_control: MARK }, block('p1')] }],
  })
})
test('moveStartMark: a request that does not fit stays as it is', () => {
  for (const text of [
    'bad json',
    request({ system: [block('x; cc_is_subagent=true;'), ...SYSTEM.slice(1)] }),
    request({ extra: { fallbacks: [] } }),
    request({ system: [block('s'), ...SYSTEM.slice(1)] }),
    request({ system: 'x; cc_turn_origin=human;' }),
    request({ first: { ...block(RULES), cache_control: MARK } }),
    request({ first: block('p0') }),
    request({ system: [SYSTEM[0], SYSTEM[1]] }),
  ]) expect(moveStartMark(text)).toBeUndefined()
})

const START = [u(RULES), u('p1')]
const on = { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false, shareStartCache: true }) } }
const sentBody = (i: number) => JSON.parse(sent[i]!.init.body as string)

fetchTest('shareStartCache on: a main request leaves with the mark on the instruction block', async f => {
  await send(f, START)
  expect(sentBody(0)).toEqual({
    model: 'm',
    system: [block('x; cc_turn_origin=human;')],
    messages: [{ role: 'user', content: [{ ...block(RULES), cache_control: MARK }] }, { role: 'user', content: [{ ...block('p1'), cache_control: MARK }] }],
  })
  expect(sent[0]!.init.headers).toEqual({ a: 'b' })
  expect(sent.length).toBe(1)
}, on)
fetchTest('shareStartCache off: the request leaves as the same object', async f => {
  await send(f, START)
  expect(sent.length).toBe(1)
  expect(sent[0]).toBe(given[0])
}, { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false }) } })
fetchTest('shareStartCache on: a refused request goes again with the mark in its old place', async f => {
  answers.push(400, 200)
  const result = await send(f, START)
  expect(sent.length).toBe(2)
  expect(sentBody(0).messages[0].content[0].cache_control).toEqual(MARK)
  expect(sent[1]).toBe(given[0])
  expect(result.value.status).toBe(200)
}, on)
fetchTest('shareStartCache on: a pruned request also leaves with the moved mark', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [u(RULES), sys(), a('a0'), u('p1'), call('t1'), res('t1'), sys(), call('t2'), res('t2'), a('A1'), u('p2')])
  await settle()
  const body = out()
  expect(body.system).toEqual([block('x; cc_turn_origin=human;')])
  expect(body.messages[0].content[0]).toEqual({ ...block(RULES), cache_control: MARK })
  expect(body.messages.map((m: BodyMessage) => JSON.stringify(m)).join('')).toContain('tool calls ran here')
}, { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ shareStartCache: true }) } })
