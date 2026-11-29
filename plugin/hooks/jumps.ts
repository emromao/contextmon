import { isFresh, isRider, isToolMessage, runsIn, startsWithThinking, type BodyMessage, type Span } from './body'
import type { Flag } from './prunestate'

export type Turn = Span & { finished: boolean; runs: Span[] }

export function jumpRuns(messages: BodyMessage[], turns: Turn[], notes: ReadonlySet<number>, flag: Flag): Span[] | 'turn' | 'few' | 'thinking' | 'norun' | 'nothing' {
  const last = turns.at(-1)
  if (!last) return 'turn'
  const fresh = isFresh(messages, last)
  const finished = turns.slice(0, -1).filter(t => t.finished)
  if ('keep' in flag) {
    if (!fresh) return 'turn'
    const runs = finished.slice(0, Math.max(0, finished.length - flag.keep)).flatMap(t => t.runs)
    return runs.length ? runs : turns.length > 1 ? 'nothing' : 'norun'
  }

  const part = messages.slice(last.start, last.end)
  const end = part.findLast(m => !isRider(m))
  if (fresh || end?.role !== 'user' || !isToolMessage(end)) return 'turn'
  const tools = part.flatMap((m, i) => isToolMessage(m) ? [last.start + i] : [])
  if (tools.length < 6) return 'few'
  let kept = tools.length - 4
  if (messages[tools[kept]!]!.role === 'user') kept--
  if (part.some(startsWithThinking)) {
    while (kept >= 0 && !startsWithThinking(messages[tools[kept]!]!)) kept--
    if (kept < 0) return 'thinking'
  }
  const runs = [...finished.flatMap(t => t.runs), ...runsIn(messages, { start: last.start, end: tools[kept]! }, notes)]
  return runs.length ? runs : 'norun'
}
