import { expect, test } from 'claude-code/testing'

import { claimNext, dropMemory, loadState, nextFile, pruneDir, saveState, setMemory, writeState } from '../hooks/prunestate'
import { fake } from './fake'

const DIR = '/h/.claude/contextmon/prune/ca-1'
const RUN1 = { first: 't1', last: 't2', note: 'N1' }

test('an_absent_state_file_reads_as_empty', async () => {
  dropMemory()
  expect(await loadState(fake().$)).toEqual({ runs: [], fails: 0 })
})
test('a_saved_state_is_written_whole_and_read_from_memory', async () => {
  dropMemory()
  const f = fake()
  const state = { runs: [RUN1], fails: 0, flag: { keep: 1 }, calls: { ab12cd34: 7 } }
  await saveState(f.$, state)
  expect(JSON.parse(f.files.get(DIR + '/state.json')!)).toEqual({ runs: [{ first: 't1', last: 't2', note: 'N1' }], fails: 0, flag: { keep: 1 }, calls: { ab12cd34: 7 } })
  expect(f.runs.some(argv => argv.join(' ') === 'mkdir -p -m 700 -- /h/.claude/contextmon/prune ' + DIR)).toBe(true)
  expect([...f.files.keys()]).toEqual([DIR + '/state.json'])
  f.files.clear()
  expect((await loadState(f.$)).runs).toEqual([RUN1])
})
test('a_reload_reads_the_file_and_drops_bad_parts', async () => {
  dropMemory()
  const f = fake({ files: { [DIR + '/state.json']: JSON.stringify({ runs: [{ ...RUN1, copies: 'x' }, { ...RUN1, drop: [0, 2] }, { ...RUN1, drop: [-1] }, { first: 1 }], fails: 1, flag: { keep: 99 }, stopped: 'write', off: 3 }) } })
  expect(await loadState(f.$)).toEqual({ runs: [{ ...RUN1, copies: 'x' }, { ...RUN1, drop: [0, 2] }], fails: 1, stopped: 'write' })
})
test('the_ids_of_a_run_survive_a_reload_and_bad_ids_drop_the_run', async () => {
  dropMemory()
  const f = fake()
  const runs = [{ ...RUN1, ids: ['t1', 't2'] }, RUN1]
  await saveState(f.$, { runs, fails: 0 })
  dropMemory()
  expect((await loadState(f.$)).runs).toEqual(runs)
  dropMemory()
  const bad = { runs: [{ ...RUN1, ids: [1] }, { ...RUN1, ids: 't1' }, runs[0]], fails: 0 }
  expect((await loadState(fake({ files: { [DIR + '/state.json']: JSON.stringify(bad) } }).$)).runs).toEqual([runs[0]!])
})
test('a_reload_keeps_only_whole_call_token_counts', async () => {
  dropMemory()
  const f = fake({ files: { [DIR + '/state.json']: JSON.stringify({ runs: [], fails: 0, calls: { ab12cd34: 7, bad: 'x', fraction: 1.5, negative: -1 } }) } })
  expect(await loadState(f.$)).toEqual({ runs: [], fails: 0, calls: { ab12cd34: 7 } })
})
test('a_reload_drops_the_old_segment_repeat_cuts', async () => {
  dropMemory()
  const cuts = [{ kind: 'repeat', key: 'repeat:segment:50:abcd', nth: 2 }, { kind: 'repeat', key: 'repeat:row:50:abcd', nth: 2 }]
  expect((await loadState(fake({ files: { [DIR + '/state.json']: JSON.stringify({ runs: [], fails: 0, cuts }) } }).$)).cuts).toEqual([cuts[1]])
})
test('the_inside_flag_is_read', async () => {
  dropMemory()
  expect((await loadState(fake({ files: { [DIR + '/state.json']: '{"runs":[],"fails":0,"flag":{"inside":true}}' } }).$)).flag).toEqual({ inside: true })
})
test('a_broken_state_file_turns_the_prune_off', async () => {
  dropMemory()
  expect(await loadState(fake({ files: { [DIR + '/state.json']: '{"runs":' } }).$)).toEqual({ runs: [], fails: 0, off: 'state' })
})
test('an_unreadable_state_file_turns_the_prune_off_and_a_failed_move_rejects', async () => {
  dropMemory()
  expect((await loadState(fake({ files: { [DIR + '/state.json']: '{"runs":[],"fails":0}' }, fails: ['read'] }).$)).off).toBe('state')
  dropMemory()
  const f = fake({ fails: ['rename'] })
  await expect(saveState(f.$, { runs: [RUN1], fails: 0 })).rejects.toThrow()
  expect([...f.files.keys()]).toEqual([])
  await expect(nextFile(fake({ fails: ['list'] }).$, DIR)).rejects.toThrow()
})
test('a_failed_write_rejects_and_keeps_the_memory_and_set_memory_holds', async () => {
  dropMemory()
  const f = fake({ writeFails: true })
  await loadState(f.$)
  await expect(saveState(f.$, { runs: [RUN1], fails: 0 })).rejects.toThrow()
  expect((await loadState(f.$)).runs).toEqual([])
  await setMemory(f.$, { runs: [], fails: 2, stopped: 'write' })
  expect(await loadState(f.$)).toEqual({ runs: [], fails: 2, stopped: 'write' })
  await expect(saveState(f.$, { runs: [RUN1], fails: 0 })).rejects.toThrow()
  expect(await loadState(f.$)).toEqual({ runs: [], fails: 2, stopped: 'write' })
})
test('an_unfit_session_id_is_refused', async () => {
  dropMemory()
  const f = fake({ id: 'a/b' })
  await expect(pruneDir(f.$)).rejects.toThrow()
  expect(await loadState(f.$)).toEqual({ runs: [], fails: 0 })
})
test('state_writes_land_in_call_order_and_write_state_leaves_the_memory', async () => {
  dropMemory()
  const f = fake()
  const first = writeState(f.$, { runs: [], fails: 1 })
  const second = saveState(f.$, { runs: [RUN1], fails: 0 })
  await Promise.all([first, second])
  expect(JSON.parse(f.files.get(DIR + '/state.json')!)).toEqual({ runs: [RUN1], fails: 0 })
  const names = f.runs.map(argv => argv[0])
  expect(names).toEqual(['mkdir', 'rename', 'mkdir', 'rename'])
  await writeState(f.$, { runs: [], fails: 2 })
  expect((await loadState(f.$)).runs).toEqual([RUN1])                       // the memory still holds the saved state
})
test('two_saves_at_once_leave_the_file_and_the_memory_on_the_last_one', async () => {
  dropMemory()
  const f = fake()
  const first = saveState(f.$, { runs: [], fails: 1 })
  const second = saveState(f.$, { runs: [RUN1], fails: 2 })
  await Promise.all([first, second])
  expect(JSON.parse(f.files.get(DIR + '/state.json')!)).toEqual({ runs: [RUN1], fails: 2 })
  expect(await loadState(f.$)).toEqual({ runs: [RUN1], fails: 2 })
})
test('the_file_number_follows_the_highest_one', async () => {
  dropMemory()
  expect(await nextFile(fake({ listed: ['p1.md', 'p7.md', 'state.json'] }).$, DIR)).toEqual({ file: DIR + '/p8.md', name: 'p8' })
})

test('a_reload_uses_the_session_copy_only_for_a_missing_or_broken_file', async () => {
  dropMemory()
  const f = fake()
  const state = { runs: [RUN1], fails: 2 }
  await saveState(f.$, state)
  expect(f.kept).toEqual([[{ plugin: 'contextmon', key: 'prune' }, { id: f.s.id, state }, { lasts: 'transcript' }]])
  f.files.delete(DIR + '/state.json')
  f.files.set(DIR + '/p1.md', 'text')
  dropMemory()
  expect(await loadState(f.$)).toEqual(state)
  f.files.set(DIR + '/state.json', '{')
  dropMemory()
  expect(await loadState(f.$)).toEqual(state)
  f.s.id = 'ca-2'
  expect(await loadState(f.$)).toEqual({ runs: [], fails: 0 })
})
test('a_reload_without_the_prune_folder_drops_what_names_its_files', async () => {
  dropMemory()
  const f = fake()
  const file = { key: 'file:a', nth: 0, kind: 'file' as const, note: 'F' }
  const cuts = [file, { key: 'repeat:b', nth: 1, kind: 'repeat' as const }, { key: 'image:c', nth: 0, kind: 'image' as const, note: 'I' }, { ...file, nth: 1, run: 't1' }]
  await saveState(f.$, { runs: [RUN1], fails: 2, stopped: 'write', cuts })
  f.files.clear()
  dropMemory()
  const left = { runs: [], fails: 2, stopped: 'write', cuts: cuts.slice(0, 2) }
  expect(await loadState(f.$)).toEqual(left)
  expect(f.kept.at(-1)).toEqual([{ plugin: 'contextmon', key: 'prune' }, { id: f.s.id, state: left }, { lasts: 'transcript' }])
  dropMemory()
  expect(await loadState(f.$)).toEqual(left)
})
test('a_large_state_keeps_its_oldest_runs_in_the_session_copy', async () => {
  dropMemory()
  const f = fake()
  const big = (n: number) => ({ first: 'a' + n, last: 'b' + n, note: 'x'.repeat(40_000) })
  await saveState(f.$, { runs: [RUN1], fails: 0 })
  const cut = (run: string) => ({ key: 'file:' + run, nth: 0, kind: 'file' as const, note: 'F', run })
  const state = { runs: [big(1), big(2), big(3)], fails: 1, off: 'status 400', cuts: [cut('a3'), cut('a1')] }
  await saveState(f.$, state)
  expect(JSON.parse(f.files.get(DIR + '/state.json')!)).toEqual(state)
  const copy = { ...state, runs: [big(1), big(2)], cuts: [cut('a1')] }
  expect(f.kept.at(-1)).toEqual([{ plugin: 'contextmon', key: 'prune' }, { id: f.s.id, state: copy }, { lasts: 'transcript' }])
  // A lost file reads the copy of the last write, never the one of an older write.
  f.files.delete(DIR + '/state.json')
  f.files.set(DIR + '/p1.md', 'text')
  dropMemory()
  expect(await loadState(f.$)).toEqual(copy)
})
test('a_run_above_the_copy_limit_leaves_the_copy_without_runs', async () => {
  const f = fake()
  const state = { runs: [{ ...RUN1, note: 'x'.repeat(95_000) }], fails: 0 }
  await saveState(f.$, state)
  expect(f.kept).toEqual([[{ plugin: 'contextmon', key: 'prune' }, { id: f.s.id, state: { runs: [], fails: 0 } }, { lasts: 'transcript' }]])
  expect(JSON.parse(f.files.get(DIR + '/state.json')!)).toEqual(state)
})
test('a_cut_above_the_copy_limit_leaves_the_copy_with_its_run', async () => {
  const f = fake()
  const state = { runs: [RUN1], fails: 0, cuts: [{ key: 'file:a', nth: 0, kind: 'file' as const, note: 'x'.repeat(95_000), run: 't1' }] }
  await saveState(f.$, state)
  expect(f.kept).toEqual([[{ plugin: 'contextmon', key: 'prune' }, { id: f.s.id, state: { runs: [], fails: 0, cuts: [] } }, { lasts: 'transcript' }]])
})
test('a_large_cut_of_the_newest_run_takes_only_that_run_from_the_copy', async () => {
  const f = fake()
  const runs = Array.from({ length: 10 }, (_, n) => ({ first: 'a' + n, last: 'b' + n, note: 'N' }))
  const state = { runs, fails: 0, cuts: [{ key: 'file:a', nth: 0, kind: 'file' as const, note: 'x'.repeat(95_000), run: 'a9' }] }
  await saveState(f.$, state)
  expect(f.kept).toEqual([[{ plugin: 'contextmon', key: 'prune' }, { id: f.s.id, state: { runs: runs.slice(0, 9), fails: 0, cuts: [] } }, { lasts: 'transcript' }]])
})
test('a_copy_1_char_above_the_limit_loses_1_run_more_and_is_still_written', async () => {
  const f = fake()
  const cut = { key: 'file:a', nth: 0, kind: 'file' as const, note: 'F', run: 't3' }
  const size = (note: string) => JSON.stringify({ id: f.s.id, state: { runs: [{ ...RUN1, note }], fails: 0, cuts: [] } }).length
  // Without the newer run and its cut the copy is 95,001 chars: the last cut left no comma behind.
  const old = { ...RUN1, note: 'x'.repeat(95_001 - size('')) }
  expect(size(old.note)).toBe(95_001)
  await saveState(f.$, { runs: [old, { first: 't3', last: 't4', note: 'N2' }], fails: 0, cuts: [cut] })
  expect(f.kept).toEqual([[{ plugin: 'contextmon', key: 'prune' }, { id: f.s.id, state: { runs: [], fails: 0, cuts: [] } }, { lasts: 'transcript' }]])
})
test('a_copy_at_the_limit_keeps_its_run', async () => {
  const f = fake()
  const size = (note: string) => JSON.stringify({ id: f.s.id, state: { runs: [{ ...RUN1, note }], fails: 0 } }).length
  const old = { ...RUN1, note: 'x'.repeat(95_000 - size('')) }
  expect(size(old.note)).toBe(95_000)
  await saveState(f.$, { runs: [old, { first: 't3', last: 't4', note: 'x'.repeat(50_000) }], fails: 0 })
  expect(f.kept).toEqual([[{ plugin: 'contextmon', key: 'prune' }, { id: f.s.id, state: { runs: [old], fails: 0 } }, { lasts: 'transcript' }]])
})
test('a_failed_transcript_write_does_not_stop_the_file_write', async () => {
  const f = fake()
  f.$.state.set = async () => { throw new Error('copy failed') }
  const state = { runs: [RUN1], fails: 0 }
  await saveState(f.$, state)
  expect(JSON.parse(f.files.get(DIR + '/state.json')!)).toEqual(state)
})

test('claim_next_skips_a_file_made_between_the_list_and_the_write', async () => {
  const f = fake({ files: { [DIR + '/p1.md']: 'one', [DIR + '/p2.md']: 'two' } })
  const list = f.$.fs.list
  let lists = 0
  f.$.fs.list = (async (dir: string) => {
    const names = await list(dir)
    if (lists++ === 0) f.files.set(DIR + '/p3.md', 'other')
    return names
  }) as typeof list
  expect(await claimNext(f.$, DIR)).toEqual({ file: DIR + '/p4.md', name: 'p4' })
  expect(f.files.get(DIR + '/p3.md')).toBe('other')
  expect(f.files.get(DIR + '/p4.md')).toBe('')
})
test('claim_next_throws_after_5_refused_claims', async () => {
  const f = fake()
  let writes = 0
  f.$.fs.write = (async () => (writes++, { isSet: false, version: 1 })) as never
  await expect(claimNext(f.$, DIR)).rejects.toThrow('contextmon: could not claim a prune file')
  expect(writes).toBe(5)
})
