import { expect, test } from 'claude-code/testing'

import { addBy, addSaved, addShortened, baseCost, netSaved, bodyTokens, COMPACT_RESTART, compactions, sawtooth, parseSaved, isGpt, PRICE, priceOf, readSaved, savedTable, sweepOld, usePrices } from '../hooks/saved'
import { fake } from './fake'

const switchZero = { held: 0, alias: 0, aliasLine: 0, aliasTokens: 0, shared: 0, avoided: 0, short: 0, shortBack: 0, plain: 0, plainCut: 0, plainOver: 0, handoff: 0, handoffBack: 0 }
const DAY = 86_400_000

test('compactions counts crossings of the ceiling, going on at the fixed size after a compaction', () => {
  const room = 245_000 - COMPACT_RESTART
  expect([245_000, 245_001, 244_999 + room, 245_001 + room].map(n => compactions(n, 245_000))).toEqual([0, 1, 1, 2])
  expect(compactions(500_000, 0)).toBe(0)
  expect(compactions(500_000, COMPACT_RESTART)).toBe(0)
})
test('sawtooth: the body of a session with no prune, on the same period as compactions', () => {
  const room = 245_000 - COMPACT_RESTART
  expect([244_000, 245_000, 245_010, 245_010 + room].map(n => sawtooth(n, 245_000))).toEqual([244_000, 245_000, 77_010, 77_010])
  expect(sawtooth(500_000, COMPACT_RESTART)).toBe(500_000)
  expect(sawtooth(500_000, 0)).toBe(500_000)
})
// The cells of a row, 1 per span, each with single spaces.
const cellsOf = (rows: string[], label: string) => rows.find(r => r.split('│')[0]!.trimEnd() === label)!.split('│').slice(1).map(c => c.trim().replace(/\s+/g, ' '))
test('the cost rows are US dollars of the weighted cost, and Cost after is Cost before less the 7 parts', () => {
  const M = 1e6
  const t = { ...parseSaved('{"v":4}'), cost: 1000 * M, gain: 50 * M, loss: 7 * M, alias: 20 * M, aliasLine: 4 * M, shared: 30 * M, rewrite: 11 * M, rerun: 9 * M, short: 40 * M, shortBack: 6 * M, avoided: 100 * M, handoff: 25 * M, handoffBack: 5 * M }
  const rows = savedTable([{ days: 1, span: 1, split: 0, total: t, main: t, sub: t }])
  const usd = (label: string) => Number(cellsOf(rows, label)[0]!.split(' ')[0]!.replace('−', '-').replace('$', ''))
  const parts = ['  Text removed', '  Shared start', '  Cache rewrites', '  Fetched again', '  Shortened', '  Compactions avoided', '  Loop handoff'].map(usd)
  // $4 per 1M weighted tokens.
  expect(parts).toEqual([236, 120, -44, -36, 136, 400, 80])
  expect(parts.reduce((a, b) => a + b)).toBe(netSaved(t) * 4 / M)
  expect(cellsOf(rows, 'Cost before cmon')[0]).toBe('$4.9k')
  expect(cellsOf(rows, 'Cost after cmon')[0]).toBe('$4k (18%)')
  expect(cellsOf(rows, '  Text removed')[0]).toBe('$236 (4.8%)')
  expect(cellsOf(rows, '  Cache rewrites')[0]).toBe('−$44 (−0.9%)')
  expect(rows.some(r => r.startsWith('Net saved') || r.startsWith('Tokens removed'))).toBe(false)
})
test('the token rows count plain tokens, only on the days with a plain count', () => {
  const t = { ...parseSaved('{"v":4}'), cost: 1000, gain: 50, plain: 4000, plainCut: 1500, plainOver: 500, removed: 9000, steps: 12 }
  const span = (days: number, span: number, plainDays: number) => ({ days, span, plainDays, split: 0, total: t, main: t, sub: t })
  const rows = savedTable([span(1, 1, 1), span(3, 7, 2), span(3, 30, 0)])
  expect(cellsOf(rows, 'Tokens before cmon')).toEqual(['5k', '5k (2d)', '—'])
  expect(cellsOf(rows, 'Tokens after cmon')).toEqual(['4k (20%)', '4k (20%)', '—'])
  // The weighted share keeps its weighted base: 50 of 1050.
  expect(cellsOf(rows, 'Cost after cmon')[0]).toBe('$0.00 (4.8%)')
  expect(cellsOf(rows, 'Requests priced')[0]).toBe('12')
  // The table keeps the width the pane holds: 3 cells of 20 columns after the 22 of the label.
  expect(Math.max(...rows.map(r => r.length))).toBeLessThanOrEqual(82)
  expect(rows.slice(0, 5).map(r => [...r].flatMap((ch, i) => ch === '│' ? [i] : []))).toEqual(Array(5).fill([22, 42, 62]))
})
test('readSaved counts the days with a plain count', async () => {
  const dir = '/h/.claude/contextmon/'
  const f = fake({ id: 'plaindays', files: { [dir + 'saved-1970-01-01-a.json']: '{"v":4,"sent":5}', [dir + 'saved-1970-01-02-a.json']: '{"v":4,"sent":5,"plain":40}' } })
  f.clock.ms = DAY + 1000
  expect((await readSaved(f.$))?.map(s => [s.days, s.plainDays, s.total.plain])).toEqual([[1, 1, 40], [2, 1, 40], [2, 1, 40]])
})
test('readSaved reads 16 files at a time, not one after the other', async () => {
  const dir = '/h/.claude/contextmon/'
  const f = fake({ id: 'atonce', files: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [dir + 'saved-1970-01-02-f' + i + '.json', '{"v":4,"steps":1}'])) })
  f.clock.ms = DAY + 1000
  const read = f.$.fs.read
  let open = 0, most = 0
  f.$.fs.read = (async (path: string) => {
    most = Math.max(most, ++open)
    try {
      await Promise.resolve()
      return await read(path)
    } finally {
      open--
    }
  }) as typeof read
  expect((await readSaved(f.$))?.[0]?.total.steps).toBe(20)
  expect(most).toBe(16)
})
test('readSaved counts no file dated after today', async () => {
  const dir = '/h/.claude/contextmon/'
  const f = fake({ id: 'future', files: { [dir + 'saved-1970-01-02-fut.json']: '{"v":4,"steps":1}', [dir + 'saved-1970-01-03-fut.json']: '{"v":4,"steps":9}', [dir + 'saved-2999-01-01-fut.json']: '{"v":4,"steps":9}' } })
  f.clock.ms = DAY + 1000
  expect((await readSaved(f.$))?.map(s => [s.days, s.total.steps])).toEqual([[1, 1], [1, 1], [1, 1]])
})
test('readSaved counts the plain sum of a day from the files that hold one', async () => {
  const dir = '/h/.claude/contextmon/'
  const f = fake({ id: 'plainpart', files: {
    [dir + 'saved-1970-01-01-a.json']: '{"v":4,"steps":1,"plain":7}',
    [dir + 'saved-1970-01-01-b.json']: '{"v":4,"sent":5}',
    [dir + 'saved-1970-01-02-a.json']: '{"v":4,"steps":3}',
    [dir + 'saved-1970-01-02-b.json']: '{"v":4,"steps":1,"plain":40,"plainCut":5,"sub":{"plain":10}}',
  } })
  f.clock.ms = DAY + 1000
  expect((await readSaved(f.$))?.map(s => [s.days, s.plainDays, s.total.plain, s.total.plainCut, s.sub.plain, s.total.steps])).toEqual([[1, 1, 40, 5, 10, 4], [2, 2, 47, 5, 10, 5], [2, 2, 47, 5, 10, 5]])
})
test('priceOf uses the model list read ratio', () => {
  try {
    usePrices('list')
    expect(priceOf('claude-fable-5-2').read).toBe(0.05)
    expect(priceOf('claude-opus-5-5').read).toBe(0.05)
    expect(priceOf('claude-sonnet-5-5').read).toBe(0.025)
    expect(Math.round(priceOf('claude-haiku-5-5').read * 1e5)).toBe(250)
    expect(priceOf('unknown').read).toBe(0.1)
  } finally {
    usePrices('plan')
  }
  expect(priceOf('claude-fable-5-2').read).toBe(0.08)
})

test('priceOf weighs a model by its input price over Claude Opus 5.5', () => {
  expect(priceOf('claude-opus-5-5')).toEqual(PRICE)
  expect(priceOf('claude-fable-5-2')).toEqual({ in: 2 * PRICE.in, read: 2 * PRICE.read, write5m: 2 * PRICE.write5m, write1h: 2 * PRICE.write1h, out: 2 * PRICE.out })
  expect(priceOf('gpt-6.2-astra')).toEqual({ in: 2, read: 0.1, write5m: 2, write1h: 2, out: 10 })
  expect(Math.round(priceOf('gpt-6.1-terra').read * 1e5)).toBe(625)
  expect([priceOf('glm-9'), priceOf(undefined)]).toEqual([PRICE, PRICE])
})
test('GPT rows and unknown GPT versions use OpenAI weights', () => {
  const known = priceOf('gpt-6.2-astra')
  expect(['gpt-6.3-astra', 'gw/gpt-new@account'].map(id => priceOf(id))).toEqual([known, known])
  expect(priceOf('gw/claude-opus-6-0@gpt-x')).toEqual(priceOf('claude-opus-6-0'))
  expect(priceOf('gw/claude-opus-6-0@gpt-x')).not.toEqual(priceOf('gpt-6.3-astra'))
  expect([isGpt('gw/gpt-6.3-astra@chatgpt1'), isGpt('gpt-6.3-astra'), isGpt('gw/claude-opus-5-5@gpt-team'), isGpt(undefined)]).toEqual([true, true, false, false])
})
test('priceOf finds the row inside a longer id, then the first row of the family', () => {
  expect(priceOf('vendor.claude-haiku-5-5-v1:0')).toEqual(priceOf('claude-haiku-5-5'))
  expect(priceOf('vendor/claude-opus-4-8@a')).toEqual(priceOf('claude-opus-4-8'))
  expect(priceOf('claude-haiku')).toEqual(priceOf('claude-haiku-5-5'))
  expect(priceOf('fable')).toEqual(priceOf('claude-fable-5-2'))
  try {
    // Under list the first Opus row and a model of no row differ in the read weight.
    usePrices('list')
    expect(priceOf('claude-opus-4-1').read).toBe(0.05)
    // A family word inside another word names no family.
    expect(['vendor/octopus-1', 'opustools', 'opusTools', 'Xopus'].map(id => priceOf(id).read)).toEqual([0.1, 0.1, 0.1, 0.1])
  } finally {
    usePrices('plan')
  }
})
test('a share below 0.1% fits the 8 columns the panel draws', () => {
  const t = { ...parseSaved('{"v":4}'), cost: 1_000_000, gain: 50_000, rerun: 9 }
  const rows = savedTable([{ days: 1, span: 1, split: 0, total: t, main: t, sub: t }])
  const share = rows.find(r => r.startsWith('  Fetched again'))!.split('│')[1]!.trim().split(/\s+(?=\()/)[1]!
  expect(share).toBe('(−<.1%)')
  expect(share.length).toBeLessThanOrEqual(8)
})
test('v2 files count no days or cuts and start fresh on the next write', async () => {
  const path = '/h/.claude/contextmon/saved-1970-01-01-legacy.json'
  const f = fake({ id: 'legacy', files: { [path]: '{"v":2,"sent":500,"shorten":{"log":{"count":2}}}' } })
  expect((await readSaved(f.$))?.[0]).toMatchObject({ days: 0, shorten: {} })
  await addSaved(f.$, { sent: 3 })
  const day = JSON.parse(f.files.get(path)!)
  expect(day).toMatchObject({ v: 4, sent: 3 })
  expect(day.shorten).toBeUndefined()
})
test('a failed rename leaves the old saved file whole', async () => {
  const path = '/h/.claude/contextmon/saved-1970-01-01-rename.json', old = '{"v":4,"sent":7}'
  const f = fake({ id: 'rename', files: { [path]: old }, fails: ['rename'] })
  await addSaved(f.$, { sent: 3 })
  expect([...f.files]).toEqual([[path, old]])
})
test('bodyTokens: an image counts 1600, the rest by length', () => {
  const image = '"data":"' + 'A'.repeat(4000) + '"'
  expect(bodyTokens('x'.repeat(26))).toBe(10)
  expect(bodyTokens(image)).toBe(1600 + 1)
})
test('the cost cells price total, main and sub against their own baseline', () => {
  const M = 1e6
  const main = parseSaved(JSON.stringify({ v: 4, cost: 90 * M, gain: 20 * M, loss: 5 * M, rewrite: 4 * M, compact: 1, rerun: 2 * M, steps: 1 }))
  const measured = { ...main, held: 100 * M, alias: 10 * M, aliasLine: 3 * M, aliasTokens: 2, shared: 6 * M }
  expect(netSaved(measured)).toBe(22 * M)
  const measuredRows = savedTable([{ days: 1, total: measured }])
  expect(['  Text removed', '  Shared start', '  Cache rewrites'].map(label => cellsOf(measuredRows, label)[0]!.split(' ')[0])).toEqual(['$88', '$24', '−$16'])
  const sub = { ...main, gain: 11 * M }
  const total = { ...main, cost: 180 * M, gain: 30 * M, loss: 10 * M, rewrite: 8 * M, rerun: 4 * M, steps: 2 }
  expect([netSaved(main), baseCost(main)]).toEqual([9 * M, 99 * M])
  const rows = savedTable([{ days: 1, span: 1, split: 1, total, main, sub }])
  expect(rows.slice(1, 14).map(r => r.split('│')[0]!.trimEnd())).toEqual(['Tokens before cmon', 'Tokens after cmon', 'Cost before cmon', 'Cost after cmon', '  Text removed', '  Shared start', '  Cache rewrites', '  Fetched again', '  Shortened', '  Compactions avoided', '  Loop handoff', 'Subagent results cut', 'Requests priced'])
  expect(rows.filter(r => r.startsWith('Cost after cmon')).map(r => cellsOf([r], 'Cost after cmon')[0])).toEqual(['$720 (4.3%)', '$360 (9.1%)', '$360 (0%)'])
})
test('parseSaved: a torn or foreign file counts 0', () => {
  expect(parseSaved('{"v":4,"sent":5,"removed":-1,"rerun":"x"')).toEqual({ ...switchZero, sent: 0, removed: 0, over: 0, agent: 0, cost: 0, gain: 0, loss: 0, steps: 0, rewrite: 0, rerun: 0 })
  expect(parseSaved('{"v":4,"sent":5,"removed":-1,"rerun":"x","compact":7,"avoided":7}')).toEqual({ v: 4, ...switchZero, sent: 5, removed: 0, over: 0, agent: 0, cost: 0, gain: 0, loss: 0, steps: 0, avoided: 7, rewrite: 0, rerun: 0 })
})
test('addSaved adds to the file of the day; readSaved sums 1, 7 and 30 days without removing old files', async () => {
  const dir = '/h/.claude/contextmon'
  const f = fake({ files: {
    [dir + '/saved-1970-01-02-old.json']: '{"v":4,"sent":1000,"removed":1000}',
    [dir + '/saved-1969-12-01-gone.json']: '{"v":4,"sent":1}',
    [dir + '/config.json']: '{}',
  } })
  f.clock.ms = 10 * DAY
  await addSaved(f.$, { sent: 300, removed: 100, over: 0, agent: 20 })
  await addSaved(f.$, { rewrite: 50, rerun: 7 })
  await addSaved(f.$, { sent: 200, removed: 200, over: 0, agent: 5, cost: 0, gain: 0, loss: 0, steps: 0, rewrite: 10 }, true)
  expect(parseSaved(f.files.get(dir + '/saved-1970-01-11-ca-1.json')!)).toEqual({ v: 4, ...switchZero, sent: 500, removed: 300, over: 0, agent: 25, cost: 0, gain: 0, loss: 0, steps: 0, rewrite: 60, rerun: 7, sub: { ...switchZero, sent: 200, removed: 200, over: 0, agent: 5, cost: 0, gain: 0, loss: 0, steps: 0, rewrite: 10, rerun: 0 } })
  f.clock.ms = 11 * DAY
  await addSaved(f.$, { sent: 100 })
  const s = await readSaved(f.$)
  const zero = { ...switchZero, sent: 0, removed: 0, over: 0, agent: 0, cost: 0, gain: 0, loss: 0, steps: 0, rewrite: 0, rerun: 0 }
  const main = { ...switchZero, sent: 400, removed: 100, over: 0, agent: 20, cost: 0, gain: 0, loss: 0, steps: 0, rewrite: 50, rerun: 7 }
  const sub = { ...switchZero, sent: 200, removed: 200, over: 0, agent: 5, cost: 0, gain: 0, loss: 0, steps: 0, rewrite: 10, rerun: 0 }
  expect(s).toEqual([
    { span: 1, days: 1, plainDays: 0, shorten: {}, by: {}, total: { ...zero, sent: 100 }, split: 1, main: { ...zero, sent: 100 }, sub: zero },
    { span: 7, days: 2, plainDays: 0, shorten: {}, by: {}, total: { ...switchZero, sent: 600, removed: 300, over: 0, agent: 25, cost: 0, gain: 0, loss: 0, steps: 0, rewrite: 60, rerun: 7 }, split: 2, main, sub },
    { span: 30, days: 3, plainDays: 0, shorten: {}, by: {}, total: { ...switchZero, sent: 1600, removed: 1300, over: 0, agent: 25, cost: 0, gain: 0, loss: 0, steps: 0, rewrite: 60, rerun: 7 }, split: 2, main, sub },
  ])
  expect(f.runs.filter(argv => argv[0] === 'rm')).toEqual([])
  expect(savedTable(s)[0]).toContain('7 days (2)')
  // Days written before the split count in the first table only.
  expect(savedTable(s!.map(x => ({ ...x, split: 0 }))).slice(15, 17)).toEqual(['Main session', 'Tokens before cmon'.padEnd(22) + '│ —'.padEnd(20).repeat(3).trimEnd()])
  expect(savedTable(s!.map(x => ({ ...x, days: 0 })))).toEqual(['Saved: no data yet'])
  expect(savedTable({ total: zero, days: 1 })).toEqual(['Saved: unknown, the read failed'])
})

const ROOT = '/h/.claude/contextmon/prune'
const TMP_SWEEP = (dir: string) => ['find', dir, '-maxdepth', '1', '-type', 'f', '-name', '*.tmp', '-mmin', '+1440', '-exec', 'rm', '-f', '--', '{}', '+']
const TAGS = '/h/.claude/contextmon/tags'
function sweepFake(answer?: (argv: readonly string[]) => { exitCode?: number } | undefined) {
  return fake({
    files: {
      [ROOT + '/old1/state.json']: '{}', [ROOT + '/ca-1/state.json']: '{}', [ROOT + '/a.b/state.json']: '{}',
      [TAGS + '/old1.t1']: '', [TAGS + '/ca-1.t3']: '', [TAGS + '/old10.t4']: '', [TAGS + '/old1.t2']: '', [TAGS + '/a.b.t5']: '',
    },
    // The own session, a "." id, a line that ends in "/" and a name that ends in a space are old too.
    answer: argv => argv[0] === 'find' ? { stdout: [ROOT + '/old1', ROOT + '/ca-1', ROOT + '/a.b', ROOT + '/x/', ROOT + '/old2 ', ''].join('\n') } : answer?.(argv),
  })
}
test('sweepOld removes an old folder after its tags, never the own session or an odd id', async () => {
  const f = sweepFake()
  await sweepOld(f.$, 'ca-1')
  expect(f.runs.find(argv => argv[0] === 'find' && argv[1] === ROOT)).toEqual(['find', ROOT, '-mindepth', '1', '-maxdepth', '1', '-type', 'd', '-mtime', '+30'])
  expect(f.runs.filter(argv => argv[0] === 'rm')).toEqual([['rm', '-f', '--', TAGS + '/old1.t1', TAGS + '/old1.t2'], ['rm', '-rf', '--', ROOT + '/old1']])
})
test('unreadable state stops deletion unless its own folder will be deleted', async () => {
  for (const name of ['old1', 'ca-1']) {
    const f = sweepFake()
    const list = f.$.fs.list, read = f.$.fs.read
    f.$.fs.list = async path => path === ROOT ? [{ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] : list(path)
    f.$.fs.read = (async (path: string) => { if (path === ROOT + '/' + name + '/state.json') throw new Error('read failed'); return read(path) }) as typeof read
    await sweepOld(f.$, 'ca-1')
    expect(f.runs.some(argv => argv[1] === '-rf')).toBe(name === 'old1')
  }
})
test('a state that is no JSON does not stop the sweep, and its text still keeps the folder it names', async () => {
  for (const [text, removed] of [['{', true], ['{"runs":[{"note":"read ' + ROOT + '/old1/p1.md', false]] as const) {
    const f = sweepFake()
    f.files.set(ROOT + '/ca-1/state.json', text)
    const list = f.$.fs.list
    f.$.fs.list = async path => path === ROOT ? [{ name: 'ca-1', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] : list(path)
    await sweepOld(f.$, 'ca-1')
    expect(f.runs.some(argv => argv[1] === '-rf')).toBe(removed)
  }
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
  expect(f.runs).toEqual([['rm', '-f', '--', dir + '/saved-1969-12-01-gone.json', dir + '/saved-1969-11-30-gone.json'], TMP_SWEEP(dir)])
})

test('sweepOld uses a shorter cleanupPeriodDays and ignores invalid values', async () => {
  const old = '/config/contextmon/saved-1970-01-03-old.json', recent = '/config/contextmon/saved-1970-01-05-recent.json'
  for (const days of [7, 1.5]) {
    const f = fake({ env: { CLAUDE_CONFIG_DIR: '/config' }, files: { [old]: '{}', [recent]: '{}' } })
    Object.assign(f.$, { settings: { read: async ({ key }: { key: string }) => key === 'cleanupPeriodDays' ? days : undefined } })
    f.clock.ms = 10 * DAY
    await sweepOld(f.$, 'ca-1')
    expect(f.files.has(old)).toBe(days !== 7)
    expect(f.files.has(recent)).toBe(true)
  }
})

test('readSaved reuses successful past reads but retries failures and rereads today', async () => {
  const dir = '/h/.claude/contextmon/saved-1970-01-'
  const past = dir + '01-cache.json', today = dir + '02-cache.json', retry = dir + '01-retry.json'
  const f = fake({ files: { [past]: '{"v":4,"sent":1}', [today]: '{"v":4,"sent":2}', [retry]: '{"v":4,"sent":4}' } })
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
  const f = fake({ files: { [path]: '{"v":4,"sent":1}' } })
  f.clock.ms = DAY + 60_000
  expect((await readSaved(f.$))?.[1]?.total.sent).toBe(1)
  // A write dated before midnight lands after the pane's first read.
  f.files.set(path, '{"v":4,"sent":5}')
  expect((await readSaved(f.$))?.[1]?.total.sent).toBe(5)
  f.clock.ms = DAY + 2 * 3_600_000
  expect((await readSaved(f.$))?.[1]?.total.sent).toBe(5)
  f.files.set(path, '{"v":4,"sent":9}')
  expect((await readSaved(f.$))?.[1]?.total.sent).toBe(5)
})

test('parseSaved reads a missing or bad shorten as empty counts', () => {
  expect(parseSaved('{"v":4,"sent":5}').shorten ?? {}).toEqual({})
  expect(parseSaved('{"v":4,"shorten":{"log":{"count":-1,"tokens":"x"},"../x":{"count":3}}}').shorten).toEqual({ log: { count: 0, before: 0, after: 0, tokens: 0, recovered: 0 } })
})
test('by counts survive writes and sum across days, ignoring invalid keys', async () => {
  const f = fake({ id: 'by', files: { '/h/.claude/contextmon/saved-1970-01-01-by.json': '{"v":4,"by":{"pruneIdle":7,"bad/key":100}}' } })
  f.clock.ms = DAY
  await addBy(f.$, 'pruneIdle', 2)
  await addBy(f.$, 'bad/key', 9)
  await addBy(f.$, 'pruneIdle', 3)
  expect(JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-02-by.json')!).by).toEqual({ pruneIdle: 5 })
  expect((await readSaved(f.$))?.map(s => s.by)).toEqual([{ pruneIdle: 5 }, { pruneIdle: 12 }, { pruneIdle: 12 }])
})
test('addShortened shares the day file and sums cuts and recoveries across spans', async () => {
  const f = fake({ id: 'shorten', files: { '/h/.claude/contextmon/saved-1970-01-01-earlier.json': '{"v":4,"shorten":{"json-min":{"tokens":5000}}}' } })
  f.clock.ms = DAY
  const cut = { count: 1, before: 9000, after: 1000, tokens: 2000 }
  await Promise.all([addShortened(f.$, 'log', cut), addSaved(f.$, { sent: 10 }), addShortened(f.$, 'log', cut), addShortened(f.$, 'json-min', { count: 1 }), addShortened(f.$, 'log', { recovered: 1 }), addShortened(f.$, '../x', cut)])
  const totals = { log: { count: 2, before: 18000, after: 2000, tokens: 4000, recovered: 1 }, 'json-min': { count: 1, before: 0, after: 0, tokens: 0, recovered: 0 } }
  const day = parseSaved(f.files.get('/h/.claude/contextmon/saved-1970-01-02-shorten.json')!)
  expect(day.shorten).toEqual(totals)
  expect(day.sent).toBe(10)
  const spans = await readSaved(f.$)
  expect(spans?.[0]?.shorten).toEqual(totals)
  expect(savedTable(spans).slice(-4)).toEqual([' ', "Shortened             │ tokens cuts reads │ tokens cuts reads │ tokens cuts reads", "json-min              │      0    1     0 │     5k    1     0 │     5k    1     0", "log                   │     4k    2     1 │     4k    2     1 │     4k    2     1"])
  expect(Math.max(...savedTable(spans).map(r => r.length))).toBeLessThanOrEqual(82)
})
test('sweepOld ages shorten files before removing empty sibling folders without a prune folder', async () => {
  const root = '/h/.claude/contextmon/shorten'
  const f = fake({ files: { [root + '/old/log']: '' } })
  await sweepOld(f.$, 'ca-1')
  expect(f.runs).toEqual([TMP_SWEEP('/h/.claude/contextmon'), ['find', root, '-type', 'f', '-mtime', '+30', '-delete'], ['find', root, '-mindepth', '1', '-maxdepth', '1', '-type', 'd', '!', '-name', 'ca-1', '-empty', '-delete']])
})

for (const tail of ['/p1.md', '', '"']) test(`a legacy alias in the current fork protects the parent folder and tags (alias followed by ${JSON.stringify(tail)})`, async () => {
  const parent = '12345678-1234-1234-1234-123456789abc', alias = '12345678p'
  const record = ROOT.replace(/prune$/, 'links/') + alias
  const f = fake({ files: { [ROOT + '/fork/state.json']: JSON.stringify({ runs: [{ note: 'read /tmp/s1/' + alias + tail }] }), [TAGS + '/' + parent + '.t1']: '', [record]: '' },
    answer: argv => argv[0] === 'find' ? { stdout: ROOT + '/' + parent } : argv[0] === 'readlink' && argv.at(-1) === record ? { stdout: parent + '\n' } : undefined })
  const list = f.$.fs.list
  f.$.fs.list = async path => path === ROOT ? [{ name: 'fork', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] : list(path)
  await sweepOld(f.$, 'fork')
  expect(f.runs.filter(argv => argv[0] === 'rm')).toEqual([])
})

test('an alias with no record does not stop the sweep of other old folders', async () => {
  const old = '12345678-1234-1234-1234-123456789abc'
  const f = fake({ files: { [ROOT + '/fork/state.json']: JSON.stringify({ runs: [{ note: 'read /tmp/s1/87654321p/p1.md' }] }) },
    answer: argv => argv[0] === 'find' ? { stdout: ROOT + '/' + old } : argv[0] === 'readlink' ? { exitCode: 1, stderr: 'gone' } : undefined })
  const list = f.$.fs.list
  f.$.fs.list = async path => path === ROOT ? [{ name: 'fork', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] : list(path)
  await sweepOld(f.$, 'fork')
  expect(f.runs.filter(argv => argv[0] === 'rm').flat()).toContain(ROOT + '/' + old)
})

test('sweepOld keeps an old parent and its tag while another session names it', async () => {
  const f = sweepFake()
  const list = f.$.fs.list
  f.$.fs.list = async path => path === ROOT ? [{ name: 'ca-1', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] : list(path)
  f.files.set(ROOT + '/ca-1/state.json', JSON.stringify({ runs: [{ note: 'read ' + ROOT + '/old1/p1.md' }] }))
  await sweepOld(f.$, 'ca-1')
  expect(f.runs.filter(argv => argv[0] === 'rm')).toEqual([])
})
