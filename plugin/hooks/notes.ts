import { blocksOf, estimate, isRider, isToolMessage, keptBlocks, type Block, type BodyMessage, type Span } from './body'

export const wrapNote = (text: string): string => `<system-reminder>\n${text}\n</system-reminder>`

export type Call = { id: string; tool: string; input: Record<string, unknown>; result: string }
export type RunPlan = { first: string; last: string; note: string }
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
  return text.replace(/\s+/g, ' ').slice(0, ask ? 200 : 80)
}

function resultText(block: Block): string {
  const { content } = block
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part: Block) => part?.type === 'text' && typeof part.text === 'string'
    ? part.text : typeof part?.type === 'string' ? `[${part.type}]` : '').join('\n')
}

export function planJump(messages: readonly BodyMessage[], runs: readonly Span[], o: { file: string; name: string; sessionId: string; iso: string }): JumpPlan {
  const lines = [`# contextmon prune ${o.name} · session ${o.sessionId} · ${o.iso}`, '']
  let calls = 0
  let tokens = 0
  const plans = runs.map(run => {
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
    const heading = `[contextmon prune: ${count} removed here. Full text: ${o.file}]`
    return { first: first ?? '', last, note: wrapNote([heading, ...notes].join('\n')) }
  })
  return { runs: plans, fileText: lines.join('\n'), calls, tokens }
}

/** A user rider's text joins the note: a user message after a system message is refused. */
export function replacementFor(messages: readonly BodyMessage[], run: Span, note: string, role: 'user' | 'system'): BodyMessage[] {
  const riders = messages.slice(run.start, run.end).filter(isRider)
  const userText = riders.filter(m => m.role === 'user').flatMap(m => blocksOf(m).map(b => ({ type: 'text', text: b.text })))
  return [{ role, content: [{ type: 'text', text: note }, ...keptBlocks(messages, run), ...userText] }, ...riders.filter(m => m.role === 'system')]
}
