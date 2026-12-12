import { blocksOf, estimate, isFresh, isRider, isToolMessage, runsIn, startsWithThinking, type BodyMessage, type Span } from './body'
import type { Flag } from './prunestate'
import { isPruneRead } from './reads'
import { PRICE } from './saved'

export const SUB_MIN_REQUESTS = 20
export const SUB_FLOOR_TOKENS = 92_000
export const CHECK_MIN_CHARS = 200
export const CHECK_WAIT = 3
// Tool messages: 3 times the tail an inside-turn jump keeps anyway. Not measured.
export const READ_HOLD = 12

export type Turn = Span & { finished: boolean; runs: Span[] }

export function jumpRuns(messages: BodyMessage[], turns: Turn[], notes: ReadonlySet<number>, flag: Flag, excluded?: ReadonlySet<string>): Span[] | 'turn' | 'few' | 'thinking' | 'norun' | 'nothing' {
  const last = turns.at(-1)
  if (!last) return 'turn'
  const fresh = isFresh(messages, last)
  const finished = turns.slice(0, -1).filter(t => t.finished)
  if ('keep' in flag) {
    if (!fresh) return 'turn'
    const runs = finished.slice(0, Math.max(0, finished.length - flag.keep)).flatMap(t => t.runs)
    return runs.length ? runs : turns.length > 1 ? 'nothing' : 'norun'
  }

  if (fresh) return 'turn'
  return insideRuns(messages, last, finished, notes, Infinity, excluded)
}

export function insideRuns(messages: BodyMessage[], last: Span, finished: Turn[], notes: ReadonlySet<number>, latest = Infinity, excluded?: ReadonlySet<string>) {
  const kept = keptStart(messages, last, latest)
  if (typeof kept !== 'number') return kept
  const runs = [...finished.flatMap(t => t.runs), ...runsIn(messages, { start: last.start, end: kept }, notes, excluded)]
  return runs.length ? runs : 'norun'
}

function keptStart(messages: readonly BodyMessage[], last: Span, latest = Infinity): number | 'turn' | 'few' | 'thinking' {
  const part = messages.slice(last.start, last.end)
  const end = part.findLast(m => !isRider(m))
  if (end?.role !== 'user' || !isToolMessage(end)) return 'turn'
  const tools = part.flatMap((m, i) => isToolMessage(m) ? [last.start + i] : [])
  if (tools.length < 6) return 'few'
  let kept = tools.length - 4
  while (kept > 0 && tools[kept]! > latest) kept--
  if (messages[tools[kept]!]!.role === 'user') kept--
  if (part.some(startsWithThinking)) {
    while (kept >= 0 && !startsWithThinking(messages[tools[kept]!]!)) kept--
    if (kept < 0) return 'thinking'
  }
  return tools[kept]!
}

// The later requests that a jump on a live cache gets to pay back the text it writes again. A replay of 533 real main-session jumps
// gained about the same for every constant from 48 to 97. Measured later, a main-session jump had a median of 49 later requests,
// and only 22% reached 97, so a jump that needs 97 often never paid back. 49 gives the ratio 50/49.
export const BREAK_EVEN_REQUESTS = 49

/** True when a jump on a live cache pays back at the request model’s prices: the reads it saves on this request and on the next BREAK_EVEN_REQUESTS cover the write of the text after its first run. Both sizes in estimated tokens. */
export function paysBack(removed: number, rewritten: number, price: typeof PRICE = PRICE): boolean {
  // The last factor lets the exact break-even point pass: float rounding puts it a hair below.
  return price.read * removed * (1 + BREAK_EVEN_REQUESTS) >= (price.write1h - price.read) * rewritten * (1 - 1e-9)
}

/** The oldest call among the newest READ_HOLD tool messages of the turn that reads removed text back, or Infinity: the step that asked for the text still uses it. */
function heldRead(messages: readonly BodyMessage[], last: Span): number {
  const tools: number[] = []
  for (let i = last.start; i < last.end; i++) if (isToolMessage(messages[i]!)) tools.push(i)
  return tools.slice(-READ_HOLD).find(i => messages[i]!.role === 'assistant' && blocksOf(messages[i]!).some(b => b?.type === 'tool_use' && isPruneRead(b.input))) ?? Infinity
}

export type JumpRules = { thresholdTokens: number; keepTurns: number; idle: boolean; insideTurn: boolean }
export type AutoPick = { runs: Span[]; reason: 'idle' | 'turn-end' | 'inside' | 'silent' } | 'turn' | 'few' | 'under' | 'thinking' | 'norun'

export function autoPick(messages: readonly BodyMessage[], turns: readonly Turn[], notes: ReadonlySet<number>, rules: JumpRules, idleGap: boolean, excluded?: ReadonlySet<string>): AutoPick {
  const last = turns.at(-1)
  if (!last) return 'turn'
  const finished = turns.slice(0, -1).filter(t => t.finished)
  const tokens = (part: readonly BodyMessage[]) => estimate(part, { start: 0, end: part.length })
  const runTokens = (runs: Span[]) => tokens(runs.flatMap(run => messages.slice(run.start, run.end).filter(m => !isRider(m))))
  if (isFresh(messages, last)) {
    const runs = finished.slice(0, Math.max(0, finished.length - rules.keepTurns)).flatMap(t => t.runs)
    if (!runs.length) return 'norun'
    const w = runTokens(runs)
    if (rules.idle && idleGap && w >= 1000) return { runs, reason: 'idle' }
    return w >= rules.thresholdTokens ? { runs, reason: 'turn-end' } : 'under'
  }

  if (!rules.insideTurn) return 'turn'
  const kept = keptStart(messages, last, heldRead(messages, last))
  if (typeof kept !== 'number') return kept
  const runs = [...finished.flatMap(t => t.runs), ...runsIn(messages, { start: last.start, end: kept }, notes, excluded)]
  if (!runs.length) return 'norun'
  const w = runTokens(runs)
  const s = tokens(messages.slice(kept, last.end).filter(isToolMessage))
  return w >= 2000 && w >= 8 * s ? { runs, reason: 'inside' } : 'under'
}
