import type { EngineInterface, On } from 'claude-code'

import { countMarks, engineMark, findRun, isFinished, isFresh, isRider, isToolMessage, markTarget, parseBody, runsIn, setMark, shapeOf, startsWithThinking, turnsOf, type BodyMessage, type Span } from './body'
import { mainStep } from './cache'
import { RUN } from './config'
import { logError, logEvent } from './events'
import { planJump, replacementFor } from './notes'
import { ensureDir, loadState, nextFile, saveState, setMemory, writeState, type Flag, type PruneState, type StoredRun } from './prunestate'

export const FETCH_TEXT = {
  flagged: (flag: Flag) => ('keep' in flag ? `the next request that opens a turn prunes (${flag.keep} newest finished turns stay whole).` : 'the next request inside a running turn prunes (the newest 4 tool messages stay whole).'),
  off: (why: string) => `no prune: the prune is off for this session (${why}).`,
  write: 'no prune: the state file could not be written.',
} as const

let tail: Promise<void> = Promise.resolve()
let unsent: string | undefined
let switches: Promise<(string | undefined)[]> | undefined

function queue<T>(work: () => Promise<T>): Promise<T> {
  const result = tail.then(work)
  tail = result.then(() => undefined, () => undefined)
  return result
}

export function resetFetch(): void {
  tail = Promise.resolve()
  unsent = switches = undefined
}

export function isModelRequest(origin: { plugin: string }, e: { url: string; init?: { method?: string; body?: unknown } }): boolean {
  return origin.plugin === 'engine' && e.init?.method === 'POST'
    && e.url.split('?', 1)[0]!.endsWith('/v1/messages') && typeof e.init.body === 'string'
}

type Replacement = { span: Span; run: StoredRun }

function replace(messages: BodyMessage[], replacements: Replacement[]) {
  const out: BodyMessage[] = []
  const notes = new Map<BodyMessage, string>()
  let at = 0
  for (const { span, run } of replacements.sort((a, b) => a.span.start - b.span.start)) {
    out.push(...messages.slice(at, span.start))
    const replacement = replacementFor(messages, span, run.note, out.at(-1)?.role === 'system' ? 'system' : 'user')
    notes.set(replacement[0]!, run.first)
    out.push(...replacement)
    at = span.end
  }
  out.push(...messages.slice(at))
  return { messages: out, notes }
}

function replaceStored(messages: BodyMessage[], runs: StoredRun[]) {
  const found: Replacement[] = []
  for (const run of runs) {
    const span = findRun(messages, run.first, run.last)
    if (span && !found.some(r => r.span.start < span.end && span.start < r.span.end)) found.push({ span, run })
  }
  return replace(messages, found)
}

async function remember($: EngineInterface, state: PruneState): Promise<void> {
  await setMemory($, state)
  void writeState($, state).catch(() => undefined)
}

async function fail($: EngineInterface, state: PruneState, kind: 'shape' | 'write' | 'error'): Promise<void> {
  void logEvent($, 'prune-skip', 0, kind)
  const fails = state.fails + 1
  await remember($, { ...state, fails, ...(fails === 2 ? { stopped: kind } : {}) })
  if (fails === 2) {
    void logEvent($, 'prune-off', 0, kind)
    $.ui.toast(`contextmon: the prune makes no new jump in this session: ${kind}.`)
  }
}

type Turn = Span & { finished: boolean; runs: Span[] }

function jumpRuns(messages: BodyMessage[], turns: Turn[], notes: ReadonlySet<number>, flag: Flag): Span[] | 'turn' | 'few' | 'thinking' | 'norun' | 'nothing' {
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

async function saveJump($: EngineInterface, state: PruneState, messages: BodyMessage[], runs: Span[]) {
  let file: string | undefined
  try {
    const next = await nextFile($, await ensureDir($))
    file = next.file
    const plan = planJump(messages, runs, { ...next, sessionId: await $.session.id(), iso: new Date(await $.clock.now()).toISOString() })
    await $.fs.write(file, plan.fileText)
    await saveState($, { runs: [...state.runs, ...plan.runs], fails: 0 })
    return plan
  } catch {
    if (file !== undefined) await $.process.run(['rm', '-f', '--', file], RUN).catch(() => undefined)
    await fail($, state, 'write')
  }
}

/** Rewrites one request at a time; undefined leaves the engine's body untouched. */
export async function rewrite($: EngineInterface, text: string): Promise<{ body: string; first?: string } | undefined> {
  const queued = Date.now()
  return queue(async () => {
    const started = Date.now()
    const state = await loadState($)
    if (state.off !== undefined || (!state.runs.length && !state.flag)) return undefined
    const body = parseBody(text)
    if (!body) {
      await fail($, state, 'shape')
      return undefined
    }

    const stored = replaceStored(body.messages, state.runs)
    let messages = stored.messages
    const earlier = unsent
    let unacknowledgedAt = Infinity
    const main = mainStep()
    let waiting = 0
    let marks = 0
    let why = '-'
    let jump = 0
    let mark: number | undefined
    let newFirst: string | undefined
    try {
      const notes = new Set<number>()
      for (const [i, m] of messages.entries()) {
        if (!stored.notes.has(m)) continue
        notes.add(i)
        if (earlier === stored.notes.get(m)) unacknowledgedAt = i
      }
      const turns = turnsOf(messages, notes).map(turn => ({ ...turn, finished: isFinished(messages, turn), runs: runsIn(messages, turn, notes) }))
      waiting = turns.reduce((n, turn) => n + turn.runs.length, 0)
      const waitingAt = turns.find((t, i) => t.runs.length && (t.finished || i === turns.length - 1))?.runs[0]?.start ?? Infinity
      const firstChange = Math.min(waitingAt, unacknowledgedAt)
      const markAt = firstChange === Infinity ? -1 : firstChange - 1
      marks = countMarks(body)
      const stamp = engineMark(body)
      const canMark = marks < 4 && stamp !== undefined && markTarget(messages, markAt) !== undefined
      const flag = state.flag
      if (flag) {
        const runs = state.stopped !== undefined ? 'stopped' : !main.inFlight ? 'main' : jumpRuns(messages, turns, notes, flag)
        if (typeof runs === 'string') {
          why = runs
          if (runs === 'nothing') {
            await remember($, { ...state, flag: undefined })
            void logEvent($, 'prune-skip', 0, 'nothing')
          }
        } else if (!canMark) {
          why = 'marks'
          void logEvent($, 'prune-skip', 0, why)
        } else {
          const plan = await saveJump($, state, messages, runs)
          if (plan) {
            messages = replace(messages, runs.map((span, i) => ({ span, run: plan.runs[i]! }))).messages
            newFirst = plan.runs[0]!.first
            if (unacknowledgedAt === Infinity || unsent !== earlier) unsent = newFirst
            jump = plan.calls
            void logEvent($, 'prune', plan.tokens, 'keep' in flag ? 'manual' : 'inside')
          } else why = 'failed'
        }
      }
      if (canMark && (stored.notes.size || state.flag || jump)) mark = setMark(messages, markAt, stamp)
    } catch {
      await fail($, await loadState($), 'error').catch(() => undefined)
      messages = stored.messages
      newFirst = undefined
      mark = undefined
      why = 'failed'
    }

    const rewritten = stored.notes.size || newFirst !== undefined || mark !== undefined ? JSON.stringify({ ...body, messages }) : undefined
    logError($, `contextmon: prune fetch: messages=${body.messages.length} stored=${stored.notes.size}/${state.runs.length} jump=${jump} waiting=${waiting} mark=${mark ?? '-'} marks=${marks} main=${main.inFlight} step=${main.messageCount ?? '-'} why=${why} chars=${text.length}/${rewritten?.length ?? text.length} wait=${started - queued} ms=${Date.now() - started}`)
    if (rewritten === undefined) return undefined
    const first = unsent === newFirst || (unsent === earlier && unacknowledgedAt !== Infinity) ? unsent : undefined
    return first === undefined ? { body: rewritten } : { body: rewritten, first }
  }).catch(() => undefined)
}

function fault(text: string, original: string): string {
  const body = parseBody(text)!
  const stamp = engineMark(parseBody(original)!)
  if (stamp === undefined) return text
  let marks = countMarks(body)
  for (const { content } of body.messages) {
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (marks >= 5) return JSON.stringify(body)
      if (block && typeof block === 'object' && !Array.isArray(block) && !Object.hasOwn(block, 'cache_control')) {
        block.cache_control = stamp
        marks++
      }
    }
  }
  return JSON.stringify(body)
}

export async function handleFetch<E extends { url: string; init?: Record<string, unknown> }, R extends { value?: { status: number } }>($: EngineInterface, e: E, origin: { plugin: string }, next: ((e: E) => Promise<R>) & { signal?: { aborted: boolean } }): Promise<R> {
  if (!isModelRequest(origin, e)) return next(e)
  const text = e.init!.body as string
  const reading = switches ??= Promise.all([
    async () => $.env.get('CONTEXTMON_PRUNE_SHAPE'),
    async () => $.env.get('CONTEXTMON_PRUNE_FAULT'),
    async () => $.env.get('CONTEXTMON_PRUNE_NORESEND'),
  ].map(read => read()))
  const [shape, faulty, noResend] = await reading.catch(() => {
    if (switches === reading) switches = undefined
    return []
  })
  if (shape === '1') {
    const body = parseBody(text)
    if (body) {
      const { keys, roles, riders, blocks, marks, model, tools, system } = shapeOf(body)
      const { inFlight, messageCount } = mainStep()
      logError($, `contextmon: prune shape: keys=${keys} roles=${roles} riders=${riders} blocks=${blocks} marks=${marks} model=${model} tools=${tools} system=${system} main=${inFlight} step=${messageCount ?? '-'} chars=${text.length}`)
    }
  }
  const r = await rewrite($, text)
  const checkAbort = () => {
    if (next.signal?.aborted) throw new Error('contextmon: the request left without this hook')
  }
  if (!r) {
    checkAbort()
    return next(e)
  }
  const body = faulty === '1' ? fault(r.body, text) : r.body
  checkAbort()
  const res = await next({ ...e, init: { ...e.init, body } })
  const status = res.value?.status
  if (status !== undefined && status < 400 && r.first !== undefined && r.first === unsent) unsent = undefined
  if (status !== 400 && status !== 413 && status !== 422) return res
  if (noResend === '1') {
    logError($, `contextmon: prune status: ${status} again=-`)
    return res
  }

  checkAbort()
  let again: R
  try {
    again = await next(e)
  } catch {
    return res
  }
  const second = again.value?.status
  logError($, `contextmon: prune status: ${status} again=${second ?? '-'}`)
  if (second !== undefined && second < 400) {
    await queue(async () => {
      const state = await loadState($)
      if (state.off !== undefined) return
      const off = `status ${status}`
      await remember($, { ...state, off })
      void logEvent($, 'prune-off', 0, off)
      $.ui.toast(`contextmon: the prune is off for this session: ${off}.`)
    }).catch(() => undefined) // Bookkeeping must not cause another send after the resend.
  }
  return again
}

export async function requestPrune($: EngineInterface, flag: Flag): Promise<string> {
  return queue(async () => {
    const state = await loadState($)
    const off = state.off ?? state.stopped
    if (off !== undefined) return FETCH_TEXT.off(off)
    try {
      await saveState($, { ...state, flag })
      return FETCH_TEXT.flagged(flag)
    } catch {
      return FETCH_TEXT.write
    }
  })
}

export function registerFetch(on: On): void {
  on('http.fetch', ($, e, next) => handleFetch($, e, next.origin, next))
}
