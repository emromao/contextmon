import type { SessionMessage, ToolUseSummary } from 'claude-code'

/** Pure prune rules: turn tool messages into notes and file text. No `$`, no I/O. */
export const MARKER = 'contextmon-prune'
export const MAX_MESSAGES = 4096
/** M4 decides both: the role of a note, and its wrapper. */
export const NOTE_ROLE: 'user' | 'assistant' = 'user'
export const wrapNote = (text: string): string => `<system-reminder>\n${text}\n</system-reminder>`

export function isToolMessage(m: SessionMessage): boolean {
  return m.role === 'assistant' ? m.toolUses.length > 0 : (m.toolResults?.length ?? 0) > 0
}

export function shortText(use: ToolUseSummary, resultText?: string): string {
  const { input } = use
  const ask = use.tool === 'AskUserQuestion'
  let text = ''
  if (ask) {
    const question = Array.isArray(input.questions) ? input.questions[0]?.question : undefined
    text = `"${typeof question === 'string' ? question : ''}" -> ${resultText ?? use.text ?? ''}`
  } else {
    text = [input.description, input.file_path, input.path, input.pattern, input.command, input.url, input.query]
      .find(value => typeof value === 'string') ?? ''
  }
  const short = text.replace(/\s+/g, ' ').slice(0, ask ? 200 : 80)
  return use.agentId === undefined ? short : `${short} (agent ${use.agentId})`
}

export type PrunePlan = { messages: SessionMessage[]; fileText: string; calls: number; tokens: number }

/** undefined when no message is a tool message. */
export function planPrune(messages: readonly SessionMessage[], o: { file: string; name: string; sessionId: string; iso: string }): PrunePlan | undefined {
  const kept: SessionMessage[] = []
  const lines = [`# contextmon prune ${o.name} · session ${o.sessionId} · ${o.iso}`, '']
  let found = false
  let calls = 0
  let chars = 0
  for (let i = 0; i < messages.length;) {
    const m = messages[i]!
    if (!isToolMessage(m)) {
      kept.push(m)
      i++
      continue
    }

    found = true
    const start = i++
    while (i < messages.length && isToolMessage(messages[i]!)) i++
    const run = messages.slice(start, i)
    const results = new Map<string, string>()
    for (const removed of run) {
      for (const result of removed.toolResults ?? []) results.set(result.tool_use_id, result.text)
    }

    const called = new Set(run.flatMap(removed => removed.toolUses.map(use => use.tool_use_id)))
    const notes: string[] = []
    const prompts: SessionMessage[] = []
    const section = (label: string, input: string | undefined, result: string): void => {
      const id = `r${++calls}`
      const first = lines.length + 1
      lines.push(`## ${id} ${label}`, ...(input === undefined ? [] : [`input: ${input}`]), 'output:', ...result.split('\n'))
      notes.push(`${id} L${first}-${lines.length} ${label}`)
      lines.push('')
      chars += (input?.length ?? 0) + result.length
    }
    for (const removed of run) {
      chars += removed.text.length
      if (removed.text) {
        lines.push(removed.role === 'user' ? '## user text' : '## text')
        for (const line of removed.text.split('\n')) lines.push(line)
        lines.push('')
      }
      if (removed.role === 'user') {
        if (removed.text) prompts.push({ role: 'user', text: removed.text, toolUses: [] })
        // A result whose call sits outside the run (cut off by the engine's row limit): its text goes to the file too.
        for (const result of removed.toolResults ?? []) if (!called.has(result.tool_use_id)) section('(result without its call)', undefined, result.text)
        continue
      }
      for (const use of removed.toolUses) {
        const result = use.text ?? results.get(use.tool_use_id) ?? ''
        const short = shortText(use, result)
        section(short ? `${use.tool}: ${short}` : use.tool, JSON.stringify(use.input), result)
      }
    }
    const count = notes.length === 1 ? '1 tool call' : `${notes.length} tool calls`
    const heading = `[contextmon prune: ${count} removed here. Full text: ${o.file}]`
    kept.push({ role: NOTE_ROLE, text: wrapNote([heading, ...notes].join('\n')), toolUses: [] }, ...prompts)
  }
  if (found) {
    return { messages: kept, fileText: lines.join('\n'), calls, tokens: Math.ceil(chars / 4) }
  }
}
