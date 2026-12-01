import { blocksOf, estimate, isRider, isToolMessage, keptBlocks, type Block, type BodyMessage, type Span } from './body'

export const wrapNote = (text: string): string => `<system-reminder>\n${text}\n</system-reminder>`

export const STUB_TEXT = '[contextmon prune: removed, see the note in the first result of this message]'
export const SAID_LEAD = 'To tell you how to proceed, the user said:'
// shortcut: the refusal sentence puts the lead early; deeper matches are quoted output. Use structured refusal data when available.
const SAID_LEAD_LIMIT = 300

export function unwrapNote(note: string): string {
  return note.replace(/^<system-reminder>\n/, '').replace(/\n<\/system-reminder>$/, '')
}

export type Call = { id: string; tool: string; input: Record<string, unknown>; result: string }
export type RunPlan = { first: string; last: string; note: string; kept?: true }
export type JumpPlan = { runs: RunPlan[]; fileText: string; calls: number; tokens: number }

export function shortText({ tool, input, result }: Call): string {
  const ask = tool === 'AskUserQuestion'
  let text: string
  if (ask) {
    const question: unknown = Array.isArray(input.questions) ? input.questions[0]?.question : undefined
    text = `"${typeof question === 'string' ? question : ''}" -> ${result}`
  } else {
    text = [input.description, input.file_path, input.path, input.pattern, input.command, input.url, input.query]
      .find(value => typeof value === 'string') ?? ''
  }
  return [...text.replace(/\s+/g, ' ')].slice(0, ask ? 200 : 80).join('')
}

function resultText(block: Block, placeholders = true): string {
  const { content } = block
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((part: Block) => part?.type === 'text' && typeof part.text === 'string'
    ? [part.text] : placeholders ? [typeof part?.type === 'string' ? `[${part.type}]` : ''] : []).join('\n')
}

export function planJump(messages: readonly BodyMessage[], runs: readonly Span[], o: { file: string; name: string; sessionId: string; iso: string }): JumpPlan {
  const lines = [`# contextmon prune ${o.name} · session ${o.sessionId} · ${o.iso}`, '']
  let calls = 0
  let tokens = 0
  const firstAssistant = messages.findIndex(m => m.role === 'assistant')
  const plans = runs.map((run): RunPlan => {
    const core = messages.slice(run.start, run.end).filter(m => !isRider(m))
    const toolMessages = core.filter(isToolMessage)
    tokens += estimate(toolMessages, { start: 0, end: toolMessages.length })
    const results = new Map<string, string>()
    let last = ''
    for (const m of core) {
      if (m.role !== 'user') continue
      for (const b of blocksOf(m)) {
        if (b?.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue
        last = b.tool_use_id
        results.set(last, resultText(b))
      }
    }

    let first: string | undefined
    const notes: string[] = []
    for (const m of core) {
      if (m.role !== 'assistant' && !isToolMessage(m)) continue
      for (const b of blocksOf(m)) {
        if (b?.type === 'text' && typeof b.text === 'string') {
          lines.push(m.role === 'user' ? '## user text' : '## text')
          for (const line of b.text.split('\n')) lines.push(line)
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
          lines.push(`## ${section} ${label}`, `input: ${JSON.stringify(b.input ?? {})}`, 'output:')
          for (const line of result.split('\n')) lines.push(line)
          notes.push(`${section} L${start}-${lines.length} ${label.replaceAll('<', '&lt;')}`)
          lines.push('')
        }
      }
    }
    const count = notes.length === 1 ? '1 tool call' : `${notes.length} tool calls`
    const heading = `[contextmon prune: ${count} ran here, and the model read the output. The text left the context; read ${o.file} to get it back.]`
    const next = messages[run.start + 1]
    const kept = run.start === firstAssistant && next?.role === 'user' && isToolMessage(next)
      && blocksOf(messages[run.start]!).every(b => b?.type !== 'tool_use' || blocksOf(next).some(r =>
        r?.type === 'tool_result' && r.tool_use_id === b.id))
    return { first: first ?? '', last, note: wrapNote([heading, ...notes].join('\n')), ...(kept ? { kept: true } : {}) }
  })
  return { runs: plans, fileText: lines.join('\n'), calls, tokens }
}

/** A user rider's text joins the note: a user message after a system message is refused. */
export function replacementFor(messages: readonly BodyMessage[], run: Span, wrapped: string, role: 'user' | 'system', kept: boolean): { note: BodyMessage[]; riders: BodyMessage[] } {
  const removed = messages.slice(run.start, run.end)
  const riders = removed.filter(isRider)
  const userText = riders.filter(m => m.role === 'user').flatMap(m => blocksOf(m).map(b => ({ type: 'text', text: b.text })))
  const system = riders.filter(m => m.role === 'system')
  const words: Block[] = []
  for (const m of removed) {
    for (const b of blocksOf(m)) {
      if (b?.type !== 'tool_result' || b.is_error !== true) continue
      const text = resultText(b, false)
      const lead = text.indexOf(SAID_LEAD)
      if (lead !== -1 && lead < SAID_LEAD_LIMIT) words.push({ type: 'text', text: '[the user said, at a refused tool call] ' + text.slice(lead + SAID_LEAD.length).trim() })
    }
  }
  const results = messages[run.start + 1]
  if (kept && results?.role === 'user' && isToolMessage(results)) {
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
  return { note: [{ role, content: [{ type: 'text', text: wrapped }, ...words, ...keptBlocks(messages, run), ...userText] }], riders: system }
}
