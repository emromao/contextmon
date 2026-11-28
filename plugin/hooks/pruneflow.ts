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
    return { messages: plan.messages }
  } catch (err) {
    logError($, `contextmon: prune: ${err}`)
    return skip($, 'error')
  }
}

/** The .catch handler's answer for a marker run. */
export function abandonPrune($: EngineInterface): SessionCompactSkipped {
  if (runFile !== undefined) void $.process.run(['rm', '-f', '--', runFile], RUN).catch(() => undefined)
  return skip($, 'budget')
}
