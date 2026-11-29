import { expect, test } from 'claude-code/testing'

import { logEvent } from '../hooks/events'
import { catchFetch, requestPrune, resetFetch } from '../hooks/fetchflow'
import { DENY, engineBody, mayPass, tagName } from '../hooks/guard'
import { dropMemory, setMemory, type PruneState } from '../hooks/prunestate'
import { settle } from './fake'
import { a, bodyOf, call, dispatch, eventOf, fetchTest, ORIGIN, res, send, sent, STATE, u } from './fetchhelp'

const TAGS = '/h/.claude/contextmon/tags'
const TAG = TAGS + '/ca-1.-'
const empty: PruneState = { runs: [], fails: 0 }
const stored: PruneState = { ...empty, runs: [{ first: 't1', last: 't2', note: 'stored note' }] }
const pruned = { [STATE]: JSON.stringify(stored) }
const messages = [u('p'), call('t1'), res('t1'), call('t2'), res('t2'), a('done'), u('next')]
const model = () => eventOf(bodyOf(messages))

test('engineBody_rules', () => {
  expect(engineBody({ ...stored, off: 'released' }, true, undefined, 'shape')).toBe('pass')
  expect(engineBody({ ...empty, off: 'state' }, undefined, undefined, 'error')).toBe('tags unreadable')
  expect(engineBody(empty, undefined, 'free', 'shape')).toBe('tags unreadable')
  expect(engineBody({ ...empty, off: 'state' }, true, 'free', 'shape')).toBe('state unreadable')
  expect(engineBody({ ...empty, off: 'state' }, false, 'free', 'shape')).toBe('pass')
  expect(engineBody(empty, true, 'free', 'error')).toBe('state lost')
  expect(engineBody(empty, false, undefined, 'shape')).toBe('pass')
  expect(engineBody(stored, true, undefined, 'shape')).toBe('shape')
  expect(engineBody(stored, false, 'broken "t1"', 'error')).toBe('error')
  expect(engineBody(stored, undefined, 'broken "t2"', 'shape')).toBe('shape')
  expect(engineBody(stored, true, '"t10" t2', 'error')).toBe('pass')
})

test('tagName_writes_an_unfit_id_as_a_dash', () => {
  const fit = 'tool_abc-01234567890'
  expect(tagName('ca-1', fit)).toBe('ca-1.' + fit)
  for (const id of ['', 't1', '../' + fit, 'x'.repeat(129)]) expect(tagName('ca-1', id)).toBe('ca-1.-')
})

fetchTest('mayPass_checks_for_runs_saved_during_the_tag_read', async f => {
  const list = f.$.fs.list
  f.$.fs.list = async dir => {
    await setMemory(f.$, stored)
    return list(dir)
  }
  expect(await mayPass(f.$, 'broken "t1"', 'error')).toBe('error')
}, { files: { [TAGS + '/ca-2.-']: 'tag' } })

fetchTest('mayPass_keeps_known_runs_after_the_tag_session_id_rejects', async f => {
  await setMemory(f.$, stored)
  let calls = 0
  f.$.session.id = async () => {
    if (++calls === 2) throw new Error('session id failed')
    return f.s.id
  }
  expect(await mayPass(f.$, 'broken "t1"', 'error')).toBe('error')
})

fetchTest('mayPass_keeps_known_runs_when_the_directory_listing_rejects', async f => {
  expect(await mayPass(f.$, 'broken "t1"', 'error')).toBe('error')
}, { files: { ...pruned, [TAG]: 'tag' }, listFails: TAGS })

fetchTest('a_lost_state_blocks', async f => {
  f.files.set(TAG, 'tag')
  expect(await dispatch(f, model())).toEqual({ deny: DENY('state lost') })
  expect(sent).toEqual([])
  await settle()
  expect(f.rows).toEqual([expect.objectContaining({ event: 'prune-block', tokens: 0, reason: 'state lost' })])
})

fetchTest('a_tags_directory_that_cannot_be_listed_blocks_a_session_with_no_run', async f => {
  const other = TAGS + '/ca-2.-'
  f.files.set(other, 'tag')
  expect(await dispatch(f, model())).toEqual({ deny: DENY('tags unreadable') })
  expect(sent).toEqual([])
  f.files.set(STATE, pruned[STATE]!)
  dropMemory()
  const event = model()
  await dispatch(f, event)
  expect(sent.at(-1)).not.toBe(event)
  expect(sent.at(-1)!.init.body).toContain('stored note')
  f.files.clear()
  dropMemory()
  await dispatch(f, event)
  expect(sent.at(-1)).toBe(event)
}, { listFails: TAGS })

fetchTest('a_failure_after_a_saved_jump_blocks', async f => {
  await requestPrune(f.$, { keep: 0 })
  const tail = logEvent(f.$, 'prune-skip', 0)
  await tail
  let saved: string | undefined
  // Fail the next logEvent call: the prune event is queued inside the try after saveJump.
  Object.defineProperty(tail, 'then', {
    configurable: true,
    value: () => {
      Reflect.deleteProperty(tail, 'then')
      saved = f.files.get(STATE)
      throw new Error('could not queue the prune event')
    },
  })
  try {
    expect(await send(f, messages)).toEqual({ deny: DENY('error') })
  } finally {
    Reflect.deleteProperty(tail, 'then')
  }
  expect(JSON.parse(saved!).runs).toHaveLength(1)
  expect(sent).toEqual([])
})

fetchTest('an_unreadable_state_blocks_with_a_tag_only', async f => {
  f.files.set(TAG, 'tag')
  expect(await dispatch(f, model())).toEqual({ deny: DENY('state unreadable') })
  expect(sent).toEqual([])
  f.files.delete(TAG)
  resetFetch()
  const event = model()
  await dispatch(f, event)
  expect(sent.at(-1)).toBe(event)
}, { files: { [STATE]: '{' } })

fetchTest('a_body_that_does_not_parse_blocks_when_it_holds_a_stored_id', async f => {
  expect(await dispatch(f, eventOf('broken "t2"'))).toEqual({ deny: DENY('shape') })
  expect(sent).toEqual([])
  const event = eventOf('free')
  await dispatch(f, event)
  expect(sent.at(-1)).toBe(event)
}, { files: pruned })

fetchTest('a_body_that_is_no_text_blocks_in_a_pruned_session', async f => {
  expect(await dispatch(f, eventOf({ base64: 'eA==' }))).toEqual({ deny: DENY('shape') })
  expect(sent).toEqual([])
}, { files: pruned })

fetchTest('a_body_that_is_no_text_waits_for_a_queued_jump', async f => {
  await requestPrune(f.$, { keep: 0 })
  let started!: () => void, finish!: () => void
  const saving = new Promise<void>(resolve => { started = resolve })
  const allowSave = new Promise<void>(resolve => { finish = resolve })
  const run = f.$.process.run
  f.$.process.run = async (argv, options) => {
    if (argv[0] === 'mv' && argv.at(-1) === STATE) {
      started()
      await allowSave
    }
    return run(argv, options)
  }
  const jump = send(f, messages)
  await saving
  const unknown = dispatch(f, eventOf({ base64: 'eA==' }))
  await settle()
  finish()
  expect(await jump).toEqual({ value: { status: 200 } })
  expect(await unknown).toEqual({ deny: DENY('shape') })
  expect(sent).toHaveLength(1)
})

fetchTest('a_stored_run_that_is_not_replaced_blocks', async f => {
  const malformed = messages.slice()
  malformed[2] = { role: 'user', content: [{ type: 'unknown' }] }
  expect(await dispatch(f, eventOf(bodyOf(malformed)))).toEqual({ deny: DENY('shape') })
  expect(sent).toEqual([])
  await settle()
  expect(f.events).toEqual(['prune-block'])
}, { files: pruned })

fetchTest('a_free_body_passes_as_the_same_object', async f => {
  const event = eventOf(bodyOf([u('free')]))
  await dispatch(f, event)
  expect(sent.at(-1)).toBe(event)
}, { files: pruned })

fetchTest('a_throw_in_a_pruned_session_blocks', async f => {
  const event = model()
  await dispatch(f, event)
  expect(sent[0]!.init.body).toContain('stored note')
  f.$.clock.now = async () => { throw new Error('clock failed') }
  expect(await dispatch(f, event)).toEqual({ deny: DENY('error') })
  expect(sent.length).toBe(1)
  f.files.clear()
  dropMemory()
  resetFetch()
  await dispatch(f, event)
  expect(sent.at(-1)).toBe(event)
}, { files: pruned })

fetchTest('the_catch_handler', async f => {
  const response = { value: { status: 200 } }
  const next = Object.assign(async () => response, { called: true, origin: ORIGIN })
  expect(await catchFetch(f.$, model(), next)).toBe(response)
  next.called = false
  expect(await catchFetch(f.$, model(), next)).toEqual({ deny: DENY('error') })
  expect(await catchFetch(f.$, eventOf('free'), next)).toBeUndefined()
  next.origin = { plugin: 'other' }
  expect(await catchFetch(f.$, model(), next)).toBeUndefined()
  f.files.clear()
  dropMemory()
  resetFetch()
  next.origin = ORIGIN
  expect(await catchFetch(f.$, model(), next)).toBeUndefined()
  await settle()
  expect(f.events).toEqual(['prune-block'])
}, { files: pruned })
