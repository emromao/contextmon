// Ported from headroom diff_compressor.rs (commit 8d3e9e5), Apache License 2.0, Copyright headroomlabs-ai; modified for contextmon; see ../../../THIRD-PARTY.md.
// The output diet's diff cut: a unified diff keeps every file header, every hunk header and every added or
// removed line, with `diffContext` context lines on each side of a change. Over the bars after that,
// headroom's caps: the 20 heaviest files, 10 hunks per file. Changed from headroom: headers stay as git
// printed them (no renumbering, no mode or binary-line rewrite) and text around the files (a commit
// header, the log between commits) stays whole, since the model reads this cut and never applies it.
// Pure: the router (diet/router.ts) runs it.
import { clip, type Limits, within } from './cut'
import type { ShortenOptions } from './options'

const MIN_LINES = 50
const MAX_FILES = 20
const MAX_HUNKS = 10
// headroom's hunk score: 0.03 per change up to 0.3, plus 0.3 once for an error, importance or security word.
const PRIORITY = [
  /\b(error|exception|fail(?:ed|ure)?|fatal|critical|crash|panic)\b/i,
  /\b(important|note|todo|fixme|hack|xxx|bug|fix)\b/i,
  /\b(security|auth|password|secret|token)\b/i,
]

// A hunk header, also a combined one (`@@@ -a -b +c @@@`, one `-` range per parent).
const HUNK = /^(@{2,}) -\d+(?:,\d+)?(?: -\d+(?:,\d+)?)* \+\d+(?:,\d+)? \1/
const BODY = /^[ +\-\\]|^$/

type Hunk = { header: string; body: string[]; parents: number }
type File = { head: string[]; hunks: Hunk[] }
/** Text kept as it is, or one file's diff. */
type Part = string[] | File

/** '-' for a removed line, '+' for an added one, '' for context or a `\ No newline` marker (headroom combined_change). */
const kind = (line: string, parents: number) => {
  const cols = line.slice(0, parents)
  return cols.includes('-') ? '-' : cols.includes('+') ? '+' : ''
}

function parse(lines: readonly string[]): Part[] {
  const parts: Part[] = []
  let file: File | undefined // the file a head line or a hunk joins
  let hunk: Hunk | undefined // the hunk a body line joins
  lines.forEach((line, i) => {
    const at = HUNK.exec(line)
    if (line.startsWith('diff -') || (file === undefined && line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ '))) {
      file = { head: [line], hunks: [] }
      hunk = undefined
      parts.push(file)
    } else if (at !== null) {
      if (file === undefined) parts.push((file = { head: [], hunks: [] }))
      hunk = { header: line, body: [], parents: at[1]!.length - 1 }
      file.hunks.push(hunk)
    } else if (hunk !== undefined && BODY.test(line)) hunk.body.push(line)
    else if (hunk === undefined && file !== undefined && line !== '') file.head.push(line)
    else {
      file = hunk = undefined
      const last = parts[parts.length - 1]
      if (Array.isArray(last)) last.push(line)
      else parts.push([line])
    }
  })
  return parts
}

const tally = (f: File, sign: string) => f.hunks.reduce((n, h) => n + h.body.filter(line => kind(line, h.parents) === sign).length, 0)

/** The hunk's body with `context` lines kept each side of a change and every `\` marker (headroom reduce_context). */
function trim(h: Hunk, context: number): string[] {
  const keep = h.body.map(line => line.startsWith('\\'))
  const changes = h.body.flatMap((line, i) => (kind(line, h.parents) === '' ? [] : [i]))
  // A hunk with no change keeps its first `context` lines, as in headroom.
  if (changes.length === 0) return h.body.slice(0, context)
  for (const i of changes) for (let j = Math.max(0, i - context); j <= Math.min(h.body.length - 1, i + context); j++) keep[j] = true
  return h.body.filter((_, i) => keep[i])
}

function score(h: Hunk): number {
  const density = Math.min(0.3, h.body.filter(line => kind(line, h.parents) !== '').length * 0.03)
  const text = h.body.join('\n')
  return Math.min(1, density + (PRIORITY.some(p => p.test(text)) ? 0.3 : 0))
}

/** The hunks that keep their body: all, or over the cap the first, the last and the top-scored (headroom select_hunks). */
function shown(hunks: readonly Hunk[], capped: boolean): Set<Hunk> {
  if (!capped || hunks.length <= MAX_HUNKS) return new Set(hunks)
  // A stable sort: equal scores keep diff order.
  const middle = hunks.slice(1, -1).map(h => ({ h, s: score(h) })).sort((a, b) => b.s - a.s)
  return new Set([hunks[0]!, hunks[hunks.length - 1]!, ...middle.slice(0, MAX_HUNKS - 2).map(m => m.h)])
}

function pathOf(head: readonly string[]): string {
  const side = head.find(line => line.startsWith('+++ ') && line !== '+++ /dev/null') ?? head.find(line => line.startsWith('--- '))
  if (side !== undefined) return side.slice(4).replace(/\t.*/, '').replace(/^[ab]\//, '')
  return (head[0] ?? '(no file header)').replace(/^diff --git a\/.* b\//, '')
}

/** The cut's lines. Text and hunk bodies pass `max` (lineClip); file and hunk headers stay whole. */
function render(parts: readonly Part[], context: number, capped: boolean, max: number): string[] {
  const files = parts.filter((p): p is File => !Array.isArray(p))
  const weight = new Map(files.map(f => [f, tally(f, '+') + tally(f, '-')]))
  const kept = new Set(capped ? [...files].sort((a, b) => weight.get(b)! - weight.get(a)!).slice(0, MAX_FILES) : files)
  const out: string[] = []
  for (const part of parts) {
    if (Array.isArray(part)) out.push(...part.map(line => clip(line, max)))
    else if (kept.has(part)) {
      const keep = shown(part.hunks, capped)
      out.push(...part.head)
      for (const h of part.hunks) out.push(...(keep.has(h) ? [h.header, ...trim(h, context).map(line => clip(line, max))] : [`${h.header} (hunk omitted, ${h.body.length} lines)`]))
    }
  }
  const rest = files.filter(f => !kept.has(f))
  if (rest.length > 0) out.push(`… ${rest.length} more files not shown (+added −deleted):`, ...rest.map(f => `${pathOf(f.head)} +${tally(f, '+')} −${tally(f, '-')}`))
  return out
}

/**
 * What the model reads of a unified diff of 50 lines or more: the context cut, or over the bars after that
 * the capped one; undefined for a shorter text or one with no hunk. Every line but a header passes
 * `opts.lineClip`. Never smaller than every header, so the capped cut can stay over the bars: the router's
 * minGain check decides.
 */
export function diffCut(text: string, savedAt: string, limits: Limits, opts: ShortenOptions): string | undefined {
  const lines = text.split('\n')
  if (lines.length < MIN_LINES) return undefined
  // Parsed whole: a header clipped below its ranges would stop parsing as one.
  const parts = parse(lines)
  if (!parts.some(p => !Array.isArray(p) && p.hunks.length > 0)) return undefined
  const cut = (capped: boolean) => {
    const body = render(parts, opts.diffContext, capped, opts.lineClip)
    return `[shortened: diff, ${body.length}/${lines.length} lines; context cut, not appliable; the full patch is in ${savedAt}]\n${body.join('\n')}`
  }
  const full = cut(false)
  return within(full, limits) ? full : cut(true)
}
