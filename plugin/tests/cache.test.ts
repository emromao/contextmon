import { expect, test } from 'claude-code/testing'
import type { EngineInterface, HookFor, On } from 'claude-code'

import { bodyOf, eventOf, ORIGIN, u } from './fetchhelp'
import { handleFetch, resetFetch } from '../hooks/fetchflow'
import { registerEntry } from '../hooks/entry'
import { COMPACT_CACHED, COMPACT_RESTART, COMPACT_SUMMARY, PRICE, priceOf } from '../hooks/saved'
import { fake, settle } from './fake'
import { dropJump, enterMainStep, lastRequestMs, mainStep, noteSent, noteJump, noteSubJump, ratio, resetCache, registerCache, sessionTtl, streamPrice, ttlOf, usageCost } from '../hooks/cache'

const row = (h: number, m: number) => `"cache_creation":{"ephemeral_1h_input_tokens":${h},"ephemeral_5m_input_tokens":${m}}`
test('ttlOf: the last row with a cache write decides; a 5 min write wins', () => {
  expect(ttlOf([])).toBe('5m')
  expect(ttlOf([row(900, 0), row(0, 0)])).toBe('1h')
  expect(ttlOf([row(900, 0), row(0, 300)])).toBe('5m')
  expect(ttlOf([row(0, 300), row(900, 0)])).toBe('1h')
  expect(ttlOf([row(900, 40)])).toBe('5m')
  expect(ttlOf(['garbage', '"cache_creation":{}'])).toBe('5m')
})

function transcriptEngine(stdout?: string, exitCode = 0, model = 'claude-opus') {
  const runs: { argv: readonly string[]; timeoutMs?: number }[] = []
  const $ = {
    session: { model: async () => model },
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

test('sessionTtl: GPT uses 30m without a transcript read; Claude follows its writes', async () => {
  for (const model of ['gw/gpt-6.3-astra@chatgpt1', 'gpt-6.3-astra']) {
    const { $, runs } = transcriptEngine(row(0, 0), 0, model)
    expect(await sessionTtl($, 'abc-1')).toBe('30m')
    expect(runs).toHaveLength(0)
  }
  expect(await sessionTtl(transcriptEngine(row(0, 300)).$, 'abc-1')).toBe('5m')
})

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
  expect(leave()).toMatchObject({ jumped: false }); leave()
  expect(mainStep().inFlight).toBe(0)
})

test('dropJump clears the newest step’s refused jump', () => {
  const leave = enterMainStep(1)
  noteJump(20)
  dropJump()
  const step = leave()
  expect(step.jumped).toBe(false)
  expect(step.grown).toBeUndefined()
})

test('a failed subagent step leaves no notes for its next request', async () => {
  const f = fake(), agentId = 'worker-failed'
  let hook!: HookFor<'turn.step'>
  registerCache(((_event: string, fn: never) => { hook = fn }) as On)
  const step = { turnId: 't', index: 0, model: 'm', messageCount: 1, agentId }
  await expect(hook(f.$, step, (async function* () {
    noteSubJump(agentId)
    noteSent(agentId, { left: 100, removed: 50, over: 0, ceiling: 0, readback: false })
    throw Error('failed step')
  }) as never).next()).rejects.toThrow('failed step')
  await hook(f.$, step, (async function* () { return { usage: { cache_creation_input_tokens: 100 } } }) as never).next()
  await settle()
  expect(JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-ca-1.json')!).sub).toMatchObject({ steps: 1, gain: 0, rewrite: 0 })
})

test('registerCache: a main step sets lastRequestMs, a subagent step does not, a swap clears it', async ($, on) => {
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
  // A resumed session must read its own transcript time, not the old session's request.
  resetCache()
  expect(lastRequestMs()).toBeUndefined()
})

test('registerCache: the step of a jump logs what its request read from the cache and wrote', async ($, on) => {
  const lines: string[] = []
  const usage = { input_tokens: 8, output_tokens: 67, cache_read_input_tokens: 21000, cache_creation_input_tokens: 41000, model: 'm' }
  let jumps = true
  registerCache(((event: 'turn.step', hook: HookFor<'turn.step'>) => on(event, async function* ($, step, next) {
    const result = { turnId: step.turnId, index: step.index, answer: '', toolUses: [], stopReason: null, usage }
    const stream = Object.assign((async function* () { return result })(), { result: Promise.resolve(result) })
    const engine = {
      ...$,
      clock: { ...$.clock, now: async () => 1000 },
      env: { get: async (name: string) => (name === 'HOME' ? '/h' : undefined) },
      session: { ...$.session, id: async () => 's1', usage: async () => ({ promptCache: { isWarm: true, ttl: '1h', lastMissCauses: ['messages_rewritten', 'unknown'] } }) },
      process: { run: async (argv: readonly string[]) => (lines.push(argv.at(-1)!), { stdout: '', exitCode: 0, stderr: '' }) },
    } as unknown as EngineInterface
    return yield* hook(engine, step, Object.assign(() => {
      if (jumps) noteJump()
      return stream
    }, next))
  })) as On)
  const step = { turnId: 't1', index: 0, model: 'm', messageCount: 1 }
  for await (const _ of $.turn.step(step)) {}
  for (let i = 0; i < 500 && !lines.length; i++) await Promise.resolve()
  expect(lines.map(line => JSON.parse(line))).toEqual([{ ts: '1970-01-01T00:00:01.000Z', session: 's1', event: 'prune-cache', tokens: 21000, reason: 'write 41000, extra 41000' }])
  jumps = false
  for await (const _ of $.turn.step({ ...step, index: 1 })) {}
  for (let i = 0; i < 500; i++) await Promise.resolve()
  expect(lines).toHaveLength(1)
})

test('a resumed session prices its first jump by its idle time', async () => {
  let start!: HookFor<'classic.SessionStart'>, step!: HookFor<'turn.step'>
  registerEntry(((event: string, fn: never) => { if (event === 'classic.SessionStart') start = fn }) as On)
  registerCache(((_event: string, fn: never) => { step = fn }) as On)
  for (const [seconds, extra] of [[60, 100], [undefined, 100], [4000, 0]] as const) {
    resetCache()
    const f = fake()
    Object.assign(f.$.session, { usage: async () => ({}) })
    await start(f.$, { source: 'resume', session_id: 'ca-1', ...(seconds === undefined ? {} : { seconds_since_last_response: seconds }) } as never, (async () => ({})) as never)
    await step(f.$, { turnId: 't', index: 0, model: 'm', messageCount: 1 }, (async function* () {
      noteJump()
      return { usage: { cache_creation_input_tokens: 100 } }
    }) as never).next()
    await settle()
    expect(f.rows.at(-1)?.reason).toBe('write 100, extra ' + extra)
  }
})

for (const agent of [undefined, 'worker']) {
  test('a jump pays only its live extra write: ' + (agent ?? 'main'), async () => {
    resetCache()
    const f = fake({ id: agent ?? 'main', answer: argv => argv.at(-1) === (agent ?? 'main') ? { stdout: row(100, 0) } : undefined })
    Object.assign(f.$.session, { usage: async () => ({}) })
    let hook!: HookFor<'turn.step'>
    registerCache(((_event: string, fn: never) => { hook = fn }) as On)
    let sum = 0
    for (const [delay, grown, extra] of [[0, undefined, 100], [1, 20, 80], [0, 101, 0], [300001, 25, agent ? 0 : 75], [3600001, 0, 0]] as const) {
      f.clock.ms += delay
      const step = { turnId: 't', index: 0, model: 'm', messageCount: 1, agentId: agent }
      const result = { turnId: 't', index: 0, answer: '', toolUses: [], stopReason: null, usage: { model: 'm', input_tokens: 0, output_tokens: 1, cache_creation_input_tokens: 100 } }
      await hook(f.$, step, (() => {
        if (agent) noteSubJump(agent, grown)
        else noteJump(grown)
        return (async function* () { return result })()
      }) as never).next()
      await settle()
      sum += extra * (PRICE.write5m - PRICE.read)
      const totals = JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-' + (agent ?? 'main') + '.json')!)
      expect((agent ? totals.sub : totals).rewrite).toBe(sum)
      expect(f.rows.at(-1)?.reason).toBe('write 100, extra ' + extra)
    }
  })
}

for (const agent of [undefined, 'kept-sub']) {
  test('the first jump of an unknown stream books at most its kept tail, a known stream all its extra write: ' + (agent ?? 'main'), async () => {
    resetCache()
    const id = agent ?? 'kept-main', f = fake({ id })
    Object.assign(f.$.session, { usage: async () => ({}) })
    let hook!: HookFor<'turn.step'>
    registerCache(((_event: string, fn: never) => { hook = fn }) as On)
    // k = 200 / 100 = 2: the kept tail of 30 estimated tokens is 60 real ones.
    for (const [i, kept, extra] of [[0, 30, 60], [1, 30, 200], [2, undefined, 200]] as const) {
      await hook(f.$, { turnId: 't', index: i, model: 'm', messageCount: 1, agentId: agent }, (() => {
        if (agent) noteSubJump(agent, 0, kept)
        else noteJump(0, kept)
        noteSent(agent, { left: 100, removed: 0, over: 0, ceiling: 0, readback: false })
        return (async function* () { return { usage: { cache_creation_input_tokens: 200 } } })()
      }) as never).next()
      await settle()
      expect(f.rows.at(-1)?.reason).toBe('write 200, extra ' + extra)
    }
  })
}

test('ratio is the real over estimated tokens of the stream\'s last measured request, 1 when none', async () => {
  resetCache()
  const f = fake({ id: 'ratio' })
  let hook!: HookFor<'turn.step'>
  registerCache(((_event: string, fn: never) => { hook = fn }) as On)
  expect(ratio()).toBe(1)
  for (const agent of [undefined, 'ratio-sub']) {
    await hook(f.$, { turnId: 't', index: 0, model: 'm', messageCount: 1, agentId: agent }, (() => {
      noteSent(agent, { left: 100, removed: 0, over: 0, ceiling: 0, readback: false })
      return (async function* () { return { usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 40 } } })()
    }) as never).next()
    await settle()
  }
  expect([ratio(), ratio('ratio-sub'), ratio('other')]).toEqual([1.5, 1.5, 1])
  resetCache()
  expect([ratio(), ratio('ratio-sub')]).toEqual([1, 1])
})

for (const agent of [undefined, 'priced-sub']) {
  test('every request prices usage and calibrates its note: ' + (agent ?? 'main'), async () => {
    resetCache()
    const id = agent ?? 'priced-main', f = fake({ id })
    let hook!: HookFor<'turn.step'>
    registerCache(((_event: string, fn: never) => { hook = fn }) as On)
    for (const [i, left] of [0, 100, 20, 1000, 0].entries()) {
      if (i === 3) f.clock.ms += 3600001
      let nestedRead = false
      const usage = i === 4 ? { output_tokens: 'bad' } : { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 20, cache_creation_input_tokens: 50, ephemeral_1h_input_tokens: i === 2 ? 0 : 30, cache_creation: { get ephemeral_1h_input_tokens() { nestedRead = true; return 30 } } }
      await hook(f.$, { turnId: 't', index: i, model: 'm', messageCount: 1, agentId: agent }, (() => {
        if (left) noteSent(agent, { left, removed: 100, over: 50, ceiling: 100, readback: false })
        return (async function* () { return { usage } })()
      }) as never).next()
      await settle()
      expect(nestedRead).toBe(i === 2)
      expect(f.events.filter(e => e === 'compact-avoided')).toHaveLength(Math.min(i, 3))
      const total = JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-' + id + '.json')!)
      const cost = 10 * PRICE.in + 20 * PRICE.read + 30 * PRICE.write1h + 20 * PRICE.write5m + 2 * PRICE.out
      const gain = (i >= 1 ? 80 * PRICE.read : 0) + (i >= 2 ? 200 * PRICE.read : 0) + (i >= 3 ? 50 * PRICE.write1h : 0)
      const avoided = 100 * PRICE.read + COMPACT_SUMMARY * PRICE.out + (COMPACT_RESTART - COMPACT_CACHED) * (PRICE.write1h - PRICE.read)
      expect(agent ? total.sub : total).toMatchObject({ steps: i + 1, cost: Math.min(i + 1, 4) * cost, gain, loss: gain / 2, rewrite: 0, avoided: Math.min(i, 2) * avoided + (i >= 3 ? 100 * PRICE.read + COMPACT_SUMMARY * PRICE.out : 0) })
    }
  })
}

test('only the first live request credits shared start reads, split by section size', async () => {
  resetCache()
  const f = fake({ id: 'shared' })
  let hook!: HookFor<'turn.step'>
  registerCache(((_event: string, fn: never) => { hook = fn }) as On)
  for (const index of [0, 1]) {
    await hook(f.$, { turnId: 't', index, model: 'm', messageCount: 1 }, (() => {
      noteSent(undefined, { left: 50, removed: 0, over: 0, ceiling: 0, readback: false, start: { base: 30, block: 25, sections: 5, fresh: true } })
      return (async function* () { return { usage: { cache_read_input_tokens: 50 } } })()
    }) as never).next()
    await settle()
  }
  expect(JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-shared.json')!)).toMatchObject({ shared: 20 * (PRICE.write1h - PRICE.read), by: { shareStartParts: 5, shareStartCache: 15 } })
})

test('a subagent start credits its read under shareSubStart, at the 5-minute write price', async () => {
  resetCache()
  const f = fake({ id: 'substart' })
  let hook!: HookFor<'turn.step'>
  registerCache(((_event: string, fn: never) => { hook = fn }) as On)
  for (const index of [0, 1]) {
    await hook(f.$, { turnId: 't', index, model: 'm', messageCount: 1, agentId: 'ag1' }, (() => {
      noteSent('ag1', { left: 50, removed: 0, over: 0, ceiling: 0, readback: false, start: { base: 30, block: 25, sections: 0, fresh: true } })
      return (async function* () { return { usage: { cache_read_input_tokens: 50 } } })()
    }) as never).next()
    await settle()
  }
  const shared = 20 * (PRICE.write5m - PRICE.read)
  expect(JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-substart.json')!)).toMatchObject({ shared, by: { shareSubStart: 20 }, sub: { shared } })
})

test('a request after a plugin reload credits no shared start: its body already holds an answer', async () => {
  resetCache()
  const f = fake({ id: 'reload' })
  let hook!: HookFor<'turn.step'>
  registerCache(((_event: string, fn: never) => { hook = fn }) as On)
  await hook(f.$, { turnId: 't', index: 0, model: 'm', messageCount: 9 }, (() => {
    noteSent(undefined, { left: 50, removed: 0, over: 0, ceiling: 0, readback: false, start: { base: 30, block: 25, sections: 5, fresh: false } })
    return (async function* () { return { usage: { cache_read_input_tokens: 50 } } })()
  }) as never).next()
  await settle()
  expect(JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-reload.json')!)).toMatchObject({ shared: 0, steps: 1 })
})

async function gptRequest(f: ReturnType<typeof fake>) {
  resetFetch()
  const body = { ...JSON.parse(bodyOf([u('go')])), model: 'gw/gpt-6.2-astra@account' }
  await handleFetch(f.$, eventOf(JSON.stringify(body)), ORIGIN, async () => ({ value: { status: 200 } }))
}

test('GPT cache reads earn no shared start credit', async () => {
  resetCache()
  const f = fake({ id: 'gpt' })
  await gptRequest(f)
  let hook!: HookFor<'turn.step'>
  registerCache(((_event: string, fn: never) => { hook = fn }) as On)
  await hook(f.$, { turnId: 't', index: 0, model: 'm', messageCount: 1 }, (() => {
    noteSent(undefined, { left: 50, removed: 0, over: 0, ceiling: 0, readback: false, start: { base: 30, block: 25, sections: 5, fresh: true } })
    return (async function* () { return { usage: { cache_read_input_tokens: 50 } } })()
  }) as never).next()
  await settle()
  expect(JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-gpt.json')!)).toMatchObject({ shared: 0, steps: 1 })
})

test('a request prices at its stream request model and counts its plain tokens', async () => {
  resetCache()
  const f = fake({ id: 'model' })
  let hook!: HookFor<'turn.step'>
  registerCache(((_event: string, fn: never) => { hook = fn }) as On)
  await gptRequest(f)
  const usage = { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 }
  await hook(f.$, { turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 1 }, (() => (async function* () { return { usage } })()) as never).next()
  await settle()
  const p = priceOf('gpt-6.2-astra')
  expect(JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-model.json')!)).toMatchObject({ cost: 10 * p.in + 20 * p.read + 5 * p.write5m + 2 * p.out, plain: 37 })
  expect([streamPrice(), streamPrice('other')]).toEqual([p, PRICE])
})

test('a request prices its 1 hour and its 5 minute writes apart', () => {
  const price = { in: 1, read: 0.25, write5m: 1.25, write1h: 2, out: 5 }
  // 10 in, 20 read, 30 written for 1 hour, 20 for 5 minutes, 2 out
  expect(usageCost({ input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 20, cache_creation_input_tokens: 50, ephemeral_1h_input_tokens: 30 }, price).cost).toBe(110)
  expect(usageCost({ cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 50 } }, price).cost).toBe(100)
  expect(usageCost({ cache_creation_input_tokens: 40 }, price)).toMatchObject({ cost: 50, hour: 0, five: 40 })
  expect(usageCost({ cache_creation_input_tokens: 40, ephemeral_1h_input_tokens: 90 }, price)).toMatchObject({ cost: 80, hour: 40, five: 0 })
  expect(usageCost(null, price).cost).toBe(0)
})

for (const agent of [undefined, 'readback-sub']) {
  test('a read-back step books its whole cost as fetched again: ' + (agent ?? 'main'), async () => {
    resetCache()
    const id = agent ?? 'readback-main', f = fake({ id })
    let hook!: HookFor<'turn.step'>
    registerCache(((_event: string, fn: never) => { hook = fn }) as On)
    const usage = { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 20, cache_creation_input_tokens: 50, ephemeral_1h_input_tokens: 30 }
    const cost = usageCost(usage).cost
    const totals = () => { const t = JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-' + id + '.json')!); return agent ? t.sub : t }
    for (const [i, readback] of [true, false].entries()) {
      await hook(f.$, { turnId: 't', index: i, model: 'm', messageCount: 1, agentId: agent }, (() => {
        if (agent) noteSubJump(agent, 0)
        else noteJump(0)
        noteSent(agent, { left: 100, removed: 100, over: 50, ceiling: 0, readback })
        return (async function* () { return { usage } })()
      }) as never).next()
      await settle()
      if (readback) expect(totals()).toMatchObject({ steps: 1, cost, rerun: cost, gain: 0, loss: 0, rewrite: 0 })
      else expect(totals()).toMatchObject({ steps: 2, cost: 2 * cost, rerun: cost, gain: 80 * PRICE.read, loss: 40 * PRICE.read, rewrite: 50 * (PRICE.write1h - PRICE.read) })
    }
  })
}
