import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { logEvent } from '../hooks/events'
import { settle } from './fake'

function eventEngine(fail?: 'run' | 'session') {
  const runs: { argv: readonly string[]; timeoutMs?: number }[] = []
  const $ = {
    clock: { now: async () => 1000 },
    session: {
      id: async () => {
        if (fail === 'session') throw new Error('session failed')
        return 'abc-1'
      },
    },
    env: { get: async (name: string) => (name === 'CLAUDE_CONFIG_DIR' ? '/config dir' : undefined) },
    process: {
      run: async (argv: readonly string[], init?: { timeoutMs?: number }) => {
        runs.push({ argv, timeoutMs: init?.timeoutMs })
        if (fail === 'run') throw new Error('process failed')
        return { stdout: '', exitCode: 0, stderr: '' }
      },
    },
  } as unknown as EngineInterface
  return { $, runs }
}

test('logEvent: appends 1 JSON line with ts, session, event, tokens and reason', async () => {
  const { $, runs } = eventEngine()
  await logEvent($, 'refused', 1234, 'first\nsecond')
  expect(runs).toHaveLength(1)
  const { argv, timeoutMs } = runs[0]!
  expect(argv.slice(0, 2)).toEqual(['sh', '-c'])
  expect(argv[2]).toContain('>> "$1/events.jsonl"')
  expect(argv[2]).toContain('umask 077 &&')
  expect(argv[2]).toContain('chmod go-rwx -- "$1"')
  expect(argv[2]).toContain('chmod go-rwx -- "$1/events.jsonl"')
  expect(argv[2]).toContain('16777216')
  expect(argv[2]).toContain('8388608')
  expect(argv[2]).toContain('sed 1d')
  expect(argv[2]).toContain('events.jsonl.$$.tmp')
  expect(argv.slice(3, 5)).toEqual(['sh', '/config dir/contextmon'])
  expect(timeoutMs).toBe(5000)
  expect(argv[5]).toBe('{"ts":"1970-01-01T00:00:01.000Z","session":"abc-1","event":"refused","tokens":1234,"reason":"first\\nsecond"}')
  await logEvent($, 'arm', 1234)
  expect(JSON.parse(runs[1]!.argv[5]!)).toEqual({ ts: '1970-01-01T00:00:01.000Z', session: 'abc-1', event: 'arm', tokens: 1234 })
})

test('a rejected process.run does not block the next event', async () => {
  await logEvent(eventEngine('run').$, 'ask', 1)
  const { $, runs } = eventEngine()
  await logEvent($, 'next', 2)
  expect(JSON.parse(runs[0]!.argv[5]!).event).toBe('next')
})

test('logEvent never throws', async () => {
  const runFailure = eventEngine('run')
  const sessionFailure = eventEngine('session')
  await logEvent(runFailure.$, 'ask', 1234)
  await logEvent(sessionFailure.$, 'ask', 1234)
  expect(runFailure.runs).toHaveLength(1)
  expect(sessionFailure.runs).toHaveLength(0)
})

test('logEvent: a stalled write holds the next line back, so the lines keep the call order', async () => {
  const { $, runs } = eventEngine()
  const inner = $.process.run.bind($.process)
  let release = (): void => undefined
  const stalled = new Promise<void>(resolve => (release = resolve))
  let started = 0
  ;($.process as { run: unknown }).run = async (...args: Parameters<typeof inner>) => {
    if (started++ === 0) await stalled
    return inner(...args)
  }
  const first = logEvent($, 'ask', 1)
  const second = logEvent($, 'yes', 1)
  for (let i = 0; i < 20; i++) await Promise.resolve()
  expect(started).toBe(1)
  release()
  await Promise.all([first, second])
  expect(runs.map(run => (JSON.parse(run.argv[5]!) as { event: string }).event)).toEqual(['ask', 'yes'])
})

test('logEvent: a line that waits keeps the time and the session of its call', async () => {
  const { $, runs } = eventEngine()
  let now = 1000
  let id = 'abc-1'
  ;($.clock as { now: unknown }).now = async () => now
  ;($.session as { id: unknown }).id = async () => id
  const inner = $.process.run.bind($.process)
  let release = (): void => undefined
  const stalled = new Promise<void>(resolve => (release = resolve))
  let started = 0
  ;($.process as { run: unknown }).run = async (...args: Parameters<typeof inner>) => {
    if (started++ === 0) await stalled
    return inner(...args)
  }
  const first = logEvent($, 'ask', 1)
  const second = logEvent($, 'yes', 1)
  for (let i = 0; i < 20; i++) await Promise.resolve()
  now = 9000
  id = 'abc-2'
  release()
  await Promise.all([first, second])
  expect(JSON.parse(runs[1]!.argv[5]!)).toEqual({ ts: '1970-01-01T00:00:01.000Z', session: 'abc-1', event: 'yes', tokens: 1 })
})

test('logEvent: a clock that rejects beside a session id that throws leaves no loose rejection', async () => {
  const { $, runs } = eventEngine()
  ;($.clock as { now: unknown }).now = () => Promise.reject(new Error('clock failed'))
  ;($.session as { id: unknown }).id = () => { throw new Error('session failed') }
  await logEvent($, 'ask', 1)
  await settle()
  expect(runs).toHaveLength(0)
})

test('logEvent: a subagent event carries its agent id', async () => {
  const { $, runs } = eventEngine()
  await logEvent($, 'prune', 10, 'sub-size', 'a1')
  expect(JSON.parse(runs[0]!.argv.at(-1)!)).toEqual({ ts: '1970-01-01T00:00:01.000Z', session: 'abc-1', event: 'prune', tokens: 10, reason: 'sub-size', agent: 'a1' })
})
