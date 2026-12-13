// The measured saving: each session adds what each model request sent and what the prune removed from it
// to 1 file per day, so the pane can sum the last 7 days. The file of a day and a session has 1 writer.
import type { EngineInterface } from 'claude-code'

import type { Saved, SavedFile, SavedSpan, ShortenTally } from '../types'
import { estimateChars } from './body'
import { claudeDir, RUN } from './config'
import { logError } from './events'
import { pruneRoot, tagsDir } from './prunestate'

const FIELDS = ['sent', 'removed', 'over', 'agent', 'cost', 'gain', 'loss', 'steps', 'rewrite', 'rerun', 'held', 'alias', 'aliasLine', 'aliasTokens', 'shared', 'avoided', 'short', 'shortBack', 'plain', 'plainCut', 'plainOver', 'handoff', 'handoffBack'] as const
const NAME = /^saved-(\d{4}-\d{2}-\d{2})-[A-Za-z0-9_-]{1,128}\.json$/
const DAY_MS = 86_400_000
// A write is dated at its call and lands later: a day's files can still change this long after the day ends.
const SETTLE_MS = 3_600_000
const SPANS = [1, 7, 30] as const
/** Prices as multiples of 1 uncached input token. In a test of a subscription plan's 5-hour meter
 * (2026-11-30, 1 account, 1 model), a cache read cost 0.02 of a 1-hour write and a 5-minute write cost as much as a 1-hour write.
 * Input and output keep the list ratio to a 1-hour write. The API list prices use uncached input as the unit too. */
const plan = { in: 1, read: 0.04, write5m: 2, write1h: 2, out: 5 }
const list = { ...plan, read: 0.1, write5m: 1.25 }
export const PRICE = { ...plan }
let selected: 'plan' | 'list' = 'plan'
export function usePrices(set: 'plan' | 'list'): void {
  selected = set
  Object.assign(PRICE, set === 'plan' ? plan : list)
}
// Model id prefix, input price over Claude Opus 5.5's $4 per 1M tokens, and cache read as a share of input (list, 2026-12-10).
// shortcut: Claude Haiku 5.5 counts its price for prompts up to 100,000 tokens; split it when a long Haiku prompt matters.
const MODELS: readonly [string, number, number][] = [['claude-fable-5-2', 2, 0.025], ['claude-mythos-5-2', 2, 0.025], ['claude-opus-5-5', 1, 0.05], ['claude-sonnet-5-5', 0.5, 0.05], ['claude-haiku-5-5', 0.025, 0.1], ['claude-opus-4-8', 1.25, 0.1], ['gpt-6.3-astra', 2, 0.05], ['gpt-6.2-astra', 2, 0.05], ['gpt-6.1-terra', 0.125, 0.05]]
// OpenAI lists a cached input at 5% of the input price and an output at 5 times; it reports no cache write, so a write counts as input.
const openai = { in: 1, read: 0.05, write5m: 1, write1h: 1, out: 5 }
/** A GPT id, bare or gateway form (gw/gpt-…@account); a Claude id with gpt in its account name is no GPT id. */
export const isGpt = (model?: string): boolean => model !== undefined && /^(?:gw\/)?gpt-/.test(model)
const FAMILY = /(?<![A-Za-z])(?:fable|mythos|opus|sonnet|haiku)(?![A-Za-z])/
/** The row of a model id: the row whose id it holds, with any provider prefix or suffix, else the first row of its family.
 * shortcut: a version with no row counts at its family's first row; add its row when its price matters. */
function rowOf(model: string) {
  const family = FAMILY.exec(model)?.[0] ?? (isGpt(model) ? 'gpt-' : undefined)
  return MODELS.find(([id]) => model.includes(id)) ?? (family === undefined ? undefined : MODELS.find(([id]) => id.includes(family)))
}
/** The weights of 1 model: GPT uses OpenAI's ratios; Claude uses the selected weights with its own list read ratio under list. Both scale by input price; a model of no row keeps PRICE. */
export function priceOf(model?: string): typeof PRICE {
  const row = model === undefined ? undefined : rowOf(model)
  if (!row) return PRICE
  const [id, factor, listRead] = row
  const set = id.startsWith('gpt-') ? openai : PRICE
  const read = set === PRICE && selected === 'list' ? listRead : set.read
  return { in: set.in * factor, read: read * factor, write5m: set.write5m * factor, write1h: set.write1h * factor, out: set.out * factor }
}

/** The prune alone, used for the prune switches' shares. */
export const pruneSaved = (t: Saved): number => (t.gain ?? 0) - (t.loss ?? 0) - (t.rewrite ?? 0) - (t.rerun ?? 0)
// The sum of the rows under it; the gate's saving (held) is already in the real cost: adding it would count it twice.
export const netSaved = (t: Saved): number => pruneSaved(t) + (t.alias ?? 0) - (t.aliasLine ?? 0) + (t.shared ?? 0) + (t.short ?? 0) - (t.shortBack ?? 0) + (t.avoided ?? 0) + (t.handoff ?? 0) - (t.handoffBack ?? 0)
/** The modelled cost before cmon in weighted tokens: the base of each weighted share. */
export const baseCost = (t: Saved): number => (t.cost ?? 0) + netSaved(t)

export { bodyTokens, IMAGE_TOKENS } from './body'

// Measured over 498 compactions of 30 days: the 75th percentile size before a compaction, and the median size after it.
export const COMPACT_AT = 245_000
export const COMPACT_RESTART = 77_000
// 2640 compactions in local transcripts, 2026-12-09: the first request after a compaction, its median cache read (the start that stays in the cache) and median summary length in chars (the summary is model output).
export const COMPACT_CACHED = 25_000
export const COMPACT_SUMMARY = estimateChars(12_450)

/** How many compactions a session with no prune has made when the engine's body holds `full` tokens: it compacts at the ceiling and goes on at COMPACT_RESTART. */
export function compactions(full: number, ceiling: number): number {
  if (!(ceiling > COMPACT_RESTART) || full <= ceiling) return 0
  return 1 + Math.floor((full - ceiling) / (ceiling - COMPACT_RESTART))
}

/** The body size of a session with no prune when the engine's body holds `full` tokens; the same guard and period as compactions(). */
export function sawtooth(full: number, ceiling: number): number {
  if (!(ceiling > COMPACT_RESTART) || full <= ceiling) return full
  return COMPACT_RESTART + (full - ceiling) % (ceiling - COMPACT_RESTART)
}

const KEY = /^[A-Za-z]{1,32}$/
const KIND = /^(?:[a-z-]{1,20}|cmd:[a-z-]{1,20})$/
const n = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
const emptyTally = (): ShortenTally => ({ count: 0, before: 0, after: 0, tokens: 0, recovered: 0 })
function tally(map: Record<string, ShortenTally>, kind: string, add: Record<string, unknown>) {
  const sum = Object.hasOwn(map, kind) ? map[kind]! : (map[kind] = emptyTally())
  for (const k of ['count', 'before', 'after', 'tokens', 'recovered'] as const) sum[k] += n(add[k])
}

/** A saved file's numbers; a torn or foreign file counts 0. `sub`: the subagents' part, absent in a file written before the split. */
export function parseSaved(text: string): SavedFile {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { raw = undefined }
  const o = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  if (o.v !== 4) return zero()
  const part = (p: Record<string, unknown>): Saved => ({ sent: n(p.sent), removed: n(p.removed), over: n(p.over), agent: n(p.agent), cost: n(p.cost), gain: n(p.gain), loss: n(p.loss), steps: n(p.steps), rewrite: n(p.rewrite), rerun: n(p.rerun), held: n(p.held), alias: n(p.alias), aliasLine: n(p.aliasLine), aliasTokens: n(p.aliasTokens), shared: n(p.shared), avoided: n(p.avoided), short: n(p.short), shortBack: n(p.shortBack), plain: n(p.plain), plainCut: n(p.plainCut), plainOver: n(p.plainOver), handoff: n(p.handoff), handoffBack: n(p.handoffBack) })
  const shorten: Record<string, ShortenTally> = {}
  if (o.shorten && typeof o.shorten === 'object') {
    for (const [kind, value] of Object.entries(o.shorten)) {
      if (KIND.test(kind) && value && typeof value === 'object') tally(shorten, kind, value)
    }
  }
  const by: Record<string, number> = {}
  if (o.by && typeof o.by === 'object') {
    for (const [key, tokens] of Object.entries(o.by)) if (KEY.test(key)) by[key] = n(tokens)
  }
  return { v: 4, ...part(o), ...(Object.keys(by).length ? { by } : {}), ...(Object.keys(shorten).length ? { shorten } : {}), ...(typeof o.sub === 'object' && o.sub !== null ? { sub: part(o.sub as Record<string, unknown>) } : {}) }
}

const zero = (): Saved => ({ sent: 0, removed: 0, over: 0, agent: 0, cost: 0, gain: 0, loss: 0, steps: 0, rewrite: 0, rerun: 0, held: 0, alias: 0, aliasLine: 0, aliasTokens: 0, shared: 0, avoided: 0, short: 0, shortBack: 0, plain: 0, plainCut: 0, plainOver: 0, handoff: 0, handoffBack: 0 })
const addTo = (sum: Saved, add: Partial<Saved>) => { for (const k of FIELDS) sum[k] += Math.max(0, add[k] ?? 0) }

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
// A file of a day that ended over SETTLE_MS ago no longer changes.
const past = new Map<string, SavedFile>()
const held = new Map<string, SavedFile>()
let chain: Promise<void> = Promise.resolve()

/** Adds to this session's file of today, after the calls before it; never rejects. `sub`: a subagent's request, added to the subagents' part too. */
export function addSaved($: EngineInterface, add: Partial<Saved>, sub = false): Promise<void> {
  return updateSaved($, totals => {
    addTo(totals, add)
    // shortcut: a file written before the split counts its earlier requests as main, the day of the update only.
    totals.sub ??= zero()
    if (sub) addTo(totals.sub, add)
  })
}

function countBy(by: Record<string, number>, key: string, tokens: number) {
  by[key] = n(by[key]) + n(tokens)
}

export function addBy($: EngineInterface, key: string, tokens: number): Promise<void> {
  if (!KEY.test(key)) return Promise.resolve()
  return updateSaved($, totals => countBy(totals.by ??= {}, key, tokens))
}

export function addShortened($: EngineInterface, kind: string, add: Partial<ShortenTally>): Promise<void> {
  if (!KIND.test(kind)) return Promise.resolve()
  return updateSaved($, totals => tally(totals.shorten ??= {}, kind, add))
}

function updateSaved($: EngineInterface, update: (totals: SavedFile) => void): Promise<void> {
  // The day is read at the call: a later clock read would date the count by when the chain reached it.
  let at: Promise<number>
  try { at = $.clock.now() } catch (err) { at = Promise.reject(err) }
  void at.catch(() => undefined)
  chain = chain.then(async () => {
    try {
      const id = await $.session.id()
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return
      const dir = `${await claudeDir($)}/contextmon`
      const path = `${dir}/saved-${dayOf(await at)}-${id}.json`
      let totals = held.get(path)
      if (!totals) {
        // A reload starts the module over: the file holds what this session added before it.
        if (await $.fs.exists(path)) totals = parseSaved(await $.fs.read(path))
        else {
          await $.process.run(['mkdir', '-p', '-m', '700', '--', dir], RUN)
          totals = zero()
        }
        if (held.size >= 50) held.clear()
        held.set(path, totals)
      }
      totals.v = 4
      update(totals)
      const temp = path + '.' + crypto.randomUUID() + '.tmp'
      try {
        await $.fs.write(temp, JSON.stringify(totals))
        await $.fs.rename(temp, path)
      } catch (err) {
        await $.fs.remove(temp).catch(() => undefined)
        throw err
      }
    } catch (err) {
      logError($, `contextmon: could not count the saving: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
  return chain
}

/** The sums of the last 1, 7 and 30 days, each with its count of days with data; never rejects.
 * `main` and `sub` sum only the files with the split, and `split` counts their days. */
export async function readSaved($: EngineInterface): Promise<SavedSpan[] | undefined> {
  try {
    const dir = `${await claudeDir($)}/contextmon`
    const spans: SavedSpan[] = SPANS.map(span => ({ span, days: 0, plainDays: 0, by: {}, shorten: {}, total: zero(), split: 0, main: zero(), sub: zero() }))
    if (!await $.fs.exists(dir)) return spans
    const now = await $.clock.now()
    const firsts = SPANS.map(span => dayOf(now - (span - 1) * DAY_MS))
    const today = dayOf(now), settled = dayOf(now - SETTLE_MS)
    const daily = new Map<string, { total: Saved; split: boolean; main: Saved; sub: Saved }>()
    const files = (await $.fs.list(dir)).flatMap(({ name }) => {
      const day = NAME.exec(name)?.[1]
      // A day after today is a wrong clock or a foreign file: it would count in every span.
      return day === undefined || day < firsts[firsts.length - 1]! || day > today ? [] : [{ day, path: `${dir}/${name}` }]
    })
    const load = async ({ day, path }: { day: string; path: string }) => {
      const cached = day < settled ? past.get(path) : undefined
      if (cached) return cached
      const text = await $.fs.read(path).catch(() => undefined)
      const one = parseSaved(text ?? '{}')
      if (day < settled && text !== undefined) {
        if (past.size >= 2000) past.clear()
        past.set(path, one)
      }
      return one
    }
    // 16 at a time: one after the other, the first open of the pane waited on every file of 30 days; all at once can run out of file handles.
    const loaded: Awaited<ReturnType<typeof load>>[] = []
    for (let i = 0; i < files.length; i += 16) loaded.push(...await Promise.all(files.slice(i, i + 16).map(load)))
    for (const [i, { day }] of files.entries()) {
      const one = loaded[i]!
      if (one.v !== 4) continue
      for (const [key, tokens] of Object.entries(one.by ?? {})) {
        spans.forEach((s, i) => { if (day >= firsts[i]!) countBy(s.by, key, tokens) })
      }
      for (const [kind, add] of Object.entries(one.shorten ?? {})) {
        spans.forEach((s, i) => { if (day >= firsts[i]!) tally(s.shorten, kind, add) })
      }
      const sum = daily.get(day) ?? { total: zero(), split: false, main: zero(), sub: zero() }
      // A file from a version before the plain sum adds 0: the token rows count the sessions that hold a sum.
      addTo(sum.total, one)
      if (one.sub) {
        sum.split = true
        addTo(sum.sub, one.sub)
        for (const k of FIELDS) sum.main[k] += Math.max(0, one[k] - one.sub[k])
      }
      daily.set(day, sum)
    }
    for (const [day, one] of daily) {
      spans.forEach((s, i) => {
        if (day < firsts[i]!) return
        s.days++
        if (one.total.plain > 0) s.plainDays++
        addTo(s.total, one.total)
        if (!one.split) return
        s.split++
        addTo(s.main, one.main)
        addTo(s.sub, one.sub)
      })
    }
    return spans
  } catch (err) {
    logError($, `contextmon: could not read the saving: ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

const RM_BATCH = 100
const ID = /^[A-Za-z0-9_-]{1,128}$/

/** Runs `rm <flag> --` on the paths, at most RM_BATCH a call; throws on a failed call. */
async function removeAll($: EngineInterface, flag: string, paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += RM_BATCH) {
    const done = await $.process.run(['rm', flag, '--', ...paths.slice(i, i + RM_BATCH)], RUN)
    if (done.exitCode !== 0) throw new Error(`rm ${flag} exited ${done.exitCode}: ${done.stderr}`)
  }
}

/** Removes saved files and other sessions' prune folders, with their tags first, past the retention period; never rejects. */
export async function sweepOld($: EngineInterface, ownId: string): Promise<void> {
  try {
    const dir = `${await claudeDir($)}/contextmon`
    let days = 30
    try {
      const value = await $.settings.read({ key: 'cleanupPeriodDays' })
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1) days = Math.min(days, value)
    } catch { /* An unreadable setting keeps the 30-day limit. */ }
    if (await $.fs.exists(dir)) {
      const kept = dayOf(await $.clock.now() - days * DAY_MS)
      const old = (await $.fs.list(dir)).map(({ name }) => name).filter(name => { const day = NAME.exec(name)?.[1]; return day !== undefined && day < kept })
      if (old.length) await $.process.run(['rm', '-f', '--', ...old.map(name => `${dir}/${name}`)], RUN)
      // The temp files of a killed write: saved files, config.json and events.jsonl.
      if (dir.startsWith('/')) await $.process.run(['find', dir, '-maxdepth', '1', '-type', 'f', '-name', '*.tmp', '-mmin', '+1440', '-exec', 'rm', '-f', '--', '{}', '+'], RUN)
    }
    const shorten = `${dir}/shorten`
    if (shorten.startsWith('/') && ID.test(ownId) && await $.fs.exists(shorten)) {
      for (const args of [
        ['-type', 'f', '-mtime', `+${days}`, '-delete'],
        ['-mindepth', '1', '-maxdepth', '1', '-type', 'd', '!', '-name', ownId, '-empty', '-delete'],
      ]) {
        const found = await $.process.run(['find', shorten, ...args], RUN)
        if (found.exitCode !== 0) throw new Error(`find exited ${found.exitCode}: ${found.stderr}`)
      }
    }
    const root = await pruneRoot($)
    if (!root.startsWith('/') || !root.endsWith('/contextmon/prune') || !await $.fs.exists(root)) return
    const found = await $.process.run(['find', root, '-mindepth', '1', '-maxdepth', '1', '-type', 'd', '-mtime', `+${days}`], RUN)
    let ids = found.stdout.split('\n').map(line => line.split('/').at(-1) ?? '').filter(id => ID.test(id) && id !== ownId)
    if (!ids.length) return
    const unreadable = new Set<string>()
    for (const { name, kind } of await $.fs.list(root)) {
      if (kind !== 'dir' || !ID.test(name)) continue
      const path = root + '/' + name + '/state.json'
      let state: string
      try {
        if (!await $.fs.exists(path)) continue
        state = await $.fs.read(path)
      } catch (err) {
        if (!ids.includes(name)) throw err
        unreadable.add(name)
        continue
      }
      // A state that is no JSON still names its folders in its text: 1 broken file must not stop every sweep.
      try { state = JSON.stringify(JSON.parse(state)) } catch { /* The raw text is searched. */ }
      const refs = new Set(state.split(/[^A-Za-z0-9_-]+/))
      for (const alias of new Set(Array.from(state.matchAll(/\/s\d+\/([0-9a-f]{8}p)(?![\w-])/g), m => m[1]!))) {
        const owner = await $.process.run(['readlink', '--', dir + '/links/' + alias], RUN)
        // A record that is gone names no folder: it must not stop the sweep of the rest.
        if (owner.exitCode === 0) refs.add(owner.stdout.trimEnd())
      }
      ids = ids.filter(id => id === name || !refs.has(id))
      if (!ids.length) return
    }
    // A later reference can keep a folder whose state we skipped.
    if ([...unreadable].some(name => !ids.includes(name))) return
    // shortcut: an adoption that lands between the state read and the delete can lose its parent; the sweep only takes folders idle past the retention, lock the prune root when that matters.
    const tags = await tagsDir($)
    const names = await $.fs.exists(tags) ? (await $.fs.list(tags)).map(({ name }) => name) : []
    // A folder removed while its tags remain releases a resumed session as "state lost": tags go first.
    await removeAll($, '-f', names.filter(name => ids.some(id => name.startsWith(id + '.'))).map(name => `${tags}/${name}`))
    await removeAll($, '-rf', ids.map(id => `${root}/${id}`))
  } catch (err) {
    logError($, `contextmon: the sweep: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// 1 decimal below 10, a whole number from 10: 9.9, 10, 999k, 1M, 1.5B.
const digits = (v: number): string => v < 9.95 ? String(Math.round(v * 10) / 10) : String(Math.round(v))
const short = (n: number): string => {
  if (n < 999.5) return String(Math.round(n))
  const units = ['k', 'M', 'B', 'T']
  let i = 0
  while (i < units.length - 1 && n / 1e3 ** (i + 1) >= 999.5) i++
  return digits(n / 1e3 ** (i + 1)) + units[i]
}
const share = (n: number, of: number): string => {
  if (of <= 0) return '—'
  const p = (100 * Math.abs(n)) / of
  return `${n < 0 ? '−' : ''}${p > 0 && p < 0.1 ? (n < 0 ? '<.1' : '<0.1') : digits(p)}%`
}
// A value fits 7 columns ("−$9.99", "1234567") and a share 8 ("(−<.1%)"; a negative one drops the 0 for fewer symbols); both align right. The panel draws each field at that width.
const withShare = (v: string, p: string): string => `${v.padStart(7)} ${p && `(${p})`.padStart(8)}`.trimEnd()
/** 1 weighted token in US dollars: the weights count in uncached input tokens of Claude Opus 5.5, $4 per 1M tokens (see MODELS). */
export const USD_PER_WEIGHTED = 4 / 1e6
// Below $10 with cents, from $10 as a short whole number: $0.02, $544, $1.3k.
const money = (weighted: number): string => {
  const usd = Math.abs(weighted) * USD_PER_WEIGHTED
  return `${weighted < 0 ? '−' : ''}$${usd < 9.995 ? usd.toFixed(2) : short(usd)}`
}
const shortCells = (tokens: string, cuts: string, reads: string): string => `${tokens.padStart(6)} ${cuts.padStart(4)} ${reads.padStart(5)}`
const SHORT_COLS = shortCells('tokens', 'cuts', 'reads')
const signed = (n: number): string => n < 0 ? `−${short(-n)}` : short(n)

/** The pane's saving tables: all requests, the main session, the subagents, the token rows in plain tokens and the cost rows in US dollars of the weighted cost; a span with no data shows —. */
export function savedTable(spans: unknown): string[] {
  // A value stored by an older version has another shape until the pane reads the files again.
  if (!Array.isArray(spans)) return ['Saved: unknown, the read failed']
  const s = spans as SavedSpan[]
  if (s.every(x => x.days === 0)) return ['Saved: no data yet']
  const renderRow = (label: string, cell: (x: SavedSpan) => string) => (label.padEnd(22) + s.map(x => '│ ' + cell(x).padEnd(18)).join('')).trimEnd()
  const table = (title: string, days: (x: SavedSpan) => number, pick: (x: SavedSpan) => Saved, spanHead = false) => {
    const row = (label: string, f: (t: Saved) => string) => renderRow(label, x => days(x) === 0 ? '—' : f(pick(x)))
    const before = (t: Saved) => Math.max(0, (t.plain ?? 0) + (t.plainCut ?? 0) - (t.plainOver ?? 0))
    // Plain tokens exist only on days counted from version 0.6.15: a column with fewer such days shows their count, where the row has no share.
    const tokens = (label: string, value: (t: Saved) => number, change?: (t: Saved) => string) => renderRow(label, x => {
      const d = Math.min(x.plainDays ?? 0, days(x))
      if (d === 0) return '—'
      return withShare(short(value(pick(x))), change ? change(pick(x)) : d < days(x) ? `${d}d` : '')
    })
    // The weighted cost in US dollars; a saving is positive and a cost it adds negative.
    const cost = (label: string, value: (t: Saved) => number, change: (t: Saved) => string = t => share(value(t), baseCost(t))) => row(label, t => withShare(money(value(t)), change(t)))
    return [
      // Only the first table names the spans.
      spanHead ? renderRow(title, x => `${x.span} day${x.span === 1 ? '' : 's'}${days(x) > 0 && days(x) < x.span ? ` (${days(x)})` : ''}`) : title,
      tokens('Tokens before cmon', before),
      tokens('Tokens after cmon', t => t.plain ?? 0, t => share((t.plainCut ?? 0) - (t.plainOver ?? 0), before(t))),
      cost('Cost before cmon', baseCost, () => ''),
      cost('Cost after cmon', t => t.cost ?? 0, t => share(netSaved(t), baseCost(t))),
      cost('  Text removed', t => (t.gain ?? 0) - (t.loss ?? 0) + (t.alias ?? 0) - (t.aliasLine ?? 0)),
      cost('  Shared start', t => t.shared ?? 0),
      cost('  Cache rewrites', t => -(t.rewrite ?? 0)),
      cost('  Fetched again', t => -(t.rerun ?? 0)),
      cost('  Shortened', t => (t.short ?? 0) - (t.shortBack ?? 0)),
      cost('  Compactions avoided', t => t.avoided ?? 0),
      cost('  Loop handoff', t => (t.handoff ?? 0) - (t.handoffBack ?? 0)),
      ...(spanHead ? [row('Subagent results cut', t => short(t.agent ?? 0).padStart(7))] : []),
      row('Requests priced', t => String(t.steps ?? 0).padStart(7)),
    ]
  }
  // A span from an older version has no split until the pane reads the files again.
  const split = (x: SavedSpan) => x.split ?? 0
  const largest = s.at(-1)?.shorten ?? {}
  const kinds = [...new Set(s.flatMap(x => Object.keys(x.shorten ?? {})))].sort((a, b) => (largest[b]?.tokens ?? 0) - (largest[a]?.tokens ?? 0))
  return [
    ...table('Saved', x => x.days, x => x.total, true),
    ' ',
    ...table('Main session', split, x => x.main),
    ' ',
    // The result cut shows once, in the first table.
    ...table('Subagents', split, x => x.sub),
    // Each number right-aligned under its column name; the blank-label row names the columns.
    ...(kinds.length ? [' ', renderRow('Shortened', () => SHORT_COLS), ...kinds.map(kind => renderRow(kind, x => {
      const t = x.shorten?.[kind]
      return shortCells(short(t?.tokens ?? 0), String(t?.count ?? 0), String(t?.recovered ?? 0))
    }))] : []),
  ]
}
