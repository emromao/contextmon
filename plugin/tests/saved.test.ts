import { expect, test } from 'claude-code/testing'

import { addBy, addSaved, addShortened, baseline, bodyTokens, compactions, parseSaved, readSaved, savedTable, sweepOld } from '../hooks/saved'
import { fake } from './fake'

const DAY = 86_400_000

test('baseline cycles from the compacted size to the ceiling', () => {
  expect(baseline(200001, 0)).toBe(200001)
  expect(baseline(200000, 200000)).toBe(200000)
  expect(baseline(200001, 200000)).toBe(80001)
  expect(baseline(320000, 200000)).toBe(80000)
  const many = baseline(2000000, 200000)
  expect(many >= 80000 && many <= 200000).toBe(true)
})
test('compactions counts crossings of the baseline ceiling', () => {
  expect([200000, 200001, 320000].map(n => compactions(n, 200000))).toEqual([0, 1, 2])
  expect(compactions(200001, 0)).toBe(0)
})
test('v2 files count no days or cuts and start fresh on the next write', async () => {
  const path = '/h/.claude/contextmon/saved-1970-01-01-legacy.json'
  const f = fake({ id: 'legacy', files: { [path]: '{"v":2,"sent":500,"shorten":{"log":{"count":2}}}' } })
  expect((await readSaved(f.$))?.[0]).toMatchObject({ days: 0, shorten: {} })
  await addSaved(f.$, { sent: 3 })
  const day = JSON.parse(f.files.get(path)!)
  expect(day).toMatchObject({ v: 3, sent: 3 })
  expect(day.shorten).toBeUndefined()
})
test('bodyTokens: an image counts 1600, the rest by length', () => {
  const image = '"data":"' + 'A'.repeat(4000) + '"'
  expect(bodyTokens('x'.repeat(26))).toBe(10)
  expect(bodyTokens(image)).toBe(1600 + 1)
})
test('a deficit counts against removal and each session pays for its fetched tokens', () => {
  const main = { sent: 90, removed: 0, over: 10, rerun: 1, rewrite: 0, compact: 2 }
  const sub = { ...main, rerun: 2 }
  const total = { sent: 180, removed: 0, over: 20, rerun: 3, rewrite: 0, compact: 4 }
  const rows = savedTable([{ days: 1, span: 1, split: 1, total, main, sub }])
  expect(rows[1]).toContain('−20 / 160')
  expect(rows.filter(line => line.startsWith('Baseline compactions')).map(line => line.split('│')[1]!.trim().split(/\s+/)[0])).toEqual(['71', '43', '28'])
  expect(rows.filter(line => line.startsWith('Net saved')).map(line => line.split('│')[1]!.trim().split(/\s+/)[0])).toEqual(['9', '14', '−5'])
})
test('a pane cached without the compact field has no compaction credit', () => {
  const part = { sent: 10, removed: 1, over: 0, rewrite: 0, rerun: 0 }
  const rows = savedTable([{ days: 1, span: 1, split: 1, total: part, main: part, sub: part }])
  expect(rows.filter(line => line.startsWith('Baseline compactions')).map(line => line.split('│')[1]!.trim())).toEqual(Array(3).fill('0     (0%)'))
})
test('parseSaved: a torn or foreign file counts 0', () => {
  expect(parseSaved('{"v":3,"sent":5,"removed":-1,"rerun":"x"')).toEqual({ sent: 0, removed: 0, over: 0, agent: 0, compact: 0, rewrite: 0, rerun: 0 })
  expect(parseSaved('{"v":3,"sent":5,"removed":-1,"rerun":"x","compact":7}')).toEqual({ v: 3, sent: 5, removed: 0, over: 0, agent: 0, compact: 7, rewrite: 0, rerun: 0 })
})
test('addSaved adds to the file of the day; readSaved sums 1, 7 and 30 days without removing old files', async () => {
  const dir = '/h/.claude/contextmon'
  const f = fake({ files: {
    [dir + '/saved-1970-01-02-old.json']: '{"v":3,"sent":1000,"removed":1000}',
    [dir + '/saved-1969-12-01-gone.json']: '{"v":3,"sent":1}',
    [dir + '/config.json']: '{}',
  } })
  f.clock.ms = 10 * DAY
  await addSaved(f.$, { sent: 300, removed: 100, over: 0, agent: 20 })
  await addSaved(f.$, { rewrite: 50, rerun: 7 })
  await addSaved(f.$, { sent: 200, removed: 200, over: 0, agent: 5, compact: 0, rewrite: 10 }, true)
  expect(parseSaved(f.files.get(dir + '/saved-1970-01-11-ca-1.json')!)).toEqual({ v: 3, sent: 500, removed: 300, over: 0, agent: 25, compact: 0, rewrite: 60, rerun: 7, sub: { sent: 200, removed: 200, over: 0, agent: 5, compact: 0, rewrite: 10, rerun: 0 } })
  f.clock.ms = 11 * DAY
  await addSaved(f.$, { sent: 100 })
  const s = await readSaved(f.$)
  const zero = { sent: 0, removed: 0, over: 0, agent: 0, compact: 0, rewrite: 0, rerun: 0 }
  const main = { sent: 400, removed: 100, over: 0, agent: 20, compact: 0, rewrite: 50, rerun: 7 }
  const sub = { sent: 200, removed: 200, over: 0, agent: 5, compact: 0, rewrite: 10, rerun: 0 }
  expect(s).toEqual([
    { span: 1, days: 1, shorten: {}, by: {}, total: { ...zero, sent: 100 }, split: 1, main: { ...zero, sent: 100 }, sub: zero },
    { span: 7, days: 2, shorten: {}, by: {}, total: { sent: 600, removed: 300, over: 0, agent: 25, compact: 0, rewrite: 60, rerun: 7 }, split: 2, main, sub },
    { span: 30, days: 3, shorten: {}, by: {}, total: { sent: 1600, removed: 1300, over: 0, agent: 25, compact: 0, rewrite: 60, rerun: 7 }, split: 2, main, sub },
  ])
  expect(f.runs.filter(argv => argv[0] === 'rm')).toEqual([])
  // All: the subagents' 10 rewritten tokens cost 11.5 reads each, the main 50 cost 19.
  expect(savedTable(s)).toEqual([
    'Saved                 │ 1 day                 │ 7 days (2)            │ 30 days (3)',
    'Tokens removed        │     0 / 100     (0%)  │   300 / 900    (33%)  │ 1.3k / 2.9k    (45%)',
    'Subagent results cut  │           0           │          25           │          25',
    'Cache rewrite cost    │           0     (0%)  │       −1.1k  (−118%)  │       −1.1k   (−37%)',
    'Baseline compactions  │           0     (0%)  │           0     (0%)  │           0     (0%)',
    'Net saved             │           0     (0%)  │        −898  (−100%)  │         102   (3.5%)',
    'Tokens fetched again  │           0     (0%)  │           7   (0.8%)  │           7   (0.2%)',
    ' ',
    'Main session',
    'Tokens removed        │     0 / 100     (0%)  │   100 / 500    (20%)  │   100 / 500    (20%)',
    'Cache rewrite cost    │           0     (0%)  │        −950  (−190%)  │        −950  (−190%)',
    'Baseline compactions  │           0     (0%)  │           0     (0%)  │           0     (0%)',
    'Net saved             │           0     (0%)  │        −983  (−197%)  │        −983  (−197%)',
    'Tokens fetched again  │           0     (0%)  │           7   (1.4%)  │           7   (1.4%)',
    ' ',
    'Subagents',
    'Tokens removed        │       0 / 0     (0%)  │   200 / 400    (50%)  │   200 / 400    (50%)',
    'Cache rewrite cost    │           0     (0%)  │        −115   (−29%)  │        −115   (−29%)',
    'Baseline compactions  │           0     (0%)  │           0     (0%)  │           0     (0%)',
    'Net saved             │           0     (0%)  │          85    (21%)  │          85    (21%)',
    'Tokens fetched again  │           0     (0%)  │           0     (0%)  │           0     (0%)'
  ])
  // Days written before the split count in the first table only.
  expect(savedTable(s!.map(x => ({ ...x, split: 0 }))).slice(8, 10)).toEqual(['Main session','Tokens removed        │ —                     │ —                     │ —'])
  expect(savedTable(s!.map(x => ({ ...x, days: 0 })))).toEqual(['Saved: no data yet'])
  expect(savedTable({ total: zero, days: 1 })).toEqual(['Saved: unknown, the read failed'])
})

const ROOT = '/h/.claude/contextmon/prune'
const TAGS = '/h/.claude/contextmon/tags'
function sweepFake(answer?: (argv: readonly string[]) => { exitCode?: number } | undefined) {
  return fake({
    files: {
      [ROOT + '/old1/state.json']: '{}', [ROOT + '/ca-1/state.json']: '{}', [ROOT + '/a.b/state.json']: '{}',
      [TAGS + '/old1.t1']: '', [TAGS + '/ca-1.t3']: '', [TAGS + '/old10.t4']: '', [TAGS + '/old1.t2']: '', [TAGS + '/a.b.t5']: '',
    },
    // The own session, a "." id and a line that ends in "/" are old too.
    answer: argv => argv[0] === 'find' ? { stdout: [ROOT + '/old1', ROOT + '/ca-1', ROOT + '/a.b', ROOT + '/x/', ''].join('\n') } : answer?.(argv),
  })
}
test('sweepOld removes an old folder after its tags, never the own session or an odd id', async () => {
  const f = sweepFake()
  await sweepOld(f.$, 'ca-1')
  expect(f.runs.find(argv => argv[0] === 'find')).toEqual(['find', ROOT, '-mindepth', '1', '-maxdepth', '1', '-type', 'd', '-mtime', '+30'])
  expect(f.runs.filter(argv => argv[0] === 'rm')).toEqual([['rm', '-f', '--', TAGS + '/old1.t1', TAGS + '/old1.t2'], ['rm', '-rf', '--', ROOT + '/old1']])
})
test('sweepOld keeps the folder when a tag removal fails', async () => {
  const f = sweepFake(argv => argv[0] === 'rm' && argv[1] === '-f' ? { exitCode: 1 } : undefined)
  await sweepOld(f.$, 'ca-1')
  expect(f.runs.filter(argv => argv[0] === 'rm' && argv[1] === '-rf')).toEqual([])
  expect(f.logs.some(line => line.startsWith('contextmon: the sweep: '))).toBe(true)
})
test('sweepOld removes saved files past 30 days in 1 call', async () => {
  const dir = '/h/.claude/contextmon'
  const f = fake({ files: { [dir + '/saved-1969-12-01-gone.json']: '{}', [dir + '/saved-1969-11-30-gone.json']: '{}', [dir + '/saved-1970-01-02-old.json']: '{}' } })
  f.clock.ms = 10 * DAY
  await sweepOld(f.$, 'ca-1')
  expect(f.runs).toEqual([['rm', '-f', '--', dir + '/saved-1969-12-01-gone.json', dir + '/saved-1969-11-30-gone.json']])
})

test('readSaved reuses successful past reads but retries failures and rereads today', async () => {
  const dir = '/h/.claude/contextmon/saved-1970-01-'
  const past = dir + '01-cache.json', today = dir + '02-cache.json', retry = dir + '01-retry.json'
  const f = fake({ files: { [past]: '{"v":3,"sent":1}', [today]: '{"v":3,"sent":2}', [retry]: '{"v":3,"sent":4}' } })
  f.clock.ms = DAY + 2 * 3_600_000
  const reads: string[] = [], read = f.$.fs.read
  f.$.fs.read = new Proxy(read, {
    async apply(target, receiver, args) {
      reads.push(args[0])
      if (args[0] === retry && reads.filter(p => p === retry).length === 1) throw Error('read failed')
      return Reflect.apply(target, receiver, args)
    },
  })
  expect((await readSaved(f.$))?.[1]?.total.sent).toBe(3)
  expect((await readSaved(f.$))?.[1]?.total.sent).toBe(7)
  expect(reads.filter(p => p === past)).toHaveLength(1)
  expect(reads.filter(p => p === today)).toHaveLength(2)
})

test('readSaved rereads the file of the day before in the first hour of a day, then keeps it', async () => {
  const path = '/h/.claude/contextmon/saved-1970-01-01-late.json'
  const f = fake({ files: { [path]: '{"v":3,"sent":1}' } })
  f.clock.ms = DAY + 60_000
  expect((await readSaved(f.$))?.[1]?.total.sent).toBe(1)
  // A write dated before midnight lands after the pane's first read.
  f.files.set(path, '{"v":3,"sent":5}')
  expect((await readSaved(f.$))?.[1]?.total.sent).toBe(5)
  f.clock.ms = DAY + 2 * 3_600_000
  expect((await readSaved(f.$))?.[1]?.total.sent).toBe(5)
  f.files.set(path, '{"v":3,"sent":9}')
  expect((await readSaved(f.$))?.[1]?.total.sent).toBe(5)
})

test('parseSaved reads a missing or bad shorten as empty counts', () => {
  expect(parseSaved('{"v":3,"sent":5}').shorten ?? {}).toEqual({})
  expect(parseSaved('{"v":3,"shorten":{"log":{"count":-1,"tokens":"x"},"../x":{"count":3}}}').shorten).toEqual({ log: { count: 0, before: 0, after: 0, tokens: 0, recovered: 0 } })
})
test('by counts survive writes and sum across days, ignoring invalid keys', async () => {
  const f = fake({ id: 'by', files: { '/h/.claude/contextmon/saved-1970-01-01-by.json': '{"v":3,"by":{"pruneIdle":7,"bad/key":100}}' } })
  f.clock.ms = DAY
  await addBy(f.$, 'pruneIdle', 2)
  await addBy(f.$, 'bad/key', 9)
  await addBy(f.$, 'pruneIdle', 3)
  expect(JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-02-by.json')!).by).toEqual({ pruneIdle: 5 })
  expect((await readSaved(f.$))?.map(s => s.by)).toEqual([{ pruneIdle: 5 }, { pruneIdle: 12 }, { pruneIdle: 12 }])
})
test('addShortened shares the day file and sums cuts and recoveries across spans', async () => {
  const f = fake({ id: 'shorten', files: { '/h/.claude/contextmon/saved-1970-01-01-earlier.json': '{"v":3,"shorten":{"json-min":{"tokens":5000}}}' } })
  f.clock.ms = DAY
  const cut = { count: 1, before: 9000, after: 1000, tokens: 2000 }
  await Promise.all([addShortened(f.$, 'log', cut), addSaved(f.$, { sent: 10 }), addShortened(f.$, 'log', cut), addShortened(f.$, 'json-min', { count: 1 }), addShortened(f.$, 'log', { recovered: 1 }), addShortened(f.$, '../x', cut)])
  const totals = { log: { count: 2, before: 18000, after: 2000, tokens: 4000, recovered: 1 }, 'json-min': { count: 1, before: 0, after: 0, tokens: 0, recovered: 0 } }
  const day = parseSaved(f.files.get('/h/.claude/contextmon/saved-1970-01-02-shorten.json')!)
  expect(day.shorten).toEqual(totals)
  expect(day.sent).toBe(10)
  const spans = await readSaved(f.$)
  expect(spans?.[0]?.shorten).toEqual(totals)
  expect(savedTable(spans).slice(-4)).toEqual([' ','Shortened             │ tokens cuts reads     │ tokens cuts reads     │ tokens cuts reads','json-min              │      0    1     0     │     5k    1     0     │     5k    1     0','log                   │     4k    2     1     │     4k    2     1     │     4k    2     1'])
})
test('sweepOld removes other shorten folders past 30 days without a prune folder', async () => {
  const root = '/h/.claude/contextmon/shorten'
  const f = fake({ files: { [root + '/old/log']: '' } })
  await sweepOld(f.$, 'ca-1')
  expect(f.runs).toEqual([['find', root, '-mindepth', '1', '-maxdepth', '1', '-type', 'd', '-mtime', '+30', '!', '-name', 'ca-1', '-exec', 'rm', '-rf', '--', '{}', '+']])
})
