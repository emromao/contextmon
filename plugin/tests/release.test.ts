import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { enterMainStep } from '../hooks/cache'
import { configPath } from '../hooks/config'
import { catchFetch, FETCH_TEXT, handleFetch, pruneOff, registerFetch, requestPrune, requestRelease } from '../hooks/fetchflow'
import { loadState, setMemory } from '../hooks/prunestate'
import { settle, type Fake } from './fake'
import { a, answers, bodyOf, call, dispatch, eventOf, fetchTest, given, ORIGIN, res, send, sent, STATE, u, type FetchEvent } from './fetchhelp'

const TAGS = '/h/.claude/contextmon/tags'
const TAG = TAGS + '/ca-1.-'
const CONFIG = configPath(STATE.split('/contextmon/')[0]!)
const finished = (id: string) => [u('p'), call(id), res(id), a('done')]
const messages = [...finished('t1'), u('next')]
const model = () => eventOf(bodyOf(messages))
const stored = { runs: [{ first: 't1', last: 't1', note: 'stored note' }], fails: 0 }
const tags = (f: Fake) => [...f.files.keys()].filter(path => path.startsWith(TAGS + '/'))
const jump = async (f: Fake, body = messages) => {
  await requestPrune(f.$, { keep: 0 })
  return send(f, body)
}

fetchTest('a_jump_writes_the_state_and_the_tag', async f => {
  await jump(f)
  expect(JSON.parse(f.files.get(STATE)!).runs[0].first).toBe('t1')
  expect(tags(f)).toEqual([TAG])
  expect(f.files.get(TAG)).toBe(new Date(f.clock.ms).toISOString())
})

fetchTest('a_failed_state_write_leaves_no_tag', async f => {
  await setMemory(f.$, { runs: [], fails: 0, flag: { keep: 0 } })
  await send(f, messages)
  expect(tags(f)).toEqual([])
  expect(f.files.has(STATE)).toBe(false)
  expect(await send(f, messages)).toEqual({ value: { status: 200 } })
}, { fails: ['rename'] })

fetchTest('a_second_jump_writes_no_tag', async f => {
  await jump(f)
  const tag = f.files.get(TAG)
  f.clock.ms++
  await jump(f, [...finished('t1'), ...finished('t2'), u('next')])
  expect(JSON.parse(f.files.get(STATE)!).runs).toHaveLength(2)
  expect(tags(f)).toEqual([TAG])
  expect(f.files.get(TAG)).toBe(tag)
})

fetchTest('a_jump_after_a_compaction_writes_a_tag', async f => {
  const first = 'tool_a01234567890123456789', second = 'tool_b01234567890123456789'
  await jump(f, [...finished(first), u('next')])
  await jump(f, [...finished(second), u('next')])
  expect(tags(f)).toEqual([TAGS + '/ca-1.' + first, TAGS + '/ca-1.' + second])
  expect(JSON.parse(f.files.get(STATE)!).runs).toHaveLength(2)
})

fetchTest('a_tag_that_cannot_be_written_does_not_stop_the_jump', async f => {
  const write = f.$.fs.write
  const attempts: string[] = []
  f.$.fs.write = ((path, text, opts) => {
    attempts.push(path)
    return write(path, text, opts)
  }) as typeof write
  expect(await jump(f)).toEqual({ value: { status: 200 } })
  expect(attempts).toContain(TAG)
  expect(sent[0]!.init.body).toContain('1 tool call ran here')
  expect(JSON.parse(f.files.get(STATE)!).runs).toHaveLength(1)
  expect(tags(f)).toEqual([])
}, { writeFails: TAG })

fetchTest('a_state_without_a_tag_gets_one', async f => {
  f.files.set(STATE, JSON.stringify(stored))
  await dispatch(f, model())
  await settle()
  expect(tags(f)).toEqual([TAG])
})

fetchTest('a_failed_whole_retry_preserves_a_stored_prune', async f => {
  f.files.set(STATE, JSON.stringify(stored))
  for (let i = 0; i < 2; i++) {
    answers.push(400, 400)
    expect(await dispatch(f, model())).toEqual({ value: { status: 400 } })
    expect(sent.length).toBe(2 * (i + 1))
    expect(f.toasts).toEqual(['contextmon: the API answered status 400 to a pruned request. If each request fails, /contextmon prune release sends the full conversation.'])
    expect(await loadState(f.$)).toEqual(stored)
    await settle()
    expect(f.events.filter(name => name === 'prune-status')).toHaveLength(i + 1)
  }
})

fetchTest('a marked overflow keeps the first jump until an ordinary 400 refuses it', async f => {
  await requestPrune(f.$, { keep: 0 })
  const leave = enterMainStep(messages.length)
  const overflow = { value: { status: 400, headers: { 'X-Gateway-Error': 'prompt_too_long' }, text: '' } }
  try {
    let calls = 0
    expect(await handleFetch(f.$, model(), ORIGIN, async () => { calls++; return overflow })).toBe(overflow)
    expect(calls).toBe(1)
    expect((await loadState(f.$)).runs).toHaveLength(1)
    expect((await loadState(f.$)).stopped).toBeUndefined()
    let retries = 0
    const ordinary = await handleFetch(f.$, model(), ORIGIN, async () => ({ value: { status: retries++ ? 200 : 400, headers: {}, text: '' } }))
    expect(ordinary.value.status).toBe(200)
    expect(retries).toBe(2)
    expect((await loadState(f.$)).stopped).toBe('status 400')
  } finally { leave() }
})

fetchTest('a_refused_first_jump_removes_its_tag_and_resends', async f => {
  f.files.set(CONFIG, JSON.stringify({ pruneEnabled: false }))
  answers.push(400)
  expect(await jump(f)).toEqual({ value: { status: 200 } })
  expect(sent).toHaveLength(2)
  expect(sent[1]).toBe(given[0])
  expect(tags(f)).toEqual([])
  await settle()
  expect(JSON.parse(f.files.get(STATE)!)).toMatchObject({ runs: [], stopped: 'status 400' })
  expect((await loadState(f.$)).runs).toEqual([])
  expect(f.events).toEqual(['prune', 'prune-status', 'prune-off'])
  expect(await send(f, messages)).toEqual({ value: { status: 200 } })
})

fetchTest('a_refused_retry_after_the_undo_sends_the_full_conversation', async f => {
  await jump(f)
  answers.push(400, 400)
  expect(await jump(f, [...finished('t1'), ...finished('t2'), u('next')])).toEqual({ value: { status: 200 } })
  expect(sent).toHaveLength(4)
  expect(sent[2]!.init.body).toContain('1 tool call ran here')
  expect(sent[3]).toBe(given[1])
  await settle()
  expect(JSON.parse(f.files.get(STATE)!)).toMatchObject({ runs: [], off: 'released' })
  expect(f.events.filter(event => event !== 'prune-rerun')).toEqual(['prune', 'prune', 'prune-status', 'prune-off', 'prune-release'])
  expect(f.toasts.at(-1)).toContain('This session sends the full conversation from now on')
  expect(tags(f)).toEqual([])
})

fetchTest('a_retry_after_the_undo_that_stays_refused_changes_nothing_more', async f => {
  await jump(f)
  answers.push(400, 422, 503)
  expect(await jump(f, [...finished('t1'), ...finished('t2'), u('next')])).toEqual({ value: { status: 503 } })
  expect(sent).toHaveLength(4)
  await settle()
  expect(await loadState(f.$)).toMatchObject({ runs: [{ first: 't1' }], stopped: 'status 400' })
  expect(f.events).not.toContain('prune-release')
})

fetchTest('a_jump_stays_when_the_engines_own_body_is_refused_too', async f => {
  await jump(f)
  answers.push(400, 400, 400)
  const later = [...finished('t1'), ...finished('t2'), u('next')]
  expect(await jump(f, later)).toEqual({ value: { status: 400 } })
  expect(sent).toHaveLength(4)
  expect(sent[3]).toBe(given[1])
  await settle()
  expect((await loadState(f.$)).stopped).toBeUndefined()
  expect(JSON.parse(f.files.get(STATE)!).runs).toMatchObject([{ first: 't1' }, { first: 't2' }])
  expect(JSON.parse(f.files.get(STATE)!).stopped).toBeUndefined()
  expect(f.events).not.toContain('prune-off')
  expect(f.rows.filter(row => row.event === 'prune-status').map(row => row.reason)).toEqual(['status 400', 'status 400, undone 400, full 400, jump kept'])
  expect(f.toasts).toEqual([])
  await send(f, later)
  expect(sent[4]!.init.body).toBe(sent[1]!.init.body)
})

fetchTest('a_kept_first_jump_that_is_at_fault_is_undone_when_the_engines_body_passes', async f => {
  f.files.set(CONFIG, JSON.stringify({ pruneEnabled: false }))
  answers.push(400, 400)
  expect(await jump(f)).toEqual({ value: { status: 400 } })
  expect(sent).toHaveLength(2)
  expect((await loadState(f.$)).runs).toHaveLength(1)
  answers.push(400)
  expect(await send(f, messages)).toEqual({ value: { status: 200 } })
  await settle()
  expect(await loadState(f.$)).toMatchObject({ runs: [], stopped: 'status 400' })
  expect(f.rows.filter(row => row.event === 'prune-off').map(row => row.reason)).toEqual(['status 400, full 200'])
  expect(f.toasts).toHaveLength(1)
})

fetchTest('a_failed_undo_write_drops_the_refused_run_from_disk_and_memory', async f => {
  const rename = f.$.fs.rename
  f.$.fs.rename = async (from, to) => {
    if (to === STATE && JSON.parse(f.files.get(from)!).stopped === 'status 400') throw new Error('rename failed')
    return rename(from, to)
  }
  answers.push(400)
  await jump(f)
  expect(f.files.has(STATE)).toBe(false)
  expect(await loadState(f.$)).toMatchObject({ runs: [], stopped: 'status 400' })
})

fetchTest('a refusal that the bare body gets too leaves the mark on', async f => {
  answers.push(400, 400)
  expect((await send(f, messages)).value.status).toBe(400)
  expect(sent[1]).toBe(given[0])
  expect(pruneOff(await loadState(f.$))).toBeUndefined()
  await send(f, messages)
  expect(sent[2]!.init.body).toBe(sent[0]!.init.body)
})

fetchTest('a refused mark goes again without it, and the next request omits it', async f => {
  answers.push(400)
  expect((await send(f, messages)).value.status).toBe(200)
  expect(sent).toHaveLength(2)
  expect(sent[0]).not.toBe(given[0])
  expect(sent[1]).toBe(given[0])
  expect(pruneOff(await loadState(f.$))).toContain('only manual jumps run')
  await settle()
  expect(f.rows.at(-1)).toMatchObject({ event: 'prune-skip', reason: 'mark-refused 400' })
  await send(f, messages)
  expect(sent[2]).toBe(given[1])
  expect((await loadState(f.$)).off).toBeUndefined()
  await jump(f)
  expect((await loadState(f.$)).runs).toHaveLength(1)
  expect((sent[3]!.init.body as string).match(/cache_control/g)).toHaveLength((given[2]!.init.body as string).match(/cache_control/g)!.length)
})

fetchTest('a_jump_between_the_send_and_a_400_resends_only_the_engines_body', async f => {
  f.files.set(CONFIG, JSON.stringify({ pruneEnabled: true }))
  let started!: () => void, finish!: (result: { value: { status: number } }) => void
  const sending = new Promise<void>(resolve => { started = resolve })
  const response = new Promise<{ value: { status: number } }>(resolve => { finish = resolve })
  const requests: FetchEvent[] = []
  const event = model()
  const leave = enterMainStep(1)
  try {
    const pending = handleFetch(f.$, event, ORIGIN, e => {
      requests.push(e)
      started()
      return response
    })
    await sending
    expect(requests[0]).not.toBe(event)
    await jump(f)
    finish({ value: { status: 400 } })
    expect(await pending).toEqual({ value: { status: 400 } })
    expect(requests).toHaveLength(2)
    expect(requests[1]).toBe(event)
    expect(await loadState(f.$)).toMatchObject({ runs: [expect.objectContaining({ first: 't1' })] })
    expect((await loadState(f.$)).off).toBeUndefined()
  } finally {
    leave()
  }
})

fetchTest('manual_release_removes_only_the_sessions_tags', async f => {
  const second = TAGS + '/ca-1.tool_01234567890123456789', other = TAGS + '/ca-2.-'
  for (const tag of [TAG, second, other]) f.files.set(tag, 'tag')
  expect(await requestRelease(f.$)).toBe(FETCH_TEXT.released)
  const event = model()
  await dispatch(f, event)
  expect(sent[0]).toBe(event)
  expect(tags(f)).toEqual([other])
  await settle()
  expect(f.rows.filter(row => row.event === 'prune-release')).toEqual([expect.objectContaining({ tokens: 0 })])
  expect(JSON.parse(f.files.get(STATE)!).off).toBe('released')
})

fetchTest('release_waits_for_the_previous_request_to_heal_the_tag', async f => {
  f.files.set(STATE, JSON.stringify(stored))
  let started!: () => void, finish!: () => void
  const writing = new Promise<void>(resolve => { started = resolve })
  const allowWrite = new Promise<void>(resolve => { finish = resolve })
  const write = f.$.fs.write
  f.$.fs.write = (async (path, text) => {
    if (path === TAG) {
      started()
      await allowWrite
    }
    return write(path, text)
  }) as typeof write
  const request = dispatch(f, model())
  await writing
  const release = requestRelease(f.$)
  await settle()
  finish()
  await request
  expect(await release).toBe(FETCH_TEXT.released)
  expect(tags(f)).toEqual([])
})

fetchTest('release_with_stored_runs', async f => {
  f.files.set(STATE, JSON.stringify({ ...stored, flag: { keep: 0 } }))
  expect(await requestRelease(f.$)).toBe(FETCH_TEXT.released)
  expect(JSON.parse(f.files.get(STATE)!)).toEqual({ ...stored, off: 'released' })
  const event = model()
  await dispatch(f, event)
  expect(sent[0]).toBe(event)
})

fetchTest('release_keeps_an_unreadable_state_file', async f => {
  f.files.set(STATE, '{')
  f.files.set(TAG, 'tag')
  expect(await requestRelease(f.$)).toBe(FETCH_TEXT.released + FETCH_TEXT.partly)
  expect(f.files.get(STATE)).toBe('{')
  expect(tags(f)).toEqual([])
})

fetchTest('a_release_that_cannot_save_holds_in_memory', async f => {
  f.files.set(STATE, JSON.stringify(stored))
  expect(await requestRelease(f.$)).toBe(FETCH_TEXT.released + FETCH_TEXT.partly)
  expect(JSON.parse(f.files.get(STATE)!).off).toBeUndefined()
  const event = model()
  await dispatch(f, event)
  expect(sent[0]).toBe(event)
}, { fails: ['rename'] })

fetchTest('nothing_to_release', async f => {
  expect(await requestRelease(f.$)).toBe(FETCH_TEXT.nothing)
  expect(f.files.size).toBe(0)
})

test('the_registration_carries_the_catch_handler', () => {
  let caught: unknown
  const names: string[] = []
  registerFetch(((name: string) => {
    names.push(name)
    return { catch: (handler: unknown) => { if (name === 'http.fetch') caught = handler } }
  }) as On)
  expect(names).toEqual(['http.fetch', 'turn.complete'])
  expect(caught).toBe(catchFetch)
})

for (const window of [10, 100_000]) fetchTest('release checks the raw body against window ' + window, async f => {
  Object.assign(f.$.session, { usage: async () => ({ context: { window } }) })
  await jump(f)
  expect((await requestRelease(f.$)).includes('/compact')).toBe(window === 10)
})
