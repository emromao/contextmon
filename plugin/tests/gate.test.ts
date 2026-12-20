import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import * as body from '../hooks/body'
import { enterMainStep, registerCache, resetCache } from '../hooks/cache'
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

test('tailKey matches the wire form of a step and tells a side request apart', () => {
  const reminder = { type: 'text', text: '<system-reminder>\nr\n</system-reminder>' }
  const step = [fetch.u('p'), fetch.call('t1'), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }, reminder] }]
  const key = body.tailKey(step)
  // The wire form: cache marks, the reminder in a system message after the user message.
  const wire = [...JSON.parse(fetch.plainBodyOf([fetch.u('p'), fetch.call('t1'), fetch.res('t1')])).messages, { role: 'system', content: 'r' }]
  expect(body.tailKey(wire)).toBe(key)
  expect(body.tailKey([...step, fetch.u('side')])).not.toBe(key)
  expect(body.tailKey([fetch.u('p'), fetch.call('t1'), fetch.res('t2')])).not.toBe(key)
  const prompt = [...step, fetch.a('done'), { role: 'user', content: [reminder, { type: 'text', text: 'next' }] }]
  expect(body.tailKey([...prompt.slice(0, -1), { role: 'user', content: 'next' }, { role: 'system', content: 'r' }])).toBe(body.tailKey(prompt))
  expect(body.tailKey([...prompt, fetch.a('x'), fetch.u('next')])).not.toBe(body.tailKey(prompt))
  // A title request has no answer yet: it never matches.
  expect(body.tailKey([fetch.u('p')])).toBeUndefined()
  expect(body.tailKey([])).toBeUndefined()
})

// Behind another base URL the engine sends no request line: the step's own messages tell its request apart.
for (const side of [false, true]) {
  fetch.fetchTest(side ? 'a side request with no request line beside a main step is not pruned' : 'a main-loop request with no request line is pruned by its step', async f => {
    resetCache()
    f.files.set('/h/.claude/contextmon/config.json', JSON.stringify({ priceWeights: 'list', pruneThreshold: 1000, pruneKeepTurns: 0, pruneBreakEven: true }))
    const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(8000) }] }
    const messages = [fetch.u('p'), fetch.call('t1'), result, fetch.a('y'.repeat(12000)), fetch.u('next')]
    const sent = side ? [...messages, fetch.u('suggest the next prompt')] : messages
    const text = JSON.stringify({ ...JSON.parse(fetch.plainBodyOf(sent)), model: 'claude-opus-4-8' })
    Object.assign(f.$.session, { messages: async () => messages })
    let hook!: (...args: unknown[]) => AsyncGenerator
    registerCache(((_event: string, fn: never) => { hook = fn }) as On)
    await hook(f.$, { turnId: 't', index: 0, model: 'm', messageCount: 9 }, (async function* () {
      await fetch.dispatch(f, fetch.eventOf(text))
      return { usage: null }
    })).next()
    await settle()
    expect(f.rows.map(row => [row.event, row.reason])).toEqual(side ? [] : [['prune', 'turn-end']])
    expect(f.logs.find(line => line.includes('prune fetch'))).toContain(side ? ' gate=unknown ' : ' gate=main/step ')
  })
}

fetch.fetchTest('a request with the request line stops the step key reads', async f => {
  resetCache()
  let reads = 0
  Object.assign(f.$.session, { messages: async () => (reads++, [fetch.u('p')]) })
  let hook!: (...args: unknown[]) => AsyncGenerator
  registerCache(((_event: string, fn: never) => { hook = fn }) as On)
  for (let i = 0; i < 2; i++) await hook(f.$, { turnId: 't', index: i, model: 'm', messageCount: 1 }, (async function* () {
    await fetch.dispatch(f, fetch.eventOf(fetch.bodyOf([fetch.u('p')])))
    return { usage: null }
  })).next()
  expect(reads).toBe(1)
})
