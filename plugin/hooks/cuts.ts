import type { EngineInterface } from 'claude-code'
import type { StoredCut } from '../types'
import { blocksOf, estimateChars, type Block, type BodyMessage, type Span } from './body'
import type { Config } from './config'
import { logEvent } from './events'
import { wrapNote } from './notes'
import { hashText } from './reads'

const fileStart = '<system-reminder>\nResult of calling the Read tool:'
const skillStart = 'Base directory for this skill:'
const MAX_IMAGE_CHARS = 16 * 2 ** 20 // base64 chars, about 12 MiB of image
const setting = { image: 'pruneImages', agent: 'pruneAgentResults', skill: 'pruneSkills', file: 'pruneRestoredFiles', repeat: 'pruneRepeats' } as const
export const enabledCut = (config: Config, c: StoredCut) => config.pruneEnabled && config[setting[c.kind]]

function imageOf(block: Block) {
  const source = block?.source as { type?: unknown; data?: unknown; media_type?: unknown } | null
  if (block?.type !== 'image' || source?.type !== 'base64' || typeof source.data !== 'string') return
  const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as Record<string, string>)[String(source.media_type)]
  if (typeof ext === 'string') return { data: source.data, ext }
}
function candidate(block: Block) {
  const image = imageOf(block)
  if (image) return { kind: 'image' as const, text: image.data, label: '', start: 0, end: image.data.length }
  if (block?.type !== 'text' || typeof block.text !== 'string') return
  const text = block.text, trimmed = text.trimStart()
  let kind: StoredCut['kind'], label = '', start = 0, end = text.length
  if (trimmed.startsWith('<task-notification>')) {
    start = text.indexOf('<result>') + 8
    end = text.lastIndexOf('</result>')
    if (start < 8 || end - start < 1000) return
    kind = 'agent'; label = /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1] ?? ''
  } else if (text.startsWith(skillStart)) {
    kind = 'skill'; label = text.split('\n', 1)[0]!.slice(skillStart.length).trim()
  } else if (text.startsWith(fileStart)) kind = 'file'
  else if (trimmed.startsWith('<system-reminder>') && !trimmed.startsWith('<system-reminder>\n[contextmon prune:')) kind = 'repeat'
  else return
  return { kind, text, label, start, end }
}

export function candidates(messages: readonly BodyMessage[]) {
  const counts = new Map<string, number>()
  return messages.flatMap((m, i) => m.role !== 'user' ? [] : blocksOf(m).flatMap((block, j) => {
    const c = candidate(block)
    if (!c) return []
    const hash = hashText(c.kind === 'image' ? c.text.slice(0, 2048) + c.text.slice(-2048) : c.text)
    const key = c.kind + ':' + c.text.length + ':' + hash, nth = counts.get(key) ?? 0
    counts.set(key, nth + 1)
    return [{ ...c, key, nth, i, j, block }]
  }))
}

export function applyCuts(messages: BodyMessage[], cuts: StoredCut[]): BodyMessage[] {
  if (!cuts.length) return messages
  let out = messages
  // Work backwards so deleting a block keeps earlier block indexes valid.
  const all = candidates(messages)
  for (const c of all.slice().reverse()) {
    const cut = cuts.find(x => x.key === c.key && x.nth === c.nth)
    if (!cut) continue
    const m = out[c.i]!, blocks = blocksOf(m).slice()
    if (cut.kind === 'repeat') {
      // After a fork or a rewind the later copy can be gone: then this copy is the newest and stays.
      if ('cache_control' in c.block || blocks.length === 1 || !all.some(x => x.key === c.key && x.nth > c.nth)) continue
      blocks.splice(c.j, 1)
    } else {
      const text = c.kind === 'agent' ? c.text.slice(0, c.start) + cut.note + c.text.slice(c.end) : cut.note!
      blocks[c.j] = { type: 'text', text, ...('cache_control' in c.block ? { cache_control: c.block.cache_control } : {}) }
    }
    if (out === messages) out = messages.slice()
    out[c.i] = { ...m, content: typeof m.content === 'string' ? String(blocks[0]!.text) : blocks }
  }
  return out
}

export function dedupeSections(messages: BodyMessage[]): BodyMessage[] {
  let out = messages
  for (const [i, m] of messages.entries()) {
    if (m.role !== 'system') continue
    const original = blocksOf(m), seen = new Set<string>()
    const blocks = original.map(b => {
      if (b?.type !== 'text' || typeof b.text !== 'string') return b
      const text = b.text.split(/(?=^## )/m).filter(s => {
        if (s.length < 200 || !s.startsWith('## ')) return true
        if (seen.has(s)) return false
        seen.add(s); return true
      }).join('')
      return text === b.text ? b : { ...b, text }
    })
    if (blocks.some((b, j) => b !== original[j])) {
      if (out === messages) out = messages.slice()
      out[i] = { ...m, content: typeof m.content === 'string' ? String(blocks[0]!.text) : blocks }
    }
  }
  return out
}

export function imageWriter($: EngineInterface, file: string) {
  let n = 0
  return async (block: Block) => {
    const image = imageOf(block)
    if (!image || image.data.length > MAX_IMAGE_CHARS || image.data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) return
    const path = file.replace(/\/p(\d+)\.md$/, '/i$1-' + ++n + '.' + image.ext)
    try {
      // A crash in this write leaves a partial file that no note names: the state is saved after it.
      await $.fs.write(path, { base64: image.data })
      return path
    } catch { /* A failed archive leaves the block whole. */ }
  }
}

export async function planCuts(messages: BodyMessage[], config: Config, prior: StoredCut[], range: Span, jump?: { file: string; fileText: string; image: ReturnType<typeof imageWriter> }) {
  const cuts: StoredCut[] = [], stats = new Map<string, { count: number; chars: number }>()
  let section = 0, line = jump?.fileText.split('\n').length ?? 0
  const all = candidates(messages)
  const remaining = messages.map(m => blocksOf(m).length)
  for (const c of all) {
    const { key, nth, kind } = c
    if (c.i < range.start || c.i >= range.end || !config[setting[kind]] || (kind === 'file') === !!jump || prior.some(x => x.key === key && x.nth === nth)) continue
    let note: string | undefined
    if (kind === 'repeat') {
      if ('cache_control' in c.block || remaining[c.i]! <= 1 || !all.some(x => x.key === key && x.nth > nth && x.text === c.text)) continue
      remaining[c.i]!--
    } else if (kind === 'file') note = wrapNote('[contextmon prune: the file text left the context; read the file again when you need it.]')
    else if (kind === 'image') {
      const path = await jump!.image(c.block)
      if (!path) continue
      note = '[contextmon prune: an image was here. It left the context; read ' + path + ' to see it again.]'
    } else {
      const b = 'b' + ++section, text = c.text.slice(c.start, c.end)
      const first = line + 1
      line += 1 + text.split('\n').length
      jump!.fileText += '\n## ' + b + ' ' + kind + ' ' + c.label.replace(/\s+/g, ' ') + '\n' + text + '\n'
      const where = jump!.file + ' (section ' + b + ', lines L' + first + '-' + line + ')'
      line++
      note = kind === 'agent' ? '[contextmon prune: the result left the context; read ' + where + ' to get it back.]' : '[contextmon prune: the text of the skill in ' + c.label + ' was here. It left the context; load the skill again when you need its rules, or read ' + where + '.]'
    }
    cuts.push({ key, nth, kind, ...(note === undefined ? {} : { note }) })
    const stat = stats.get(kind) ?? { count: 0, chars: 0 }
    stat.count++; stat.chars += c.end - c.start - (note?.length ?? 0); stats.set(kind, stat)
  }
  return { cuts, stats }
}

export function cutEvents($: EngineInterface, stats: Map<string, { count: number; chars: number }>) {
  for (const [kind, { count, chars }] of stats) void logEvent($, 'prune-cut', estimateChars(Math.max(0, chars)), kind + ' ' + count)
}
