import { expect, test } from 'claude-code/testing'

import { catchFetch, requestPrune, resetFetch } from '../hooks/fetchflow'
import { DENY, engineBody, tagName } from '../hooks/guard'
import { dropMemory, type PruneState } from '../hooks/prunestate'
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
  f.$.ui.log = () => { throw new Error('debug log failed') }
  expect(await send(f, messages)).toEqual({ deny: DENY('error') })
  expect(JSON.parse(f.files.get(STATE)!).runs).toHaveLength(1)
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
