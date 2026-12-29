// The compact suggestion: past the threshold's token count, prompts carry reminder lines as context
// grows, and the first user prompt after a main turn ended carries one too, until compaction or opt-out.
// When a main turn ends past the threshold, contextmon opens its own Compact dialog. The session can open one too, before a Workflow or
// between 2 tasks: an AskUserQuestion dialog with the header Compact. contextmon guards it, closes it at its deadline
// and adds its text for the model; after a yes the session compacts once the turn ended, and 1 continue prompt restarts the work. The state lives in $.state per session id, so a
// reload keeps the last reminder token count and remembers `off`.
import type { EngineInterface, On, ToolCallInput, ToolCallResult } from 'claude-code'

import { lastRequestMs, noteCompaction, registerCache, resetCache, sessionTtl } from './cache'
import { type Config, readConfig } from './config'
import { resetEntry } from './entry'
import { logError, logEvent } from './events'
import {
  type AskState,
  type Outcome,
  BUSY_TEXT,
  checkShape,
  compactsAtOnce,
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
  turnEndQuestion,
  yesInstructions,
} from './rules'

const STATE = { plugin: 'contextmon', key: 'ask' } as const
// The token count at the last Workflow gate; 'compacted' after a compaction, until a Workflow or a main turn end marks the new size.
const GATE = { plugin: 'contextmon', key: 'gate' } as const

// The token count at the last Compact dialog that opened, the session's or contextmon's own: contextmon opens its next one after cpcRemindTokens of growth. 'compacted' after a compaction, until a main turn end marks the new size; null under the threshold.
const ASKED = { plugin: 'contextmon', key: 'asked' } as const
// contextmon's own dialog while it is open. A prompt, a main turn, a swap or a compaction closes it: `begun` counts them for a dialog that is about to open.
let asking: AbortController | undefined
let begun = 0
function closeAsk(): void {
  begun++
  asking?.abort()
}

// The compaction the user chose, until the main turn ends. $.state holds it too, under PENDING: a mod
// reload (/reload-plugins) between the answer and the turn end clears this copy, never that one.
type Pending = { instructions?: string; tokens: number; atMs?: number }
let pending: Pending | undefined
const PENDING = { plugin: 'contextmon', key: 'pending' } as const
// A mark older than this was left by a process that ended before its turn did.
const PENDING_MAX_AGE_MS = 60 * 60_000

// The session whose clear $.state refused: its stored copy is a spent choice, and the next read clears it again.
// shortcut: a reload forgets this, so a refused clear plus a reload can compact a second time; store the spent time when that happens.
let stale: string | undefined
// Swaps and compactions of the main conversation that landed: a compaction timer that one of them overtook lost its conversation.
let moves = 0
// The first of them since the last main turn end: it is the one that took the yes.
let moved: 'swap' | 'compacted' | undefined

/** Sets the pending compaction in memory and in $.state; undefined clears both. */
async function setPending($: EngineInterface, id: string, p: Pending | undefined): Promise<void> {
  pending = p
  await $.state.set({ ...PENDING, id }, p ?? null).then(
    () => { if (stale === id) stale = undefined },
    (err: unknown) => {
      if (p === undefined) stale = id
      logError($, `contextmon: the compact suggestion's pending mark: ${err}`)
    },
  )
}

/** The pending compaction: this instance's, else the one an earlier instance left in $.state. */
async function pendingOf($: EngineInterface, id: string): Promise<Pending | undefined> {
  if (pending !== undefined) return pending
  if (stale === id) {
    await setPending($, id, undefined)
    return undefined
  }
  const raw = (await $.state.get({ ...PENDING, id })).value
  if (raw === null || typeof raw !== 'object' || typeof (raw as Pending).tokens !== 'number') return undefined
  const v = raw as Pending
  // A mark without its time or a failed clock read counts as fresh.
  const now = await $.clock.now().catch(() => undefined)
  if (typeof v.atMs === 'number' && now !== undefined && now - v.atMs > PENDING_MAX_AGE_MS) {
    await $.state.set({ ...PENDING, id }, null)
    return undefined
  }
  return v
}
// The prompt origins that carry reminder lines. Another origin (an SDK prompt) marks the session headless until one of them.
const REMIND_ORIGINS = [{ kind: 'composer' }, { kind: 'bridge' }, { kind: 'task-notification' }, { kind: 'scheduled-trigger' }] as const
let headless = false
// The last prompt came from an SDK host: nobody is there to answer contextmon's own dialog. A peer session's prompt is no such sign.
let sdk = false
// The compaction taken at the turn end, until its continue prompt: `typed` once a main turn started meanwhile.
let taken: { typed: boolean } | undefined

/** The threshold in tokens, 0 when the suggestion is disabled. */
export function thresholdOf(cfg: Config, window: number): number {
  if (!cfg.cpcEnabled) return 0
  // The engine compacts a small window before a fixed threshold.
  return window > 0 ? Math.min(cfg.cpcThresholdTokens, Math.floor(window / 2)) : cfg.cpcThresholdTokens
}

function asState(v: unknown): AskState {
  return v === 'off' || isArmed(v) ? v : 'idle'
}

async function context($: EngineInterface) {
  const { tokens, window } = (await $.session.usage()).context
  return { tokens: tokens ?? 0, window }
}

/** Rearms under the threshold or adds a reminder: the context has grown enough, or a user prompt follows an ended main turn. */
async function armLine($: EngineInterface, userPrompt: boolean): Promise<string | undefined> {
  const id = await $.session.id()
  const [cfg, { tokens, window }, held] = await Promise.all([readConfig($), context($), $.state.get({ ...STATE, id })])
  const threshold = thresholdOf(cfg, window)
  const state = asState(held.value)
  const next = rearm(state, threshold, tokens)
  if (next !== state) {
    await $.state.set({ ...STATE, id }, next, { ifVersion: held.version })
    return undefined
  }
  if (!lineDue(state, threshold, tokens, cfg.cpcRemindTokens, userPrompt)) return undefined
  // A user prompt with no growth since the last full line gets the short line, and the growth goes on from that full line.
  // shortcut: a state that the Workflow gate armed has no full line before its first short one; the short line carries the rule and the gate text the shape. Store which line went out when a session shows a wrong dialog there.
  const repeat = isArmed(state) && tokens < state.armed + cfg.cpcRemindTokens
  // The one write that arms sends the line: a reload or a racing prompt never sends it twice.
  if (!(await $.state.set({ ...STATE, id }, { armed: repeat ? state.armed : Math.round(tokens) }, { ifVersion: held.version })).isSet) return undefined
  void logEvent($, 'arm', tokens)
  return reminderLine(tokens, threshold, cfg.cpcUrgencyTokens, repeat)
}

/** Waits on the open dialog until its deadline: `late` past it. Fails open: no deadline on a clock or file error. */
async function untilDeadline($: EngineInterface, id: string, cfg: Config, dialog: Promise<ToolCallResult>): Promise<ToolCallResult | 'late'> {
  let timer: { cancel: () => void } | undefined
  let ms: number
  try {
    const [openedAtMs, ttl] = await Promise.all([$.clock.now(), sessionTtl($, id)])
    const due = deadlineMs({ openedAtMs, lastRequestMs: lastRequestMs(), timeoutMin: cfg.cpcTimeoutMin, ttlMs: TTL_MS[ttl], leadMs: LEAD_MS[ttl] })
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

async function noteAsked($: EngineInterface, id: string, mark: number | 'compacted' | null): Promise<void> {
  await $.state.set({ ...ASKED, id }, mark).catch((err: unknown) => logError($, `contextmon: the compact suggestion's asked mark: ${err}`))
}

/** The context tokens when contextmon opens its own Compact dialog after this main turn; undefined when it opens none. */
async function askDue($: EngineInterface, id: string): Promise<number | undefined> {
  if (sdk) return undefined
  const [cfg, { tokens, window }, held, asked] = await Promise.all([readConfig($), context($), $.state.get({ ...STATE, id }), $.state.get({ ...ASKED, id })])
  const threshold = thresholdOf(cfg, window)
  if (threshold === 0 || held.value === 'off') return undefined
  if (tokens <= threshold) {
    if (asked.value) await noteAsked($, id, null)
    return undefined
  }
  // A compaction that left the context past the threshold: a second one saves little until the context grows.
  if (asked.value === 'compacted') {
    await noteAsked($, id, tokens)
    return undefined
  }
  if (typeof asked.value === 'number' && tokens < asked.value + cfg.cpcRemindTokens) return undefined
  // The turn that a finished agent's notification starts asks at its own end.
  // shortcut: a background Workflow or shell is in no list the plugin can read, so the dialog opens while one runs. Check it here when the engine lists them.
  const agents = await $.agent.list().catch(() => [])
  return agents.some(a => a.status === 'running' || a.status === 'pending') ? undefined : tokens
}

/** contextmon's own Compact dialog after a main turn, or the compaction itself with no dialog where compactsAtOnce: compacts on a yes, and at the deadline where cpcOnTimeout says so. No continue prompt: the turn had ended. */
async function askAtTurnEnd($: EngineInterface, id: string, tokens: number, at: { moves: number; begun: number }): Promise<void> {
  const [cfg, box] = await Promise.all([readConfig($), $.prompt.read()])
  // The user types the next prompt: a dialog would take the keys. The next turn end asks.
  if (box.text.trim() !== '' || at.moves !== moves || at.begun !== begun) return
  const input = turnEndQuestion(tokens, cfg)
  const compact = () => compactThen($, id, { instructions: yesInstructions(input), tokens }, { typed: false, moves: at.moves }, false)
  if (compactsAtOnce(cfg)) {
    // Before the compaction: a failed one is tried again after cpcRemindTokens of growth, not at each turn end.
    await noteAsked($, id, tokens)
    return compact()
  }
  const stop = new AbortController()
  asking = stop
  void logEvent($, 'ask', tokens, 'turn-end')
  let r: ToolCallResult | 'late'
  let isClosed: boolean
  try {
    // $.ui.ask takes no signal: its dialog would stay on the screen past the deadline.
    const dialog = $.agent.call({ tool: 'AskUserQuestion', input }, { signal: stop.signal })
    dialog.catch(() => undefined)
    r = await untilDeadline($, id, cfg, dialog)
  } finally {
    isClosed = stop.signal.aborted
    stop.abort()
    if (asking === stop) asking = undefined
  }
  // A new turn took the place of the dialog, or a hook refused it: the next turn end asks again.
  if (isClosed) return logEvent($, 'dropped', tokens, 'turn')
  if (r !== 'late' && r.deny !== undefined) return logEvent($, 'refused', tokens, 'dialog')
  await noteAsked($, id, tokens)
  const o: Outcome = r === 'late' ? { kind: 'timeout' } : outcomeOf(input, r)
  void logEvent($, o.kind, tokens)
  if (o.kind === 'off') return void (await $.state.set({ ...STATE, id }, 'off'))
  // A typed answer is the user's next prompt: it goes to the prompt box, and the user sends it.
  if (o.kind === 'other') return void (await $.prompt.fill({ text: o.instructions ?? '' }))
  if (o.kind === 'yes' || (o.kind === 'timeout' && cfg.cpcOnTimeout === 'compact')) await compact()
}

/** The session's Compact dialog: the guards, the dialog with its deadline, then contextmon's text for the model. */
async function compactDialog($: EngineInterface, e: ToolCallInput, next: () => Promise<ToolCallResult>): Promise<ToolCallResult> {
  const id = await $.session.id()
  const [cfg, { tokens, window }, held, agents] = await Promise.all([readConfig($), context($), $.state.get({ ...STATE, id }), $.agent.list().catch(() => [])])
  const threshold = thresholdOf(cfg, window)
  const state = asState(held.value)
  const refuse = (deny: string, reason: string): ToolCallResult => (void logEvent($, 'refused', tokens, reason), { deny })
  if (e.agentId !== undefined) return refuse(SUBAGENT_TEXT, 'subagent')
  if (threshold === 0 || state === 'off') return refuse(OFF_TEXT, 'off')
  if (state === 'idle') return refuse(NOT_NOW_TEXT, 'idle')
  // The context dropped under the gate line since the state armed (a jump, a compaction the hook did not see).
  if (tokens < threshold - cfg.cpcWorkflowTokens) return refuse(NOT_NOW_TEXT, 'idle')
  if (agents.some(a => a.status === 'running' || a.status === 'pending')) return refuse(BUSY_TEXT, 'busy')
  const shape = checkShape(e)
  if (shape !== undefined) return refuse(shape, 'shape')
  if (compactsAtOnce(cfg)) {
    await setPending($, id, { instructions: yesInstructions(e), tokens, atMs: await $.clock.now() })
    return { deny: END_TURN_TEXT }
  }
  void logEvent($, 'ask', tokens)
  const dialog = next()
  // Past the deadline nobody awaits the abandoned dialog: its rejection is not an error.
  dialog.catch(() => undefined)
  const r = await untilDeadline($, id, cfg, dialog)
  await noteAsked($, id, tokens)
  const o: Outcome = r === 'late' ? { kind: 'timeout' } : outcomeOf(e, r)
  void logEvent($, o.kind, tokens)
  // Esc or a typed answer: the engine's own result goes back unchanged, the state stays armed. A typed answer is no yes.
  if (r !== 'late' && (o.kind === 'esc' || o.kind === 'other' || 'deny' in r)) return r
  // After `next` resolved, contextmon's text rides on the result: a deny then reads as a withheld result.
  const say = (text: string): ToolCallResult => (r === 'late' ? { deny: text } : ({ ...r, context: [...(r.context ?? []), text] } as ToolCallResult))
  if (o.kind === 'timeout') {
    if (cfg.cpcOnTimeout !== 'compact') return say(TIMEOUT_TEXT)
    await setPending($, id, { instructions: yesInstructions(e), tokens, atMs: await $.clock.now() })
    return say(END_TURN_TEXT)
  }
  if (o.kind === 'next') return say(NOT_NOW_TEXT)
  if (o.kind === 'off') {
    await $.state.set({ ...STATE, id }, 'off').catch((err: unknown) => logError($, `contextmon: the compact suggestion's off mark: ${err}`))
    return say(OFF_CHOSEN_TEXT)
  }
  await setPending($, id, { instructions: o.instructions, tokens, atMs: await $.clock.now() })
  return say(END_TURN_TEXT)
}

/** A new main-session Workflow near the threshold: arms the dialog and returns the deny text once, so the session can compact first. */
async function workflowGate($: EngineInterface, e: ToolCallInput): Promise<string | undefined> {
  // A resume continues a run that already started: compacting before it saves nothing.
  // Headless: nobody can answer the dialog the gate asks for.
  if (headless || e.agentId !== undefined || (e as { resumeFromRunId?: unknown }).resumeFromRunId !== undefined) return undefined
  const id = await $.session.id()
  const [cfg, { tokens, window }, held, gated] = await Promise.all([readConfig($), context($), $.state.get({ ...STATE, id }), $.state.get({ ...GATE, id })])
  const threshold = thresholdOf(cfg, window)
  const state = asState(held.value)
  // A compaction just ran: a second one saves nothing, so the Workflow passes and the size now is the mark.
  if (gated.value === 'compacted') {
    await $.state.set({ ...GATE, id }, Math.round(tokens))
    return undefined
  }
  const gatedAt = typeof gated.value === 'number' ? gated.value : undefined
  if (!gateDue(state, threshold, tokens, gatedAt, cfg.cpcWorkflowTokens, cfg.cpcRemindTokens)) return undefined
  // Under the threshold the state is idle, and the dialog refuses an idle state: the gate arms it.
  if (state === 'idle') await $.state.set({ ...STATE, id }, { armed: Math.round(tokens) }, { ifVersion: held.version })
  await $.state.set({ ...GATE, id }, Math.round(tokens))
  void logEvent($, 'refused', tokens, 'gate')
  return gateText(tokens, threshold)
}

/** Runs after the turn.complete hook returned: compacts, then 1 continue prompt unless the user typed meanwhile or `goesOn` is false. */
async function compactThen($: EngineInterface, id: string, p: { instructions?: string; tokens: number }, mine: { typed: boolean; moves: number }, goesOn = true): Promise<void> {
  // A swap (/clear, /resume, a rewind) or another compaction landed since the turn ended: the yes was for the conversation as it was.
  if (mine.moves !== moves) {
    if (taken === mine) taken = undefined
    return logEvent($, 'dropped', p.tokens, moved ?? 'swap')
  }
  // A hook's { skip } is a veto: the context stays as it was.
  const failed = await $.session.compact({ instructions: p.instructions }).then(
    r => ('skip' in r ? 'veto' : (noteCompaction($, r.usage), undefined)),
    (err: unknown) => (logError($, `contextmon: the compact suggestion compaction: ${err}`), 'error'),
  )
  void (failed === undefined ? logEvent($, 'compact', p.tokens) : logEvent($, 'compact-failed', p.tokens, failed))
  // A failed compaction keeps the context: the state stays armed. The engine leaves the session.compact hook
  // out of this plugin's own compaction, so the gate mark and the entry counters go here too.
  if (failed === undefined) {
    resetEntry()
    await Promise.all([$.state.set({ ...STATE, id }, 'idle'), $.state.set({ ...GATE, id }, 'compacted'), noteAsked($, id, 'compacted')])
  }
  if (taken === mine) taken = undefined
  if (!goesOn) return
  if (mine.typed) return logEvent($, 'dropped', p.tokens)
  await $.prompt.submit({ text: CONTINUE_TEXT })
}

/** Registers the compact suggestion's hooks, the cache's turn.step first. */
export function registerFlow(on: On): void {
  registerCache(on)
  // 1 hook for both modules: the engine refuses a second on('session.load') with no matcher. A swap (/clear, /resume, /branch, /btw, a rewind) changes the conversation: what the old one counted says nothing of the new one.
  on('session.load', async ($, e, next) => {
    const r = await next(e)
    if (!('skip' in r)) {
      moves++
      moved ??= 'swap'
      closeAsk()
      resetCache()
      resetEntry()
      // A yes the old conversation left (a process that ended before its turn did) is no choice for this one.
      await setPending($, await $.session.id(), undefined)
    }
    return r
  })
  // Reminders ride on user prompts, task notifications and scheduled prompts, not on peer or SDK turns.
  on('prompt.submit', { text: /(?:)/ }, async (_$, e, next) => {
    headless = !REMIND_ORIGINS.some(o => o.kind === e.origin?.kind)
    sdk = e.origin?.kind === 'sdk'
    closeAsk()
    return next(e)
  })
  on('prompt.submit', { origin: [...REMIND_ORIGINS] }, async ($, e, next) => {
    const line = await armLine($, e.origin?.kind === 'composer' || e.origin?.kind === 'bridge').catch((err: unknown) => void logError($, `contextmon: the compact suggestion arm: ${err}`))
    return next(line === undefined ? e : { ...e, context: [...(e.context ?? []), line] })
  })
  on('session.compact', { trigger: ['manual', 'auto', 'plugin', 'precompute'] }, async ($, e, next) => {
    const done = await next(e)
    // A summary made ahead of time is paid when it is made: the compaction that uses it reports no usage.
    if (done.messages !== undefined) noteCompaction($, done.usage, e.agentId)
    // It installs nothing: the conversation changes at the compaction that uses it.
    if (e.trigger !== 'precompute' && e.agentId === undefined && done.messages !== undefined) {
      moves++
      moved ??= 'compacted'
      closeAsk()
      try {
        const id = await $.session.id()
        await noteAsked($, id, 'compacted')
        // The host or the user compacted before the turn end: the yes is spent, a second compaction would summarise the summary.
        const p = await pendingOf($, id)
        if (p !== undefined) {
          await setPending($, id, undefined)
          void logEvent($, 'dropped', p.tokens, 'compacted')
        }
        const held = await $.state.get({ ...STATE, id })
        if (held.value !== 'off') await $.state.set({ ...STATE, id }, 'idle', { ifVersion: held.version })
        await $.state.set({ ...GATE, id }, 'compacted')
      } catch (err) {
        logError($, `contextmon: the compact suggestion rearm: ${err}`)
      }
    }
    return done
  })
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
    // Read before the first await: a swap that lands while this hook waits must count.
    const at = moves
    const begunAt = begun
    if (e.agentId === undefined) moved = undefined
    const r = await next(e)
    if (e.agentId !== undefined) return r
    try {
      const id = await $.session.id()
      // The first main turn end after a compaction marks the size it left: a later Workflow is judged against it.
      const gated = await $.state.get({ ...GATE, id }).catch((err: unknown) => void logError($, `contextmon: the compact suggestion's gate read: ${err}`))
      if (gated?.value === 'compacted') await context($).then(c => $.state.set({ ...GATE, id }, Math.round(c.tokens))).catch((err: unknown) => logError($, `contextmon: the compact suggestion's gate mark: ${err}`))
      const p = await pendingOf($, id).catch((err: unknown) => void logError($, `contextmon: the compact suggestion's pending read: ${err}`))
      // A yes the turn end dropped is open again, as an aborted turn with no yes is not.
      const dropped = p !== undefined && e.reason !== 'answer'
      if (p !== undefined) {
        await setPending($, id, undefined)
        if (e.reason === 'answer') {
          const mine = { typed: false, moves: at }
          taken = mine
          $.clock.after(0, () => void compactThen($, id, p, mine).catch((err: unknown) => logError($, `contextmon: the compact suggestion: ${err}`)))
        } else {
          void logEvent($, 'dropped', p.tokens)
          await $.ui.toast(`contextmon: the pending compaction was dropped: the turn ended (${e.reason}). Ask again in the next Compact dialog.`)
        }
      } else if (e.reason === 'answer') {
        const tokens = await askDue($, id)
        if (tokens !== undefined) $.clock.after(0, () => void askAtTurnEnd($, id, tokens, { moves: at, begun: begunAt }).catch((err: unknown) => logError($, `contextmon: the compact suggestion's own dialog: ${err}`)))
      }
      // The turn ended with the ask still open (held, refused, answered "Next boundary") or its yes dropped: the next user prompt carries the line again.
      if (e.reason === 'answer' || dropped) {
        const held = await $.state.get({ ...STATE, id })
        if (isArmed(held.value) && held.value.ended !== true) await $.state.set({ ...STATE, id }, { armed: held.value.armed, ended: true }, { ifVersion: held.version })
      }
    } catch (err) {
      // A throw would leave every later main tool call refused.
      pending = undefined
      logError($, `contextmon: the compact suggestion's turn end: ${err}`)
    }
    return r
  })
  on('turn.start', { text: /(?:)/ }, async (_$, e, next) => {
    if (e.agentId === undefined) {
      closeAsk()
      if (taken !== undefined) taken.typed = true
    }
    return next(e)
  })
}
