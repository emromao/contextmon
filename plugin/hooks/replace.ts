import { shownInNote } from './alias'
import { findRun, runIndex, toolIds, type BodyMessage, type Span } from './body'
import { replacementFor } from './notes'
import type { StoredRun } from './prunestate'

export type Replacement = { span: Span; run: StoredRun }

export function replace(messages: BodyMessage[], replacements: Replacement[]) {
  const out: BodyMessage[] = []
  const notes = new Map<BodyMessage, string>()
  let at = 0
  for (const { span, run } of replacements.sort((a, b) => a.span.start - b.span.start)) {
    out.push(...messages.slice(at, span.start))
    // A user note stands before the system messages that precede its run: a user message after one is refused, and a mark stands on no system message.
    let lead = out.length
    while (lead > 0 && out[lead - 1]!.role === 'system') lead--
    // shortcut: a run with no assistant message before it keeps its system note in place with user text labelled (settled() marks the system message before the first call, and a user note there is unproven at the API), upgrade when a live request proves the shape.
    const role = lead < out.length && !out.some(m => m.role === 'assistant') ? 'system' : 'user'
    const { note, riders } = replacementFor(messages, span, shownInNote(run.note), role, run.kept === true, run.drop)
    for (const message of note) notes.set(message, run.first)
    out.push(...note, ...(note[0]!.role === 'user' ? out.splice(lead) : []), ...riders)
    at = span.end
  }
  out.push(...messages.slice(at))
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
