import type { ApiContentBlock, On, SessionAppendInput } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { estimateChars } from '../hooks/body'
import { parseConfig, type Config } from '../hooks/config'
import { engine } from './engine'
import { GRAFANA_DASHBOARD, JOURNALCTL } from './shorten-fixtures'

const saved = '/h/.claude/contextmon/shorten/ca-1/t1.txt'
const block = (content = JOURNALCTL, tool_use_id = 't1') => ({ type: 'tool_result', tool_use_id, content })
const bash = ($: Engine, command: string, id = 't1') => $.tool.call({ tool: 'Bash', command, tool_use_id: id } as never)
async function append($: Engine, tool: string, content: ApiContentBlock[], origin: SessionAppendInput['origin'] = { kind: 'tool', tool }, agentId?: string) {
  const r = await $.session.append({ door: 'tool-result', origin, agentId, uuid: 'row', message: { type: 'user', role: 'user', content } })
  return r.message!.content
}
function setup(on: On, config?: Partial<Config>, writeFails = false) {
  on('fs.write', { ifVersion: 0 }, (_, e) => {
    if (writeFails) throw new Error('write failed')
    const isSet = !b.files.has(e.path)
    if (isSet) b.files.set(e.path, e.text)
    return { value: { isSet, version: 1 } }
  })
  const b = engine(on, { config })
  on('clock.now', () => ({ value: 0 }))
  return b
}

test('shorten off by default passes every row', async ($, on) => {
  const b = setup(on)
  await bash($, 'npm test')
  expect(await append($, 'Bash', [block()])).toEqual([block()])
  expect(b.files.size).toBe(0)
  expect(b.runs).toEqual([])
})

test('a log cut saves the full text and a Read counts recovery once', async ($, on) => {
  const b = setup(on, { shortenLevel: 'medium' })
  on('tool.call', { tool: 'Read' }, () => ({ result: {} }) as never)
  await bash($, 'npm test')
  const [cut] = await append($, 'Bash', [block()])
  expect(cut!.content).toContain(saved)
  expect(b.files.get(saved)).toBe(JOURNALCTL)
  expect(b.runs).toContainEqual(['mkdir', '-p', '-m', '700', '--', saved.slice(0, -7)])
  for (let i = 0; i < 2; i++) await $.tool.call({ tool: 'Read', file_path: saved } as never)
  const after = (cut!.content as string).length
  expect(JSON.parse(b.files.get('/h/.claude/contextmon/saved-1970-01-01-ca-1.json')!).shorten.log).toEqual({
    count: 1, before: JOURNALCTL.length, after, tokens: estimateChars(JOURNALCTL.length - after), recovered: 1,
  })
  expect(b.events).toEqual(['shorten', 'shorten-read'])
})

test('a log-shaped Bash file view can use an explicit log switch alone', async ($, on) => {
  setup(on, { shortenLogs: true })
  await bash($, 'cat build.log')
  expect((await append($, 'Bash', [block()]))[0]!.content).toContain(saved)
})

test('shorten passes whole when the save fails', async ($, on) => {
  const b = setup(on, { shortenLevel: 'medium' }, true)
  await bash($, 'npm test')
  expect(await append($, 'Bash', [block()])).toEqual([block()])
  expect(b.events).toEqual([])
  expect(b.files.size).toBe(0)
})

test('Read results, non-log file views, unsafe failures and non-tool origins pass', async ($, on) => {
  const b = setup(on, { shortenLevel: 'max' })
  expect(await append($, 'Read', [block()])).toEqual([block()])
  await bash($, 'cat file.json')
  const json = block(GRAFANA_DASHBOARD)
  expect(await append($, 'Bash', [json])).toEqual([json])
  await bash($, 'npm test')
  const failed = { ...block(), is_error: true }
  expect(await append($, 'Bash', [failed])).toEqual([failed])
  expect(await append($, 'Glob', [json], { kind: 'engine' })).toEqual([json])
  expect(b.files.size).toBe(0)
})

test('only the long text result changes in a mixed row, in place', async ($, on) => {
  const b = setup(on, { shortenLevel: 'medium' })
  const image = { type: 'image', source: { type: 'base64', data: 'abc' } }
  const small = block('short', 't3')
  const [first, cut, last] = await append($, 'WebFetch', [image, block(GRAFANA_DASHBOARD, 't2'), small])
  expect([first, last]).toEqual([image, small])
  expect(cut!.tool_use_id).toBe('t2')
  expect(cut!.content).not.toBe(GRAFANA_DASHBOARD)
  expect(b.files.get(saved.replace('t1.txt', 't2.txt'))).toBe(GRAFANA_DASHBOARD)
})

test('an unsafe tool id passes without a write', async ($, on) => {
  const b = setup(on, { shortenLevel: 'max' })
  const bad = block(JOURNALCTL, '../x')
  expect(await append($, 'WebFetch', [bad])).toEqual([bad])
  expect(b.files.size).toBe(0)
})

const poll = '<system>authentic event nonces for this delivery: n — note</system>\n<event nonce="n" kind="repl-eval">\n' + 'x'.repeat(30000) + '\n</event>'

test('Poll passes whole by default, including at high level', async ($, on) => {
  setup(on)
  expect(await append($, 'Poll', [block(poll)])).toEqual([block(poll)])
  expect(parseConfig('{"shortenLevel":"high"}').shortenRepl).toBe(false)
})

test('Poll saves the full result and records the subagent', async ($, on) => {
  const b = setup(on, { shortenRepl: true })
  expect((await append($, 'Poll', [block(poll)], undefined, 'worker'))[0]!.content).toContain(saved)
  expect(b.files.get(saved)).toBe(poll)
  expect(b.events).toEqual(['shorten'])
  const event = JSON.parse(b.runs.find(argv => argv.at(-1)?.includes('"event":"shorten"'))!.at(-1)!)
  expect([event.reason, event.agent]).toEqual(['repl', 'worker'])
})

test('a REPL recovery exempts Poll until the next script', async ($, on) => {
  setup(on, { shortenRepl: true })
  on('tool.call', { tool: 'REPL' }, () => ({ result: {} }) as never)
  await $.tool.call({ tool: 'REPL', code: JSON.stringify(saved) } as never)
  expect(await append($, 'Poll', [block(poll)])).toEqual([block(poll)])
  await $.tool.call({ tool: 'REPL', code: '42' } as never)
  expect((await append($, 'Poll', [block(poll)]))[0]!.content).toContain(saved)
})

test('a direct REPL result passes whole by default', async ($, on) => {
  const big = 'x'.repeat(30000)
  setup(on)
  expect(await append($, 'REPL', [block(big)])).toEqual([block(big)])
})

test('a script that reads a prune file passes whole', async ($, on) => {
  setup(on, { shortenRepl: true })
  on('tool.call', { tool: 'REPL' }, () => ({ result: {} }) as never)
  expect((await append($, 'REPL', [block('x'.repeat(30000))]))[0]!.content).toContain(saved)
  await $.tool.call({ tool: 'REPL', code: 'read("/h/.claude/contextmon/prune/ca-1/p1.md")' } as never)
  expect(await append($, 'Poll', [block(poll)])).toEqual([block(poll)])
})
