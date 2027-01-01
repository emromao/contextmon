import { expect, test } from 'claude-code/testing'

import { enterMainStep } from '../hooks/cache'
import { requestsSeen, requestSwitch } from '../hooks/fetchflow'
import { adoptable, relatives } from '../hooks/guard'
import { replaceStored } from '../hooks/replace'
import type { PruneState } from '../hooks/prunestate'
import { settle, type Fake } from './fake'
import { a, bodyOf, call, dispatch, eventOf, fetchTest, filed, res, sent, STATE, subBodyOf, u } from './fetchhelp'

const TAGS = '/h/.claude/contextmon/tags'
const PARENT = '/h/.claude/contextmon/prune/ca-0/state.json'
const id = (n: number) => 'tool_0123456789012345_' + n
const pair = (n: number) => [call(id(n)), res(id(n))]
const run = (first: number, last: number, note: string) => ({ first: id(first), last: id(last), note })
const runs = [run(1, 2, 'first note'), run(3, 3, 'second note')]
const state: PruneState = { runs, fails: 0 }
const tag = { [TAGS + '/ca-0.' + id(1)]: 'tag' }
const parent = { ...tag, [PARENT]: JSON.stringify({ ...state, fails: 2, calls: { Bash: 42 } }) }
const messages = [u('prompt'), ...pair(1), ...pair(2), ...pair(3), a('answer')]
const model = () => eventOf(bodyOf(messages))

function parentReads(f: Fake): string[] {
  const reads: string[] = []
  f.$.fs.read = new Proxy(f.$.fs.read, {
    apply(target, receiver, args) {
      if (args[0] === PARENT) reads.push(PARENT)
      return Reflect.apply(target, receiver, args)
    },
  })
  return reads
}

function expectAdopted(f: Fake): void {
  const text = sent.at(-1)!.init.body as string
  for (const { note } of runs) expect(text).toContain(note)
  for (const n of [1, 2, 3]) expect(text).not.toContain(id(n))
  expect(JSON.parse(filed.at(-1)!.state!)).toEqual(state)
  expect(JSON.parse(f.files.get(STATE)!)).toEqual(state)
  expect(f.files.has(TAGS + '/ca-1.' + id(1))).toBe(true)
}

test('adoptable_takes_whole_runs_once_in_body_order', () => {
  const shared = run(1, 1, 'shared')
  const first = run(2, 3, 'first overlap')
  const states: PruneState[] = [
    { fails: 0, runs: [run(3, 4, 'later overlap'), run(4, 9, 'missing last'), shared, run(6, 6, 'unread')] },
    { fails: 0, runs: [first, { ...shared, note: 'duplicate' }] },
    { fails: 0, off: 'released', runs: [run(5, 5, 'released')] },
  ]
  expect(adoptable(states, [u('prompt'), ...[1, 2, 3, 4, 5].flatMap(pair), a('answer'), ...pair(6)])).toEqual([shared, first])
})

test('adoptable_takes_a_run_up_to_its_last_id_in_the_body', () => {
  const short = { ...run(1, 9, 'lost last'), ids: [id(1), id(2), id(9)] }
  expect(adoptable([{ fails: 0, runs: [short] }], messages)).toEqual([{ ...short, last: id(2), ids: [id(1), id(2)] }])
})

test('an_adopted_old_run_matches_without_the_unread_run_that_bounded_it', () => {
  const old = run(1, 9, '[contextmon prune: 2 tool calls ran here, and the model read the output.]\nr1 L1-2 "Bash: ls"\nr2 L3-4 "Bash: ls"')
  const body = [u('prompt'), ...pair(1), ...pair(2), ...pair(3)]
  const taken = adoptable([{ fails: 0, runs: [old, run(3, 3, 'unread')] }], body)
  expect(taken).toEqual([{ ...old, last: id(2) }])
  expect(replaceStored(body, taken)).toMatchObject({ messages: [body[0], u(old.note), ...body.slice(5)], missed: 0, replaced: taken })
})

test('relatives_skips_the_own_session', () => {
  expect(relatives([
    'ca-2.' + id(1), 'ca-1.' + id(1), 'ca-0.' + id(1), 'ca-0.' + id(2), 'ca-3.-',
    'ca-4.' + id(1) + '.extra', 'ca-5.' + id(3), 'ca-6',
  ], new Set([id(1), id(2), '-']), 'ca-1')).toEqual(['ca-0', 'ca-2'])
})

fetchTest('a_fork_takes_the_runs', async f => {
  expect(await dispatch(f, model())).toEqual({ value: { status: 200 } })
  expectAdopted(f)
  expect(sent).toHaveLength(1)
  expect(requestsSeen('ca-1')).toEqual({ all: 1, checked: 1, main: 1 })
  await settle()
  expect(f.rows).toEqual([expect.objectContaining({ event: 'prune-adopt', tokens: 0, reason: '2' })])
}, { files: parent })

fetchTest('a_fork_with_the_prune_off_takes_the_runs_and_stays_off', async f => {
  await requestSwitch(f.$, false)
  await dispatch(f, model())
  expect(JSON.parse(f.files.get(STATE)!)).toEqual({ ...state, stopped: 'by command' })
}, { files: parent })

fetchTest('a_body_that_lacks_the_last_id_takes_nothing', async f => {
  const reads = parentReads(f)
  const partial = eventOf(bodyOf([u('prompt'), ...pair(1), a('answer')]))
  expect(await dispatch(f, partial)).toEqual({ value: { status: 200 } })
  expect(sent.at(-1)).toBe(partial)
  expect(reads).toEqual([PARENT])
  const full = model()
  await dispatch(f, full)
  expect(sent.at(-1)).toBe(full)
  expect(reads).toEqual([PARENT])
}, { files: parent })

fetchTest('a_lost_state_of_the_other_session_takes_nothing', async f => {
  const event = model()
  expect(await dispatch(f, event)).toEqual({ value: { status: 200 } })
  expect(sent.at(-1)).toBe(event)
  expect(f.files.has(STATE)).toBe(false)
}, { files: tag })

fetchTest('a_state_write_that_fails_takes_nothing_and_checks_again', async f => {
  const rename = f.$.fs.rename
  f.$.fs.rename = async (from, to) => {
    if (to === STATE) throw new Error('rename failed')
    return rename(from, to)
  }
  const event = model()
  const leave = enterMainStep(messages.length)
  try {
    expect(await dispatch(f, event)).toEqual({ value: { status: 200 } })
  } finally {
    leave()
    f.$.fs.rename = rename
  }
  expect(sent.at(-1)).toBe(event)
  expect(f.files.has(STATE)).toBe(false)
  expect(f.files.has(TAGS + '/ca-1.' + id(1))).toBe(false)
  await dispatch(f, event)
  expectAdopted(f)
}, { files: { ...parent, '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: true }) } })

fetchTest('a_subagent_body_leaves_the_check_open', async f => {
  const reads = parentReads(f)
  const event = eventOf(subBodyOf(messages))
  await dispatch(f, event)
  expect(sent.at(-1)).toBe(event)
  expect(reads).toEqual([])
  await dispatch(f, model())
  expectAdopted(f)
}, { files: { ...parent, '/h/.claude/contextmon/config.json': JSON.stringify({ pruneSubagents: false }) } })

fetchTest('no_tag_of_another_session_no_check', async f => {
  const reads = parentReads(f)
  const event = model()
  await dispatch(f, event)
  expect(sent.at(-1)).toBe(event)
  expect(reads).toEqual([])
}, { files: { [PARENT]: parent[PARENT] } })

fetchTest('a_session_with_a_stored_run_never_takes', async f => {
  const reads = parentReads(f)
  await dispatch(f, model())
  expect(sent.at(-1)!.init.body).toContain('own note')
  expect(sent.at(-1)!.init.body).not.toContain('first note')
  expect(reads).toEqual([])
}, { files: { ...parent, [STATE]: JSON.stringify({ runs: [run(3, 3, 'own note')], fails: 0 }) } })

const cut = { key: 'skill:5:abc', nth: 0, kind: 'skill', note: 'cut note' }
fetchTest('a_fork_takes_the_cuts_with_the_runs', async f => {
  await dispatch(f, model())
  expect(JSON.parse(f.files.get(STATE)!).cuts).toEqual([cut])
}, { files: { ...tag, [PARENT]: JSON.stringify({ ...state, cuts: [cut] }) } })
