// Ported from headroom log_compressor.rs and adaptive_sizer.rs (commit 8d3e9e5), Apache License 2.0, Copyright headroomlabs-ai; modified for contextmon; see ../../../THIRD-PARTY.md.
// The log cut: each line scored by its level, its stack-trace and its summary membership; the lines of
// one template folded into one, but never an error line; every error line (up to logLines), then the traces, warnings,
// summaries, start and end kept, within a line budget from the knee of the unique-bigram coverage curve. Pure: the gzip ratio comes from gzip.ts.
import { clip, type Limits } from './cut'
import type { ShortenOptions } from './options'

const MAX_ERRORS = 10
const CONTEXT = 3
const MAX_TRACES = 3
const TRACE_LINES = 20
const HEAD_FRAMES = 3
const APP_FRAMES = 5
const MAX_WARNINGS = 5
const HEAD = 10
const TAIL = 20
// Tuned: headroom's floor is 10; ours fits the first 10 and last 20 lines.
const MIN_K = HEAD + TAIL
// Tuned: under the budget a trace's lines (0.4) go before the other kept lines (context, start, end), not before warnings (0.5).
const KEEP_SCORE = 0.45

// --- Templates: the variable parts of a line become placeholders

const PLACEHOLDERS: readonly (readonly [RegExp, string])[] = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>'],
  [/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?/g, '<ts>'],
  [/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +\d{1,2} \d{2}:\d{2}:\d{2}/g, '<ts>'],
  [/\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?/g, '<ts>'],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>'],
  [/\b0x[0-9a-f]+\b|\b[0-9a-f]{8,}\b/gi, '<hex>'],
  [/\b\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h)\b/g, '<dur>'],
  [/\d+(?:\.\d+)?/g, '<n>'],
]

/** `line` with its timestamps, UUIDs, IPs, hex ids, durations and numbers replaced by placeholders. */
export const templateOf = (line: string): string => PLACEHOLDERS.reduce((out, [re, to]) => out.replace(re, to), line)

// --- Line classes: level, stack-trace line, summary line

type Level = 'error' | 'warn' | 'info' | 'debug' | 'trace'
const LEVEL_SCORE: Record<Level, number> = { error: 1, warn: 0.5, info: 0.1, debug: 0.05, trace: 0.02 }
// The leftmost whole level word wins; FAIL counts as ERROR (headroom: cosmetic), panic too (spec).
// A zero count (ansible's failed=0, JSON "failed":0) names no level, so a recap of passing hosts is no error.
const LEVEL = /\b(?:(error|fatal|critical|panic|failed|fail)|(warning|warn)|(info)|(debug)|(trace))\b(?!(?:=|":\s*)0(?![\w.]))/i
// An error line (ruling): any error-level word, Exception or Traceback, anywhere in the raw line; a zero count is none.
const ERROR_WORD = /\b(?:error|fatal|critical|panic|failed|fail|exception|traceback)\b(?!(?:=|":\s*)0(?![\w.]))/i
// A JSON log line's level field wins over a word in its message.
const LEVEL_FIELD = /"(?:level|severity)"\s*:\s*"(\w+)"/i

function levelOf(line: string): Level {
  const field = LEVEL_FIELD.exec(line)?.[1]
  const m = (field === undefined ? null : LEVEL.exec(field)) ?? LEVEL.exec(line)
  return !m ? 'info' : m[1] ? 'error' : m[2] ? 'warn' : m[3] ? 'info' : m[4] ? 'debug' : 'trace'
}

// headroom's summary patterns, plus an exit code (spec).
const SUMMARY = /^(?:={3}|-{3}|\d+ (?:passed|failed|skipped|error|warning)|(?:Tests?|Suites?)[: ]\s*\d|TOTAL|Total|Summary|(?:Build|Compile|Test).*(?:succeeded|failed|complete))|\bexit (?:code|status)\b/

type Flavor = 'py' | 'js' | 'java' | 'rust' | 'rustbt' | 'go' | 'dotnet'
const LINE_COL = /:\d+:\d/
const RUST_FRAME = /^\d+: *0x[0-9a-fA-F]/
const GOROUTINE = /^goroutine \d+ \[/
const JAVA_MORE = /^\.\.\. \d+\s*more\s*$/
const DOTNET_HEAD = /^(?=[^:]*\.)[\w.`+]*Exception:/
const isPyFrame = (s: string) => s.startsWith('File "') && s.includes('", line ') && /\d$/.test(s)
const isDotnetFrame = (s: string) => s.startsWith('at ') && s.includes(') in ') && s.includes(':line ')
const isGoFile = (line: string) => line.startsWith('\t') && line.includes('.go:') && line.includes(' +0x')
// `panic({0x…})` is the runtime's frame of a re-panic: a call, though undotted.
const isGoCall = (line: string) => line.startsWith('created by ') || (!/^[ \t]/.test(line) && line.endsWith(')') && /^(?:panic\(|(?=[^(]*\.)[\w./*]+\()/.test(line))

/** The trace flavor `line` opens, if any. */
function opener(line: string): Flavor | undefined {
  const s = line.trimStart()
  if (s.startsWith('Traceback (most recent call last)') || isPyFrame(s)) return 'py'
  // Before js and java: a .NET frame also has the Java shape.
  if (s.startsWith('Unhandled exception.') || isDotnetFrame(s)) return 'dotnet'
  if (s.startsWith('at ') && s.includes('(') && s.includes(')') && LINE_COL.test(s)) return 'js'
  if (/^at [\w.$/]+\(/.test(s)) return 'java'
  if (s.startsWith('--> ') && LINE_COL.test(s)) return 'rust'
  if ((s.startsWith("thread '") && s.includes('panicked at')) || s.startsWith('stack backtrace:') || RUST_FRAME.test(s)) return 'rustbt'
  if (line.startsWith('panic: ') || line.startsWith('fatal error: ') || GOROUTINE.test(line)) return 'go'
  return undefined
}

/** Whether `line` ends a trace of `flavor` that has `sofar` lines. */
function ends(flavor: Flavor, line: string, sofar: number): boolean {
  const s = line.trimStart()
  const blank = line === ''
  switch (flavor) {
    case 'py':
      if (/^[ \t]/.test(line) || blank || /^(?:Traceback|File |During handling|The above exception)/.test(s)) return false
      // An `ExceptionType: message` line stays in; tuned: a dotted one (httpx.ReadTimeout:) too.
      return !/^\p{Lu}/u.test(s) && !/^[a-z_]\w*(?:\.\w+)+:/.test(s)
    case 'js':
      return !s.startsWith('at ') && !blank
    case 'java':
      return !s.startsWith('at ') && !/^(?:Caused by:|Suppressed:)/.test(s) && !JAVA_MORE.test(s) && !blank
    case 'dotnet':
      return !blank && !(s.startsWith('at ') || s.startsWith('--->') || s.startsWith('--- End of') || DOTNET_HEAD.test(s))
    case 'rust':
      return !s.startsWith('--> ') && !blank
    case 'rustbt':
      // The panic message right after the opener stays in.
      return !blank && sofar !== 1 && !/^\d/.test(s) && !/^[ \t]/.test(line) && !s.startsWith('stack backtrace:') && !s.startsWith('note: run with')
    case 'go':
      return !blank && !(line.startsWith('\t') || GOROUTINE.test(line) || isGoCall(line) || /^(?:panic: |fatal error: |\[signal )/.test(line))
  }
}

const isFrame = (line: string) => {
  const s = line.trimStart()
  return s.startsWith('at ') || (s.startsWith('File "') && s.includes('", line ')) || RUST_FRAME.test(s) || isGoFile(line) || isGoCall(line)
}
// Frame lines isFrame leaves out (collapse keeps its count): a rust `--> file:l:c` or numbered symbol
// (`2: app::run`, `3: main`, but not a cause `0: shard1 failed` or a lone level word), an inlined go file line.
const RUST_SYMBOL = /^\d+: +(?:<|[\w$.{}#]*::|(?!(?:error|fatal|critical|panic|failed|fail)$)[\w$.{}#]+$)/i
const isLocation = (line: string) => {
  const s = line.trimStart()
  return s.startsWith('--> ') || RUST_SYMBOL.test(s) || /^\t\S*\.go:\d+$/.test(line)
}
const isChainHead = (line: string) => /^(?:Caused by:|Suppressed:|\.\.\. |--->|--- End of|During handling|The above exception)/.test(line.trimStart())
const RUNTIME_PREFIX = /^(?:at (?:java|jdk|sun|javax|scala|System|Microsoft)\.|runtime\.|created by runtime\.)/
const RUNTIME_MARKS = ['site-packages/', '/usr/lib/python', 'lib/python3.', 'node:internal/', 'node_modules/', '(internal/', 'core::', 'std::', 'alloc::', 'rust_begin_unwind', '__rust_', '/rustc/', '/usr/local/go/src/', '/libexec/src/runtime/']
const isRuntime = (line: string) => RUNTIME_PREFIX.test(line.trimStart()) || RUNTIME_MARKS.some(mark => line.includes(mark))
// A line's indent, with the `|` gutter Python puts before each line of an ExceptionGroup's sub-exceptions.
const indentOf = (line: string) => /^[ \t|]*/.exec(line)![0]
const isPyFrameLine = (line: string) => {
  const s = line.slice(indentOf(line).length)
  return s.startsWith('File "') && s.includes('", line ')
}

const score = (level: Level, stack: boolean, summary: boolean) => Math.min(1, LEVEL_SCORE[level] + (stack ? 0.3 : 0) + (summary ? 0.4 : 0))

/** One line's score: its level (ERROR 1, WARN 0.5, INFO 0.1, DEBUG 0.05, TRACE 0.02), +0.3 for a stack line, +0.4 for a summary line; at most 1. */
export const scoreLine = (line: string): number => score(levelOf(line), opener(line) !== undefined || isFrame(line), SUMMARY.test(line))

// --- Parse, fold, select

type Line = { i: number; text: string; level: Level; stack: boolean; message: boolean; summary: boolean; error: boolean; score: number; count: number; last: number }
/** An error line never folds and no trace cap hides it: it is shown, or the first line counts it (by construction). */
const isError = (u: Line) => u.error
const entry = (i: number, text: string, stack: boolean, message = false): Line => {
  const level = levelOf(text)
  const summary = SUMMARY.test(text)
  return { i, text, level, stack, message, summary, error: ERROR_WORD.test(text), score: score(level, stack, summary), count: 1, last: i }
}

/** Each line with its classes; a trace opens on its flavor's opener and runs until the flavor ends it. */
function parse(lines: readonly string[]): Line[] {
  let active: Flavor | undefined
  let sofar = 0
  // The indent of the last Python frame while the lines under it (its source echo, its carets) run deeper in it.
  let frameIndent: string | undefined
  return lines.map((line, i) => {
    let stack = false
    if (active !== undefined) {
      const cap = sofar >= TRACE_LINES
      if (cap || ends(active, line, sofar)) {
        const was = active
        active = opener(line)
        sofar = active === undefined ? 0 : 1
        // Past the cap, a line that still continues the trace keeps it one run, so the collapse decides.
        if (active === undefined && cap && !ends(was, line, 2)) {
          active = was
          sofar = 1
        }
        stack = active !== undefined
      } else {
        stack = true
        sofar++
      }
    } else {
      active = opener(line)
      sofar = active === undefined ? 0 : 1
      stack = active !== undefined
    }
    const py = stack && active === 'py'
    // Deeper in the frame's own gutter: `  | KeyError:` under `  File` is no echo, though wider.
    const echo = py && frameIndent !== undefined && line.startsWith(frameIndent) && /^[ \t]/.test(line.slice(frameIndent.length))
    const pyFrame = py && isPyFrameLine(line)
    if (pyFrame) frameIndent = indentOf(line)
    else if (!echo) frameIndent = undefined
    // A trace message: every trace line but a frame and a source echo, at any indent (an ExceptionGroup's
    // `| ValueError:`, a go nested `\tpanic:`, a rust numbered cause), so collapse keeps it under a dropped frame.
    const message = stack && !isFrame(line) && !isLocation(line) && !pyFrame && !echo
    return entry(i, line, stack, message)
  })
}

/** An oversized trace: messages and chain heads stay, the first 3 frames and `appFrames` app frames; each dropped run is one marker. */
function collapse(trace: readonly Line[], appFrames: number): Line[] {
  const kept: Line[] = []
  let frames = 0
  let app = 0
  let run: { at: number; n: number } | undefined
  let prevDropped = false
  const flush = () => {
    // Tuned: headroom ranks a marker 0.8; as its frames (0.4), a trace the budget cuts keeps no marker past its last line.
    if (run) kept.push(entry(run.at, `      [... ${run.n} frames collapsed]`, true))
    run = undefined
  }
  for (const line of trace) {
    const frame = isFrame(line.text) && !isChainHead(line.text)
    if (frame) {
      frames++
      const runtime = isRuntime(line.text)
      prevDropped = !(frames <= HEAD_FRAMES || (!runtime && app < appFrames))
      if (!prevDropped && !runtime) app++
    }
    // A line under a dropped frame that is no message (its source echo) drops with it; an error line never drops.
    const drop = !line.error && (frame ? prevDropped : prevDropped && !line.message)
    if (drop) {
      run ??= { at: line.i, n: 0 }
      run.n++
    } else {
      flush()
      kept.push(line)
      prevDropped = false
    }
  }
  flush()
  return kept
}

/** headroom's pick: all when at most `max`, else the first, the last and the top-scored. */
function firstLast(lines: readonly Line[], max: number): Line[] {
  if (lines.length <= max) return [...lines]
  const rest = lines.slice(1, -1).sort((a, b) => b.score - a.score || a.i - b.i)
  return [lines[0]!, lines[lines.length - 1]!, ...rest.slice(0, max - 2)]
}

// --- Budget: the knee of the unique-bigram coverage curve

const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/

/** The running count of unique word bigrams over `items` (a one-word item is one pseudo-bigram; a spaceless CJK one, char bigrams). */
function bigramCurve(items: readonly string[]): number[] {
  const seen = new Set<string>()
  return items.map(item => {
    const words = item.toLowerCase().split(/\s+/).filter(w => w !== '')
    const chars = [...(words[0] ?? '')]
    const pairs = words.length >= 2 ? words : chars.length >= 2 && chars.some(c => CJK.test(c)) ? chars : [words[0] ?? '', '']
    for (let j = 0; j + 1 < pairs.length; j++) seen.add(`${pairs[j]}\u0000${pairs[j + 1]}`)
    return seen.size
  })
}

/** Kneedle: the 1-based count where the curve leaves the diagonal most; undefined below 0.05 (no knee). */
function findKnee(curve: readonly number[]): number | undefined {
  const n = curve.length
  if (n < 3) return undefined
  const y0 = curve[0]!
  const span = curve[n - 1]! - y0
  if (span === 0) return 1
  let best = -1
  let at = 0
  curve.forEach((y, i) => {
    const diff = (y - y0) / span - i / (n - 1)
    if (diff > best) {
      best = diff
      at = i
    }
  })
  return best < 0.05 ? undefined : at + 1
}

/**
 * Lines to keep for a log with these line templates, at most `logLines`. headroom's zlib check becomes a
 * factor: a text that barely compresses (gzip `ratio` 0.9) gets up to 20% more lines than one at 0.1;
 * without a usable ratio the share of unique templates stands in.
 */
export function logBudget(templates: readonly string[], logLines: number, ratio?: number): number {
  const n = templates.length
  const unique = new Set(templates).size
  if (n <= 8) return Math.min(n, logLines)
  if (unique <= 3) return Math.min(Math.max(MIN_K, unique), logLines)
  const share = unique / n
  const floor = Math.max(MIN_K, Math.floor(n * (0.3 + 0.7 * share)))
  const knee = findKnee(bigramCurve(templates))
  const k = Math.max(MIN_K, knee === undefined ? floor : share > 0.7 ? Math.max(knee, floor) : knee)
  const spread = ratio !== undefined && Number.isFinite(ratio) ? Math.min(1, Math.max(0, (ratio - 0.1) / 0.8)) : share
  return Math.min(logLines, Math.floor(k + (k * spread) / 5))
}

/**
 * The log cut of `text`, undefined when it is not `opts.minGain`% smaller. Every line passes `opts.lineClip`
 * and the whole stays within `limits.chars`. First line: `[shortened: log, N/M lines, K repeats collapsed; all M in <savedAt>]`,
 * with `, E of F error lines shown` after the repeats when logLines or the chars bar left error lines out.
 */
export function logCut(text: string, savedAt: string, limits: Limits, opts: ShortenOptions, gzipRatio?: number): string | undefined {
  const lines = text.split('\n')
  const templates = lines.map(templateOf)
  const all = parse(lines)
  // Fold: a line off any trace joins the first line of its template and level; an error line never folds.
  const unitOf: Line[] = []
  const firstOf = new Map<string, Line>()
  const traces: Line[][] = []
  for (const line of all) {
    unitOf[line.i] = line
    if (line.stack) {
      if (all[line.i - 1]?.stack) traces[traces.length - 1]!.push(line)
      else traces.push([line])
      continue
    }
    if (isError(line)) continue
    const key = `${line.level} ${templates[line.i]}`
    const first = firstOf.get(key)
    if (first === undefined) firstOf.set(key, line)
    else {
      first.count++
      first.last = line.i
      unitOf[line.i] = first
    }
  }

  // A trace line is blocked from the other picks (context, start, end): a trace shows what its own pick keeps,
  // so a line past its 20 or a collapsed frame never comes back. An error line is never blocked: a trace past
  // the third, or past its 20, still shows its error lines, bare.
  const blocked = new Set<number>()
  const picked = new Map<number, Line>()
  traces.forEach((trace, k) => {
    for (const line of trace) if (!isError(line)) blocked.add(line.i)
    if (k >= MAX_TRACES) return
    // Tuned: fewer app frames until the trace fits; one still over keeps its last line (the exception), not only its head.
    let kept: readonly Line[] = trace
    for (let app = APP_FRAMES; kept.length > TRACE_LINES && app >= 0; app--) kept = collapse(trace, app)
    const shown = kept.length > TRACE_LINES ? [...kept.slice(0, TRACE_LINES - 1), kept[kept.length - 1]!] : kept
    for (const line of shown) picked.set(line.i, line)
  })
  const add = (i: number) => {
    if (i >= 0 && i < lines.length && !blocked.has(i)) picked.set(unitOf[i]!.i, unitOf[i]!)
  }
  const units = all.filter(line => unitOf[line.i] === line && !blocked.has(line.i))
  // The 10-error cap limits only the errors that get context: every other error stays as a bare line.
  const errors = units.filter(isError)
  for (const error of firstLast(errors, MAX_ERRORS)) for (let j = error.i - CONTEXT; j <= error.i + CONTEXT; j++) add(j)
  for (const error of errors) add(error.i)
  for (const warning of units.filter(u => u.level === 'warn' && !isError(u)).slice(0, MAX_WARNINGS)) add(warning.i)
  for (const summary of units.filter(u => u.summary)) add(summary.i)
  for (let i = 0; i < lines.length; i++) if (i < HEAD || i >= lines.length - TAIL) add(i)

  const budget = logBudget(templates, opts.logLines, opts.logGzip ? gzipRatio : undefined)
  const shownText = (u: Line) => (u.count > 1 ? `${clip(u.text, opts.lineClip)} (×${u.count}, lines ${u.i + 1}–${u.last + 1})` : clip(u.text, opts.lineClip))
  // F: the input lines with an error word, counted on the raw lines, whatever their trace or class.
  const errorLines = all.filter(isError).length
  // An error line left out is said in the first line: a loss the model can see, never a silent one.
  const note = (n: number, k: number, e: number) =>
    `[shortened: log, ${n}/${lines.length} lines, ${k} repeats collapsed${e < errorLines ? `, ${e} of ${errorLines} error lines shown` : ''}; all ${lines.length} in ${savedAt}]`
  // The errors first, in line order, up to logLines; then top score first (ties in line order), the budget's count
  // beside the errors, all within logLines. A line that would pass the chars bar is left out; once an error is, nothing else
  // goes in (the errors alone filled the room). Each line costs its length and a newline; the room adds back the
  // last line's newline and takes the note's at its widest (E with as many digits as F).
  let room = limits.chars - note(lines.length, lines.length, 0).length - String(errorLines).length
  const kept: Line[] = []
  const rank = (u: Line) => (isError(u) ? 2 : u.stack ? u.score : Math.max(u.score, KEEP_SCORE))
  const order = [...picked.values()].sort((a, b) => rank(b) - rank(a) || a.i - b.i)
  // Every error line is picked: past them, kept.length below F means logLines or the chars bar left one out.
  // The budget sizes the lines beside the errors: an error line in a trace (Traceback, a cause) takes no trace room.
  const cap = (u: Line) => (isError(u) ? opts.logLines : kept.length < errorLines ? 0 : Math.min(opts.logLines, errorLines + budget))
  for (const u of order) {
    if (kept.length >= cap(u)) break
    const cost = shownText(u).length + 1
    if (cost > room) continue
    kept.push(u)
    room -= cost
  }
  if (kept.length === 0) return undefined
  kept.sort((a, b) => a.i - b.i)
  const repeats = kept.reduce((n, u) => n + u.count - 1, 0)
  // E: the error lines whose own index is kept (an error line never folds; a collapse marker is none).
  const shownErrors = kept.filter(isError).length
  const slim = `${note(kept.length, repeats, shownErrors)}\n\n${kept.map(shownText).join('\n')}`
  return slim.length > text.length * (1 - opts.minGain / 100) ? undefined : slim
}
