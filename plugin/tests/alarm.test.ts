import { expect, test } from 'claude-code/testing'
import type { EngineInterface, HookFor, On } from 'claude-code'

import { registerCache, resetCache } from '../hooks/cache'
import { registerFlow } from '../hooks/flow'
import { fake, settle } from './fake'

function fixture(toastFails = false, lifetime = '1h', causes?: string[]) {
  let stepHook!: HookFor<'turn.step'>
  resetCache()
  registerCache(((_event: string, hook: never) => { stepHook = hook }) as On)
  let now = 0
  const rows: string[] = [], toasts: string[] = [], debug: string[] = []
  const $ = {
    clock: { now: async () => now }, session: { id: async () => 's', messages: async () => [], usage: async () => ({ promptCache: causes && { lastMissCauses: causes } }) }, env: { get: async () => '/h' },
    process: { run: async (args: string[]) => {
      if (args[0] !== 'mkdir' && args.at(-1) !== 's') rows.push(args.at(-1)!)
      return { exitCode: 0, stdout: `"ephemeral_${lifetime}_input_tokens":500` }
    } },
    fs: fake().$.fs,
    ui: { toast: (text: string) => { toasts.push(text); if (toastFails) throw Error('toast failed') }, log: (text: string) => debug.push(text) },
  } as unknown as EngineInterface
  async function step(agentId?: string, read = 5000, write = 41500) {
    const input = { turnId: 't', index: 0, model: 'm', messageCount: 1, agentId }
    const usage = { model: 'm', input_tokens: 0, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write }
    const result = { turnId: 't', index: 0, answer: '', toolUses: [], stopReason: null, usage }
    const stream = Object.assign((async function* () { return result })(), { result: Promise.resolve(result) })
    const output = await stepHook($, input, (() => stream) as never).next()
    expect(output.value).toBe(result)
    await settle()
  }
  return { reset: resetCache, step, rows, toasts, debug, wait: (ms: number) => { now += ms } }
}

test('alarm: a subagent alerts once per run, and a hit rearms it', async () => {
  const f = fixture(), id = 'abcdefgh9'
  for (let i = 0; i < 5; i++) await f.step(id)
  expect(f.toasts).toEqual(['contextmon: subagent abcdefgh missed the prompt cache on 3 requests in a row. Each request now writes about 42k tokens again.'])
  expect(f.rows.map(line => JSON.parse(line))).toEqual([{ ts: '1970-01-01T00:00:00.000Z', session: 's', event: 'cache-alarm', tokens: 41500, reason: 'subagent abcdefgh: 3 misses, read 5000 of 46500', agent: 'abcdefgh9' }])
  await f.step(id, 23250)
  for (let i = 0; i < 3; i++) await f.step(id)
  expect(f.rows).toHaveLength(2)
})

test('alarm: the row and the toast carry the engine\'s latest miss causes', async () => {
  const f = fixture(false, '1h', ['messages_rewritten', 'unknown'])
  for (let i = 0; i < 4; i++) await f.step('a')
  expect(JSON.parse(f.rows[0]!).reason).toBe('subagent a: 3 misses, read 5000 of 46500, latest miss messages_rewritten+unknown')
  expect(f.toasts).toEqual(['contextmon: subagent a missed the prompt cache on 3 requests in a row. Each request now writes about 42k tokens again. The engine\'s latest miss cause: messages_rewritten, unknown (it can come from another request).'])
})

test('alarm: without engine causes the row and the toast stay as before', async () => {
  const f = fixture(false, '1h', [])
  for (let i = 0; i < 4; i++) await f.step('a')
  expect(JSON.parse(f.rows[0]!).reason).toBe('subagent a: 3 misses, read 5000 of 46500')
  expect(f.toasts).toEqual(['contextmon: subagent a missed the prompt cache on 3 requests in a row. Each request now writes about 42k tokens again.'])
})

test('alarm: a hit resets misses, independent streams do not add up', async () => {
  const f = fixture()
  for (let i = 0; i < 3; i++) { await f.step('a'); await f.step('b') }
  await f.step('a', 23250); await f.step('a'); await f.step('a')
  expect(f.rows).toHaveLength(0)
})

test('alarm: a lapsed step neither counts nor clears earlier misses', async () => {
  const f = fixture()
  for (let i = 0; i < 3; i++) await f.step('a')
  f.wait(300001); await f.step('a')
  expect(f.rows).toHaveLength(0)
  await f.step('a'); expect(f.rows).toHaveLength(1)
})

test('alarm: a small prefix never counts', async () => {
  const f = fixture()
  for (let i = 0; i < 5; i++) await f.step('a', 0, 19999)
  expect(f.rows).toHaveLength(0)
})

test('alarm: the main loop alarms at its 1 h lifetime beyond 5 minutes, and a failing toast leaves the step whole', async () => {
  const f = fixture(true)
  for (let i = 0; i < 3; i++) await f.step()
  expect(f.rows).toHaveLength(0)
  f.wait(300001); await f.step()
  expect(JSON.parse(f.rows[0]!).reason).toBe('main: 3 misses, read 5000 of 46500')
  expect(f.debug).toHaveLength(1)
  await f.step()
  expect(f.rows).toHaveLength(1)
})

test('alarm: the main loop on a 5 min lifetime reads a step after 5 minutes as lapsed', async () => {
  const f = fixture(false, '5m')
  for (let i = 0; i < 3; i++) await f.step()
  f.wait(300001); await f.step()
  expect(f.rows).toHaveLength(0)
  await f.step(); expect(f.rows).toHaveLength(1)
})

test('alarm: a reset clears two counted misses', async () => {
  const f = fixture()
  for (let i = 0; i < 3; i++) await f.step()
  f.reset()
  await f.step()
  expect(f.toasts).toHaveLength(0)
  expect(f.rows).toHaveLength(0)
})

test('alarm: a landed swap clears the counted misses, a skipped load keeps them', async () => {
  let load!: HookFor<'session.load'>
  const swap = (result: object) => load(fake().$ as never, { messages: [] } as never, (async () => result) as never)
  const alarmsAfter = async (result: object) => {
    const f = fixture()
    registerFlow(((event: string, ...rest: unknown[]) => { if (event === 'session.load') load = rest.at(-1) as never }) as On)
    for (let i = 0; i < 3; i++) await f.step()
    await swap(result)
    await f.step()
    return f.toasts.length + f.rows.length
  }
  expect(await alarmsAfter({ skip: 'veto' }) > 0).toBe(true)
  expect(await alarmsAfter({ id: 'ca-2' })).toBe(0)
})
