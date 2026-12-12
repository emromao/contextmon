import { expect, test } from 'claude-code/testing'
import { blocksOf, countMarks, engineMark, estimate, findRun, isFinished, isFresh, isRider, isToolMessage, keptBlocks, markTarget, parseBody, runsIn, setMark, shapeOf, startsWithThinking, turnsOf, type BodyMessage } from '../hooks/body'

const u = (text: string): BodyMessage => ({ role: 'user', content: [{ type: 'text', text }] })
const a = (text: string): BodyMessage => ({ role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text }] })
const call = (id: string, say = ''): BodyMessage => ({ role: 'assistant', content: [...(say ? [{ type: 'text', text: say }] : []), { type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] })
const res = (id: string, own = ''): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'out ' + id }] }, ...(own ? [{ type: 'text', text: own }] : [])] })
const sys = (text = 'note'): BodyMessage => ({ role: 'system', content: text })
const rem = (): BodyMessage => u('<system-reminder>\nx\n</system-reminder>')
const NONE = new Set<number>()
//            0        1      2          3         4      5          6         7      8       9          10         11                    12       13
const MSGS = [u('p1'), sys(), call('t1'), res('t1'), sys(), call('t2'), res('t2'), rem(), a('A1'), u('p2'), call('t3'), res('t3', 'also abc'), a('A2'), u('p3')]

test('a copied note mark keeps mixed lifetimes in order', () => {
  const long = { type: 'ephemeral', ttl: '1h' }, short = { type: 'ephemeral', ttl: '5m' }
  const messages = [u('p'), u('note'), u('a'), u('b'), u('tail')]
  setMark(messages, 3, long)
  setMark(messages, 4, short)
  const system = [{ type: 'text', cache_control: long }]
  setMark(messages, 1, engineMark({ system, messages }))
  expect(messages.flatMap(m => blocksOf(m).flatMap(b => b.cache_control ? [b.cache_control] : []))).toEqual([long, long, short])
  messages.push(u('after'))
  setMark(messages, 5, engineMark({ system, messages }))
  expect(blocksOf(messages[5]!)[0]!.cache_control).toEqual(short)
})

test('parse_body_takes_only_a_messages_object', () => {
  expect(parseBody('{"messages":[{"role":"user","content":"x"}],"model":"m"}')?.messages.length).toBe(1)
  for (const bad of ['', 'x', '[]', '{}', '{"messages":3}', '{"messages":[{"role":1,"content":"x"}]}', '{"messages":[{"role":"user","content":3}]}']) expect(parseBody(bad)).toBeUndefined()
})
test('string_content_is_read_as_one_text_block', () => {
  expect(blocksOf(sys('abc'))).toEqual([{ type: 'text', text: 'abc' }])
})
test('tool_messages_riders_and_thinking', () => {
  expect(MSGS.map(isToolMessage)).toEqual([false, false, true, true, false, true, true, false, false, false, true, true, false, false])
  expect(MSGS.map(isRider)).toEqual([false, true, false, false, true, false, false, true, false, false, false, false, false, false])
  expect([a('A'), call('t1'), u('p')].map(startsWithThinking)).toEqual([true, false, false])
  expect(isRider(u('  \n<system-reminder>x</system-reminder>'))).toBe(true)
})
test('turns_start_at_a_prompt_and_skip_notes', () => {
  expect(turnsOf(MSGS, NONE)).toEqual([{ start: 0, end: 9 }, { start: 9, end: 13 }, { start: 13, end: 14 }])
  expect(turnsOf(MSGS, new Set([9]))).toEqual([{ start: 0, end: 13 }, { start: 13, end: 14 }])
})
test('a_finished_turn_ends_with_an_answer_and_a_fresh_turn_holds_only_riders', () => {
  expect(turnsOf(MSGS, NONE).map(t => isFinished(MSGS, t))).toEqual([true, true, false])
  expect(isFinished([u('p'), call('t1'), res('t1'), sys()], { start: 0, end: 4 })).toBe(false)
  expect(isFinished([u('p'), a('A'), sys()], { start: 0, end: 3 })).toBe(true)
  expect(isFresh(MSGS, { start: 13, end: 14 })).toBe(true)
  expect(isFresh([u('p'), sys(), rem()], { start: 0, end: 3 })).toBe(true)
  expect(isFresh(MSGS, { start: 9, end: 13 })).toBe(false)
})
test('a_run_takes_its_riders_and_ends_after_the_last_result', () => {
  expect(runsIn(MSGS, { start: 0, end: 9 }, NONE)).toEqual([{ start: 2, end: 8 }])
  expect(runsIn(MSGS, { start: 9, end: 13 }, NONE)).toEqual([{ start: 10, end: 12 }])
  expect(runsIn([u('p'), call('t1'), res('t1'), call('t2')], { start: 0, end: 4 }, NONE)).toEqual([{ start: 1, end: 3 }])
  expect(runsIn([u('p'), call('t1'), res('t1'), rem(), call('t2'), res('t2')], { start: 0, end: 6 }, new Set([3]))).toEqual([{ start: 1, end: 3 }, { start: 4, end: 6 }])
})
test('an_unpaired_sequence_is_no_run', () => {
  expect(runsIn([u('p'), call('t1'), res('t9'), a('A')], { start: 0, end: 4 }, NONE)).toEqual([])
})
test('a_sequence_with_an_unknown_block_type_is_no_run', () => {
  const odd: BodyMessage = { role: 'assistant', content: [{ type: 'server_tool_use', id: 's1', name: 'web_search', input: {} }, { type: 'tool_use', id: 't1', name: 'Bash', input: {} }] }
  expect(runsIn([u('p'), odd, res('t1'), a('A')], { start: 0, end: 4 }, NONE)).toEqual([])
  const pic: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }, { type: 'image', source: {} }] }
  expect(runsIn([u('p'), call('t1'), pic, a('A')], { start: 0, end: 4 }, NONE)).toEqual([])
  expect(findRun([u('p'), call('t1'), pic, a('A')], 't1', 't1')).toBeUndefined()      // a stored run is checked by the same list
})
test('a_turn_that_ends_in_thinking_alone_or_in_an_empty_message_is_not_finished', () => {
  const think: BodyMessage = { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }] }
  expect(isFinished([u('p'), call('t1'), res('t1'), think], { start: 0, end: 4 })).toBe(false)
  expect(isFinished([u('p'), { role: 'assistant', content: [] }], { start: 0, end: 2 })).toBe(false)
  expect(isFinished([u('p'), { role: 'assistant', content: '  ' }], { start: 0, end: 2 })).toBe(false)
  expect(isFinished([u('p'), { role: 'assistant', content: 'A' }], { start: 0, end: 2 })).toBe(true)
})
test('find_run_by_its_first_and_last_id', () => {
  expect(findRun(MSGS, 't1', 't2')).toEqual({ start: 2, end: 8 })
  expect(findRun(MSGS, 't3', 't3')).toEqual({ start: 10, end: 12 })
  expect(findRun(MSGS, 't1', 't3')).toBeUndefined()
  expect(findRun(MSGS, 't1', 'gone')).toBeUndefined()
  expect(findRun(MSGS, 't2', 't1')).toBeUndefined()
})
test('find_run_checks_the_pairs_again', () => {
  expect(findRun([u('p'), call('t1'), res('t9'), call('t2'), res('t2'), a('A')], 't1', 't2')).toBeUndefined()
})
test('kept_text_riders_and_the_estimate', () => {
  expect(keptBlocks(MSGS, { start: 10, end: 12 })).toEqual([{ type: 'text', text: 'also abc' }])
  expect(keptBlocks(MSGS, { start: 2, end: 8 })).toEqual([])
  expect(estimate(MSGS, { start: 0, end: 1 })).toBe(Math.ceil(JSON.stringify(MSGS[0]).length / 2.6))
})
test('the_estimate_counts_an_image_as_image_tokens', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(450_000) } }
  const shot: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [image] }] }
  const empty: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ ...image, source: { ...image.source, data: '' } }] }] }
  // The 450,000 chars count 1600, not 173,077; the key "data": goes with them.
  expect(Math.abs(estimate([call('t1'), shot], { start: 0, end: 2 }) - estimate([call('t1'), empty], { start: 0, end: 2 }) - 1600)).toBeLessThan(5)
})
test('a scoped system mark reaches a message without its scope', () => {
  const scoped = { type: 'ephemeral', ttl: '1h', scope: 'global' }
  const messages = [u('p'), u('note')]
  setMark(messages, 1, engineMark({ system: [{ type: 'text', text: 's', cache_control: scoped }], messages }))
  expect(blocksOf(messages[1]!)[0]!.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
})
test('marks_are_counted_and_the_engine_mark_is_the_last_one', () => {
  const mark = { type: 'ephemeral', ttl: '1h' }
  const marked: BodyMessage = { role: 'user', content: [{ type: 'text', text: 'x', cache_control: mark }] }
  const body = { system: [{ type: 'text', text: 's', cache_control: mark }, { type: 'text', text: 's2', cache_control: mark }], tools: [{ name: 't' }], messages: [u('p'), marked, sys()] }
  expect(countMarks(body)).toBe(3)
  expect(engineMark(body)).toEqual(mark)
  expect(engineMark({ messages: [u('p')] })).toBeUndefined()
})
test('set_mark_skips_empty_string_content_thinking_and_empty_text_and_copies', () => {
  const blocks: BodyMessage = { role: 'system', content: [{ type: 'text', text: 'blocks' }] }
  const msgs = [u('p'), blocks, sys('')]
  expect(markTarget(msgs, 2)).toBe(1)
  expect(setMark(msgs, 2, { type: 'ephemeral' })).toBe(1)
  expect(msgs[2]).toEqual(sys(''))
  expect(msgs[1]).not.toBe(blocks)                       // a copy replaced the entry
  expect(blocks.content).toEqual([{ type: 'text', text: 'blocks' }])
  expect((msgs[1]!.content as { cache_control?: unknown }[])[0]!.cache_control).toEqual({ type: 'ephemeral' })
  const think: BodyMessage[] = [u('p'), { role: 'assistant', content: [{ type: 'text', text: 'A' }, { type: 'text', text: '' }, { type: 'thinking', thinking: 't', signature: 's' }] }]
  expect(setMark(think, 1, {})).toBe(1)
  expect((think[1]!.content as object[]).map(b => 'cache_control' in b)).toEqual([true, false, false])
  expect(markTarget([sys('')], 0)).toBeUndefined()
  expect(markTarget(msgs, -1)).toBeUndefined()
  expect(setMark([sys('')], 0, {})).toBeUndefined()
})
test('a_string_message_can_hold_the_mark', () => {
  const MARK = { type: 'ephemeral', ttl: '1h' }
  const messages = [sys('S')]
  expect(markTarget(messages, 0)).toBe(0)
  setMark(messages, 0, MARK)
  expect(messages[0]!.content).toEqual([{ type: 'text', text: 'S', cache_control: MARK }])
  expect(markTarget([u('a'), sys('')], 1)).toBe(0)
})
test('the_shape_of_a_body_holds_names_and_counts_only', () => {
  const last: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'secret', cache_control: {} }] }
  expect(shapeOf({ model: 'm', system: [{ type: 'text', text: 's', cache_control: {} }], messages: [u('p'), sys(), call('t1'), last] }))
    .toEqual({ keys: 'messages,model,system', roles: 'uscr', riders: '1/34', blocks: 'text:2,tool_result:1,tool_use:1', marks: 's1,t0,3.0', model: 'm', tools: '-', system: '1' })
})
test('a_top_level_cache_control_counts_as_a_mark', () => {
  expect(countMarks({ cache_control: {}, system: [{ type: 'text', text: 's', cache_control: {} }], messages: [u('p')] })).toBe(2)
})
