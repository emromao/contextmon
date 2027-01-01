import type { EngineInterface } from 'claude-code'

import { bodyKind, parseBody, runIndex, toolIds, type BodyMessage, type Span } from './body'
import { storedSpans } from './notes'
import { RUN } from './config'
import { logEvent } from './events'
import { loadState, saveState, sessionId, stateOf, tagsDir, type PruneState, type StoredRun } from './prunestate'

export type Cause = 'state lost' | 'state unreadable' | 'tags unreadable' | 'shape' | 'error' | 'refused'

const listed = new Map<string, string[]>()
let checked: string | undefined

export function resetGuard(): void {
  listed.clear()
  checked = undefined
}

export function tagName(sessionId: string, toolId: string): string {
  return sessionId + '.' + (/^[A-Za-z0-9_-]{20,128}$/.test(toolId) ? toolId : '-')
}

export async function tagsOf($: EngineInterface): Promise<string[] | undefined> {
  const id = await sessionId($)
  const cached = listed.get(id)
  if (cached) return cached
  const dir = await tagsDir($)
  try {
    const exists = await $.fs.exists(dir)
    const names = exists ? (await $.fs.list(dir)).map(({ name }) => name) : []
    listed.set(id, names)
    return names
  } catch {
    return undefined
  }
}

export function tagged(names: readonly string[] | undefined, sessionId: string): boolean | undefined {
  return names?.some(name => name.startsWith(sessionId + '.'))
}

export async function writeTag($: EngineInterface, toolId: string): Promise<void> {
  const id = await sessionId($)
  const dir = await tagsDir($)
  const name = tagName(id, toolId)
  const made = await $.process.run(['mkdir', '-p', '-m', '700', '--', dir], RUN)
  if (made.exitCode !== 0) throw new Error(made.stderr.trim() || 'contextmon: could not create the tags directory')
  await $.fs.write(dir + '/' + name, new Date(await $.clock.now()).toISOString())
  const names = listed.get(id)
  if (names && !names.includes(name)) names.push(name)
}

export function relatives(names: readonly string[], ids: ReadonlySet<string>, sessionId: string): string[] {
  const found = new Set<string>()
  for (const name of names) {
    const dot = name.indexOf('.')
    if (dot <= 0) continue
    const id = name.slice(0, dot)
    const toolId = name.slice(dot + 1)
    if (id !== sessionId && toolId !== '-' && ids.has(toolId)) found.add(id)
  }
  return [...found].sort()
}

/** The run with `last` at the last call of its span, so that it matches without the run that bounded it, which may not be adopted. */
function endedAt(run: StoredRun, messages: BodyMessage[], span: Span): StoredRun {
  const held = toolIds(messages.slice(span.start, span.end))
  return { ...run, last: held.at(-1)!, ...(run.ids ? { ids: run.ids.filter(id => held.includes(id)) } : {}) }
}

export function adoptable(states: readonly PruneState[], messages: BodyMessage[]): StoredRun[] {
  const found = new Map<string, { span: Span; run: StoredRun }>()
  const lastAssistant = messages.findLastIndex(m => m.role === 'assistant')
  let index: ReturnType<typeof runIndex> | undefined
  for (const state of states) {
    if (state.off !== undefined) continue
    const spans = storedSpans(messages, state.runs, index ??= runIndex(messages))
    for (const [i, run] of state.runs.entries()) {
      if (found.has(run.first)) continue
      const span = spans[i]
      if (span && span.end <= lastAssistant) found.set(run.first, { span, run: index.calls.has(run.last) ? run : endedAt(run, messages, span) })
    }
  }
  const runs: StoredRun[] = []
  let end = 0
  for (const { span, run } of [...found.values()].sort((a, b) => a.span.start - b.span.start)) {
    if (span.start < end) continue
    runs.push(run)
    end = span.end
  }
  return runs
}

export async function adopt($: EngineInterface, text: string, names: readonly string[], id: string, agent?: string): Promise<PruneState | 'failed' | undefined> {
  if (checked === id) return undefined
  if (!names.some(name => name.indexOf('.') > 0 && !name.startsWith(id + '.'))) {
    checked = id
    return undefined
  }
  const body = parseBody(text)
  if (!body || bodyKind(body, agent) === 'other') return undefined
  const ids = toolIds(body.messages)
  if (!ids.length) return undefined
  const found = relatives(names, new Set(ids), id)
  if (!found.length) {
    checked = id
    return undefined
  }
  const states = (await Promise.all(found.map(other => stateOf($, other)))).filter(state => state !== undefined)
  const runs = adoptable(states, body.messages)
  if (!runs.length) {
    checked = id
    return undefined
  }
  // shortcut: cuts are adopted only together with a run; a relative with cuts and no run gives none.
  const seen = new Set<string>(), firsts = new Set(runs.map(r => r.first))
  const cuts = states.filter(s => s.off === undefined).flatMap(s => s.cuts ?? [])
    .filter(c => (c.run === undefined || firsts.has(c.run)) && !seen.has(c.key + ' ' + c.nth) && !!seen.add(c.key + ' ' + c.nth))
  const restored = states.find(s => s.off === undefined && s.restored !== undefined)?.restored
  // A prune off typed before the first request of the fork stays.
  const { stopped } = await loadState($)
  const state: PruneState = { runs, fails: 0, ...(stopped === undefined ? {} : { stopped }), ...(cuts.length ? { cuts } : {}), ...(restored === undefined ? {} : { restored }) }
  try {
    await saveState($, state)
  } catch {
    return 'failed'
  }
  await writeTag($, runs[0]!.first).catch(() => undefined)
  checked = id
  void logEvent($, 'prune-adopt', 0, String(runs.length))
  return state
}

export async function dropTags($: EngineInterface): Promise<void> {
  const names = await tagsOf($)
  if (!names) throw new Error('contextmon: could not list the tags directory')
  const id = await sessionId($)
  const prefix = id + '.'
  const own = names.filter(name => name.startsWith(prefix))
  if (!own.length) return
  const dir = await tagsDir($)
  for (const name of own) {
    const path = dir + '/' + name
    // Another process of the session can have removed it: remove rejects for a missing name.
    try { await $.fs.remove(path) } catch (e) { if (await $.fs.exists(path)) throw e }
  }
  listed.set(id, names.filter(name => !own.includes(name)))
}

export function engineBody(state: PruneState, isTagged: boolean | undefined, text: string | undefined, cause: 'shape' | 'error'): 'pass' | Cause {
  if (state.off !== undefined && state.off !== 'state') return 'pass'
  if (isTagged === undefined && (state.off === 'state' || !state.runs.length)) return 'tags unreadable'
  if (state.off === 'state') return isTagged ? 'state unreadable' : 'pass'
  if (!state.runs.length) return isTagged ? 'state lost' : 'pass'
  if (text === undefined || state.runs.some(({ first, last }) => text.includes(JSON.stringify(first)) || text.includes(JSON.stringify(last)))) return cause
  return 'pass'
}

export async function mayPass($: EngineInterface, text: string | undefined, cause: 'shape' | 'error'): Promise<'pass' | Cause> {
  const isTagged = await tagsOf($).then(async names => tagged(names, await sessionId($))).catch(() => false)
  return engineBody(await loadState($), isTagged, text, cause)
}
