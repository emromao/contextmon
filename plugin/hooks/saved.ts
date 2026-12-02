// The measured saving: each session adds what each model request sent and what the prune removed from it
// to 1 file per day, so the pane can sum the last 7 days. The file of a day and a session has 1 writer.
import type { EngineInterface } from 'claude-code'

import type { Saved } from '../types'
import { estimateChars } from './body'
import { claudeDir, RUN } from './config'
import { logError } from './events'

const FIELDS = ['sent', 'removed', 'rewrite', 'rerun'] as const
const NAME = /^saved-(\d{4}-\d{2}-\d{2})-[A-Za-z0-9_-]{1,128}\.json$/
const DAY_MS = 86_400_000
const SHOWN_DAYS = 7
const KEPT_DAYS = 30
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

/** The sum of the last 7 days and the count of days with data; removes files past 30 days; never rejects. */
export async function readSaved($: EngineInterface): Promise<{ total: Saved; days: number } | undefined> {
  try {
    const dir = `${await claudeDir($)}/contextmon`
    if (!await $.fs.exists(dir)) return { total: parseSaved('{}'), days: 0 }
    const now = await $.clock.now()
    const shown = dayOf(now - (SHOWN_DAYS - 1) * DAY_MS)
    const kept = dayOf(now - KEPT_DAYS * DAY_MS)
    const total = parseSaved('{}')
    const days = new Set<string>()
    const old: string[] = []
    for (const { name } of await $.fs.list(dir)) {
      const day = NAME.exec(name)?.[1]
      if (day === undefined) continue
      if (day < kept) old.push(`${dir}/${name}`)
      if (day < shown) continue
      const one = parseSaved(await $.fs.read(`${dir}/${name}`).catch(() => '{}'))
      for (const k of FIELDS) total[k] += one[k]
      days.add(day)
    }
    if (old.length) await $.process.run(['rm', '-f', '--', ...old], RUN).catch(() => undefined)
    return { total, days: days.size }
  } catch (err) {
    logError($, `contextmon: could not read the saving: ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

const short = (n: number): string => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n))

/** The pane's saving line. */
export function savedText(s: { total: Saved; days: number } | undefined): string {
  if (!s) return 'Saved: unknown, the read failed'
  if (s.days === 0) return 'Saved: no data yet'
  const { sent, removed, rewrite, rerun } = s.total
  const pct = sent + removed > 0 ? Math.round((100 * removed) / (sent + removed)) : 0
  return `Last ${s.days} day${s.days === 1 ? '' : 's'}: ${pct}% less input · ${short(removed)} tokens not sent · ${short(rewrite)} cache writes after prunes · ${short(rerun)} fetched again`
}
