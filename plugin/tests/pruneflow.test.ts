import { expect, mock, test, type Engine } from 'claude-code/testing'

import { SKIP_TEXT } from '../hooks/pruneflow'
import { engine, typed } from './engine'

const u = (text: string, handle: string) => ({ role: 'user' as const, text, toolUses: [], handle })
const MSGS = [
  u('list xyz', 'h0'),
  { role: 'assistant' as const, text: '', toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: { command: 'ls' }, text: 'a' }], handle: 'h1' },
  { role: 'user' as const, text: '', toolUses: [], toolResults: [{ tool_use_id: 't1', text: 'a', isError: false }], handle: 'h2' },
  { role: 'assistant' as const, text: 'Done.', toolUses: [], handle: 'h3' },
]
const DIR = '/h/.claude/contextmon/prune/ca-1'
const prune = ($: Engine, more: Record<string, unknown> = {}) =>
  $.session.compact({ trigger: 'manual', instructions: ' contextmon-prune ', messages: MSGS, ...more } as never) as unknown as Promise<{ messages?: { handle?: string; text: string }[]; skip?: string }>
const ran = (b: { runs: string[][] }, line: string) => b.runs.some(argv => argv.join(' ') === line)

test('marker_run_answers_without_core_and_keeps_the_suggestion_state', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { marks: new Map<string, unknown>([['ca-1', { armed: 30 }], ['gate:ca-1', 25]]) })
  const r = await prune($)
  await clock.settle()
  expect(r.messages!.map(m => m.handle)).toEqual(['h0', undefined, 'h3'])
  expect(r.messages![1]!.text).toContain(`Full text: ${DIR}/p1.md]\nr1 L3-6 Bash: ls`)
  expect(b.files.get(`${DIR}/p1.md`)!.startsWith('# contextmon prune p1 · session ca-1 · ')).toBe(true)
  expect(ran(b, `mkdir -p -m 700 -- /h/.claude/contextmon/prune ${DIR}`)).toBe(true)
  expect(b.compacts).toEqual([])
  expect(b.events).toEqual(['prune'])
  expect(b.marks.get('ca-1')).toEqual({ armed: 30 })
  expect(b.marks.get('gate:ca-1')).toBe(25)
})
test('the_file_number_is_the_first_free_one', async ($, on) => {
  mock.clock(on)
  const b = engine(on, { listed: ['p1.md', 'p7.md', 'x.md'] })
  await prune($)
  expect([...b.files.keys()]).toEqual([`${DIR}/p8.md`])
})
test('each_skip_changes_nothing', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { marks: new Map<string, unknown>([['pending:ca-1', { tokens: 1 }]]) })
  expect(await prune($)).toEqual({ skip: SKIP_TEXT.pending })
  b.marks.delete('pending:ca-1')
  expect(await prune($, { messages: [MSGS[0], MSGS[3]] })).toEqual({ skip: SKIP_TEXT.nothing })
  expect(await prune($, { messages: Array.from({ length: 4096 }, () => MSGS[1]) })).toEqual({ skip: SKIP_TEXT.size })
  b.s.id = 'a/b'
  expect(await prune($)).toEqual({ skip: SKIP_TEXT.error })
  await clock.settle()
  expect(b.files.size).toBe(0)
  expect(b.runs.some(argv => argv[0] === 'mkdir')).toBe(false)
  expect(b.compacts).toEqual([])
  expect(b.events).toEqual(['prune-skip', 'prune-skip', 'prune-skip', 'prune-skip'])
})
test('a_running_agent_skips', async ($, on) => {
  mock.clock(on)
  engine(on, { agents: [{ status: 'running' }] })
  expect(await prune($)).toEqual({ skip: SKIP_TEXT.busy })
})
test('a_failed_write_skips_and_removes_the_file', async ($, on) => {
  mock.clock(on)
  const b = engine(on, { writeFails: true })
  expect(await prune($)).toEqual({ skip: SKIP_TEXT.write })
  expect(ran(b, `rm -f -- ${DIR}/p1.md`)).toBe(true)
  expect(b.compacts).toEqual([])
})
test('any_other_compaction_takes_the_old_path', async ($, on) => {
  mock.clock(on)
  const b = engine(on, { marks: new Map<string, unknown>([['ca-1', { armed: 30 }]]) })
  await prune($, { instructions: 'contextmon-prune please' })
  await prune($, { agentId: 'a1', trigger: 'auto' })
  expect(b.compacts.length).toBe(2)
  expect(b.files.size).toBe(0)
  expect(b.marks.get('ca-1')).toBe('idle')
})
test('an_absent_context_reading_without_a_prune_reads_as_0_percent_as_before', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { noReading: true, marks: new Map<string, unknown>([['ca-1', { armed: 30 }]]) })
  await $.prompt.submit(typed())
  await clock.settle()
  expect(b.marks.get('ca-1')).toBe('idle')
})
test('an_absent_context_reading_after_a_prune_changes_no_state_until_a_reading_comes', async ($, on) => {
  const clock = mock.clock(on)
  const o = { noReading: true, pct: 25, marks: new Map<string, unknown>([['ca-1', { armed: 30 }]]) }
  const b = engine(on, o)
  await prune($)
  await $.prompt.submit(typed())
  await clock.settle()
  expect(b.marks.get('ca-1')).toEqual({ armed: 30 })
  expect(b.reminders()).toBe(0)
  expect(b.events).toEqual(['prune'])
  // The first reading ends it: from then on an absent reading is 0 % again.
  o.noReading = false
  await $.prompt.submit(typed())
  o.noReading = true
  await $.prompt.submit(typed())
  await clock.settle()
  expect(b.marks.get('ca-1')).toBe('idle')
})
