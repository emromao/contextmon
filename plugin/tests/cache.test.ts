import { expect, test } from 'claude-code/testing'
import type { EngineInterface, HookFor, On } from 'claude-code'

import { enterMainStep, lastRequestMs, mainStep, registerCache, sessionTtl, ttlOf } from '../hooks/cache'

const row = (h: number, m: number) => `"cache_creation":{"ephemeral_1h_input_tokens":${h},"ephemeral_5m_input_tokens":${m}}`
test('ttlOf: the last row with a cache write decides; a 5 min write wins', () => {
  expect(ttlOf([])).toBe('5m')
  expect(ttlOf([row(900, 0), row(0, 0)])).toBe('1h')
  expect(ttlOf([row(900, 0), row(0, 300)])).toBe('5m')
  expect(ttlOf([row(0, 300), row(900, 0)])).toBe('1h')
  expect(ttlOf([row(900, 40)])).toBe('5m')
  expect(ttlOf(['garbage', '"cache_creation":{}'])).toBe('5m')
})

function transcriptEngine(stdout?: string, exitCode = 0) {
  const runs: { argv: readonly string[]; timeoutMs?: number }[] = []
  const $ = {
    env: { get: async (name: string) => (name === 'HOME' ? '/h' : undefined) },
    process: {
      run: async (argv: readonly string[], init?: { timeoutMs?: number }) => {
        runs.push({ argv, timeoutMs: init?.timeoutMs })
        if (stdout === undefined) throw new Error('process failed')
        return { stdout, exitCode, stderr: '' }
      },
    },
  } as unknown as EngineInterface
  return { $, runs }
}

test('sessionTtl: a bad id runs no process', async () => {
  const { $, runs } = transcriptEngine(row(900, 0))
  for (const id of ['../x', 'a/b', '', 'a b']) expect(await sessionTtl($, id)).toBe('5m')
  expect(runs).toHaveLength(0)
})

test('sessionTtl: passes the dir and the id as arguments, reads 1h', async () => {
  const { $, runs } = transcriptEngine(`${row(0, 300)}
${row(900, 0)}
`)
  expect(await sessionTtl($, 'abc-1')).toBe('1h')
  expect(runs).toHaveLength(1)
  expect(runs[0]!.argv.slice(3)).toEqual(['sh', '/h/.claude', 'abc-1'])
  expect(runs[0]!.timeoutMs).toBe(5000)
})

test('sessionTtl: a throw, an empty output or a failed script is 5m', async () => {
  expect(await sessionTtl(transcriptEngine().$, 'abc-1')).toBe('5m')
  expect(await sessionTtl(transcriptEngine('').$, 'abc-1')).toBe('5m')
  expect(await sessionTtl(transcriptEngine(row(900, 0), 1).$, 'abc-1')).toBe('5m')
})

test('enter_main_step_counts_and_leaves_once', () => {
  expect(mainStep().inFlight).toBe(0)
  const leave = enterMainStep(7)
  expect(mainStep()).toEqual({ inFlight: 1, messageCount: 7 })
  leave(); leave()
  expect(mainStep().inFlight).toBe(0)
})

test('registerCache: a main step sets lastRequestMs, a subagent step does not', async ($, on) => {
  const inFlight: number[] = []
  let now = 1000
  // The test registrar cannot put a second unfiltered turn.step beneath this one.
  registerCache(((event: 'turn.step', hook: HookFor<'turn.step'>) => on(event, async function* ($, step, next) {
    const result = { turnId: step.turnId, index: step.index, answer: '', toolUses: [], stopReason: null, usage: null }
    const stream = Object.assign((async function* () { return result })(), { result: Promise.resolve(result) })
    const engine = { ...$, clock: { ...$.clock, now: async () => now } }
    return yield* hook(engine, step, Object.assign(() => {
      inFlight.push(mainStep().inFlight)
      return stream
    }, next))
  })) as On)
  const step = { turnId: 't1', index: 0, model: 'm', messageCount: 1 }
  expect(lastRequestMs()).toBeUndefined()
  for await (const _ of $.turn.step(step)) {}
  expect(lastRequestMs()).toBe(1000)
  expect(inFlight[0]).toBe(1)
  now = 2000
  for await (const _ of $.turn.step({ ...step, agentId: 'a1' })) {}
  expect(lastRequestMs()).toBe(1000)
  expect(inFlight[1]).toBe(0)
})
