import { expect, test } from 'claude-code/testing'
import { isFinished, runsIn, turnsOf, type BodyMessage } from '../hooks/body'
import { DEFAULTS } from '../hooks/config'
import { autoPick } from '../hooks/jumps'
import { planJump } from '../hooks/notes'
import { adoptable } from '../hooks/guard'
import { copyTokens } from '../hooks/reads'
import { replace, replaceStored } from '../hooks/replace'
import { a, bodyOf, call, u } from './fetchhelp'

function measure(turns: number, calls: number, chars: number, inside = false) {
  const messages: BodyMessage[] = []
  for (let t = 0; t < turns; t++) {
    messages.push(u('prompt ' + t))
    for (let c = 0; c < calls; c++) {
      const id = t + '-' + c
      messages.push(call(id), { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(chars) }] })
    }
    if (!inside) messages.push(a('done'))
  }
  if (!inside) messages.push(u('next'))
  const notes = new Set<number>()
  const history = turnsOf(messages, notes).map(turn => ({ ...turn, finished: isFinished(messages, turn), runs: runsIn(messages, turn, notes) }))
  const picked = autoPick(messages, history, notes, {
    thresholdTokens: DEFAULTS.pruneThreshold, keepTurns: DEFAULTS.pruneKeepTurns,
    idle: DEFAULTS.pruneIdle, insideTurn: DEFAULTS.pruneInsideTurn,
  }, false)
  const before = bodyOf(messages).length
  if (typeof picked === 'string') return { reason: picked, runs: 0, tokens: 0, before, after: before }
  const plan = planJump(messages, picked.runs, { file: 'p1.md', name: 'p1', sessionId: 'bench', iso: '2026-01-01T00:00:00Z' })
  const done = replace(messages, picked.runs.map((span, i) => ({ span, run: plan.runs[i]! })))
  return { reason: picked.reason, runs: plan.runs.length, tokens: plan.tokens, before, after: bodyOf(done.messages).length }
}

test('stored replay on a 4 MB body with 300 runs scans the body once', () => {
  const runs = Array.from({ length: 300 }, (_, i) => ({ first: String(i), last: String(i), note: 'saved' }))
  const body = runs.flatMap(({ first }) => [call(first), { role: 'user', content: [{ type: 'tool_result', tool_use_id: first, content: 'x'.repeat(14000) }] }])
  let reads = 0
  const messages = new Proxy(body, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++
    return Reflect.get(target, key, receiver)
  } })
  expect(replaceStored(messages, runs).replaced).toEqual(runs)
  expect(reads).toBeLessThan(messages.length * 20)
})

test('the copy count and the adoption of 300 runs scan the body once', () => {
  const runs = Array.from({ length: 300 }, (_, i) => ({ first: String(i), last: String(i), note: 'saved' }))
  const body: BodyMessage[] = [...runs.flatMap(({ first }) => [call(first), { role: 'user', content: [{ type: 'tool_result', tool_use_id: first, content: 'x'.repeat(200) }] }]), a('done')]
  let reads = 0
  const messages = new Proxy(body, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++
    return Reflect.get(target, key, receiver)
  } })
  expect(copyTokens(messages, runs, body, [{ start: 0, end: 2 }])).toHaveLength(1)
  expect(reads).toBeLessThan(messages.length * 20)
  reads = 0
  expect(adoptable([{ runs, fails: 0 }], messages)).toHaveLength(300)
  expect(reads).toBeLessThan(messages.length * 20)
})

test('tool-heavy main', () => {
  expect(measure(30, 3, 2000)).toEqual({ reason: 'turn-end', runs: 30, tokens: 75700, before: 202491, after: 14614 })
})

test('long single turn', () => {
  expect(measure(1, 60, 1500, true)).toEqual({ reason: 'inside', runs: 1, tokens: 37626, before: 101565, after: 5453 })
})

test('small session', () => {
  expect(measure(5, 1, 300)).toEqual({ reason: 'under', runs: 0, tokens: 0, before: 3556, after: 3556 })
})
