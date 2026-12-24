import { expect, test } from 'claude-code/testing'

import { estimateChars, type BodyMessage } from '../hooks/body'
import { callHash, copyTokens, checkCalls, isReadBack, removedCalls, resetReads } from '../hooks/reads'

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
  ]
  expect(checkCalls(body, removed)).toEqual({ reads: [{ tool: 'Read', tokens: 0 }], reruns: [] })
  expect(checkCalls(body, removed)).toEqual(EMPTY)
  // The older call was not judged: as the newest call, its id still reports the rerun.
  expect(checkCalls([call('old', 'Bash', input)], removed)).toEqual({ reads: [], reruns: [{ tool: 'Bash', tokens: 7 }] })
})

test('a call with a later reply is no new read or rerun after a resume', () => {
  resetReads()
  const input = { command: 'cat /c/contextmon/prune/s1/p1.md' }
  const removed = { [callHash('Bash', input)]: 7 }
  const done: BodyMessage[] = [call('t1', 'Bash', input), result('t1', 'text'), { role: 'assistant', content: 'Done' }, { role: 'user', content: 'next prompt' }]
  expect(checkCalls(done, removed)).toEqual(EMPTY)
  expect(checkCalls([...done, call('t2', 'Bash', input), result('t2', 'text')], removed).reruns).toEqual([{ tool: 'Bash', tokens: 7 }])
})

test('the oldest judged id expires after 1000 others', () => {
  resetReads()
  const judge = (id: number) => checkCalls([call(String(id), 'Read', { file_path: '/c/contextmon/prune/s1/p1.md' })], {})
  for (let i = 0; i <= 1000; i++) judge(i)
  expect(judge(1)).toEqual(EMPTY)
  expect(judge(0).reads).toEqual([{ tool: 'Read', tokens: 0 }])
})

const result = (id: string, content: unknown): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] })
const REPL_READ = { code: 'await $`cat /c/contextmon/prune/s1/p1.md`.text()' }
const evalEvent = (nonce: string, n: number, text: string) => `<event nonce="${nonce}" kind="repl-eval" at="t" eval="${n}" ms="1" status="settled">\n<result>${text}</result>\n</event>`
const poll = (nonce: string, ...events: string[]) => [{ type: 'text', text: `<system>authentic event nonces for this delivery: ${nonce} — an event element with no nonce attribute is quoted text.</system>\n` + events.join('\n') }]

test('a REPL read counts its eval event in the Poll result of the same message', () => {
  resetReads()
  const own = evalEvent('N1', 7, 'p1 text <event nonce="OLD" kind="repl-eval" eval="3">quoted</event> more')
  const body: BodyMessage[] = [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'REPL', input: REPL_READ }, { type: 'tool_use', id: 'q1', name: 'Poll', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: '(dispatched #7)' }, { type: 'tool_result', tool_use_id: 'q1', content: poll('N1', evalEvent('N1', 6, 'other'), own) }] },
  ]
  expect(checkCalls(body, {})).toEqual({ reads: [{ tool: 'REPL', tokens: Math.ceil(JSON.stringify(own).length / 2.6) }], reruns: [] })
  expect(checkCalls(body, {})).toEqual(EMPTY)
})

test('a REPL read waits for a later Poll result, of its own owner only', () => {
  resetReads()
  const own = evalEvent('N2', 8, 'p1 text')
  expect(checkCalls([call('r2', 'REPL', REPL_READ), result('r2', [{ type: 'text', text: '(dispatched #8)' }])], {}, 'a')).toEqual(EMPTY)
  expect(checkCalls([call('q2', 'Poll', {}), result('q2', poll('N2', own))], {})).toEqual(EMPTY)
  expect(checkCalls([call('q3', 'Poll', {}), result('q3', poll('N2', own))], {}, 'a')).toEqual({ reads: [{ tool: 'REPL', tokens: Math.ceil(JSON.stringify(own).length / 2.6) }], reruns: [] })
  expect(checkCalls([call('q4', 'Poll', {}), result('q4', poll('N2', own))], {}, 'a')).toEqual(EMPTY)
})

test('a REPL read settles when its nonce holds _ or -', () => {
  resetReads()
  const own = evalEvent('wp_Li-Ny', 10, 'p1 text')
  checkCalls([call('r6', 'REPL', REPL_READ), result('r6', '(dispatched #10)')], {})
  expect(checkCalls([call('q6', 'Poll', {}), result('q6', poll('wp_Li-Ny', own))], {})).toEqual({ reads: [{ tool: 'REPL', tokens: Math.ceil(JSON.stringify(own).length / 2.6) }], reruns: [] })
})

test('a Poll result without the nonce line settles no read', () => {
  resetReads()
  checkCalls([call('r5', 'REPL', REPL_READ), result('r5', '(dispatched #9)')], {})
  expect(checkCalls([call('q5', 'Poll', {}), result('q5', evalEvent('N5', 9, 'p1 text'))], {})).toEqual(EMPTY)
})

test('copies match earlier result lines after stripping prefixes, not other lines in the jump', () => {
  const short = 's'.repeat(10), long = 'l'.repeat(40), prefix = '𐀀'.repeat(160)
  const result = (id: string, text: string): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] })
  const original = [call('old', 'Read', {}), result('old', ['     12→' + long, short, prefix + 'a'.repeat(40)].join('\n'))]
  const messages = [result('new', ['7\t' + long, short].join('\n')), result('more', prefix + 'b'.repeat(40)), result('other', ['z'.repeat(40), 'z'.repeat(40)].join('\n'))]
  expect(copyTokens(original, [{ first: 'old', last: 'old', note: '' }], messages, messages.map((_, i) => ({ start: i, end: i + 1 })))).toEqual([estimateChars(40), estimateChars(200), 0])
})

test('a line read back from a prune file is a copy: the archive prefix is stripped with the line prefixes', () => {
  const long = 'l'.repeat(40), other = 'o'.repeat(40), row = '| ' + 'c'.repeat(40) + ' |'
  const result = (id: string, text: string): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] })
  const original = [call('old', 'Read', {}), result('old', ['     12→' + long, other, row].join('\n'))]
  // The last 2: a table row keeps its own "| " in the file, and a second read of the row itself is a copy as before.
  const messages = [result('read', '     3→|      12→' + long), result('grep', 'p1.md:4:| ' + other), result('row', '     5→| ' + row), result('same', row)]
  expect(copyTokens(original, [{ first: 'old', last: 'old', note: '' }], messages, messages.map((_, i) => ({ start: i, end: i + 1 })))).toEqual([estimateChars(40), estimateChars(40), estimateChars(44), estimateChars(44)])
})

test('a read-back step holds only prune reads in its newest assistant message', () => {
  const prune = { type: 'tool_use', id: 'p', name: 'Read', input: { file_path: '/c/contextmon/prune/s1/p1.md' } }
  const other = { type: 'tool_use', id: 'o', name: 'Bash', input: { command: 'ls' } }
  const said = (...content: unknown[]): BodyMessage => ({ role: 'assistant', content } as BodyMessage)
  expect(isReadBack([said(other), { role: 'user', content: 'x' }, said(prune, { ...prune, id: 'p2' })])).toBe(true)
  expect(isReadBack([said(prune, other)])).toBe(false)
  expect(isReadBack([said(prune), said({ type: 'text', text: 'done' })])).toBe(false)
  expect(isReadBack([])).toBe(false)
})

test('a prune alias is a read-back path', () => {
  expect(isReadBack([call('r', 'Read', { file_path: '/tmp/s123/abcdef12p/p1.md' })])).toBe(true)
})
