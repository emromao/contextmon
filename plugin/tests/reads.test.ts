import { expect, test } from 'claude-code/testing'

import type { BodyMessage } from '../hooks/body'
import { callHash, checkCalls, removedCalls, resetReads } from '../hooks/reads'

function call(id: string, name: string, input: unknown): BodyMessage {
  return { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }
}

const EMPTY = { reads: [], reruns: [] }

test('a prune read is judged once until the ids are reset', () => {
  resetReads()
  const body = [call('r1', 'Read', { file_path: '/c/contextmon/prune/s1/p1.md' })]
  expect(checkCalls(body, {})).toEqual({ reads: [{ tool: 'Read', tokens: 0 }], reruns: [] })
  expect(checkCalls(body, {})).toEqual(EMPTY)
  resetReads()
  expect(checkCalls(body, {})).toEqual({ reads: [{ tool: 'Read', tokens: 0 }], reruns: [] })
})

test('removed calls record input and result tokens and match reruns by tool and input', () => {
  resetReads()
  const input = { command: 'ls' }
  const content = 'out t1'
  const body: BodyMessage[] = [
    call('t1', 'Bash', input),
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] },
    call('outside', 'Bash', { command: 'pwd' }),
  ]
  const hash = callHash('Bash', input)
  expect(/^[0-9a-f]{8}$/.test(hash)).toBe(true)
  const tokens = Math.ceil((JSON.stringify(input).length + JSON.stringify(content).length) / 2.6)
  const removed = removedCalls(body, [{ start: 0, end: 2 }])
  expect(removed).toEqual({ [hash]: tokens })
  expect(checkCalls([call('t2', 'Bash', input)], removed)).toEqual({ reads: [], reruns: [{ tool: 'Bash', tokens }] })
  expect(checkCalls([call('t3', 'Bash', { command: 'ls -l' })], removed)).toEqual(EMPTY)
  expect(checkCalls([call('t4', 'Other', input)], removed)).toEqual(EMPTY)
})

test('removed calls with empty input do not count as reruns', () => {
  resetReads()
  const body = [call('t1', 'Tool', {})]
  const removed = removedCalls(body, [{ start: 0, end: 1 }])
  expect(checkCalls([call('t2', 'Tool', {})], removed)).toEqual(EMPTY)
})

test('only the newest assistant message with calls is judged', () => {
  resetReads()
  const input = { command: 'ls' }
  const removed = { [callHash('Bash', input)]: 7 }
  const body: BodyMessage[] = [
    call('old', 'Bash', input),
    call('new', 'Read', { file_path: '/c/contextmon/prune/s1/p1.md' }),
    { role: 'assistant', content: 'Done' },
  ]
  expect(checkCalls(body, removed)).toEqual({ reads: [{ tool: 'Read', tokens: 0 }], reruns: [] })
  expect(checkCalls(body, removed)).toEqual(EMPTY)
  // The older call was not judged: as the newest call, its id still reports the rerun.
  expect(checkCalls([call('old', 'Bash', input)], removed)).toEqual({ reads: [], reruns: [{ tool: 'Bash', tokens: 7 }] })
})

test('the oldest judged id expires after 1000 others', () => {
  resetReads()
  const judge = (id: number) => checkCalls([call(String(id), 'Read', { file_path: '/c/contextmon/prune/s1/p1.md' })], {})
  for (let i = 0; i <= 1000; i++) judge(i)
  expect(judge(1)).toEqual(EMPTY)
  expect(judge(0).reads).toEqual([{ tool: 'Read', tokens: 0 }])
})
