// Modified from MIT-licensed code (commit e4763cf), Copyright (c) 2026 Vedant Andhale; see ../../../THIRD-PARTY.md.
export type Limits = { chars: number; lines: number }

export type Block = { type: string; [field: string]: unknown }

const TOOLS: readonly string[] = ['Bash', 'Grep', 'Glob', 'WebFetch']
export const FILE_VIEWS: readonly string[] = ['cat', 'sed', 'head', 'tail', 'nl']
// An MCP tool whose first or last word is one of these reads or writes one thing: the Skip Trim MCP r/w row passes it whole.
const RW_WORDS: ReadonlySet<string> = new Set('get read export create update delete put write edit set add remove post upload download'.split(' '))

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

/** Whether a cut worth reading: at least `minGain`% smaller than `text`; 0 only forbids a larger one. */
export function passesGain(slim: string, text: string, minGain: number): boolean {
  return slim.length * 100 <= text.length * (100 - minGain)
}
