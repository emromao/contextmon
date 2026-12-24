import { shownInNote } from './alias'
import type { EngineInterface } from 'claude-code'
import type { StoredCut } from '../types'
import { blocksOf, estimateChars, type Block, type BodyMessage, type Span } from './body'
import type { Config } from './config'
import { addBy, IMAGE_TOKENS } from './saved'
import { logEvent } from './events'
import { archiveLines, wrapNote } from './notes'
import { hashText } from './reads'

const fileStart = '<system-reminder>\nResult of calling the Read tool:'
const skillStart = 'Base directory for this skill:'
const MAX_IMAGE_CHARS = 16 * 2 ** 20 // base64 chars, about 12 MiB of image
const setting = { image: 'pruneImages', agent: 'pruneAgentOutput', skill: 'pruneSkills', file: 'pruneRestored', repeat: 'pruneRepeats' } as const

export function imageOf(block: Block) {
  const source = block?.source as { type?: unknown; data?: unknown; media_type?: unknown } | null
  if (block?.type !== 'image' || source?.type !== 'base64' || typeof source.data !== 'string') return
  const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as Record<string, string>)[String(source.media_type)]
  if (typeof ext === 'string') return { data: source.data, ext }
}
function candidate(block: Block, system: boolean) {
  const image = system ? undefined : imageOf(block)
  if (image) return { kind: 'image' as const, text: image.data, label: '', start: 0, end: image.data.length }
  if (block?.type !== 'text' || typeof block.text !== 'string') return
  const text = block.text, trimmed = text.trimStart()
  let kind: StoredCut['kind'], label = '', start = 0, end = text.length
  const open = '<task-notification>'
  // A result that arrives while the model works stands in a system message, among other reminders and with no reminder tag.
  if (trimmed.startsWith(open) || ((system || trimmed.startsWith('<system-reminder>')) && text.includes('\n' + open))) {
    const from = text.indexOf(open)
    // The result element comes after the summary; a summary can quote the tag.
    start = text.indexOf('<result>', Math.max(from, text.indexOf('</summary>', from))) + 8
    // The cut runs to the end of the notification: the diagnostics and usage after the result go with it.
    end = text.lastIndexOf('</task-notification>')
    // A block with 2 notifications stays whole: 1 cut cannot name which result it took.
    if (start < 8 || end - start < 1000 || text.indexOf(open) !== text.lastIndexOf(open)) return
    kind = 'agent'; label = /<summary>([\s\S]*?)<\/summary>/.exec(text.slice(from))?.[1] ?? ''
    // The engine can add other text to a system message later, so its key holds the notification alone.
    if (system) return { kind, text, label, start, end, id: text.slice(from, end) }
  } else if (system) return
  else if (text.startsWith(skillStart)) {
    kind = 'skill'; label = text.split('\n', 1)[0]!.slice(skillStart.length).trim()
  } else if (text.startsWith(fileStart)) kind = 'file'
  else if (trimmed.startsWith('<system-reminder>') && !trimmed.startsWith('<system-reminder>\n[contextmon prune:')) kind = 'repeat'
  else return
  return { kind, text, label, start, end }
}

// The key of an image holds its length and both ends; the sum adds about 4096 chars spread over all of it.
// shortcut: 2 images of 1 length that differ in fewer chars than the step between 2 samples still match; hash the whole text when a note names the wrong image.
export function imageSum(text: string): string {
  const step = Math.max(1, Math.ceil(text.length / 4096))
  let sample = ''
  for (let i = 0; i < text.length; i += step) sample += text[i]
  return hashText(sample)
}

export function candidates(messages: readonly BodyMessage[]) {
  const counts = new Map<string, number>()
  return messages.flatMap((m, i) => m.role !== 'user' && m.role !== 'system' ? [] : blocksOf(m).flatMap((block, j) => {
    const c = candidate(block, m.role === 'system')
    if (!c) return []
    const id = c.id ?? c.text
    const hash = hashText(c.kind === 'image' ? id.slice(0, 2048) + id.slice(-2048) : id)
    const key = c.kind + ':' + id.length + ':' + hash, nth = counts.get(key) ?? 0
    counts.set(key, nth + 1)
    return [{ ...c, key, nth, i, j, block }]
  }))
}

export const SEGMENT = 'repeat:row:'

// A jump drops system rows and the body after it renumbers the later copies, so copies are counted on the engine body.
function segmentCopies(origin: readonly BodyMessage[]) {
  const counts = new Map<string, number>(), copies = new Map<BodyMessage, StoredCut[]>()
  for (const m of origin) {
    if (m.role !== 'system') continue
    const cuts: StoredCut[] = []
    for (const block of blocksOf(m)) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      for (const s of block.text.split('\n\n')) {
        if (s.length < 40) continue
        const key = SEGMENT + s.length + ':' + hashText(s), nth = counts.get(key) ?? 0
        counts.set(key, nth + 1)
        cuts.push({ kind: 'repeat', key, nth })
      }
    }
    copies.set(m, cuts)
  }
  return copies
}

// System hook output is joined into paragraphs; only copies in a different, later message count.
function systemRepeats(messages: BodyMessage[], origin: readonly BodyMessage[], select: (i: number, cut: StoredCut) => boolean) {
  const latest = new Map<string, number>(), copies = segmentCopies(origin)
  const parts = messages.map((m, i) => m.role !== 'system' ? [] : blocksOf(m).map(block => {
    if (block?.type !== 'text' || typeof block.text !== 'string') return
    const segments = block.text.split('\n\n')
    for (const s of segments) if (s.length >= 40) latest.set(s, i)
    return segments
  }))
  return messages.flatMap((m, i) => {
    // A row the engine did not send (a note) has no copy number and stays.
    const numbered = copies.get(m)
    if (!parts[i]!.length || !numbered) return []
    let n = 0
    const removed: { cut: StoredCut; chars: number }[] = []
    let wouldDropMark = false
    const blocks = blocksOf(m).flatMap((block, j) => {
      const segments = parts[i]![j]
      if (!segments) return [block]
      const kept = segments.filter(s => {
        if (s.length < 40) return true
        const cut = numbered[n++]!
        if (latest.get(s)! <= i || !select(i, cut)) return true
        removed.push({ cut, chars: s.length }); return false
      })
      if (kept.length === segments.length) return [block]
      if (!kept.length && 'cache_control' in block) wouldDropMark = true
      return kept.length ? [{ ...block, text: kept.join('\n\n') }] : []
    })
    if (!removed.length || wouldDropMark || (!blocks.length && Object.keys(m).length !== 2)) return []
    return [{ i, removed, message: blocks.length ? { ...m, content: typeof m.content === 'string' ? String(blocks[0]!.text) : blocks } : undefined }]
  })
}

export function agentCutChars(messages: readonly BodyMessage[], cuts: StoredCut[]): number {
  if (!cuts.some(c => c.kind === 'agent')) return 0
  let chars = 0
  for (const c of candidates(messages)) {
    if (c.kind !== 'agent') continue
    const cut = cuts.find(x => x.key === c.key && x.nth === c.nth)
    if (cut?.note !== undefined) chars += Math.max(0, c.end - c.start - cut.note.length - '</result>'.length)
  }
  return chars
}

export function applyCuts(messages: BodyMessage[], cuts: StoredCut[], origin: readonly BodyMessage[]): BodyMessage[] {
  if (!cuts.length) return messages
  let out = messages
  // Work backwards so deleting a block keeps earlier block indexes valid.
  const all = candidates(messages), moved = new Set<number>()
  for (const c of all.slice().reverse()) {
    const cut = cuts.find(x => x.key === c.key && x.nth === c.nth)
    // A cut from a version before the sum has none: its key decides alone.
    if (!cut || (cut.sum !== undefined && cut.sum !== imageSum(c.text))) continue
    const m = out[c.i]!, blocks = blocksOf(m).slice()
    if (cut.kind === 'repeat') {
      // After a fork or a rewind the later copy can be gone: then this copy is the newest and stays.
      if ('cache_control' in c.block || blocks.length === 1 || !all.some(x => x.key === c.key && x.nth > c.nth)) continue
      blocks.splice(c.j, 1)
    } else {
      const note = shownInNote(cut.note!)
      const text = c.kind === 'agent' ? c.text.slice(0, c.start) + note + '</result>' + c.text.slice(c.end) : note
      blocks[c.j] = { type: 'text', text, ...('cache_control' in c.block ? { cache_control: c.block.cache_control } : {}) }
    }
    if (out === messages) out = messages.slice()
    out[c.i] = { ...m, content: typeof m.content === 'string' ? String(blocks[0]!.text) : blocks }
    moved.add(c.i)
  }
  if (cuts.some(c => c.key.startsWith(SEGMENT))) {
    // shortcut: a system message with a moved result keeps its repeated parts; cut both when those parts cost.
    const changes = systemRepeats(messages, origin, (i, c) => !moved.has(i) && cuts.some(x => x.key === c.key && x.nth === c.nth))
    if (changes.length && out === messages) out = messages.slice()
    for (const { i, message } of changes.reverse()) out.splice(i, 1, ...(message ? [message] : []))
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
    // A crash in this write leaves a partial file that no note names: the state is saved after it.
    await $.fs.write(path, { base64: image.data })
    return path
  }
}

export async function storeImages(messages: readonly BodyMessage[], runs: readonly Span[], image: ReturnType<typeof imageWriter>) {
  const images = new Map<Block, string>()
  let imageChars = 0
  for (const { start, end } of runs) {
    for (const m of messages.slice(start, end)) for (const b of blocksOf(m)) {
      if (m.role !== 'user' || b?.type !== 'tool_result' || !Array.isArray(b.content)) continue
      for (const part of b.content) {
        const path = await image(part)
        if (path) { images.set(part, path); imageChars += part.source.data.length }
      }
    }
  }
  return { images, imageChars }
}

export async function planCuts(messages: BodyMessage[], config: Config, prior: StoredCut[], range: Span, jump?: { file: string; fileText: string; image: ReturnType<typeof imageWriter>; origin: readonly BodyMessage[]; keeps?: (block: Block) => boolean }) {
  const cuts: StoredCut[] = [], stats = new Map<StoredCut['kind'], { count: number; chars: number }>()
  let section = 0, line = jump?.fileText.split('\n').length ?? 0
  const all = candidates(messages)
  const remaining = messages.map(m => blocksOf(m).length)
  let firstChange = Infinity
  if (jump && config.pruneRepeats) {
    const moved = new Set(all.filter(c => c.kind === 'agent' && (config.pruneAgentOutput || prior.some(x => x.key === c.key && x.nth === c.nth))).map(c => c.i))
    const changes = systemRepeats(messages, jump.origin, (i, c) => i >= range.start && i < range.end && !moved.has(i) && !prior.some(x => x.key === c.key && x.nth === c.nth))
    const stat = { count: 0, chars: 0 }
    for (const { i, removed } of changes) {
      firstChange = Math.min(firstChange, i)
      for (const { cut, chars } of removed) { cuts.push(cut); stat.count++; stat.chars += chars }
    }
    if (stat.count) stats.set('repeat', stat)
  }
  for (const c of all) {
    const { key, nth, kind } = c
    // An image in the first prompt sits before the start context: a cut there rebuilds all of it.
    if (kind === 'image' && (jump?.keeps?.(c.block) || !messages.slice(0, c.i).some(m => m.role === 'assistant'))) continue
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
      const archived = archiveLines(text)
      line += 1 + archived.length
      jump!.fileText += '\n## ' + b + ' ' + kind + ' ' + c.label.replace(/\s+/g, ' ') + '\n' + archived.join('\n') + '\n'
      const where = jump!.file + ' (section ' + b + ', lines L' + first + '-' + line + ')'
      line++
      note = kind === 'agent' ? '[contextmon prune: the result left the context; read ' + where + ' to get it back.]' : '[contextmon prune: the text of the skill in ' + c.label + ' was here. It left the context; load the skill again when you need its rules, or read ' + where + '.]'
    }
    firstChange = Math.min(firstChange, c.i)
    cuts.push({ key, nth, kind, ...(note === undefined ? {} : { note }), ...(kind === 'image' ? { sum: imageSum(c.text) } : {}) })
    const stat = stats.get(kind) ?? { count: 0, chars: 0 }
    stat.count++; stat.chars += c.end - c.start - (note?.length ?? 0); stats.set(kind, stat)
  }
  return { cuts, stats, firstChange }
}

export function cutEvents($: EngineInterface, stats: Map<StoredCut['kind'], { count: number; chars: number }>) {
  for (const [kind, { count, chars }] of stats) {
    const tokens = kind === 'image' ? count * IMAGE_TOKENS : estimateChars(Math.max(0, chars))
    void logEvent($, 'prune-cut', tokens, kind + ' ' + count)
    void addBy($, setting[kind], tokens)
  }
}
