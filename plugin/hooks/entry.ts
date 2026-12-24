// The entry rules: rows the engine injects, before they are stored. Repeats of the output style reminder are
// dropped, and after a compaction the skills block keeps only each skill's name and path.
import type { EngineInterface, On } from 'claude-code'

import { seedMain } from './cache'
import { addBy } from './saved'
import { readConfig } from './config'
import { estimateChars } from './body'
import { logError, logEvent } from './events'

export const NOTE = '[contextmon: the text of this skill left the context at the compaction. If its rules still apply to the work, load it again with the Skill tool and its name: that is a reload, not a new run.]'
const SEP = '\n\n---\n\n'
// The first section follows the header's blank line (or a separator, or starts the text); each later one follows a separator.
const SECTION = /(^|\n\n---\n\n|\n\n)### Skill: ([^\n]*)\nPath: ([^\n]*)/g

/** The skills block with each section cut to its name, path and NOTE; the text itself when that saves nothing. */
export function skillStubs(text: string): string {
  // A later blank-line match is a lookalike inside a skill's text.
  const found = [...text.matchAll(SECTION)].filter((m, i) => i === 0 || m[1] === SEP)
  if (found.length === 0) return text
  const head = text.slice(0, found[0]!.index) + found[0]![1]
  const out = head + found.map(([, , name, path]) => `### Skill: ${name}\nPath: ${path}\n\n${NOTE}`).join(SEP)
  return out.length < text.length ? out : text
}

/** Ends each copy the count keeps. The engine can ask a stored row again, when another plugin joins or at a reload: the mark tells it from a new copy, so its answer stays and the cache holds. */
export const KEPT = '\n[contextmon: 1 of 10 copies kept]'

// Copies seen per session, loop and text: `<session>\0<agentId or main>\0<text>`. Memory only.
const counts = new Map<string, number>()
// The characters of the reminder copies dropped since the last turn end, by loop: 1 event row per turn, because a row per copy crowds out the log.
// shortcut: a process that ends inside a turn loses that turn's row; the saved totals have it.
const cutChars = new Map<string | undefined, number>()
// Sessions whose start this module instance saw, so every row it is asked is new: a resume, a reload or an update asks the stored rows again.
const counting = new Set<string>()
// Sessions it passed a main row for while not counting: the first main turn end after that starts the count. A subagent ask arms nothing.
// shortcut: a row that passed while not counting has no KEPT, so a later second ask can drop it; store the passed rows when that shows.
const asked = new Set<string>()

/** Undefined: pass; null: drop; a string: the new text. */
async function decide($: EngineInterface, e: { type: string; text: string; origin: { kind: string }; agentId?: string }): Promise<string | null | undefined> {
  if (e.origin.kind !== 'engine' || (e.type !== 'output_style' && e.type !== 'invoked_skills')) return undefined
  const cfg = await readConfig($)
  if (e.type === 'invoked_skills') {
    if (!cfg.entrySkills) return undefined
    const text = skillStubs(e.text)
    if (text === e.text) return undefined
    const chars = e.text.length - text.length
    const tokens = estimateChars(chars)
    void addBy($, 'entrySkills', tokens)
    void logEvent($, 'entry-cut', tokens, `skills ${chars}`, e.agentId)
    return text
  }
  if (!cfg.entryRepeats) return undefined
  const id = await $.session.id()
  if (!counting.has(id)) {
    if (e.agentId === undefined) asked.add(id)
    return undefined
  }
  if (e.text.endsWith(KEPT)) return undefined
  // Read and count with no await between: the engine asks for several rows at overlapping times.
  const key = `${id}\0${e.agentId ?? 'main'}\0${e.text}`
  const seen = counts.get(key) ?? 0
  counts.set(key, seen + 1)
  if (seen % 10 === 0) return e.text + KEPT
  const tokens = estimateChars(e.text.length)
  void addBy($, 'entryRepeats', tokens)
  cutChars.set(e.agentId, (cutChars.get(e.agentId) ?? 0) + e.text.length)
  return null
}

/** Forgets the copies seen: after a swap the conversation may no longer hold the kept copy. */
export function resetEntry(): void { counts.clear() }

export function registerEntry(on: On): void {
  on('prompt.attachment', async ($, e, next) => {
    const d = await decide($, e as never).catch((err: unknown) => void logError($, `contextmon: the entry rules: ${err}`))
    if (d === null) return { text: null }
    return next(d === undefined ? e : { ...e, text: d })
  })
  on('classic.SessionStart', async ($, e, next) => {
    if (e.source === 'resume' || e.source === 'fork') {
      counting.delete(e.session_id)
      const s = e.seconds_since_last_response
      if (typeof s === 'number' && Number.isFinite(s) && s >= 0) await $.clock.now().then(now => seedMain(now - s * 1000), err => logError($, String(err)))
    } else counting.add(e.session_id)
    return next(e)
  })
  on('turn.complete', { reason: ['answer', 'aborted', 'refusal', 'error'] }, async ($, e, next) => {
    const r = await next(e)
    for (const [agent, chars] of cutChars) void logEvent($, 'entry-cut', estimateChars(chars), `style ${chars}`, agent)
    cutChars.clear()
    if (e.agentId === undefined) await $.session.id().then(id => { if (asked.delete(id)) counting.add(id) }, (err: unknown) => logError($, `contextmon: the entry rules' turn end: ${err}`))
    return r
  })
  on('session.compact', { trigger: ['manual', 'auto', 'plugin'] }, async ($, e, next) => {
    const done = await next(e)
    if (done.messages !== undefined) {
      await $.session.id().then(
        id => { for (const key of counts.keys()) if (key.startsWith(id + '\0')) counts.delete(key) },
        (err: unknown) => logError($, `contextmon: the entry rules' compaction: ${err}`),
      )
    }
    return done
  })
}
