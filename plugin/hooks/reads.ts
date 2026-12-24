import { blocksOf, estimateChars, findRun, isToolMessage, runIndex, type BodyMessage, type Span } from './body'
import type { StoredRun } from './prunestate'

const LINE_PREFIX = /^\s*(?:\S*\.md[:-])?\d+[\t→:-]/
const clean = (raw: string): string => raw.replace(LINE_PREFIX, '').replace(LINE_PREFIX, '').trim()
const keyOf = (line: string): string | undefined => /^.{30,160}/su.exec(line)?.[0]

function* resultLines(messages: readonly BodyMessage[], { start, end }: Span) {
  for (let i = start; i < end; i++) {
    const message = messages[i]!
    if (message.role !== 'user') continue
    for (const b of blocksOf(message)) {
      if (b?.type !== 'tool_result') continue
      const parts = Array.isArray(b.content) ? b.content.filter(p => p?.type === 'text').map(p => p.text) : [b.content]
      for (const text of parts) if (typeof text === 'string') for (const raw of text.split('\n')) yield clean(raw)
    }
  }
}

export function copyTokens(original: readonly BodyMessage[], earlier: readonly StoredRun[], messages: readonly BodyMessage[], runs: readonly Span[]): number[] {
  const keys = new Set<string>()
  const index = earlier.length > 1 ? runIndex(original) : undefined
  for (const { first, last } of earlier) {
    const span = findRun(original, first, last, index)
    if (span) for (const line of resultLines(original, span)) { const key = keyOf(line); if (key) keys.add(key) }
  }
  return runs.map(span => {
    let chars = 0
    if (keys.size) for (const line of resultLines(messages, span)) {
      // A prune file holds each archived line after "| " (archiveLines): a line read back from it matches without that prefix too.
      const hit = [line, ...(line.startsWith('| ') ? [clean(line.slice(2))] : [])].find(one => { const key = keyOf(one); return key !== undefined && keys.has(key) })
      if (hit !== undefined) chars += hit.replace(/[\u{10000}-\u{10ffff}]/gu, 'x').length
    }
    return estimateChars(chars)
  })
}

export const isPruneRead = (input: unknown): boolean => /\/contextmon\/prune\/|\/s\d+\/[0-9a-f]{8}p\//.test(JSON.stringify(input))

/** A request that exists only to read removed text back: every tool call of its newest assistant message, at least 1, is a prune read. */
export function isReadBack(messages: readonly BodyMessage[]): boolean {
  const m = messages.findLast(m => m.role === 'assistant')
  const calls = m ? blocksOf(m).filter(b => b?.type === 'tool_use') : []
  return calls.length > 0 && calls.every(b => isPruneRead(b.input))
}

const judged = new Set<string>()
/** REPL read-backs waiting for their output: the key is the owner and the eval number of the receipt, the value the tool name. */
const pending = new Map<string, string>()
const RECEIPT = /^\(dispatched #(\d+)\)/
const NONCES = /event nonces for this delivery: ([^\n—]*)/
const EVENT_TAG = /<event nonce="([^"]+)"[^>]*>/g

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

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(b => (typeof b?.text === 'string' ? b.text : '')).join('\n')
}

/** The chars of each repl-eval event in a Poll result, by eval number. An event ends where the next event with a delivered nonce starts, because a read-back quotes older events. */
export function evalSizes(content: unknown): Map<string, number> {
  const sizes = new Map<string, number>()
  const text = textOf(content)
  const nonces = new Set(text.match(NONCES)?.[1]?.match(/[\w-]+/g) ?? [])
  if (!nonces.size) return sizes
  const starts = [...text.matchAll(EVENT_TAG)].filter(m => nonces.has(m[1]!))
  for (const [i, m] of starts.entries()) {
    const n = m[0].includes('kind="repl-eval"') ? /\beval="(\d+)"/.exec(m[0])?.[1] : undefined
    if (n !== undefined) sizes.set(n, JSON.stringify(text.slice(m.index, starts[i + 1]?.index ?? text.length)).length)
  }
  return sizes
}

/** owner: the subagent id, so a Poll of 1 agent never settles the receipt of another. */
export function checkCalls(messages: readonly BodyMessage[], removed: Readonly<Record<string, number>>, owner = ''): { reads: { tool: string; tokens: number }[]; reruns: { tool: string; tokens: number }[] } {
  const reads: { tool: string; tokens: number }[] = []
  const reruns: { tool: string; tokens: number }[] = []
  // A reply after the calls means that an earlier request held their results: after a resume the judged ids are gone, and the call would count again.
  const at = messages.findLastIndex(m => m.role === 'assistant')
  if (at >= 0 && isToolMessage(messages[at]!)) {
    const results = new Map<string, unknown>()
    const next = messages[at + 1]
    if (next?.role === 'user') for (const b of blocksOf(next)) if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') results.set(b.tool_use_id, b.content)
    const fresh: string[] = []
    for (const b of blocksOf(messages[at]!)) {
      if (b?.type !== 'tool_use' || typeof b.id !== 'string' || typeof b.name !== 'string' || judged.has(b.id)) continue
      // Only the ids of the latest tool message matter.
      // shortcut: a retried message with over 1000 calls counts its reruns twice; raise the limit when one shows.
      if (judged.size >= 1000) judged.delete(judged.values().next().value!)
      judged.add(b.id)
      fresh.push(b.id)
      if (isPruneRead(b.input)) {
        // A REPL call returns only a receipt: its output comes in a later Poll result.
        const n = RECEIPT.exec(textOf(results.get(b.id)).trim())?.[1]
        if (n === undefined) reads.push({ tool: b.name, tokens: results.has(b.id) ? Math.ceil(JSON.stringify(results.get(b.id) ?? '').length / 2.6) : 0 })
        else {
          if (pending.size >= 1000) pending.delete(pending.keys().next().value!)
          pending.set(owner + '#' + n, b.name)
        }
      }
      if (typeof b.input !== 'object' || b.input === null || Object.keys(b.input).length === 0) continue
      const hash = callHash(b.name, b.input)
      if (Object.hasOwn(removed, hash)) reruns.push({ tool: b.name, tokens: removed[hash]! })
    }
    if (pending.size) for (const id of fresh) for (const [n, chars] of evalSizes(results.get(id))) {
      const tool = pending.get(owner + '#' + n)
      if (tool === undefined) continue
      pending.delete(owner + '#' + n)
      reads.push({ tool, tokens: Math.ceil(chars / 2.6) })
    }
  }
  return { reads, reruns }
}

export function resetReads(): void {
  judged.clear()
  pending.clear()
}
