import { expect } from 'claude-code/testing'

import type { BodyMessage } from '../hooks/body'
import { configPath } from '../hooks/config'
import { FETCH_TEXT, requestRelease } from '../hooks/fetchflow'
import { settle, type Fake } from './fake'
import { answers, dispatch, eventOf, fetchTest, out, P1, res, sent, STATE, strip, subBodyOf, u } from './fetchhelp'

const CONFIG = configPath(STATE.split('/contextmon/')[0]!)
const config = (f: Fake, keys = {}) => f.files.set(CONFIG, JSON.stringify({ pruneEnabled: true, pruneSubagents: true, ...keys }))
const tool = (id: string): BodyMessage => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: id } }] })
const big = (id: string): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(3200) }] })
/** 1 prompt, 2 large tool results, then 2 small ones: the inside rule removes the 2 large ones. */
const run = (p: string): BodyMessage[] => [u('prompt ' + p), tool(p + '1'), big(p + '1'), tool(p + '2'), big(p + '2'), tool(p + '3'), res(p + '3'), tool(p + '4'), res(p + '4')]

fetchTest('a subagent body jumps inside its turn, and the session state stays as it was', async f => {
  config(f)
  const text = subBodyOf(run('a'))
  await dispatch(f, eventOf(text))
  expect(f.rows.map(row => row.reason)).toEqual(['sub-inside'])
  expect(f.files.has(P1)).toBe(true)
  expect(f.files.has(STATE)).toBe(false)
  expect(JSON.stringify(out())).not.toContain('x'.repeat(3200))
  expect(out().messages.slice(-4)).toEqual(JSON.parse(text).messages.slice(-4))
})

fetchTest('with pruneSubagents at its default a subagent body is pruned', async f => {
  config(f, { pruneSubagents: undefined })
  const event = eventOf(subBodyOf(run('a')))
  await dispatch(f, event)
  expect(sent.at(-1)).not.toBe(event)
  expect(f.rows.map(row => row.reason)).toEqual(['sub-inside'])
})

fetchTest('a later request of the subagent keeps the note, and another subagent stays whole', async f => {
  config(f)
  await dispatch(f, eventOf(subBodyOf(run('a'))))
  const noted = out().messages.slice(0, -4).map(strip)
  await dispatch(f, eventOf(subBodyOf([...run('a'), tool('a5'), res('a5')])))
  expect(out().messages.slice(0, noted.length).map(strip)).toEqual(noted)
  expect(out().messages.length).toBe(noted.length + 6)
  const other = [u('prompt b'), tool('b1'), res('b1')]
  await dispatch(f, eventOf(subBodyOf(other)))
  expect(out().messages.map(strip)).toEqual(other)
  expect(f.rows.length).toBe(1)
  expect(f.files.has(STATE)).toBe(false)
})

fetchTest('the API refuses a pruned subagent request: the engine body goes out, and subagent bodies stay whole after it', async f => {
  config(f)
  answers.push(400)
  const event = eventOf(subBodyOf(run('a')))
  expect(await dispatch(f, event)).toEqual({ value: { status: 200 } })
  expect(sent.length).toBe(2)
  expect(sent[1]).toBe(event)
  await settle()
  expect(f.rows.map(row => [row.event, row.reason])).toEqual([['prune', 'sub-inside'], ['prune-off', 'sub status 400']])
  expect(f.toasts.length).toBe(1)
  const next = eventOf(subBodyOf([...run('a'), tool('a5'), res('a5')]))
  await dispatch(f, next)
  expect(sent.at(-1)).toBe(next)
})

fetchTest('release covers a session where only subagent requests were pruned', async f => {
  config(f)
  await dispatch(f, eventOf(subBodyOf(run('a'))))
  expect(await requestRelease(f.$)).toBe(FETCH_TEXT.released)
  const next = eventOf(subBodyOf([...run('a'), tool('a5'), res('a5')]))
  await dispatch(f, next)
  expect(sent.at(-1)).toBe(next)
})

fetchTest('pruneSubagents turned off in the settings file stops the jump of a subagent body', async f => {
  config(f)
  await dispatch(f, eventOf(subBodyOf([u('prompt b'), tool('b1'), res('b1')])))
  config(f, { pruneSubagents: false })
  f.clock.ms += 1
  const event = eventOf(subBodyOf(run('a')))
  await dispatch(f, event)
  expect(sent.at(-1)).toBe(event)
  expect(f.rows).toEqual([])
})
