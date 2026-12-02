// The measured saving: each session adds what each model request sent and what the prune removed from it
// to 1 file per day, so the pane can sum the last 7 days. The file of a day and a session has 1 writer.
import type { EngineInterface } from 'claude-code'

import type { Saved, SavedSpan } from '../types'
import { estimateChars } from './body'
import { claudeDir, RUN } from './config'
import { logError } from './events'

const FIELDS = ['sent', 'removed', 'rewrite', 'rerun'] as const
const NAME = /^saved-(\d{4}-\d{2}-\d{2})-[A-Za-z0-9_-]{1,128}\.json$/
const DAY_MS = 86_400_000
const SPANS = [1, 7, 30] as const
const KEPT_DAYS = 30
// A token the prune makes the cache write again costs a write (2x) in place of a read (0.1x): 19 reads.
// shortcut: the 5 min cache costs 11.5 reads, count the cache lifetime with each rewrite when that matters.
const REWRITE_READS = 19
// An image counts as about 1600 tokens: its base64 length says nothing of its tokens.
const IMAGE_TOKENS = 1600

/** The tokens of a request body, estimated from its length with each base64 image as IMAGE_TOKENS. */
export function bodyTokens(text: string): number {
  let images = 0
  const rest = text.replace(/"data":"[A-Za-z0-9+/=]{256,}"/g, () => (images++, '""'))
  return estimateChars(rest.length) + IMAGE_TOKENS * images
}

/** A saved file's numbers; a torn or foreign file counts 0. */
export function parseSaved(text: string): Saved {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { raw = undefined }
  const o = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  const n = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
  return { sent: n(o.sent), removed: n(o.removed), rewrite: n(o.rewrite), rerun: n(o.rerun) }
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
const held = new Map<string, Saved>()
let chain: Promise<void> = Promise.resolve()

/** Adds to this session's file of today, after the calls before it; never rejects. */
export function addSaved($: EngineInterface, add: Partial<Saved>): Promise<void> {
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
          await $.process.run(['mkdir', '-p', '--', dir], RUN)
          totals = parseSaved('{}')
        }
        if (held.size >= 50) held.clear()
        held.set(path, totals)
      }
      for (const k of FIELDS) totals[k] += Math.max(0, add[k] ?? 0)
      // shortcut: a crash mid-write loses this session's day, write to a temp file and rename when that matters.
      await $.fs.write(path, JSON.stringify(totals))
    } catch (err) {
      logError($, `contextmon: could not count the saving: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
  return chain
}

/** The sums of the last 1, 7 and 30 days, each with its count of days with data; removes files past 30 days; never rejects. */
export async function readSaved($: EngineInterface): Promise<SavedSpan[] | undefined> {
  try {
    const dir = `${await claudeDir($)}/contextmon`
    const spans = SPANS.map(span => ({ span, days: 0, total: parseSaved('{}') }))
    if (!await $.fs.exists(dir)) return spans
    const now = await $.clock.now()
    const firsts = SPANS.map(span => dayOf(now - (span - 1) * DAY_MS))
    const kept = dayOf(now - KEPT_DAYS * DAY_MS)
    const daily = new Map<string, Saved>()
    const old: string[] = []
    for (const { name } of await $.fs.list(dir)) {
      const day = NAME.exec(name)?.[1]
      if (day === undefined) continue
      if (day < kept) old.push(`${dir}/${name}`)
      if (day < firsts[firsts.length - 1]!) continue
      const one = parseSaved(await $.fs.read(`${dir}/${name}`).catch(() => '{}'))
      const sum = daily.get(day) ?? parseSaved('{}')
      for (const k of FIELDS) sum[k] += one[k]
      daily.set(day, sum)
    }
    for (const [day, one] of daily) {
      spans.forEach((s, i) => {
        if (day < firsts[i]!) return
        s.days++
        for (const k of FIELDS) s.total[k] += one[k]
      })
    }
    if (old.length) await $.process.run(['rm', '-f', '--', ...old], RUN).catch(() => undefined)
    return spans
  } catch (err) {
    logError($, `contextmon: could not read the saving: ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

const short = (n: number): string => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n))
const signed = (n: number): string => n < 0 ? `−${short(-n)}` : short(n)

/** The pane's saving table: 1 line each, a column for each span; a span with no data shows —. */
export function savedTable(spans: unknown): string[] {
  // A value stored by an older version has another shape until the pane reads the files again.
  if (!Array.isArray(spans)) return ['Saved: unknown, the read failed']
  const s = spans as SavedSpan[]
  if (s.every(x => x.days === 0)) return ['Saved: no data yet']
  const cell = (x: SavedSpan, f: (t: Saved) => string) => (x.days === 0 ? '—' : f(x.total)).padEnd(16)
  const row = (label: string, f: (t: Saved) => string) => label.padEnd(20) + s.map(x => cell(x, f)).join('')
  const pct = (t: Saved) => t.sent + t.removed > 0 ? `${Math.round((100 * t.removed) / (t.sent + t.removed))}%` : '0%'
  return [
    'Saved'.padEnd(20) + s.map(x => `${x.span} day${x.span === 1 ? '' : 's'}${x.days > 0 && x.days < x.span ? ` (${x.days})` : ''}`.padEnd(16)).join(''),
    row('Input removed', pct),
    row('Tokens not sent', t => `${short(t.removed)} / ${short(t.sent + t.removed)}`),
    row('Cache rewrite cost', t => signed(-REWRITE_READS * t.rewrite)),
    row('Net saved', t => signed(t.removed - REWRITE_READS * t.rewrite)),
    row('Fetched again', t => short(t.rerun)),
  ].map(l => l.trimEnd())
}
