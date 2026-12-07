/**
 * Pure compact suggestion rules: the arming, the Compact dialog's shape and outcome, its deadline and the
 * texts the model reads. No `$`, no I/O: the runtime module applies them.
 */
import type { AskState } from '../types'
export type { AskState }
export type Outcome = { kind: 'yes' | 'other' | 'next' | 'off' | 'esc' | 'timeout'; instructions?: string }

export type Ttl = '5m' | '1h'
export const TTL_MS: Record<Ttl, number> = { '5m': 300_000, '1h': 3_600_000 }
export const LEAD_MS: Record<Ttl, number> = { '5m': 30_000, '1h': 60_000 }

export const COMPACT_HEADER = 'Compact'
const OPTIONS: readonly string[] = ['Yes, compact', 'Next boundary', 'Not this session']

export const SUBAGENT_TEXT = 'contextmon: only the main session asks to compact. Go on with the next step.'
export const OFF_TEXT = 'contextmon: the compact suggestion is off. Open no more Compact dialogs in this session. Go on with the next step.'
export const NOT_NOW_TEXT = 'contextmon: no compact now. Go on with the next step.'
export const BUSY_TEXT = 'contextmon: no compact now, background work runs. Go on with the next step.'
export const SHAPE_TEXT =
  'contextmon: the Compact dialog needs 1 question with exactly the options "Yes, compact", "Next boundary", "Not this session"; put the instructions in the description of "Yes, compact".'
export const END_TURN_TEXT = 'contextmon: the session compacts after this turn. End your turn now, with no more words.'
export const OFF_CHOSEN_TEXT = 'contextmon: no compact in this session. Open no more Compact dialogs. Go on with the next step.'
export const TIMEOUT_TEXT = 'contextmon: no answer in time, no compact. Go on with the next step.'
export const CONTINUE_TEXT = 'contextmon: continue with the next step.'

export function isArmed(state: unknown): state is { armed: number } {
  const armed = rec(state)?.armed
  return typeof armed === 'number' && Number.isFinite(armed)
}

/** Past the threshold: the first line, then a repeat after cpcRemindPts of growth, or on the first user prompt after a main turn ended (a postponed ask comes back). */
export function lineDue(state: AskState, cpcThresholdPct: number, pct: number, cpcRemindPts: number, userPrompt = false): boolean {
  return cpcThresholdPct > 0 && pct > cpcThresholdPct && (state === 'idle' || (isArmed(state) && (pct >= state.armed + cpcRemindPts || (userPrompt && state.ended === true))))
}

/** At or under the threshold, an armed state turns idle; off stays off. */
export function rearm(state: AskState, cpcThresholdPct: number, pct: number): AskState {
  return isArmed(state) && pct <= cpcThresholdPct ? 'idle' : state
}

const SHAPE_TAIL = 'call AskUserQuestion: header "Compact", question "<boundary, few words>. Compact now?", options exactly "Yes, compact" (description: the compact instructions, what to keep for the next step and what to drop), "Next boundary", "Not this session". Never in a reply that asks the user something.'

// A dialog between the steps of a task holds the work until the user answers: it opens only where the turn ends anyway, or before a Workflow.
// Finished work with no next step needs no compact: the compact costs a summary and a cold cache for a session that ends.
const WHEN =
  "when the user's whole task is done and this session has a next step (a later task of a plan, a step the user named), in place of your final reply, or right before you start a Workflow; never between the steps of a task, and never when the work is complete with no next step: then give your final reply with no Compact dialog"

export function reminderLine(pct: number, cpcThresholdPct: number, cpcUrgencyPts: number): string {
  const p = Math.round(pct)
  const r = Math.round(cpcThresholdPct)
  const d = p - r
  if (d <= cpcUrgencyPts) return `contextmon: context at ${p}%, past your compact threshold of ${r}%. Open the Compact dialog ${WHEN}. To open it, ${SHAPE_TAIL}`
  if (d <= 2 * cpcUrgencyPts) return `contextmon: context at ${p}%, ${d} points past your compact threshold of ${r}%. Open the Compact dialog ${WHEN}: an approval or an open window is no reason to skip it there. To open it, ${SHAPE_TAIL}`
  return `contextmon: context at ${p}%, ${d} points past your compact threshold of ${r}%. Open the Compact dialog at the first point ${WHEN}; wait only for background work to end. To open it, ${SHAPE_TAIL}`
}

export function gateDue(state: AskState, cpcThresholdPct: number, pct: number, gatedAt: number | undefined, cpcWorkflowPts: number, cpcRemindPts: number): boolean {
  return cpcThresholdPct > 0 && cpcWorkflowPts > 0 && state !== 'off' && pct >= cpcThresholdPct - cpcWorkflowPts && (gatedAt === undefined || pct >= gatedAt + cpcRemindPts)
}

export function gateText(pct: number, cpcThresholdPct: number): string {
  return `contextmon: context at ${Math.round(pct)}%, near your compact threshold of ${Math.round(cpcThresholdPct)}%. Before this Workflow starts, ${SHAPE_TAIL} Keep the exact Workflow call in the compact instructions. After the answer, make the same Workflow call again.`
}

function rec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** The first question of an AskUserQuestion input, its options as label/description pairs. */
function firstQuestion(input: unknown): { question: unknown; options: { label: unknown; description: unknown }[] } | undefined {
  const qs = rec(input)?.questions
  const q = Array.isArray(qs) ? rec(qs[0]) : undefined
  if (q === undefined) return undefined
  const options = Array.isArray(q.options) ? q.options.map(o => ({ label: rec(o)?.label, description: rec(o)?.description })) : []
  return { question: q.question, options }
}

/** The refusal for a Compact dialog of the wrong shape (an own answer included), or none. */
export function checkShape(input: unknown): string | undefined {
  const i = rec(input)
  const qs = i?.questions
  if (i === undefined || i.answers !== undefined || !Array.isArray(qs) || qs.length !== 1 || rec(qs[0])?.multiSelect === true) return SHAPE_TEXT
  const labels = firstQuestion(i)!.options.map(o => o.label)
  return labels.length === OPTIONS.length && OPTIONS.every(l => labels.includes(l)) ? undefined : SHAPE_TEXT
}

/** The compact instructions the session wrote: the description of its "Yes, compact" option. */
export function yesInstructions(input: unknown): string | undefined {
  const d = firstQuestion(input)?.options.find(o => o.label === 'Yes, compact')?.description
  return typeof d === 'string' ? d : undefined
}

/** What the user chose, from the dialog's input and what `next(e)` resolved to. Only a human pick is a yes. */
export function outcomeOf(input: unknown, result: unknown): Outcome {
  const r = rec(result)
  if (r?.isError === true) return { kind: 'esc' }
  const out = rec(r?.result)
  if (out?.afkTimeoutMs !== undefined) return { kind: 'timeout' }
  const q = firstQuestion(input)
  const pick = typeof q?.question === 'string' ? rec(out?.answers)?.[q.question] : undefined
  if (pick === 'Yes, compact') return { kind: 'yes', instructions: yesInstructions(input) }
  if (pick === 'Next boundary') return { kind: 'next' }
  if (pick === 'Not this session') return { kind: 'off' }
  const text = typeof out?.response === 'string' ? out.response.trim() : ''
  return text !== '' && !OPTIONS.includes(text) ? { kind: 'other', instructions: text } : { kind: 'esc' }
}

/**
 * The Compact dialog's deadline (clock ms): the earlier of the configured minutes from its open (none for 0) and the
 * last model request (the open when none) plus the cache lifetime less the lead before the cache deadline.
 */
export function deadlineMs(p: { openedAtMs: number; lastRequestMs: number | undefined; timeoutMin: number; ttlMs: number; leadMs: number }): number {
  const cold = (p.lastRequestMs ?? p.openedAtMs) + p.ttlMs - p.leadMs
  return p.timeoutMin > 0 ? Math.min(p.openedAtMs + p.timeoutMin * 60_000, cold) : cold
}
