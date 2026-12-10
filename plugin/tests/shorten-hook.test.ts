import type { ApiContentBlock, On, SessionAppendInput } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { estimateChars } from '../hooks/body'
import type { Config } from '../hooks/config'
import { shorten } from '../hooks/shorten/hook'
import { engine } from './engine'
import { fake } from './fake'
import { GRAFANA_DASHBOARD } from './shorten-fixtures'

const saved = '/h/.claude/contextmon/shorten/ca-1/t1.txt'
const block = (content = GRAFANA_DASHBOARD, tool_use_id = 't1') => ({ type: 'tool_result', tool_use_id, content })
const bash = ($: Engine, command: string, id = 't1') => $.tool.call({ tool: 'Bash', command, tool_use_id: id } as never)
async function append($: Engine, tool: string, content: ApiContentBlock[], origin: SessionAppendInput['origin'] = { kind: 'tool', tool }) {
  const r = await $.session.append({ door: 'tool-result', origin, uuid: 'row', message: { type: 'user', role: 'user', content } })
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

test('a JSON cut saves the full text and a Read counts recovery once', async ($, on) => {
  const b = setup(on, { shortenJson: true })
  on('tool.call', { tool: 'Read' }, () => ({ result: {} }) as never)
  await bash($, 'npm test')
  const [cut] = await append($, 'Bash', [block()])
  expect(cut!.content).toBe(`[shortened: the JSON minified, its whitespace outside strings removed; the original is in ${saved}]\n${JSON.stringify(JSON.parse(GRAFANA_DASHBOARD))}`)
  expect(b.files.get(saved)).toBe(GRAFANA_DASHBOARD)
  expect(b.runs).toContainEqual(['mkdir', '-p', '-m', '700', '--', saved.slice(0, -7)])
  for (let i = 0; i < 2; i++) await $.tool.call({ tool: 'Read', file_path: saved } as never)
  const after = (cut!.content as string).length
  expect(JSON.parse(b.files.get('/h/.claude/contextmon/saved-1970-01-01-ca-1.json')!).shorten['json-min']).toEqual({
    count: 1, before: GRAFANA_DASHBOARD.length, after, tokens: estimateChars(GRAFANA_DASHBOARD.length - after), recovered: 1,
  })
  // A main-session cut credits 1 hour write per token removed; the read back charges 1 per token of the full text.
  expect(JSON.parse(b.files.get('/h/.claude/contextmon/saved-1970-01-01-ca-1.json')!)).toMatchObject({ short: estimateChars(GRAFANA_DASHBOARD.length - after) * 2, shortBack: estimateChars(GRAFANA_DASHBOARD.length) * 2 })
  expect(b.events).toEqual(['shorten', 'shorten-read'])
})

test('shorten passes whole when the save fails', async ($, on) => {
  const b = setup(on, { shortenJson: true }, true)
  await bash($, 'npm test')
  expect(await append($, 'Bash', [block()])).toEqual([block()])
  expect(b.events).toEqual([])
  expect(b.files.size).toBe(0)
})

test('Read results, file views, failures and non-tool origins pass', async ($, on) => {
  const b = setup(on, { shortenJson: true })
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
  const b = setup(on, { shortenJson: true })
  const image = { type: 'image', source: { type: 'base64', data: 'abc' } }
  const small = block('short', 't3')
  const [first, cut, last] = await append($, 'WebFetch', [image, block(GRAFANA_DASHBOARD, 't2'), small])
  expect([first, last]).toEqual([image, small])
  expect(cut!.tool_use_id).toBe('t2')
  expect(cut!.content).not.toBe(GRAFANA_DASHBOARD)
  expect(b.files.get(saved.replace('t1.txt', 't2.txt'))).toBe(GRAFANA_DASHBOARD)
})

test('an unsafe tool id passes without a write', async ($, on) => {
  const b = setup(on, { shortenJson: true })
  const bad = block(GRAFANA_DASHBOARD, '../x')
  expect(await append($, 'WebFetch', [bad])).toEqual([bad])
  expect(b.files.size).toBe(0)
})

test('a cut keeps one text block and joins multiple text blocks', async () => {
  const { $ } = fake({ files: { '/h/.claude/contextmon/config.json': '{"shortenJson":true}' } })
  const part = { type: 'text', text: GRAFANA_DASHBOARD, cache_control: { type: 'ephemeral' } }
  const content = [{ ...block(), content: [part] }, { ...block('', 't2'), content: [part, { type: 'text', text: '' }] }]
  // Inspect the hook's rewrite before session.append normalizes block metadata.
  const row = await shorten($, { door: 'tool-result', origin: { kind: 'tool', tool: 'Glob' }, uuid: 'row', message: { type: 'user', role: 'user', content } })
  const [single, multi] = row.message.content
  expect(typeof multi!.content).toBe('string')
  expect(multi!.content as string).toContain('[shortened:')
  expect(single!.content).toEqual([{ ...part, text: (multi!.content as string).replace('t2.txt', 't1.txt') }])
})
