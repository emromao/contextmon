import { blocksOf, isToolMessage, type BodyMessage, type Span } from './body'

const judged = new Set<string>()

export function callHash(tool: string, input: unknown): string {
  return hashText(tool + '\n' + JSON.stringify(input ?? {}))
}

export function hashText(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function removedCalls(messages: readonly BodyMessage[], runs: readonly Span[]): Record<string, number> {
  const removed: Record<string, number> = {}
  for (const { start, end } of runs) {
    const run = messages.slice(start, end)
    const results = new Map<string, unknown>()
    for (const m of run) {
      if (m.role !== 'user') continue
      for (const b of blocksOf(m)) {
        if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') results.set(b.tool_use_id, b.content)
      }
    }
    for (const m of run) {
      if (m.role !== 'assistant') continue
      for (const b of blocksOf(m)) {
        if (b?.type !== 'tool_use' || typeof b.id !== 'string' || typeof b.name !== 'string') continue
        const chars = JSON.stringify(b.input ?? {}).length + JSON.stringify(results.get(b.id) ?? '').length
        removed[callHash(b.name, b.input)] = Math.ceil(chars / 2.6)
      }
    }
  }
  return removed
}

export function checkCalls(messages: readonly BodyMessage[], removed: Readonly<Record<string, number>>): { reads: { tool: string; tokens: number }[]; reruns: { tool: string; tokens: number }[] } {
  const reads: { tool: string; tokens: number }[] = []
  const reruns: { tool: string; tokens: number }[] = []
  const at = messages.findLastIndex(m => m.role === 'assistant' && isToolMessage(m))
  if (at >= 0) {
    const results = new Map<string, unknown>()
    const next = messages[at + 1]
    if (next?.role === 'user') for (const b of blocksOf(next)) if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') results.set(b.tool_use_id, b.content)
    for (const b of blocksOf(messages[at]!)) {
      if (b?.type !== 'tool_use' || typeof b.id !== 'string' || typeof b.name !== 'string' || judged.has(b.id)) continue
      // Only the ids of the latest tool message matter.
      if (judged.size >= 1000) judged.delete(judged.values().next().value!)
      judged.add(b.id)
      if (JSON.stringify(b.input)?.includes('/contextmon/prune/')) reads.push({ tool: b.name, tokens: results.has(b.id) ? Math.ceil(JSON.stringify(results.get(b.id) ?? '').length / 2.6) : 0 })
      if (typeof b.input !== 'object' || b.input === null || Object.keys(b.input).length === 0) continue
      const hash = callHash(b.name, b.input)
      if (Object.hasOwn(removed, hash)) reruns.push({ tool: b.name, tokens: removed[hash]! })
    }
  }
  return { reads, reruns }
}

export function resetReads(): void {
  judged.clear()
}
