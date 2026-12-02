import { expect, test } from 'claude-code/testing'

import { addSaved, bodyTokens, parseSaved, readSaved, savedTable } from '../hooks/saved'
import { fake } from './fake'

const DAY = 86_400_000

test('bodyTokens: an image counts 1600, the rest by length', () => {
  const image = '"data":"' + 'A'.repeat(4000) + '"'
  expect(bodyTokens('x'.repeat(26))).toBe(10)
  expect(bodyTokens(image)).toBe(1600 + 1)
})
test('parseSaved: a torn or foreign file counts 0', () => {
  expect(parseSaved('{"sent":5,"removed":-1,"rerun":"x"')).toEqual({ sent: 0, removed: 0, rewrite: 0, rerun: 0 })
  expect(parseSaved('{"sent":5,"removed":-1,"rerun":"x"}')).toEqual({ sent: 5, removed: 0, rewrite: 0, rerun: 0 })
})
test('addSaved adds to the file of the day; readSaved sums 1, 7 and 30 days and removes files past 30', async () => {
  const dir = '/h/.claude/contextmon'
  const f = fake({ files: {
    [dir + '/saved-1970-01-02-old.json']: '{"sent":1000,"removed":1000}',
    [dir + '/saved-1969-12-01-gone.json']: '{"sent":1}',
    [dir + '/config.json']: '{}',
  } })
  f.clock.ms = 10 * DAY
  await addSaved(f.$, { sent: 300, removed: 100 })
  await addSaved(f.$, { rewrite: 50, rerun: 7 })
  expect(parseSaved(f.files.get(dir + '/saved-1970-01-11-ca-1.json')!)).toEqual({ sent: 300, removed: 100, rewrite: 50, rerun: 7 })
  f.clock.ms = 11 * DAY
  await addSaved(f.$, { sent: 100 })
  const s = await readSaved(f.$)
  const zero = parseSaved('{}')
  expect(s).toEqual([
    { span: 1, days: 1, total: { ...zero, sent: 100 } },
    { span: 7, days: 2, total: { sent: 400, removed: 100, rewrite: 50, rerun: 7 } },
    { span: 30, days: 3, total: { sent: 1400, removed: 1100, rewrite: 50, rerun: 7 } },
  ])
  expect(f.files.has(dir + '/saved-1969-12-01-gone.json')).toBe(false)
  expect(savedTable(s)).toEqual([
    'Saved               1 day           7 days (2)      30 days (3)',
    'Input removed       0%              20%             44%',
    'Tokens not sent     0 / 100         100 / 500       1.1k / 2.5k',
    'Cache rewrite cost  0               −950            −950',
    'Net saved           0               −850            150',
    'Fetched again       0               7               7',
  ])
  expect(savedTable(s!.map(x => ({ ...x, days: 0 })))).toEqual(['Saved: no data yet'])
  expect(savedTable({ total: zero, days: 1 })).toEqual(['Saved: unknown, the read failed'])
})
