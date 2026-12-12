import { expect, test } from 'claude-code/testing'
import { blocksOf, estimate, isFinished, runsIn, turnsOf, type BodyMessage } from '../hooks/body'
import { autoPick, paysBack, READ_HOLD, type JumpRules } from '../hooks/jumps'
import { a, call, res, sys, tcall, u } from './fetchhelp'

import { PRICE, priceOf, usePrices } from '../hooks/saved'

test('list weights pay back a jump that plan weights refuse', () => {
  try {
    usePrices('list')
    expect(PRICE.read).toBe(0.1)
    expect(paysBack(1000, 2000)).toBe(true)
  } finally {
    usePrices('plan')
  }
  expect(PRICE.read).toBe(0.04)
  expect(paysBack(1000, 2000)).toBe(false)
})

test('paysBack uses the model list read ratio', () => {
  try {
    usePrices('list')
    expect(paysBack(1000, 2000, priceOf('claude-opus-4-8'))).toBe(true)
    expect(paysBack(1000, 2000, priceOf('claude-fable-5-2'))).toBe(false)
  } finally {
    usePrices('plan')
  }
})

const notes = new Set<number>()
const rules: JumpRules = { thresholdTokens: 500_000, keepTurns: 0, idle: true, insideTurn: true }
const tokens = (messages: BodyMessage[]) => estimate(messages, { start: 0, end: messages.length })
const pair = (id: string) => [call(id), res(id)]
const tail = () => [...pair('b'), ...pair('c')]

function sizedPair(id: string, target: number): BodyMessage[] {
  const result = res(id)
  const block = { ...blocksOf(result)[0]!, content: '' }
  const messages = [call(id), { ...result, content: [block] }]
  const chars = messages.reduce((n, message) => n + JSON.stringify(message).length, 0)
  block.content = 'x'.repeat(Math.floor(target * 2.6) - chars)
  expect(tokens(messages)).toBe(target)
  return messages
}

function pick(messages: BodyMessage[], overrides: Partial<JumpRules> = {}, gap = false) {
  const turns = turnsOf(messages, notes).map(turn => ({
    ...turn, finished: isFinished(messages, turn), runs: runsIn(messages, turn, notes),
  }))
  return autoPick(messages, turns, notes, { ...rules, ...overrides }, gap)
}

const finished = (run: BodyMessage[]) => [u('prompt'), ...run, a('answer')]

test('J1 jumps at the threshold and not 1 under', () => {
  const first = pair('a')
  const second = pair('b')
  const messages = [...finished([...first, sys('x'.repeat(3000))]), ...finished(second), u('next')]
  const thresholdTokens = tokens([...first, ...second])
  expect(pick(messages, { thresholdTokens })).toEqual({ runs: [{ start: 1, end: 4 }, { start: 6, end: 8 }], reason: 'turn-end' })
  expect(pick(messages, { thresholdTokens: thresholdTokens + 1 })).toBe('under')
})

test('keepTurns leaves the newest finished turns', () => {
  const messages = [...finished(pair('a')), ...finished(pair('b')), ...finished(pair('c')), u('next')]
  const oldest = [{ start: 1, end: 3 }, { start: 5, end: 7 }]
  expect(pick(messages, { thresholdTokens: 1 })).toEqual({ runs: [...oldest, { start: 9, end: 11 }], reason: 'turn-end' })
  expect(pick(messages, { thresholdTokens: 1, keepTurns: 1 })).toEqual({ runs: oldest, reason: 'turn-end' })
  expect(pick(messages, { thresholdTokens: 1, keepTurns: 3 })).toBe('norun')
})

test('J2 needs the gap and the setting, and no threshold', () => {
  const messages = [...finished(sizedPair('a', 1000)), u('next')]
  expect(pick(messages, {}, true)).toEqual({ runs: [{ start: 1, end: 3 }], reason: 'idle' })
  expect(pick(messages, { idle: false }, true)).toBe('under')
  expect(pick(messages)).toBe('under')
  expect(pick([...finished(sizedPair('a', 999)), u('next')], {}, true)).toBe('under')
  expect(pick([...messages, ...tail()], {}, true)).toBe('few')
  // 6 tool messages: only the fresh-turn rule keeps the idle jump away.
  expect(pick([...messages, ...pair('d'), ...tail()], {}, true)).toBe('under')
})

test('J2 comes before J1', () => {
  const messages = [...finished(sizedPair('a', 1000)), u('next')]
  expect(pick(messages, { thresholdTokens: 1 }, true)).toEqual({ runs: [{ start: 1, end: 3 }], reason: 'idle' })
})

test('J3 jumps at 8 x S and at 2,000', () => {
  const kept = [...sizedPair('b', 300), ...pair('c')]
  const eightS = 8 * tokens(kept)
  expect(eightS > 2000).toBe(true)
  const running = (w: number, suffix = kept) => [u('prompt'), ...sizedPair('a', w), ...suffix]
  const jump = { runs: [{ start: 1, end: 3 }], reason: 'inside' }
  expect(pick(running(eightS))).toEqual(jump)
  expect(pick(running(eightS - 1))).toBe('under')
  expect(8 * tokens(tail()) < 2000).toBe(true)
  expect(pick(running(2000, tail()))).toEqual(jump)
  expect(pick(running(1999, tail()))).toBe('under')
})

test('J3 takes the runs of a finished turn that keepTurns kept', () => {
  const messages = [...finished(sizedPair('a', 3000)), u('next'), ...pair('d'), ...tail(), sys()]
  expect(pick(messages, { keepTurns: 1 })).toEqual({ runs: [{ start: 1, end: 3 }, { start: 5, end: 7 }], reason: 'inside' })
})

test('J3 keeps a thinking start', () => {
  const kept = [tcall('b'), res('b'), ...pair('c')]
  expect(pick([u('prompt'), ...sizedPair('a', 3000), ...kept])).toEqual({ runs: [{ start: 1, end: 3 }], reason: 'inside' })
  expect(pick([u('prompt'), ...sizedPair('a', 3000), ...pair('b'), tcall('c'), res('c')])).toBe('thinking')
})

test('J3 keeps a read-back whole while it is among the newest READ_HOLD tool messages', () => {
  const back: BodyMessage[] = [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'r', name: 'Read', input: { file_path: '/h/.claude/contextmon/prune/ca-1/p1.md' } }] },
    res('r'),
  ]
  const later = (calls: number) => Array.from({ length: calls }, (_, i) => pair('k' + i)).flat()
  const head = [u('prompt'), ...sizedPair('a', 30000)]
  expect(pick([...head, ...back, ...later(READ_HOLD / 2 - 1)])).toEqual({ runs: [{ start: 1, end: 3 }], reason: 'inside' })
  const free = [...head, ...back, ...later(READ_HOLD / 2)]
  expect(pick(free)).toEqual({ runs: [{ start: 1, end: free.length - 4 }], reason: 'inside' })
})

test('insideTurn off gives turn inside a running turn', () => {
  expect(pick([u('prompt'), ...sizedPair('a', 3000), ...tail()], { insideTurn: false })).toBe('turn')
})

test('J3 needs 6 tool messages', () => {
  expect(pick([...finished(sizedPair('a', 3000)), u('next'), ...tail()], { keepTurns: 1 })).toBe('few')
})

test('paysBack: a jump on a live cache pays back up to 50 tokens written again for each 49 tokens removed', () => {
  expect(paysBack(1000, 1020)).toBe(true)
  expect(paysBack(1000, 1021)).toBe(false)
  expect(paysBack(0, 0)).toBe(true)
  expect(paysBack(0, 1)).toBe(false)
  // The exact break-even point passes, whatever the float rounding of the 2 sides.
  expect(paysBack(49, 50)).toBe(true)
  expect(paysBack(49, 51)).toBe(false)
})
