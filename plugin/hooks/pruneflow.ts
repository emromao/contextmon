// The prune's side effects: a marker run of the session.compact hook writes the prune file and answers with
// the notes in place of the tool messages. Every failure path answers { skip }: a failed prune never becomes
// a full compaction.
import type { EngineInterface, SessionCompactInput, SessionCompactResult, SessionCompactSkipped } from 'claude-code'

import { claudeDir, RUN } from './config'
import { logError, logEvent } from './events'
import { isToolMessage, MARKER, MAX_MESSAGES, planPrune } from './prune'

export type SkipReason = 'nothing' | 'pending' | 'busy' | 'size' | 'write' | 'error' | 'budget'
export const SKIP_TEXT: Record<SkipReason, string> = {
  nothing: 'nothing to prune',
  pending: 'prune skipped: a compaction of the compact suggestion is pending',
  busy: 'prune skipped: an agent is running',
  size: 'prune skipped: the conversation has 4,096 entries or more',
  write: 'prune skipped: the prune file could not be written',
  error: 'prune skipped: an error, see the debug log',
  budget: 'prune skipped: the hook failed or ran out of time',
}

// The prune file of the current run, so the .catch handler can remove a file the engine did not take.
let runFile: string | undefined
// Set while a /contextmon prune has queued its /compact and the command has not settled.
let inFlight = false
// Set when a prune stood, until the next context reading: right after a compaction the usage has none.
let unread = false

/** True while the context reading is still absent after a prune; a reading (`known`) ends it. */
export function afterPrune(known: boolean): boolean {
  if (known) unread = false
  return unread
}

export const PRUNE_TEXT = {
  queued: 'the prune is queued.',
  inFlight: 'no prune: one is already queued.',
  pending: 'no prune: a compaction of the compact suggestion is pending.',
  busy: 'no prune: an agent is running.',
} as const

export function isPruneRun(e: SessionCompactInput): boolean {
  return e.agentId === undefined && e.instructions?.trim() === MARKER
}

function skip($: EngineInterface, reason: SkipReason): SessionCompactSkipped {
  void logEvent($, 'prune-skip', 0, reason)
  return { skip: SKIP_TEXT[reason] }
}

/** The marker branch of the session.compact hook. Never rejects, never calls next. */
export async function answerPrune($: EngineInterface, e: SessionCompactInput, suggestionBusy: () => Promise<boolean>): Promise<SessionCompactResult> {
  runFile = undefined
  inFlight = false
  try {
    const startMs = await $.clock.now()
    if (await suggestionBusy()) return skip($, 'pending')
    const agents = await $.agent.list()
    if (agents.some(a => a.status === 'running' || a.status === 'pending')) return skip($, 'busy')
    if (e.messages.length >= MAX_MESSAGES) return skip($, 'size')
    if (!e.messages.some(isToolMessage)) return skip($, 'nothing')
    const id = await $.session.id()
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error(`a session id unfit for a path: ${JSON.stringify(id)}`)
    let file: string | undefined
    let plan: ReturnType<typeof planPrune>
    try {
      const root = `${await claudeDir($)}/contextmon/prune`
      const dir = `${root}/${id}`
      const made = await $.process.run(['mkdir', '-p', '-m', '700', '--', root, dir], RUN)
      if (made.exitCode !== 0) throw new Error(`mkdir exited ${made.exitCode}: ${made.stderr}`)
      const n = Math.max(0, ...(await $.fs.list(dir)).map(f => /^p(\d+)\.md$/.exec(f.name)?.[1]).filter(d => d !== undefined).map(Number)) + 1
      file = runFile = `${dir}/p${n}.md`
      plan = planPrune(e.messages, { file, name: `p${n}`, sessionId: id, iso: new Date(await $.clock.now()).toISOString() })
      if (plan === undefined) return skip($, 'nothing')
      await $.fs.write(file, plan.fileText)
    } catch (err) {
      logError($, `contextmon: prune file: ${err}`)
      if (file !== undefined) await $.process.run(['rm', '-f', '--', file], RUN).catch(() => undefined)
      return skip($, 'write')
    }
    void logEvent($, 'prune', plan.tokens)
    logError($, `contextmon: prune hook: trigger=${e.trigger} messages=${e.messages.length} calls=${plan.calls} ms=${(await $.clock.now()) - startMs}`)
    unread = true
    return { messages: plan.messages }
  } catch (err) {
    logError($, `contextmon: prune: ${err}`)
    return skip($, 'error')
  }
}

/** The .catch handler's answer for a marker run. */
export function abandonPrune($: EngineInterface): SessionCompactSkipped {
  inFlight = false
  unread = false
  if (runFile !== undefined) void $.process.run(['rm', '-f', '--', runFile], RUN).catch(() => undefined)
  return skip($, 'budget')
}

/** Checks the 3 conditions, queues 1 /compact with the marker from a timer, and returns the command's text. */
export async function startPrune($: EngineInterface, suggestionBusy: () => Promise<boolean>): Promise<string> {
  if (inFlight) return PRUNE_TEXT.inFlight
  if (await suggestionBusy()) return PRUNE_TEXT.pending
  const agents = await $.agent.list().catch(() => [])
  if (agents.some(a => a.status === 'running' || a.status === 'pending')) return PRUNE_TEXT.busy
  inFlight = true
  // A /compact run from inside a hook the turn waits on rejects: the timer lets this hook end first.
  $.clock.after(0, () => {
    void (async () => {
      const readStart = await $.clock.now()
      try {
        const rows = await $.session.messages()
        logError($, `contextmon: prune start: rows=${rows.length} toolRows=${rows.filter(isToolMessage).length} readMs=${(await $.clock.now()) - readStart}`)
      } catch (err) {
        logError($, `contextmon: prune start: the messages read failed: ${err}`)
      }
      const start = await $.clock.now()
      try {
        await $.command.run({ command: 'compact', args: MARKER })
      } catch (err) {
        logError($, `contextmon: prune command: ${err}`)
        void logEvent($, 'prune-skip', 0, 'rejected')
      }
      inFlight = false
      logError($, `contextmon: prune command settled ms=${(await $.clock.now()) - start}`)
    })().catch(err => {
      inFlight = false
      logError($, `contextmon: prune start: ${err}`)
    })
  })
  return PRUNE_TEXT.queued
}
