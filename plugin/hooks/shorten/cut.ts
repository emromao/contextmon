// Modified from MIT-licensed code (commit e4763cf), Copyright (c) 2026 Vedant Andhale; see ../../../THIRD-PARTY.md.
import type { ShortenOptions } from './options'

export type Limits = { chars: number; lines: number }

export type Block = { type: string; [field: string]: unknown }

const TOOLS: readonly string[] = ['Bash', 'Grep', 'Glob', 'WebFetch']
export const FILE_VIEWS: readonly string[] = ['cat', 'sed', 'head', 'tail', 'nl']
// An MCP tool whose first or last word is one of these reads or writes one thing: the Skip Trim MCP r/w row passes it whole.
const RW_WORDS: ReadonlySet<string> = new Set('get read export create update delete put write edit set add remove post upload download'.split(' '))

const HEAD = 30
const TAIL = 50
const MAX_SIGNAL = 40

const SIGNAL = /\b(error|errors|fail|failed|failure|exception|panic|traceback|fatal|assert|warning|denied|not found|undefined)\b|ERR!|✗|✘|×/i

export const textOf = (content: unknown): string | undefined => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const blocks = content as Block[]
  if (!blocks.every(b => b.type === 'text' && typeof b.text === 'string')) return undefined
  return blocks.map(b => b.text as string).join('\n')
}

/** `line` cut to `max` characters with a mark; 0 keeps every line whole. The diet's cuts share it. */
export const clip = (line: string, max: number) => (max > 0 && line.length > max ? `${line.slice(0, max)} [… line cut]` : line)

/** Whether `text` is within both bars: the diet's cuts share this check. */
export const within = (text: string, limits: Limits): boolean => text.split('\n').length <= limits.lines && text.length <= limits.chars

export function shortenTool(tool: string): boolean {
  if (TOOLS.includes(tool)) return true
  const name = /^mcp__.+?__(.+)$/.exec(tool)?.[1]
  if (name === undefined) return false
  const words = name.split('_')
  return !RW_WORDS.has(words[0]!) && !RW_WORDS.has(words[words.length - 1]!)
}

/** Whether a Bash command is a file view the model asked for: its first word is cat, sed, head, tail or nl. */
export function isFileView(command: string): boolean {
  return FILE_VIEWS.includes(command.trim().split(/\s+/)[0] ?? '')
}

/**
 * grep -n output cut per file: each file keeps its first lines, so no file name is lost; undefined when there
 * are more files than the lines bar, since one line each would already pass it.
 */
export function grepCut(lines: string[], savedAt: string, limits: Limits, opts: ShortenOptions): string | undefined {
  const files = new Map<string, string[]>()
  for (const line of lines) {
    const file = line.slice(0, line.indexOf(':'))
    const list = files.get(file)
    if (list) list.push(line)
    else files.set(file, [line])
  }
  if (files.size > limits.lines) return undefined
  const each = Math.max(1, Math.floor(limits.lines / files.size))
  let kept = 0
  const body: string[] = []
  for (const [file, found] of files) {
    const shown = found.slice(0, each)
    kept += shown.length
    body.push(...shown.map(line => clip(line, opts.lineClip)))
    if (found.length > each) body.push(`… [${found.length - each} more lines of ${file}]`)
  }
  return `[shortened: ${kept}/${lines.length} lines shown, every file kept; all ${lines.length} in ${savedAt}]\n\n${body.join('\n')}`
}

/** Whether a cut worth reading: at least `minGain`% smaller than `text`; 0 only forbids a larger one. */
export function passesGain(slim: string, text: string, minGain: number): boolean {
  return slim.length * 100 <= text.length * (100 - minGain)
}

/** The generic cut: the head, the tail and up to 40 error or warning lines from the middle, with their numbers. */
export function genericCut(lines: string[], savedAt: string, opts: ShortenOptions): string {
  const head = lines.slice(0, HEAD)
  const tailStart = Math.max(HEAD, lines.length - TAIL)
  const tail = lines.slice(tailStart)
  const signal: string[] = []
  // Every error or warning line of the middle, so the marker can say how many past MAX_SIGNAL it leaves out.
  let found = 0
  if (opts.keepErrors) {
    for (let i = HEAD; i < tailStart; i++) {
      const line = lines[i] ?? ''
      if (!SIGNAL.test(line)) continue
      found++
      if (signal.length < MAX_SIGNAL) signal.push(`${String(i + 1).padStart(6)}│ ${clip(line, opts.lineClip)}`)
    }
  }

  const shown = head.length + signal.length + tail.length
  const from = found > signal.length ? `; ${signal.length} of ${found} error/warning lines shown from them:` : signal.length ? '; error/warning lines from them:' : ''
  const body = [
    ...head.map(line => clip(line, opts.lineClip)),
    ...(tailStart > HEAD ? [`… [lines ${HEAD + 1}–${tailStart} omitted${from}]`] : []),
    ...signal,
    ...(signal.length ? ['…'] : []),
    ...tail.map(line => clip(line, opts.lineClip)),
  ].join('\n')

  // Short on purpose: the model reads it.
  const note = `[shortened: ${shown}/${lines.length} lines shown; all ${lines.length} in ${savedAt}]`

  return `${note}\n\n${body}`
}
