import { blocksOf, estimate, hasResults, isRider, keepsCall, isToolMessage, keptBlocks, type Block, type BodyMessage, type Span } from './body'

export const archiveLines = (text: string): string[] => text.split(/\r\n|[\r\n]/).map(line => '| ' + line)

export const wrapNote = (text: string): string => `<system-reminder>\n${text}\n</system-reminder>`

export const CHECK_TEXT = '[contextmon: this conversation is long, and old tool output leaves the context soon. In your next message, in the same message as your next tool call, write a checkpoint as plain text: the state of the task, the facts, decisions and file paths with line numbers that you still need, and what is left to do. The checkpoint stays in the context; the old output moves to a file. Do not stop for it: go on with the task in that same message.]'
export const BATCH_TEXT = '[contextmon: each message you send reads this whole conversation again, so a task costs less with fewer messages. When you need several reads, searches or other read-only commands that do not depend on each other, send all of them as tool calls in 1 message. Wait for a result only when the next call needs it.]'
export const STUB_TEXT = '[contextmon prune: removed, see the note in the first result of this message]'
export const PICTURES_TEXT = 'Screenshots left with it: take a new screenshot to see the present; read the file only to see the past.'
export const SAID_LEAD = 'To tell you how to proceed, the user said:'
export const REFUSAL_LEAD = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). " + SAID_LEAD

export function unwrapNote(note: string): string {
  return note.replace(/^<system-reminder>\n/, '').replace(/\n<\/system-reminder>$/, '')
}

export type Call = { id: string; tool: string; input: Record<string, unknown>; result: string }
export type RunPlan = { first: string; last: string; note: string; copies?: number; kept?: true; drop?: number[] }
export type JumpPlan = { runs: RunPlan[]; fileText: string; calls: number; tokens: number }

export function shortText({ tool, input, result }: Call): string {
  const collapse = (text: string) => text.replace(/\s+/g, ' ')
  if (tool === 'AskUserQuestion') {
    const questions = Array.isArray(input.questions) ? input.questions : []
    const reply = collapse(result)
    const found: { question: string; marker: number; start: number }[] = []
    let from = 0
    for (const entry of questions) {
      if (typeof entry?.question !== 'string') continue
      const question = collapse(entry.question)
      const marker = '"' + question + '"="'
      const at = reply.indexOf(marker, from)
      if (at < 0) {
        if (!found.length) break
        continue
      }
      from = at + marker.length
      found.push({ question, marker: at, start: from })
    }
    if (found.length) return found.map(({ question, start }, i) => {
      const end = reply.lastIndexOf('"', (found[i + 1]?.marker ?? reply.length) - 1)
      return '"' + [...question].slice(0, 80).join('') + '" -> ' + reply.slice(start, end)
    }).join('; ')
    const q: unknown = questions[0]?.question
    return [...collapse('"' + (typeof q === 'string' ? q : '') + '" -> ' + result)].slice(0, 200).join('')
  }
  for (const key of ['description', 'file_path', 'path', 'pattern', 'command', 'url', 'query', 'code']) {
    const value = input[key]
    if (typeof value !== 'string') continue
    const chars = [...collapse(value)]
    if ((key === 'file_path' || key === 'path') && chars.length > 80) return '…' + chars.slice(-79).join('')
    return chars.slice(0, 80).join('')
  }
  return ''
}

function resultText(block: Block, images?: ReadonlyMap<Block, string>): string {
  const { content } = block
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((part: Block) => {
    if (part?.type === 'text' && typeof part.text === 'string') return [part.text]
    if (!images) return []
    if (typeof part?.type !== 'string') return ['']
    if (images.has(part)) return [`[image: ${images.get(part)}]`]
    if (part.type === 'tool_reference' && typeof part.tool_name === 'string') return [`[tool_reference: ${part.tool_name}, no longer loaded]`]
    return [`[${part.type}: no copy kept]`]
  }).join('\n')
}

export function planJump(messages: readonly BodyMessage[], runs: readonly Span[], o: { file: string; name: string; sessionId: string; iso: string; images?: ReadonlyMap<Block, string>; isPicture?: (block: Block) => boolean }): JumpPlan {
  const lines = [`# contextmon prune ${o.name} · session ${o.sessionId} · ${o.iso}`, '']
  const images = o.images ?? new Map<Block, string>()
  let calls = 0
  let tokens = 0
  const lastPlain = new Map<string, number>()
  messages.forEach((m, i) => {
    if (m.role === 'system' && Object.keys(m).length === 2 && !blocksOf(m).some(b => b && Object.hasOwn(b, 'cache_control'))) {
      lastPlain.set(JSON.stringify(m), i)
    }
  })
  const plans = runs.map((run): RunPlan => {
    const removed = messages.slice(run.start, run.end)
    const drop: number[] = []
    let rider = 0
    removed.forEach((m, i) => {
      if (!isRider(m) || m.role !== 'system') return
      if ((lastPlain.get(JSON.stringify(m)) ?? -1) > run.start + i) drop.push(rider)
      rider++
    })
    const core = removed.filter(m => !isRider(m))
    const toolMessages = core.filter(isToolMessage)
    tokens += estimate(toolMessages, { start: 0, end: toolMessages.length })
    const results = new Map<string, string>()
    const failed = new Set<string>()
    let last = '', pictures = false
    for (const m of core) {
      if (m.role !== 'user') continue
      for (const b of blocksOf(m)) {
        if (b?.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue
        last = b.tool_use_id
        results.set(last, resultText(b, images))
        if (b.is_error === true) failed.add(last)
        if (o.isPicture && Array.isArray(b.content) && b.content.some(o.isPicture)) pictures = true
      }
    }

    let first: string | undefined
    const notes: string[] = []
    for (const m of core) {
      if (m.role !== 'assistant' && !isToolMessage(m)) continue
      for (const b of blocksOf(m)) {
        if (b?.type === 'text' && typeof b.text === 'string') {
          lines.push(m.role === 'user' ? '## user text' : '## text')
          for (const line of archiveLines(b.text)) lines.push(line)
          lines.push('')
        } else if (m.role === 'assistant' && b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.length) {
          lines.push('## thinking')
          for (const line of archiveLines(b.thinking)) lines.push(line)
          lines.push('')
        } else if (m.role === 'assistant' && b?.type === 'tool_use' && typeof b.id === 'string') {
          first ??= b.id
          const tool = typeof b.name === 'string' ? b.name : ''
          const input = typeof b.input === 'object' && b.input !== null && !Array.isArray(b.input)
            ? b.input as Record<string, unknown> : {}
          const result = results.get(b.id) ?? ''
          const short = b.input == null ? '' : shortText({ id: b.id, tool, input, result })
          const name = tool.replace(/\s+/g, ' ').trim()
          const label = short ? `${name}: ${short}` : name
          const section = `r${++calls}`
          const start = lines.length + 1
          lines.push(`## ${section} ${label}`, `input: ${JSON.stringify(b.input ?? {})}`, failed.has(b.id) ? 'output (error):' : 'output:')
          for (const line of archiveLines(result)) lines.push(line)
          notes.push(`${section} L${start}-${lines.length} ${JSON.stringify(label).replaceAll('<', '&lt;')}${failed.has(b.id) ? ' (failed)' : ''}`)
          lines.push('')
        }
      }
    }
    const count = notes.length === 1 ? '1 tool call' : `${notes.length} tool calls`
    const heading = `[contextmon prune: ${count} ran here, and the model read the output. The text left the context; read ${o.file} to get it back.]`
    const kept = keepsCall(messages, run.start)
    return { first: first ?? '', last, note: wrapNote([heading, ...(pictures ? [PICTURES_TEXT] : []), ...notes].join('\n')), ...(kept ? { kept: true } : {}), ...(drop.length ? { drop } : {}) }
  })
  return { runs: plans, fileText: lines.join('\n'), calls, tokens }
}

/** The index of the last copy of each system message, by its JSON text. */
export function lastSystems(messages: readonly BodyMessage[]): Map<string, number> {
  const last = new Map<string, number>()
  messages.forEach((m, i) => { if (m.role === 'system') last.set(JSON.stringify(m), i) })
  return last
}

/** A user rider's text joins the note: a user message after a system message is refused. */
export function replacementFor(messages: readonly BodyMessage[], run: Span, wrapped: string, kept: boolean, drop: readonly number[] = [], last: ReadonlyMap<string, number> = drop.length ? lastSystems(messages) : new Map()): { note: BodyMessage[]; riders: BodyMessage[] } {
  const removed = messages.slice(run.start, run.end)
  const riders = removed.filter(isRider)
  const userText = riders.filter(m => m.role === 'user').flatMap(m => blocksOf(m).map(b => ({ type: 'text', text: b.text })))
  // shortcut: drop holds positions, so a rider that leaves an old run shifts them; store a content hash when that happens.
  // A dropped rider stays out only while its later copy is still in the body: a rewind can remove that copy.
  const system = removed.flatMap((m, i) => m.role === 'system' && isRider(m) ? [{ m, at: run.start + i }] : [])
    .filter(({ m, at }, i) => !drop.includes(i) || last.get(JSON.stringify(m))! <= at).map(({ m }) => m)
  const words: Block[] = []
  for (const m of removed) {
    for (const b of blocksOf(m)) {
      if (b?.type !== 'tool_result' || b.is_error !== true) continue
      const text = resultText(b)
      if (text.startsWith(REFUSAL_LEAD)) words.push({ type: 'text', text: "[the refused call's result said] " + JSON.stringify(text.slice(REFUSAL_LEAD.length).trim().slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '')) })
    }
  }
  if (kept && hasResults(messages, run.start)) {
    const results = messages[run.start + 1]!
    let first = true
    const content = blocksOf(results).map(b => {
      if (b?.type !== 'tool_result') return b
      const text = first ? unwrapNote(wrapped) : STUB_TEXT
      first = false
      return { ...b, content: text }
    })
    content.push(...words, ...keptBlocks(messages, { start: run.start + 2, end: run.end }), ...userText)
    return { note: [messages[run.start]!, { ...results, content }], riders: system }
  }
  return { note: [{ role: 'user', content: [{ type: 'text', text: wrapped }, ...words, ...keptBlocks(messages, run), ...userText] }], riders: system }
}
