import { findRun, type BodyMessage, type Span } from './body'
import { replacementFor } from './notes'
import type { StoredRun } from './prunestate'

export type Replacement = { span: Span; run: StoredRun }

export function replace(messages: BodyMessage[], replacements: Replacement[]) {
  const out: BodyMessage[] = []
  const notes = new Map<BodyMessage, string>()
  let at = 0
  for (const { span, run } of replacements.sort((a, b) => a.span.start - b.span.start)) {
    out.push(...messages.slice(at, span.start))
    const { note, riders } = replacementFor(messages, span, run.note, out.at(-1)?.role === 'system' ? 'system' : 'user', run.kept === true)
    for (const message of note) notes.set(message, run.first)
    out.push(...note, ...riders)
    at = span.end
  }
  out.push(...messages.slice(at))
  return { messages: out, notes }
}

export function replaceStored(messages: BodyMessage[], runs: StoredRun[]) {
  const found: Replacement[] = []
  for (const run of runs) {
    const span = findRun(messages, run.first, run.last)
    if (span && !found.some(r => r.span.start < span.end && span.start < r.span.end)) found.push({ span, run })
  }
  return replace(messages, found)
}
