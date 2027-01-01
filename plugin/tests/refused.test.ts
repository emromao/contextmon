import { expect } from 'claude-code/testing'

import type { BodyMessage } from '../hooks/body'
import { configPath } from '../hooks/config'
import { catchFetch, handleFetch } from '../hooks/fetchflow'
import { settle } from './fake'
import { a, answers, bodyOf, call, dispatch, eventOf, fetchTest, ORIGIN, res, send, sent, STATE, subBodyOf, u } from './fetchhelp'

const stored = { runs: [{ first: 't1', last: 't1', note: 'stored note' }], fails: 0 }
const files = { [STATE]: JSON.stringify(stored) }
const messages = [u('p'), call('t1'), res('t1'), a('done'), u('next')]
const model = () => eventOf(bodyOf(messages))
const withWindow = (f: { $: { session: object } }, window: number) => Object.assign(f.$.session, { usage: async () => ({ context: { window } }) })
// The shape the engine gives a catch handler: the signal is not aborted, and the error names the kind.
const caught = (kind: 'throw' | 'timeout') => Object.assign(async () => { throw new Error('unexpected send') }, { called: false, origin: ORIGIN, signal: { aborted: false }, error: { kind } })

fetchTest('a fetch hook that ran out of time skips without releasing the prune, and the second of 2 overruns in a row releases', async f => {
  withWindow(f, 100_000)
  const e = model()
  let failure: unknown
  try { await dispatch(f, e, ORIGIN, true) } catch (err) { failure = err }
  expect(String(failure)).toContain('request left without this hook')
  expect(sent).toHaveLength(0)
  expect(await catchFetch(f.$, e, caught('timeout'))).toBeUndefined()
  await settle()
  expect(JSON.parse(f.files.get(STATE)!)).toEqual(stored)
  expect(f.toasts).toEqual([])
  expect(f.rows.filter(row => row.event === 'prune-skip')).toEqual([expect.objectContaining({ reason: 'timeout', tokens: 0 })])
  await dispatch(f, e)
  expect(sent[0]!.init.body).toContain('stored note')
  // The request in time started the count again.
  expect(await catchFetch(f.$, e, caught('timeout'))).toBeUndefined()
  expect(JSON.parse(f.files.get(STATE)!)).toEqual(stored)
  expect(await catchFetch(f.$, e, caught('timeout'))).toBeUndefined()
  expect(JSON.parse(f.files.get(STATE)!)).toEqual({ ...stored, off: 'released' })
}, { files })

fetchTest('a side request in time and a main request that finishes late leave the overrun count', async f => {
  withWindow(f, 100_000)
  const e = model()
  await catchFetch(f.$, e, caught('timeout'))
  await dispatch(f, eventOf(subBodyOf(messages)))
  let reads = 0
  const late = { get aborted() { return ++reads > 1 } }
  await expect(handleFetch(f.$, e, ORIGIN, Object.assign(async () => ({ value: { status: 200 } }), { signal: late }))).rejects.toThrow('left without this hook')
  await catchFetch(f.$, e, caught('timeout'))
  expect(JSON.parse(f.files.get(STATE)!)).toEqual({ ...stored, off: 'released' })
}, { files })

for (const window of [10, 100_000, 0, undefined]) fetchTest('overruns in a row with a raw body against window ' + (window ?? 'unreadable'), async f => {
  if (window === undefined) Object.assign(f.$.session, { usage: async () => { throw new Error('no usage') } })
  else withWindow(f, window)
  const e = model(), fits = window === 100_000
  for (let i = 0; i < 2; i++) expect(await catchFetch(f.$, e, caught('timeout'))).toBeUndefined()
  await settle()
  expect(JSON.parse(f.files.get(STATE)!)).toEqual(fits ? { ...stored, off: 'released' } : stored)
  expect(f.rows.filter(row => row.event === 'prune-skip' && row.reason === 'timeout')).toHaveLength(fits ? 1 : 2)
  expect(f.toasts).toHaveLength(fits ? 1 : 0)
}, { files })

fetchTest('overruns in a row with no raw body size keep the prune', async f => {
  withWindow(f, 100_000)
  const e = model(), bare = { ...e, init: { ...e.init, body: undefined } }
  for (let i = 0; i < 2; i++) expect(await catchFetch(f.$, bare, caught('timeout'))).toBeUndefined()
  expect(JSON.parse(f.files.get(STATE)!)).toEqual(stored)
  expect(f.toasts).toEqual([])
}, { files })

fetchTest('a thrown fetch error still releases the prune', async f => {
  expect(await catchFetch(f.$, model(), caught('throw'))).toBeUndefined()
  expect(JSON.parse(f.files.get(STATE)!)).toEqual({ ...stored, off: 'released' })
  expect(f.toasts[0]).toContain('could not be applied (error)')
}, { files })

fetchTest('a 403 followed by a whole success releases the prune', async f => {
  answers.push(403, 200)
  const e = model()
  expect(await dispatch(f, e)).toEqual({ value: { status: 200 } })
  expect(sent).toHaveLength(2)
  expect(sent[0]!.init.body).toContain('stored note')
  expect(sent[1]).toBe(e)
  expect(JSON.parse(f.files.get(STATE)!)).toEqual({ ...stored, off: 'released' })
  expect(f.toasts).toEqual(['contextmon: this API route refused a pruned request (status 403) and accepted the full one. This session sends the full conversation from now on, and the prune is off in it.'])
  await dispatch(f, e)
  expect(sent[2]).toBe(e)
}, { files })

fetchTest('two 401 replies leave the prune on', async f => {
  const e = model()
  const requests: (typeof e)[] = [], replies = [{ value: { status: 401 } }, { value: { status: 401 } }]
  const second = replies[1]
  expect(await handleFetch(f.$, e, ORIGIN, async request => {
    requests.push(request)
    return replies.shift()!
  })).toBe(second)
  expect(requests).toHaveLength(2)
  expect(requests[0]!.init.body).toContain('stored note')
  expect(requests[1]).toBe(e)
  expect(JSON.parse(f.files.get(STATE)!)).toEqual(stored)
  expect(f.toasts).toEqual([])
  await dispatch(f, e)
  expect(sent[0]!.init.body).toContain('stored note')
}, { files })

const CONFIG = configPath(STATE.split('/contextmon/')[0]!)
fetchTest('a 403 on a mark alone does not resend', async f => {
  f.files.set(CONFIG, JSON.stringify({ pruneEnabled: true }))
  answers.push(403)
  expect(await send(f, messages)).toEqual({ value: { status: 403 } })
  expect(sent).toHaveLength(1)
  expect(sent[0]!.init.body).not.toBe(bodyOf(messages))
})

const tool = (id: string, command = id): BodyMessage => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] })
const big = (id: string, chars = 3200): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(chars) }] })
const run = (p: string, count = 20, chars = 240_000): BodyMessage[] => [u('prompt ' + p), ...Array.from({ length: count }, (_, i) => {
  const id = p + (i + 1)
  return [tool(id), i === 0 ? big(id) : i === 1 ? big(id, chars) : res(id)]
}).flat()]
const checkpoint = 'state'.repeat(40)
const checked = (p: string) => [call(p + 'check', checkpoint), res(p + 'check')]
// The tail rider takes the moving engine mark, not the warned result.
const event = (messages: BodyMessage[], agent = 'a') => {
  const e = eventOf(subBodyOf([...messages, { ...u('tail'), role: 'system' }]))
  Object.assign(e.init.headers, { 'x-claude-code-agent-id': agent })
  return e
}

fetchTest('a subagent 403 retries whole and stops the subagent prune', async f => {
  f.files.set(CONFIG, JSON.stringify({ pruneEnabled: true, pruneSubagents: true }))
  const messages = run('a')
  await dispatch(f, event(messages))
  messages.push(...checked('a'))
  answers.push(403, 200)
  const e = event(messages)
  expect(await dispatch(f, e)).toEqual({ value: { status: 200 } })
  expect(sent).toHaveLength(3)
  expect(sent[1]!.init.body).not.toBe(e.init.body)
  expect(sent[2]).toBe(e)
  await settle()
  expect(f.rows.map(row => [row.event, row.reason])).toContainEqual(['prune-off', 'sub status 403'])
  expect(f.toasts).toHaveLength(1)
  const next = event([...messages, tool('next'), res('next')])
  await dispatch(f, next)
  expect(sent.at(-1)).toBe(next)
})
