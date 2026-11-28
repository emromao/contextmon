import { expect, test } from 'claude-code/testing'

import { isToolMessage, planPrune, shortText } from '../hooks/prune'

const u = (text: string, handle: string) => ({ role: 'user' as const, text, toolUses: [], handle })
const a = (text: string, handle: string) => ({ role: 'assistant' as const, text, toolUses: [], handle })
const call = (id: string, tool: string, input: Record<string, unknown>, text: string | undefined, handle: string, say = '') =>
  ({ role: 'assistant' as const, text: say, toolUses: [{ tool_use_id: id, tool, input, ...(text === undefined ? {} : { text }) }], handle })
const res = (id: string, text: string, handle: string, own = '') =>
  ({ role: 'user' as const, text: own, toolUses: [], toolResults: [{ tool_use_id: id, text, isError: false }], handle })
const O = { file: '/c/contextmon/prune/s1/p1.md', name: 'p1', sessionId: 's1', iso: '2026-11-28T00:00:00.000Z' }
const MSGS = [
  u('list xyz', 'h0'),
  call('t1', 'Bash', { command: 'ls -la xyz', description: 'list files in xyz' }, 'a\nb', 'h1', 'I check first.'),
  res('t1', 'a\nb', 'h2'),
  call('t2', 'Read', { file_path: '/w/x.ts' }, 'line1', 'h3'),
  res('t2', 'line1', 'h4', 'also check abc'),
  a('Done: 2 files.', 'h5'),
  u('next', 'h6'),
  call('t3', 'Grep', { pattern: 'foo' }, undefined, 'h7'),
  res('t3', 'hit', 'h8'),
  a('Found.', 'h9'),
]
const FILE = [
  '# contextmon prune p1 · session s1 · 2026-11-28T00:00:00.000Z', '',
  '## text', 'I check first.', '',
  '## r1 Bash: list files in xyz', 'input: {"command":"ls -la xyz","description":"list files in xyz"}', 'output:', 'a', 'b', '',
  '## r2 Read: /w/x.ts', 'input: {"file_path":"/w/x.ts"}', 'output:', 'line1', '',
  '## user text', 'also check abc', '',
  '## r3 Grep: foo', 'input: {"pattern":"foo"}', 'output:', 'hit', '',
].join('\n')
const note = (...lines: string[]) => `<system-reminder>\n${lines.join('\n')}\n</system-reminder>`

test('isToolMessage', () => {
  expect(MSGS.map(isToolMessage)).toEqual([false, true, true, true, true, false, false, true, true, false])
})
test('planPrune: runs become notes, the rest stays as received', () => {
  const p = planPrune(MSGS, O)!
  expect(p.fileText).toBe(FILE)
  expect(p.calls).toBe(3)
  expect(p.messages.length).toBe(7)
  for (const [at, from] of [[0, 0], [3, 5], [4, 6], [6, 9]] as const) expect(p.messages[at]).toBe(MSGS[from])
  expect(p.messages[1]).toEqual({ role: 'user', toolUses: [], text: note('[contextmon prune: 2 tool calls removed here. Full text: /c/contextmon/prune/s1/p1.md]', 'r1 L6-10 Bash: list files in xyz', 'r2 L12-15 Read: /w/x.ts') })
  expect(p.messages[2]).toEqual({ role: 'user', text: 'also check abc', toolUses: [] })
  expect(p.messages[5]).toEqual({ role: 'user', toolUses: [], text: note('[contextmon prune: 1 tool call removed here. Full text: /c/contextmon/prune/s1/p1.md]', 'r3 L20-23 Grep: foo') })
})
test('planPrune: nothing to prune, the estimate, odd output', () => {
  expect(planPrune([u('p', 'h0'), a('x', 'h1')], O)).toBeUndefined()
  expect(planPrune([call('t', 'Bash', {}, 'abcdef', 'h0'), res('t', 'abcdef', 'h1')], O)!.tokens).toBe(2)
  const odd = planPrune([call('t', 'X', { n: 1 }, 'x\n## r9 fake\ny', 'h0'), res('t', 'x\n## r9 fake\ny', 'h1'), call('t2', 'Y', { n: 2 }, 'z', 'h2')], O)!
  expect(odd.messages[0]!.text).toContain('r1 L3-8 X\nr2 L10-13 Y')
  const pending = planPrune([call('t', 'X', { n: 1 }, undefined, 'h0')], O)!
  expect(pending.fileText).toContain('## r1 X\ninput: {"n":1}\noutput:\n\n')
  expect(pending.messages[0]!.text).toContain('r1 L3-6 X')
  const answered = planPrune([call('t', 'AskUserQuestion', { questions: [{ question: 'Which?' }] }, undefined, 'h0'), res('t', 'abc', 'h1')], O)!
  expect(answered.messages[0]!.text).toContain('AskUserQuestion: "Which?" -> abc')
})
test('shortText', () => {
  const s = (tool: string, input: Record<string, unknown>, more: Record<string, unknown> = {}) => shortText({ tool_use_id: 't', tool, input, ...more } as never)
  expect(s('Bash', { command: 'x', description: 'd' })).toBe('d')
  expect(s('Grep', { query: 'q', pattern: 'p', path: '/w' })).toBe('/w')
  expect(s('Bash', { command: 'a\n  b' })).toBe('a b')
  expect(s('Bash', { command: 'x'.repeat(100) })).toBe('x'.repeat(80))
  expect(s('X', { n: 1, description: 7 })).toBe('')
  expect(s('AskUserQuestion', { questions: [{ question: 'Which directory?' }] }, { text: 'answered:\nabc' })).toBe('"Which directory?" -> answered: abc')
  expect(s('AskUserQuestion', { questions: [{ question: 'q'.repeat(300) }] }, { text: 'a' }).length).toBe(200)
  expect(s('Agent', { description: 'scan logs' }, { agentId: 'a1' })).toBe('scan logs (agent a1)')
})
test('planPrune: a result whose call is outside the run keeps its text in the file', () => {
  const p = planPrune([res('t0', 'lost\ntext', 'h0'), a('ok', 'h1')], O)!
  expect(p.fileText).toBe(['# contextmon prune p1 · session s1 · 2026-11-28T00:00:00.000Z', '', '## r1 (result without its call)', 'output:', 'lost', 'text', ''].join('\n'))
  expect(p.messages[0]!.text).toContain('r1 L3-6 (result without its call)')
  expect(p.calls).toBe(1)
  expect(p.tokens).toBe(3)
})
