import { expect } from 'claude-code/testing'

import type { BodyMessage } from '../hooks/body'
import { configPath } from '../hooks/config'
import { KEEP_PICTURES_MAX, keptCalls } from '../hooks/pictures'
import { settle, type Fake } from './fake'
import { a, call, fetchTest, out, picture, send, shot, STATE, toolCall, u } from './fetchhelp'

const LINE = 'Screenshots left with it: take a new screenshot to see the present; read the file only to see the past.'
const config = (f: Fake, keys = {}) => f.files.set(configPath(STATE.split('/contextmon/')[0]!), JSON.stringify({ pruneEnabled: true, pruneThreshold: 1000, keepPictures: true, keepPictureTools: 'mcp__a__x mcp__shots__*', ...keys }))
const big = (id: string): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: id + 'x'.repeat(6400) }] })
const reasons = (f: Fake) => f.rows.filter(row => row.event === 'prune').map(row => row.reason)

for (const on of [true, false]) {
  fetchTest('a run with a remembered picture stays whole only with keepPictures on: ' + on, async f => {
    config(f, { pruneImages: true })
    await toolCall(f, { result: [picture(1)] })
    config(f, { pruneImages: true, keepPictures: on })
    const prompt = { ...u('p2'), content: [{ type: 'text', text: 'p2' }, picture(1)] }
    const messages = [u('p1'), a('before'), call('t1'), big('t1'), call('t2'), shot('t2', 1), a('done'), prompt, call('t3'), big('t3'), a('done'), u('next')]
    await send(f, messages)
    await settle()
    const text = JSON.stringify(out())
    expect(reasons(f)).toEqual(['turn-end'])
    expect(text).not.toContain('t3xxx')
    expect(text.includes('t1xxx')).toBe(on)
    expect(text.split(picture(1).source.data).length - 1).toBe(on ? 2 : 0)
    expect(text.includes(LINE)).toBe(!on)
  })
}

fetchTest('at the most kept pictures 1 jump takes them all, its note says so, and the count starts again', async f => {
  config(f)
  const shots = Array.from({ length: KEEP_PICTURES_MAX }, (_, i) => i)
  for (const i of [...shots, 99]) await toolCall(f, { result: [picture(i)] })
  const messages = [u('p1'), a('before'), ...shots.flatMap(i => [call('t' + i), shot('t' + i, i)]), a('done'), u('next')]
  expect(keptCalls(messages)).toBeUndefined()
  await send(f, messages)
  const note = out().messages[2].content[0].text.split('\n')
  expect(note[1]).toContain('40 tool calls ran here')
  expect(note[2]).toBe(LINE)
  await send(f, [...messages, call('new'), shot('new', 99), a('done'), u('last')])
  await settle()
  expect(JSON.stringify(out())).toContain(picture(99).source.data)
  expect(reasons(f)).toEqual(['turn-end'])
})

fetchTest('the hook remembers the pictures of a listed tool and never changes the call', async f => {
  config(f)
  const kept = (n: number) => keptCalls([call('t'), shot('t', n)])?.has('t') === true
  for (const [n, tool, want] of [[1, 'mcp__shots__take', true], [2, 'mcp__a__x', true], [3, 'mcp__a__x2', false], [4, 'mcp__other__take', false]] as const) {
    const r = { result: [{ type: 'text', text: 'shot' }, picture(n)] }
    expect(await toolCall(f, r, tool)).toBe(r)
    expect([tool, kept(n)]).toEqual([tool, want])
  }
  const bad = { result: [{ type: 'image', get source() { throw new Error('store') } }] }
  // Compared here: a matcher would read the getter.
  expect(await toolCall(f, bad) === bad).toBe(true)
  expect(f.logs.at(-1)).toContain('remembering a screenshot: Error: store')
  expect(await toolCall(f, { deny: 'no' })).toEqual({ deny: 'no' })
})
