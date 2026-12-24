import { shownInNote } from './alias'
import { findRun, runIndex, toolIds, type BodyMessage, type Span } from './body'
import { lastSystems, replacementFor } from './notes'
import type { StoredRun } from './prunestate'

export type Replacement = { span: Span; run: StoredRun }

export function replace(messages: BodyMessage[], replacements: Replacement[]) {
  const out: BodyMessage[] = []
  const notes = new Map<BodyMessage, string>()
  let at = 0
  let last: Map<string, number> | undefined
  // The API refuses a system message before a user message. A run that ends at a prompt, as after a rewind, leaves its system messages there: they go behind the prompt.
  const push = (from: number, to: number) => {
    let next = from
    while (next < to && messages[next]!.role === 'user') next++
    const lead = out.findLastIndex(m => m.role !== 'system') + 1
    const system = next > from ? out.splice(lead) : []
    out.push(...messages.slice(from, next), ...system, ...messages.slice(next, to))
  }
  for (const { span, run } of replacements.sort((a, b) => a.span.start - b.span.start)) {
    push(at, span.start)
    // A user note stands before the system messages that precede its run: a user message after one is refused, and a mark stands on no system message.
    let lead = out.length
    while (lead > 0 && out[lead - 1]!.role === 'system') lead--
    const { note, riders } = replacementFor(messages, span, shownInNote(run.note), run.kept === true, run.drop, run.drop?.length ? (last ??= lastSystems(messages)) : undefined)
    for (const message of note) notes.set(message, run.first)
    out.push(...note, ...(note[0]!.role === 'user' ? out.splice(lead) : []), ...riders)
    at = span.end
  }
  push(at, messages.length)
  return { messages: out, notes }
}

export function replaceStored(messages: BodyMessage[], runs: StoredRun[]) {
  const found: Replacement[] = []
  let ids: Set<string> | undefined
  let missed = 0
  const index = runs.length > 1 ? runIndex(messages) : undefined
  for (const run of runs) {
    const span = findRun(messages, run.first, run.last, index)
    if (span && !found.some(r => r.span.start < span.end && span.start < r.span.end)) found.push({ span, run })
    else {
      ids ??= new Set(toolIds(messages))
      if (ids.has(run.first) && ids.has(run.last)) missed++
    }
  }
  return { ...replace(messages, found), missed, replaced: found.map(r => r.run) }
}
