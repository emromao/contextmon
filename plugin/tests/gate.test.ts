import { expect, test } from 'claude-code/testing'

import * as body from '../hooks/body'
import { enterMainStep } from '../hooks/cache'
import { requestPrune } from '../hooks/fetchflow'
import { settle } from './fake'
import * as fetch from './fetchhelp'

const systemOf = (text: string) => [{ type: 'text', text }]

test('bodyKind uses the first system block and gives other requests priority', () => {
  const system = systemOf('a; cc_turn_origin=human; b')
  expect(body.bodyKind({ messages: [], system })).toBe('main')
  expect(body.bodyKind({ messages: [], system: systemOf('a; cc_is_subagent=true; cc_turn_origin=human;') })).toBe('other')
  expect(body.bodyKind({ messages: [], system, fallbacks: [] })).toBe('other')
  for (const shape of [
    { system: systemOf('a; cc_version=1;') },
    { system: 'cc_turn_origin=human' },
    {},
    { system: [] },
    { system: [{ type: 'text' }, ...system] },
  ]) expect(body.bodyKind({ messages: [], ...shape })).toBe('unknown')
})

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
