// The compact suggestion: past the threshold's context percent, prompts carry reminder lines at rising
// percentages until compaction or opt-out. The session opens an AskUserQuestion dialog with the header Compact.
// contextmon guards it, closes it at its deadline and adds its text for the model; after a yes the session compacts
// once the turn ended, and 1 continue prompt restarts the work. The state lives in $.state per session id, so a
// reload keeps the last reminder percent and remembers `off`.
import type { EngineInterface, On, ToolCallInput, ToolCallResult } from 'claude-code'

import { lastRequestMs, registerCache, sessionTtl } from './cache'
import { type Config, readConfig } from './config'
import { logError, logEvent } from './events'
import { abandonPrune, afterPrune, answerPrune, isPruneRun } from './pruneflow'
import {
  type AskState,
  type Outcome,
  BUSY_TEXT,
  checkShape,
  COMPACT_HEADER,
  CONTINUE_TEXT,
  deadlineMs,
  END_TURN_TEXT,
  gateDue,
  gateText,
  isArmed,
  LEAD_MS,
  lineDue,
  NOT_NOW_TEXT,
  OFF_CHOSEN_TEXT,
  OFF_TEXT,
  outcomeOf,
  rearm,
  reminderLine,
  SUBAGENT_TEXT,
  TIMEOUT_TEXT,
  TTL_MS,
  yesInstructions,
} from './rules'

const STATE = { plugin: 'contextmon', key: 'ask' } as const
// The context percent at the last Workflow gate, until a compaction.
const GATE = { plugin: 'contextmon', key: 'gate' } as const

// The compaction the user chose, until the main turn ends. $.state holds it too, under PENDING: a mod
// reload (/reload-plugins) between the answer and the turn end clears this copy, never that one.
type Pending = { instructions?: string; tokens: number }
let pending: Pending | undefined
const PENDING = { plugin: 'contextmon', key: 'pending' } as const

/** Sets the pending compaction in memory and in $.state; undefined clears both. */
async function setPending($: EngineInterface, id: string, p: Pending | undefined): Promise<void> {
  pending = p
  await $.state.set({ ...PENDING, id }, p ?? null).catch((err: unknown) => logError($, `contextmon: the compact suggestion's pending mark: ${err}`))
}

/** The pending compaction: this instance's, else the one an earlier instance left in $.state. */
async function pendingOf($: EngineInterface, id: string): Promise<Pending | undefined> {
  if (pending !== undefined) return pending
  const v = (await $.state.get({ ...PENDING, id })).value
  return v !== null && typeof v === 'object' && typeof v.tokens === 'number' ? v : undefined
}
// The compaction taken at the turn end, until its continue prompt: `typed` once a main turn started meanwhile.
let taken: { typed: boolean } | undefined

/** True while the compact suggestion holds a compaction: pending, or taken until its continue prompt. */
export async function suggestionBusy($: EngineInterface): Promise<boolean> {
  return pending !== undefined || taken !== undefined || (await pendingOf($, await $.session.id())) !== undefined
}

/** The threshold's percent, 0 when the suggestion is disabled. */
function thresholdOf(cfg: Config): number {
  return cfg.enabled ? cfg.thresholdPct : 0
}

function asState(v: unknown): AskState {
  return v === 'off' || isArmed(v) ? v : 'idle'
}

/** The context tokens and percent of the window, as the status line counts them; `known`: the usage has a reading. */
async function context($: EngineInterface): Promise<{ tokens: number; pct: number; known: boolean }> {
  const c = (await $.session.usage()).context
  const tokens = c.tokens ?? 0
  return { tokens, pct: c.percent ?? (c.window > 0 ? (100 * tokens) / c.window : 0), known: c.tokens !== undefined || c.percent !== undefined }
}

/** Rearms under the threshold or adds a reminder when the context has grown enough. */
async function armLine($: EngineInterface): Promise<string | undefined> {
  const id = await $.session.id()
  const [cfg, ctx, held] = await Promise.all([readConfig($), context($), $.state.get({ ...STATE, id })])
  // Right after a prune the usage has no reading: a 0 % would turn an armed state idle and send a fresh line.
  if (afterPrune(ctx.known)) return undefined
  const threshold = thresholdOf(cfg)
  const state = asState(held.value)
  const next = rearm(state, threshold, ctx.pct)
  if (next !== state) {
    await $.state.set({ ...STATE, id }, next, { ifVersion: held.version })
    return undefined
  }
  if (!lineDue(state, threshold, ctx.pct, cfg.remindEveryPts)) return undefined
  // The one write that arms sends the line: a reload or a racing prompt never sends it twice.
  if (!(await $.state.set({ ...STATE, id }, { armed: Math.round(ctx.pct) }, { ifVersion: held.version })).isSet) return undefined
  void logEvent($, 'arm', ctx.tokens)
  return reminderLine(ctx.pct, threshold, cfg.urgencyStepPts)
}

/** Waits on the open dialog until its deadline: `late` past it. Fails open: no deadline on a clock or file error. */
async function untilDeadline($: EngineInterface, id: string, cfg: Config, dialog: Promise<ToolCallResult>): Promise<ToolCallResult | 'late'> {
  let timer: { cancel: () => void } | undefined
  let ms: number
  try {
    const [openedAtMs, ttl] = await Promise.all([$.clock.now(), sessionTtl($, id)])
    const due = deadlineMs({ openedAtMs, lastRequestMs: lastRequestMs(), timeoutMin: cfg.answerTimeoutMin, ttlMs: TTL_MS[ttl], leadMs: LEAD_MS[ttl] })
    // The transcript read took time: the timer counts from now, so the deadline stays where it is.
    ms = Math.max(0, due - (await $.clock.now()))
  } catch (err) {
    logError($, `contextmon: the compact suggestion's dialog timer: ${err}`)
    return dialog
  }
  const late = new Promise<'late'>(resolve => (timer = $.clock.after(ms, () => resolve('late'))))
  try {
    return await Promise.race([dialog, late])
  } finally {
    timer?.cancel()
  }
}

/** The session's Compact dialog: the guards, the dialog with its deadline, then contextmon's text for the model. */
async function compactDialog($: EngineInterface, e: ToolCallInput, next: () => Promise<ToolCallResult>): Promise<ToolCallResult> {
  const id = await $.session.id()
  const [cfg, ctx, held, agents] = await Promise.all([readConfig($), context($), $.state.get({ ...STATE, id }), $.agent.list().catch(() => [])])
  const threshold = thresholdOf(cfg)
  const state = asState(held.value)
  const refuse = (deny: string, reason: string): ToolCallResult => (void logEvent($, 'refused', ctx.tokens, reason), { deny })
  if (e.agentId !== undefined) return refuse(SUBAGENT_TEXT, 'subagent')
  if (threshold === 0 || state === 'off') return refuse(OFF_TEXT, 'off')
  if (state === 'idle') return refuse(NOT_NOW_TEXT, 'idle')
  if (agents.some(a => a.status === 'running' || a.status === 'pending')) return refuse(BUSY_TEXT, 'busy')
  const shape = checkShape(e)
  if (shape !== undefined) return refuse(shape, 'shape')
  void logEvent($, 'ask', ctx.tokens)
  const dialog = next()
  // Past the deadline nobody awaits the abandoned dialog: its rejection is not an error.
  dialog.catch(() => undefined)
  const r = await untilDeadline($, id, cfg, dialog)
  const o: Outcome = r === 'late' ? { kind: 'timeout' } : outcomeOf(e, r)
  void logEvent($, o.kind, ctx.tokens)
  // Esc: the engine's own result goes back unchanged, the state stays armed.
  if (r !== 'late' && (o.kind === 'esc' || 'deny' in r)) return r
  // After `next` resolved, contextmon's text rides on the result: a deny then reads as a withheld result.
  const say = (text: string): ToolCallResult => (r === 'late' ? { deny: text } : ({ ...r, context: [...(r.context ?? []), text] } as ToolCallResult))
  if (o.kind === 'timeout') {
    if (cfg.onTimeout !== 'compact') return say(TIMEOUT_TEXT)
    await setPending($, id, { instructions: yesInstructions(e), tokens: ctx.tokens })
    return say(END_TURN_TEXT)
  }
  if (o.kind === 'next') return say(NOT_NOW_TEXT)
  if (o.kind === 'off') {
    await $.state.set({ ...STATE, id }, 'off').catch((err: unknown) => logError($, `contextmon: the compact suggestion's off mark: ${err}`))
    return say(OFF_CHOSEN_TEXT)
  }
  await setPending($, id, { instructions: o.instructions, tokens: ctx.tokens })
  return say(END_TURN_TEXT)
}

/** A new main-session Workflow near the threshold: arms the dialog and returns the deny text once, so the session can compact first. */
async function workflowGate($: EngineInterface, e: ToolCallInput): Promise<string | undefined> {
  // A resume continues a run that already started: compacting before it saves nothing.
  if (e.agentId !== undefined || (e as { resumeFromRunId?: unknown }).resumeFromRunId !== undefined) return undefined
  const id = await $.session.id()
  const [cfg, ctx, held, gated] = await Promise.all([readConfig($), context($), $.state.get({ ...STATE, id }), $.state.get({ ...GATE, id })])
  const threshold = thresholdOf(cfg)
  const state = asState(held.value)
  const gatedAt = typeof gated.value === 'number' ? gated.value : undefined
  if (!gateDue(state, threshold, ctx.pct, gatedAt, cfg.workflowWaitPts, cfg.remindEveryPts)) return undefined
  // Under the threshold the state is idle, and the dialog refuses an idle state: the gate arms it.
  if (state === 'idle') await $.state.set({ ...STATE, id }, { armed: Math.round(ctx.pct) }, { ifVersion: held.version })
  await $.state.set({ ...GATE, id }, Math.round(ctx.pct))
  void logEvent($, 'refused', ctx.tokens, 'gate')
  return gateText(ctx.pct, threshold)
}

/** Runs after the turn.complete hook returned: compacts, then 1 continue prompt unless the user typed meanwhile. */
async function compactThen($: EngineInterface, id: string, p: { instructions?: string; tokens: number }, mine: { typed: boolean }): Promise<void> {
  // A hook's { skip } is a veto: the context stays as it was.
  const failed = await $.session.compact({ instructions: p.instructions }).then(
    r => ('skip' in r ? 'veto' : undefined),
    (err: unknown) => (logError($, `contextmon: the compact suggestion compaction: ${err}`), 'error'),
  )
  void (failed === undefined ? logEvent($, 'compact', p.tokens) : logEvent($, 'compact-failed', p.tokens, failed))
  // A failed compaction keeps the context: the state stays armed. The engine leaves the session.compact hook
  // out of this plugin's own compaction, so the gate mark goes here too.
  if (failed === undefined) await Promise.all([$.state.set({ ...STATE, id }, 'idle'), $.state.set({ ...GATE, id }, null)])
  if (taken === mine) taken = undefined
  if (mine.typed) return logEvent($, 'dropped', p.tokens)
  await $.prompt.submit({ text: CONTINUE_TEXT })
}

/** Registers the compact suggestion's hooks, the cache's turn.step first. */
export function registerFlow(on: On): void {
  registerCache(on)
  // Reminders ride on user prompts, task notifications and scheduled prompts, not on peer or SDK turns.
  on('prompt.submit', { origin: [{ kind: 'composer' }, { kind: 'bridge' }, { kind: 'task-notification' }, { kind: 'scheduled-trigger' }] }, async ($, e, next) => {
    const line = await armLine($).catch((err: unknown) => void logError($, `contextmon: the compact suggestion arm: ${err}`))
    return next(line === undefined ? e : { ...e, context: [...(e.context ?? []), line] })
  })
  on('session.compact', { trigger: ['manual', 'auto', 'plugin'] }, async ($, e, next) => {
    if (isPruneRun(e)) return answerPrune($, e, () => suggestionBusy($))
    const done = await next(e)
    if (e.agentId === undefined && done.messages !== undefined) {
      try {
        const id = await $.session.id()
        const held = await $.state.get({ ...STATE, id })
        if (held.value !== 'off') await $.state.set({ ...STATE, id }, 'idle', { ifVersion: held.version })
        await $.state.set({ ...GATE, id }, null)
      } catch (err) {
        logError($, `contextmon: the compact suggestion rearm: ${err}`)
      }
    }
    return done
  }).catch(($, e, next) => (isPruneRun(e) ? abandonPrune($) : next(e)))
  // After a yes, the model's further calls in the turn are refused.
  on('tool.call', { tool: /(?:)/ }, async (_$, e, next) => (pending !== undefined && e.agentId === undefined ? { deny: END_TURN_TEXT } : next(e)))
  // Fails open: a gate error lets the Workflow start.
  on('tool.call', { tool: 'Workflow' }, async ($, e, next) => {
    const deny = await workflowGate($, e).catch((err: unknown) => void logError($, `contextmon: the compact suggestion's Workflow gate: ${err}`))
    return deny === undefined ? next(e) : { deny }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => (e.questions[0]?.header === COMPACT_HEADER ? compactDialog($, e, () => next(e)) : next(e)))
  // The main turn ended: a pending compaction runs from a timer once this hook returned; an aborted turn drops it.
  // The pending read runs after `next`: an await before it would delay every other turn.complete hook.
  on('turn.complete', { reason: ['answer', 'aborted', 'refusal', 'error'] }, async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined) return r
    const id = await $.session.id()
    const p = await pendingOf($, id).catch((err: unknown) => void logError($, `contextmon: the compact suggestion's pending read: ${err}`))
    if (p !== undefined) {
      await setPending($, id, undefined)
      if (e.reason === 'answer') {
        const mine = { typed: false }
        taken = mine
        $.clock.after(0, () => void compactThen($, id, p, mine).catch((err: unknown) => logError($, `contextmon: the compact suggestion: ${err}`)))
      } else void logEvent($, 'dropped', p.tokens)
    }
    return r
  })
  on('turn.start', { text: /(?:)/ }, async (_$, e, next) => {
    if (e.agentId === undefined && taken !== undefined) taken.typed = true
    return next(e)
  })
}
