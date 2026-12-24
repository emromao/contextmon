// The loop handoff guard of the main session: reads after N requests with reads are refused with the
// brief template; writes, subagents' calls and other Agent types pass; a contextmon:scout brief needs its 5
// fields; a new prompt or a scout's report resets the count. N = 2 in every test.
import { expect, test } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'

import { dropConfig } from '../hooks/config'
import { fake, settle } from './fake'
import { handoffText, nudgeText, repeatHandoffText } from '../hooks/handoff/count'
import { handoffCredit, terseOutput, noteMainStep, registerLoopHandoff } from '../hooks/handoff/hook'
import { priceOf } from '../hooks/saved'
import { registerCache } from '../hooks/cache'

const OPUS = 'claude-opus-5-5'
const HAIKU = 'claude-haiku-5-5'
/** The scout's own weighted cost of 1 request of `step`, at its model. */
const stepCost = (model: string) => { const p = priceOf(model); return 100 * p.in + 2000 * p.read + 300 * p.write5m + 40 * p.out }
const RAN = { result: 'ran' }
const DENY = { deny: handoffText(2) }
const REPEAT = { deny: repeatHandoffText }
const BRIEF = 'Goal: why the pod restarts\nHypothesis: none\nKnown: it restarts\nChecks: the logs\nStop: the cause found'

type Hook = ($: EngineInterface, e: unknown, next: unknown) => unknown

/** A matcher as the engine reads it: an array any of its values, a RegExp a present value as a string, else each key equal. */
function matches(matcher: unknown, value: unknown): boolean {
  if (Array.isArray(matcher)) return matcher.some(one => matches(one, value))
  if (matcher instanceof RegExp) return value !== undefined && matcher.test(String(value))
  if (typeof matcher !== 'object' || matcher === null) return matcher === value
  return Object.entries(matcher).every(([key, want]) => matches(want, (value as Record<string, unknown> | undefined)?.[key]))
}

/** The guard and the step usage under the config `values` (the switch On, N = 2 unless set); `logs` holds the event lines. */
function guardEngine(values: Record<string, unknown> = {}) {
  const { $: base, rows: logs, logs: uiLogs, files } = fake()
  const agents: { id: string; type: string; description: string; status: string; parentId?: string }[] = []
  const box = { values: { loopHandoff: true, loopHandoffCalls: 2, loopHandoffStop: 2, ...values } as Record<string, unknown>, main: OPUS, fail: false }
  const $ = {
    ...base,
    session: {
      ...base.session,
      model: async () => {
        if (box.fail) throw new Error('model boom')
        return box.main
      },
      usage: async () => ({ context: { tokens: 50_000, window: 200_000 } }),
    },
    agent: { list: async () => agents },
    fs: { ...base.fs, read: async (path: string) => path.endsWith('/contextmon/config.json') ? JSON.stringify(box.values) : base.fs.read(path) },
  } as unknown as EngineInterface
  const hooks: { event: string; matcher: unknown; hook: Hook }[] = []
  const on = ((event: string, matcher: unknown, hook?: Hook) => {
    hooks.push(hook === undefined ? { event, matcher: {}, hook: matcher as Hook } : { event, matcher, hook })
    return { catch: () => undefined }
  }) as unknown as On
  registerCache(on)
  registerLoopHandoff(on)
  const first = (event: string, e: unknown) => hooks.find(h => h.event === event && matches(h.matcher, e))
  /** One tool call; the tool beneath answers `result`. */
  const call = async (e: Record<string, unknown>, result: unknown = RAN) => {
    const hook = first('tool.call', e)
    return hook === undefined ? result : hook.hook($, e, async () => result)
  }
  const read = (agentId?: string) => call({ tool: 'Read', file_path: '/var/log/app.log', ...(agentId === undefined ? {} : { agentId }) })
  const bash = (command: string) => call({ tool: 'Bash', command })
  const agent = (type: string, prompt: string, result: unknown = RAN) => call({ tool: 'Agent', description: 'check the logs', prompt, subagent_type: type }, result)
  const submit = async () => {
    const e = { text: 'go', origin: { kind: 'composer' } }
    const hook = first('prompt.submit', e)
    return hook === undefined ? e : hook.hook($, e, async (x: typeof e) => x)
  }
  const complete = async (agentId: string) => {
    const e = { agentId, turnId: 't1', answer: 'found it', durationMs: 1, isAborted: false, reason: 'answer' }
    const hook = first('turn.complete', e)
    return hook === undefined ? { text: e.answer } : hook.hook($, e, async () => ({ text: e.answer }))
  }
  /** One model request of subagent `agentId`, for its step totals. */
  const step = async (agentId: string, model: string) => {
    const e = { turnId: 't1', index: 0, model, messageCount: 1, agentId }
    const usage = { input_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300, output_tokens: 40, model }
    const bottom = async function* () {
      return { turnId: 't1', index: 0, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage }
    }
    const gen = first('turn.step', e)!.hook($, e, bottom) as AsyncGenerator<unknown, unknown>
    let r = await gen.next()
    while (r.done !== true) r = await gen.next()
  }
  return { call, box, agents, logs, uiLogs, files, read, bash, agent, submit, complete, step }
}

const done = (agentId: string) => ({ result: { status: 'completed', agentId, content: [{ type: 'text', text: 'found it' }] } })
const launched = (agentId: string) => ({ result: { status: 'async_launched', agentId } })

test('loop_handoff_refuses: 2 requests pass, the next gives one brief and log with main\'s context', async () => {
  const k = guardEngine({ loopHandoffStop: 1 })
  await k.submit()
  expect(await k.read()).toEqual(RAN)
  noteMainStep()
  expect(await k.bash('kubectl logs pod-1 --tail 50')).toEqual(RAN)
  noteMainStep()
  expect(await Promise.all([k.read(), k.read()])).toEqual([DENY, REPEAT])
  await settle()
  expect(k.logs.map(l => [l.event, l.reason, l.tool, l.agent, l.calls, l.tokens])).toEqual([['handoff-stop', 'Read', 'Read', undefined, '3', 50_000]])
  noteMainStep()
  expect(await k.bash('kubectl -n prod logs pod-1 | tail')).toEqual(DENY)
  await settle()
  expect(k.logs.at(-1)).toMatchObject({ event: 'handoff-stop', reason: 'kubectl logs', tool: 'Bash' })
})

test('loop_handoff_nudge: after the target the first read carries 1 note, once per count; a new prompt gives it again', async () => {
  const k = guardEngine({ loopHandoffStop: 4 })
  const NOTE = { ...RAN, context: [nudgeText(2, 2)] }
  await k.submit()
  expect(await k.read()).toEqual(RAN)
  noteMainStep()
  expect(await k.read()).toEqual(RAN)
  noteMainStep()
  expect(await Promise.all([k.read(), k.read()])).toEqual([NOTE, RAN])
  noteMainStep()
  expect(await k.read()).toEqual(RAN)
  noteMainStep()
  expect(await k.read()).toEqual({ deny: handoffText(4) })
  await k.submit()
  await k.read()
  noteMainStep()
  await k.read()
  noteMainStep()
  expect(await k.read()).toEqual(NOTE)
})

test('loop_handoff_stop: a non-number stop falls back to 20', async () => {
  const k = guardEngine({ loopHandoffStop: 'invalid' })
  await k.submit()
  for (let i = 0; i < 20; i++) {
    expect(await k.read()).toEqual(i === 2 ? { ...RAN, context: [nudgeText(2, 2)] } : RAN)
    noteMainStep()
  }
  expect(await k.read()).toEqual({ deny: handoffText(20) })
})

test('loop_handoff_write: a write after the refusal runs', async () => {
  const k = guardEngine()
  await k.submit()
  await k.read()
  noteMainStep()
  await k.read()
  noteMainStep()
  expect(await k.read()).toEqual(DENY)
  expect(await k.bash('echo hi > out.txt')).toEqual(RAN)
  expect(await k.bash('kubectl apply -f x.yaml')).toEqual(RAN)
})

test('loop_handoff_writes: a name in Always a write never counts and is never refused; a non-string is empty', async () => {
  const k = guardEngine({ loopHandoffWrites: 'deploy-wrap other' })
  await k.submit()
  for (let i = 0; i < 4; i++) expect(await k.bash("deploy-wrap web1 'cat /etc/x'")).toEqual(RAN)
  noteMainStep()
  expect(await k.read()).toEqual(RAN)
  noteMainStep()
  expect(await k.read()).toEqual(RAN)
  noteMainStep()
  expect(await k.bash("deploy-wrap web1 'cat /etc/x'")).toEqual(RAN)
  expect(await k.read()).toEqual(RAN)
  const bad = guardEngine({ loopHandoffWrites: ['deploy-wrap'] })
  await bad.submit()
  await bad.bash("deploy-wrap web1 'cat /etc/x'")
  noteMainStep()
  await bad.read()
  noteMainStep()
  expect(await bad.read()).toEqual(DENY)
})

test('loop_handoff_parallel: reads in one request all run, including more than N', async () => {
  const k = guardEngine()
  await k.submit()
  expect(await k.read()).toEqual(RAN)
  expect(await k.read()).toEqual(RAN)
  expect(await Promise.all([k.read(), k.read(), k.read(), k.read()])).toEqual([RAN, RAN, RAN, RAN])
})

test('loop_handoff_prompt: a new prompt resets the count', async () => {
  const k = guardEngine()
  await k.submit()
  await k.read()
  noteMainStep()
  await k.read()
  noteMainStep()
  expect(await k.read()).toEqual(DENY)
  await k.submit()
  expect(await k.read()).toEqual(RAN)
  expect(await k.read()).toEqual(RAN)
})

test('loop_handoff_scout_return: a foreground scout\'s return resets, logged once with its requests', async () => {
  const k = guardEngine()
  await k.submit()
  await k.read()
  noteMainStep()
  await k.read()
  noteMainStep()
  expect(await k.read()).toEqual(DENY)
  await k.step('sc-f', HAIKU)
  await k.step('sc-f', HAIKU)
  k.agents.push({ id: 'sc-f', type: 'contextmon:scout', description: 'check the logs', status: 'completed' })
  // A foreground scout's run ends (turn.complete), then its Agent call resolves: one return line.
  await k.complete('sc-f')
  expect(await k.agent('contextmon:scout', BRIEF, done('sc-f'))).toEqual(done('sc-f'))
  expect(await k.read()).toEqual(RAN)
  noteMainStep()
  expect(await k.read()).toEqual(RAN)
  noteMainStep()
  expect(await k.read()).toEqual(DENY)
  await settle()
  const returns = k.logs.filter(l => l.event === 'scout-return')
  expect(returns.map(l => [l.agent, l.model, l.calls, l.read, l.write, l.in, l.out])).toEqual([['sc-f', HAIKU, '2', '4000', '600', '200', '80']])
})

test('loop_handoff_background: a background scout\'s launch does not reset, its completion does', async () => {
  const k = guardEngine()
  await k.submit()
  await k.read()
  noteMainStep()
  await k.read()
  noteMainStep()
  expect(await k.agent('contextmon:scout', BRIEF, launched('sc-b'))).toEqual(launched('sc-b'))
  expect(await k.read()).toEqual(DENY)
  k.agents.push({ id: 'sc-b', type: 'contextmon:scout', description: 'check the logs', status: 'completed' })
  k.agents.push({ id: 'ex-1', type: 'Explore', description: 'find the files', status: 'completed' })
  await k.complete('ex-1')
  expect(await k.read()).toEqual(REPEAT)
  await k.complete('sc-b')
  expect(await k.read()).toEqual(RAN)
  expect(await k.read()).toEqual(RAN)
})

test('loop_handoff_brief: a scout brief without Stop: is refused naming Stop, a full one runs, an Explore brief runs', async () => {
  const k = guardEngine()
  await k.submit()
  const refused = (await k.agent('contextmon:scout', 'Goal: x\nHypothesis: none\nKnown: y\nChecks: z')) as { deny: string }
  expect(refused.deny).toContain('Stop:')
  expect(refused.deny).not.toContain('lacks a filled Goal:')
  expect(await k.agent('contextmon:scout', BRIEF)).toEqual(RAN)
  expect(await k.agent('Explore', 'find the files')).toEqual(RAN)
  await settle()
  expect(k.logs.map(l => [l.event, l.tool])).toEqual([['handoff-brief', 'Agent']])
})

test('loop_handoff_brief: 1 refusal at most per prompt, also after an edit; a new prompt checks again', async () => {
  const k = guardEngine()
  await k.submit()
  expect(await k.agent('contextmon:scout', 'Goal: x')).toHaveProperty('deny')
  await k.call({ tool: 'Edit' })
  expect(await k.agent('contextmon:scout', 'Goal: x')).toEqual(RAN)
  await k.submit()
  expect(await k.agent('contextmon:scout', 'Goal: x')).toHaveProperty('deny')
})

test('loop_handoff_subagent: a subagent\'s reads never count', async () => {
  const k = guardEngine()
  await k.submit()
  for (let i = 0; i < 5; i++) {
    expect(await k.read('sub-1')).toEqual(RAN)
    noteMainStep()
  }
  expect(await k.read()).toEqual(RAN)
  noteMainStep()
  expect(await k.read()).toEqual(RAN)
})

test('loop_handoff_off: the switch turned Off between 2 calls: no refusal', async () => {
  const k = guardEngine()
  await k.submit()
  await k.read()
  noteMainStep()
  await k.read()
  noteMainStep()
  k.box.values = { ...k.box.values, loopHandoff: false }
  // Stands for the 1 s after which a change from outside this process reads.
  dropConfig()
  expect(await k.read()).toEqual(RAN)
  expect(await k.read()).toEqual(RAN)
  expect(await k.agent('contextmon:scout', 'Goal: x')).toEqual(RAN)
})

test('loop_handoff_haiku: a Haiku main model is idle and a non-Haiku model guards', async () => {
  const k = guardEngine()
  await k.submit()
  k.box.main = 'Custom-HAIKU-model'
  expect(await k.agent('contextmon:scout', 'Goal: x')).toEqual(RAN)
  // A scout run by hand on a Haiku main books no handoff.
  await k.step('sc-h', HAIKU)
  k.agents.push({ id: 'sc-h', type: 'contextmon:scout', description: 'check the logs', status: 'completed' })
  await k.complete('sc-h')
  await settle()
  expect(k.logs.filter(l => l.event === 'scout-return')).toEqual([])
  k.box.main = OPUS
  expect((await k.agent('contextmon:scout', 'Goal: x') as { deny: string }).deny).toContain('Stop:')
})

test('loop_handoff_throw: a throw inside the check lets the call run, and logs the error', async () => {
  const k = guardEngine()
  k.box.fail = true
  await k.submit()
  for (let i = 0; i < 4; i++) expect(await k.read()).toEqual(RAN)
  expect(await k.agent('contextmon:scout', 'Goal: x')).toEqual(RAN)
  expect(k.uiLogs.some(line => line.includes('loop handoff') && line.includes('model boom'))).toBe(true)
})

test('terseOutput: a measured model family counts its output cut, any other model counts 1', () => {
  expect(terseOutput('claude-haiku-5-5')).toBe(12_980 / 11_230)
  expect(terseOutput('gw/claude-fable-5-2@x')).toBe(8_822 / 7_207)
  expect(terseOutput(OPUS)).toBe(7_178 / 6_077)
  expect(terseOutput('gpt-6.1-terra')).toBe(1)
  expect(terseOutput('claude-sonnet-5-5')).toBe(1)
  expect(terseOutput(undefined)).toBe(1)
})

test('handoffCredit: main would carry its context on each request and write the run once, at its own model', () => {
  const pm = priceOf(OPUS), ps = priceOf('gpt-6.1-terra')
  const own = 6_000 * ps.in + 30_000 * ps.read + 900 * ps.out
  const run = { calls: 3, read: 30_000, write: 0, input: 6_000, last: 14_000, own, terse: 900 }
  // Sizes 36,000 over 3 requests from 10,000: 4,000 added once, 2,000 carried.
  const inMain = 3 * 100_000 * pm.read + 2_000 * pm.read + 4_000 * pm.write1h + 900 * pm.out
  expect(handoffCredit(run, 10_000, 100_000, OPUS)).toBe(inMain - own)
  // A scout on main's model with a context larger than main's own costs more than main would: a loss.
  expect(handoffCredit({ ...run, read: 300_000, input: 0, last: 104_000, own: 300_000 * pm.read + 900 * pm.out }, 100_000, 1_000, OPUS)).toBeLessThan(0)
})

test('loop_handoff_credit: a scout report books its credit against main\'s last request', async () => {
  const k = guardEngine()
  await k.submit()
  await k.step('sc-c', HAIKU)
  await k.step('sc-c', HAIKU)
  noteMainStep({ input_tokens: 0, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 10_000, output_tokens: 10, model: OPUS } as never)
  k.agents.push({ id: 'sc-c', type: 'contextmon:scout', description: 'check the logs', status: 'completed' })
  await k.complete('sc-c')
  await settle()
  const credit = handoffCredit({ calls: 2, read: 4000, write: 600, input: 200, last: 2400, own: 2 * stepCost(HAIKU), terse: 80 * terseOutput(HAIKU) }, 2400, 100_000, OPUS)
  const saved = [...k.files].find(([path]) => path.includes('/contextmon/saved-'))
  expect(JSON.parse(saved![1])).toMatchObject({ handoff: credit, handoffBack: 0 })
  expect(k.logs.find(l => l.event === 'scout-return')?.tokens).toBe(Math.round(credit))
})

test('a scout run on 2 models prices each request at its own model', async () => {
  const k = guardEngine()
  await k.submit()
  await k.step('sc-m', HAIKU)
  await k.step('sc-m', OPUS)
  noteMainStep({ input_tokens: 0, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 10_000, output_tokens: 10, model: OPUS } as never)
  k.agents.push({ id: 'sc-m', type: 'contextmon:scout', description: 'check the logs', status: 'completed' })
  await k.complete('sc-m')
  await settle()
  const credit = handoffCredit({ calls: 2, read: 4000, write: 600, input: 200, last: 2400, own: stepCost(HAIKU) + stepCost(OPUS), terse: 40 * terseOutput(HAIKU) + 40 * terseOutput(OPUS) }, 2400, 100_000, OPUS)
  // The saved file holds the sum of this file's tests: the event carries this run's own credit.
  expect(k.logs.find(l => l.event === 'scout-return')?.tokens).toBe(Math.round(credit))
})

test('loop_handoff_stop: unknown Bash runs and Edit resets', async () => {
  const k = guardEngine()
  await k.submit()
  await k.read(); noteMainStep()
  await k.read(); noteMainStep()
  expect(await k.bash('make')).toEqual(RAN)
  expect(await k.bash('cat f')).toEqual(DENY)
  expect(await k.call({ tool: 'Edit' })).toEqual(RAN)
  expect(await k.read()).toEqual(RAN)
})

test('loop_handoff_yield: request four runs; a new prompt rearms', async () => {
  const k = guardEngine()
  await k.submit()
  await k.read(); noteMainStep()
  await k.read(); noteMainStep()
  for (let i = 0; i < 3; i++) {
    expect(await Promise.all([k.read(), k.read()])).toEqual([DENY, REPEAT])
    noteMainStep()
  }
  expect(await Promise.all([k.read(), k.read()])).toEqual([{ ...RAN, context: ['contextmon: loop handoff, no scout report came after 3 refused requests, so reads run here again for the rest of this prompt.'] }, RAN])
  await settle()
  expect(k.logs.map(l => l.event)).toEqual(['handoff-stop', 'handoff-stop', 'handoff-stop', 'handoff-yield'])
  await k.submit()
  await k.read(); noteMainStep()
  await k.read(); noteMainStep()
  expect(await k.read()).toEqual(DENY)
})
