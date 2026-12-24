import type { EngineInterface, On, TurnUsage } from 'claude-code'

import { readConfig, type Config } from '../config'
import { logError, logEvent } from '../events'
import { addSaved, priceOf } from '../saved'
import { STOP_REFUSALS, TEMPLATE, briefGaps, briefText, countable, handoffText, nudgeText, readReason, refusable, repeatHandoffText, yieldText } from './count'

// start: the size of the agent's first request; last: of its latest. own: the weighted cost, each request at its own model;
// terse: the output main would write in its place. model: of the latest request, for the log.
type StepTotals = { model: string; calls: number; read: number; write: number; input: number; output: number; start: number; last: number; own: number; terse: number }

const totals = new Map<string, StepTotals>()

/** Adds one response's `usage` to agent `agentId`'s totals. */
export function noteSubStep(agentId: string, usage: TurnUsage): void {
  const size = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
  // A long process starts many subagents: past 1000 the oldest entry goes.
  if (!totals.has(agentId) && totals.size >= 1000) {
    const oldest = totals.keys().next().value!
    totals.delete(oldest)
    logged.delete(oldest)
  }
  const t = totals.get(agentId) ?? { model: usage.model, calls: 0, read: 0, write: 0, input: 0, output: 0, start: size, last: size, own: 0, terse: 0 }
  const p = priceOf(usage.model)
  totals.set(agentId, {
    model: usage.model,
    start: t.start,
    last: size,
    calls: t.calls + 1,
    read: t.read + usage.cache_read_input_tokens,
    write: t.write + usage.cache_creation_input_tokens,
    input: t.input + usage.input_tokens,
    output: t.output + usage.output_tokens,
    own: t.own + usage.input_tokens * p.in + usage.cache_read_input_tokens * p.read + usage.cache_creation_input_tokens * p.write5m + usage.output_tokens * p.out,
    terse: t.terse + usage.output_tokens * terseOutput(usage.model),
  })
}

const SCOUT = 'contextmon:scout'

// Closed main requests with reads since the last reset.
let count = 0
let readInStep = false
let refusedInStep = false
let refusedSteps = 0
let stoodDown = false
// The target note was given since the last reset.
let nudged = false
// This prompt had its 1 refusal of a scout brief. A write or a scout's report does not clear it.
let briefRefused = false

// The size and model of main's last request: a loop run in main would carry that context on each request.
let main: { size: number; model?: string } = { size: 0 }

// The scout role's thinking and tool-input lines cut a scout's output a run (13 runs per arm, 2026-12-11 and 12):
// Haiku 12,980 to 11,230, Opus 7,178 to 6,077, Fable 8,822 to 7,207; GPT showed no cut (2,515 to 2,541).
// Main runs without them, so it would write this much more output. A model with no measure counts 1.
const TERSE_CUTS: [string, number][] = [['haiku', 12_980 / 11_230], ['opus', 7_178 / 6_077], ['fable', 8_822 / 7_207]]
export function terseOutput(model?: string): number {
  const id = (model ?? '').toLowerCase()
  return TERSE_CUTS.find(([family]) => id.includes(family))?.[1] ?? 1
}

/** The weighted cost of a scout's run had main run it, less the scout's own cost: each request carries main's context
 * in place of the scout's context at `from`, and the tokens the run added are written once, at main's model.
 * Left out: main would carry those tokens on its later requests too, and it reads the scout's report, so it reads low and high. */
export function handoffCredit(run: Pick<StepTotals, 'calls' | 'read' | 'write' | 'input' | 'last' | 'own' | 'terse'>, from: number, mainSize: number, mainModel?: string): number {
  const pm = priceOf(mainModel)
  const added = Math.max(0, run.last - from)
  const carried = Math.max(0, run.read + run.write + run.input - run.calls * from - added)
  return run.calls * mainSize * pm.read + carried * pm.read + added * pm.write1h + run.terse * pm.out - run.own
}

export function noteMainStep(usage?: TurnUsage | null): void {
  if (usage) main = { size: usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens, model: usage.model }
  if (readInStep) count += 1
  readInStep = false
  refusedInStep = false
}

function reset(): void {
  count = 0
  readInStep = false
  refusedInStep = false
  refusedSteps = 0
  stoodDown = false
  nudged = false
}

// Each scout's totals at its last logged return: a later return (a SendMessage reply) logs only its own requests.
const logged = new Map<string, StepTotals>()

/** The target and hard stop for requests with reads, or undefined when the guard is Off or idle. */
async function limit($: EngineInterface, given?: Config) {
  const cfg = given ?? await readConfig($)
  if (!cfg.loopHandoff || /haiku/i.test(await $.session.model())) return undefined
  return { target: cfg.loopHandoffCalls, stop: Math.max(cfg.loopHandoffCalls, cfg.loopHandoffStop) }
}

/** A main read's verdict: the refusal at the stop, the target note, or undefined: the call runs. */
async function refusal($: EngineInterface, tool: string, values: Config, input: { command?: string }, always: ReadonlySet<string>): Promise<{ deny: string } | { note: string } | undefined> {
  const limits = await limit($, values)
  if (limits === undefined || stoodDown) return undefined
  const { target, stop } = limits
  if (count < stop) {
    readInStep = true
    if (nudged || count < target) return undefined
    nudged = true
    return { note: nudgeText(count, target) }
  }
  if (!refusable(tool, input, always)) {
    readInStep = true
    return undefined
  }
  if (refusedInStep) return { deny: repeatHandoffText }
  // Claim the brief before awaiting usage so parallel calls cannot duplicate it.
  const yielding = refusedSteps >= STOP_REFUSALS
  if (yielding) stoodDown = true
  else {
    refusedInStep = true
    refusedSteps += 1
  }
  const calls = count + 1
  try {
    const tokens = (await $.session.usage()).context.tokens
    const reason = yielding ? undefined : input.command === undefined ? tool : readReason(input.command)
    void logEvent($, yielding ? 'handoff-yield' : 'handoff-stop', tokens ?? 0, reason, undefined, { tool, calls: String(calls) })
  } catch (err) {
    logError($, `contextmon: the loop handoff's refusal log: ${err}`)
  }
  return yielding ? { note: yieldText } : { deny: handoffText(stop) }
}

/** Scout `id` reported to main: the count starts again, and its requests since its last report are logged. */
async function scoutReturned($: EngineInterface, id: string): Promise<void> {
  // Idle on a Haiku main model too, so a scout run by hand books no handoff.
  if ((await limit($)) === undefined) return
  reset()
  const t = totals.get(id)
  if (t === undefined) return
  const was = logged.get(id)
  logged.set(id, t)
  const calls = t.calls - (was?.calls ?? 0)
  if (calls <= 0) return
  const run = { calls, read: t.read - (was?.read ?? 0), write: t.write - (was?.write ?? 0), input: t.input - (was?.input ?? 0), last: t.last, own: t.own - (was?.own ?? 0), terse: t.terse - (was?.terse ?? 0) }
  // A main with no measured request (a reload during the run) has no context to compare.
  const credit = main.size > 0 ? handoffCredit(run, was?.last ?? t.start, main.size, main.model) : 0
  if (credit) void addSaved($, credit > 0 ? { handoff: credit } : { handoffBack: -credit })
  void logEvent($, 'scout-return', Math.round(credit), undefined, id, {
    model: t.model, calls: String(calls),
    read: String(t.read - (was?.read ?? 0)), write: String(t.write - (was?.write ?? 0)),
    in: String(t.input - (was?.input ?? 0)), out: String(t.output - (was?.output ?? 0)),
  })
}

/** Registers the guard: the reads and scout calls of main, the prompt reset and the scout runs' end. */
export function registerLoopHandoff(on: On): void {
  const starts = new Map<string, number>()
  on('classic.SessionStart', { source: ['startup', 'compact', 'clear'] }, async ($, e, next) => {
    const r = await next(e)
    try {
      const limits = await limit($)
      if (!limits) return r
      const now = await $.clock.now()
      for (const [key, at] of starts) if (now - at >= 60_000) starts.delete(key)
      const key = e.session_id + '\0' + e.source
      if (starts.has(key)) return r
      starts.set(key, now)
      const rule = `contextmon loop handoff: before a task, estimate how many model requests with read-only tool calls it needs (file reads, searches, log and status commands, test runs; parallel calls in 1 request, or 1 REPL script with all its reads, count as 1). Target: ${limits.target} or fewer for each task in this session, a guideline. When the estimate is clearly above ${limits.target}, send the checks and test runs to a contextmon:scout subagent from the start, with this brief:

${TEMPLATE}

A small overrun is fine when a scout would cost more than it saves. Never skip or shrink a check to stay under the target: hand it off instead. Keep the diagnosis, the decisions and every change in this session. For a follow-up, send a message to the same scout (SendMessage) in place of a new one.`
      return { ...r, additionalContext: [...(r.additionalContext ?? []), rule] }
    } catch (err) {
      logError($, `contextmon: the loop handoff rule: ${err}`)
      return r
    }
  })
  // A RegExp: some releases' tool name types hold no Grep or Glob.
  on('tool.call', { tool: /^(Read|Grep|Glob|Bash|Agent|Edit|Write|NotebookEdit)$/ }, async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    if (e.tool === 'Agent') {
      if (e.subagent_type !== SCOUT) return next(e)
      let gaps: string[] = []
      try {
        if (!briefRefused && (await limit($)) !== undefined) gaps = briefGaps(e.prompt)
      } catch (err) {
        logError($, `contextmon: the loop handoff's brief check: ${err}`)
      }
      if (gaps.length > 0) {
        briefRefused = true
        void logEvent($, 'handoff-brief', 0, undefined, undefined, { tool: 'Agent' })
        return { deny: briefText(gaps) }
      }
      const r = await next(e)
      // A background launch (`async_launched`) is no report: its run's turn.complete is.
      const result = (r as { result?: { status?: string; agentId?: string } }).result
      if (result?.status === 'completed' && result.agentId !== undefined)
        await scoutReturned($, result.agentId).catch((err: unknown) => logError($, `contextmon: the loop handoff's scout return: ${err}`))
      return r
    }
    let verdict: { deny: string } | { note: string } | undefined
    try {
      const values = await readConfig($)
      if (!values.loopHandoff) return next(e)
      if (e.tool === 'Edit' || e.tool === 'Write' || e.tool === 'NotebookEdit') {
        reset()
        return next(e)
      }
      const always = new Set(values.loopHandoffWrites.split(/\s+/).filter(Boolean))
      const input = { command: e.tool === 'Bash' ? e.command : undefined }
      if (countable(e.tool, input, always)) verdict = await refusal($, e.tool, values, input, always)
      else if (e.tool === 'Bash') reset()
    } catch (err) {
      logError($, `contextmon: the loop handoff: ${err}`)
    }
    if (verdict !== undefined && 'deny' in verdict) return { deny: verdict.deny }
    const r = await next(e)
    if (verdict === undefined || r.deny !== undefined) return r
    return { ...r, context: [...(r.context ?? []), verdict.note] }
  })
  on('prompt.submit', { text: /(?:)/ }, async (_$, e, next) => {
    reset()
    briefRefused = false
    return next(e)
  })
  // A scout of main's (not one a subagent spawned) ended a run: its report reached main.
  on('turn.complete', { agentId: /./ }, async ($, e, next) => {
    try {
      const agent = (await $.agent.list()).find(one => one.id === e.agentId)
      if (agent?.type === SCOUT && agent.parentId === undefined) await scoutReturned($, agent.id)
    } catch (err) {
      logError($, `contextmon: the loop handoff's scout end: ${err}`)
    }
    return next(e)
  })
}
