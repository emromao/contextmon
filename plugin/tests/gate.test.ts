import { expect, test } from 'claude-code/testing'

import * as body from '../hooks/body'
import { enterMainStep } from '../hooks/cache'
import { requestPrune, requestsSeen } from '../hooks/fetchflow'
import { settle } from './fake'
import * as fetch from './fetchhelp'

const systemOf = (text: string) => [{ type: 'text', text }]

test('bodyKind uses the first system block and gives other requests priority', () => {
  const system = systemOf('a; cc_turn_origin=human; b')
  expect(body.bodyKind({ messages: [], system })).toBe('main')
  expect(body.bodyKind({ messages: [], system: systemOf('a; cc_is_subagent=true; cc_turn_origin=human;') })).toBe('other')
  expect(body.bodyKind({ messages: [], system }, 'worker')).toBe('other')
  expect(body.bodyKind({ messages: [], system, fallbacks: [] })).toBe('other')
  for (const shape of [
    { system: systemOf('a; cc_version=1;') },
    { system: 'cc_turn_origin=human' },
    {},
    { system: [] },
    { system: [{ type: 'text' }, ...system] },
  ]) expect(body.bodyKind({ messages: [], ...shape })).toBe('unknown')
})

fetch.fetchTest('an agent header identifies a subagent without the request line', async f => {
  const event = fetch.eventOf(fetch.plainBodyOf([fetch.u('p')]))
  Object.assign(event.init.headers, { 'x-claude-code-agent-id': 'worker' })
  const parsed = JSON.parse(event.init.body as string)
  expect(body.bodyKind(parsed, 'worker')).toBe('other')
  expect(body.isSubagent(parsed, 'worker')).toBe(true)
  await fetch.dispatch(f, event)
  expect(f.logs[0]).toContain(' gate=other ')
  expect(requestsSeen(f.s.id)).toEqual({ all: 1, checked: 1, main: 0 })
})

for (const [model, pass] of [['claude-opus-4-8', true], ['claude-fable-5-2', false]] as const) {
  fetch.fetchTest(`the list gate prices ${model}`, async f => {
    f.files.set('/h/.claude/contextmon/config.json', JSON.stringify({ priceWeights: 'list', pruneThreshold: 1000, pruneKeepTurns: 0, pruneBreakEven: true }))
    const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(8000) }] }
    const text = fetch.bodyOf([fetch.u('p'), fetch.call('t1'), result, fetch.a('y'.repeat(12000)), fetch.u('next')])
    const leave = enterMainStep(1)
    try {
      await fetch.dispatch(f, fetch.eventOf(JSON.stringify({ ...JSON.parse(text), model })))
    } finally {
      leave()
    }
    await settle()
    expect(f.rows.map(row => [row.event, row.reason])).toEqual([pass ? ['prune', 'turn-end'] : ['prune-skip', 'break-even']])
  })
}

const messages = [fetch.u('p'), fetch.sys(), fetch.call('t1'), fetch.res('t1'), fetch.sys(), fetch.a('done'), fetch.u('next')]

for (const [name, makeBody, jumps] of [
  ['the flag does not jump on a subagent body beside a main step', () => fetch.subBodyOf(messages), false],
  ['a compaction body takes no flag', () => JSON.stringify({ ...JSON.parse(fetch.bodyOf(messages)), fallbacks: [] }), false],
  ['a body with no turn line takes the flag', () => fetch.plainBodyOf(messages), true],
] as const) {
  fetch.fetchTest(name, async f => {
    f.files.set('/h/.claude/contextmon/config.json', JSON.stringify({ pruneSubagents: false }))
    await requestPrune(f.$, { keep: 0 })
    const event = fetch.eventOf(makeBody())
    const leave = enterMainStep(1)
    try {
      await fetch.dispatch(f, event)
    } finally {
      leave()
    }
    await settle()
    const state = JSON.parse(f.files.get(fetch.STATE)!)
    if (jumps) {
      expect(fetch.sent[0]).not.toBe(event)
      expect(fetch.out().messages[3].content[0].content).toContain('1 tool call ran here, and the model read the output.')
      expect(state.flag).toBeUndefined()
      expect(f.files.has(fetch.P1)).toBe(true)
    } else {
      expect(fetch.sent[0]).toBe(event)
      expect(state.flag).toEqual({ keep: 0 })
      expect(f.files.has(fetch.P1)).toBe(false)
      expect(f.events).toEqual([])
      expect(f.logs[0]).toContain(' main=1 gate=other ')
      expect(f.logs[0]).toContain(' why=gate ')
    }
  })
}
