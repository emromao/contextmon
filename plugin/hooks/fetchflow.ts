import type { EngineInterface, On } from 'claude-code'

import { blocksOf, bodyKind, countMarks, dropFirstMark, engineMark, excludedTools, estimate, estimateChars, keepsCall, isFinished, isFresh, isRider, isSubagent, markTarget, parseBody, runsIn, setMark, settled, shapeOf, tailKey, turnsOf, type Body, type BodyMessage, type Span } from './body'
import { dropJump, isStepTail, mainStep, noteJump, noteRequestLine, noteModel, noteSent, noteSubJump, ratio, streamPrice } from './cache'
import { readConfig, RUN, type Config } from './config'
import { shownPrunePath } from './alias'
import { agentCutChars, applyCuts, cutEvents, dedupeSections, imageWriter, planCuts, storeImages } from './cuts'
import { logError, logEvent } from './events'
import { addBy, addSaved, isGpt, priceOf, bodyTokens, COMPACT_AT, compactions, sawtooth, sweepOld } from './saved'
import { adopt, dropTags, engineBody, mayPass, resetGuard, tagged, tagsOf, writeTag, type Cause } from './guard'
import { autoPick, BREAK_EVEN_REQUESTS, CHECK_MIN_CHARS, CHECK_WAIT, inReach, insideRuns, jumpRuns, paysBack, SUB_FLOOR_TOKENS, SUB_MIN_REQUESTS, type AutoPick, type JumpRules } from './jumps'
import { BATCH_TEXT, CHECK_TEXT, planJump, storedSpans, wrapNote } from './notes'
import { forgetPictures, isKeptPicture, keptCalls } from './pictures'
import { claimNext, dropStateFile, ensureDir, loadState, pruneDir, saveState, sessionId, setMemory, writeState, type Flag, type PruneState, type StoredRun } from './prunestate'
import { checkCalls, copyTokens, hashText, isReadBack, removedCalls, resetReads } from './reads'
import { replace, replaceStored } from './replace'
import { TTL_MS } from './rules'
import { markSubStart, moveStartMark, startSizes } from './startmark'
import { fault, readSwitches, resetSwitches } from './switches'

export const FETCH_TEXT = {
  dry: 'the next main-loop request reports what /contextmon prune would cut; nothing changes.',
  pending: 'a prune is already requested; the dry run waits for none.',
  flagged: (flag: Flag) => ('keep' in flag ? `the next request that opens a turn prunes (${flag.keep} newest finished turns stay whole).` : 'the next request inside a running turn prunes (the newest 4 tool messages stay whole).'),
  off: (why: string) => `no prune: the prune is off for this session (${why}).`,
  write: 'no prune: the state file could not be written.',
  released: 'released: from the next request on, this session sends the full conversation (1 cold request). The prune stays off for this session.',
  partly: ' The state file or a tag could not be written: a new process of this session can be pruned again.',
  nothing: 'nothing to release: this session holds no stored run.',
  switchedOff: 'prune off for this session: it makes no new prune, and what it already pruned stays pruned. /contextmon prune on undoes this.',
  switchedOn: 'prune on: this session follows the prune settings again.',
} as const

/** The `stopped` reason of /contextmon prune off, the only stop that /contextmon prune on undoes. */
const BY_COMMAND = 'by command'

let tail: Promise<void> = Promise.resolve()
let dry: string | undefined
let unsent: string | undefined
let skipped: string | undefined
let told: string | undefined
let settings: { config: Config; at: number; refreshing?: boolean } | undefined
let settingsRead = 0
let sharedRefused = false, subStartRefused = false, noMark = false
// A main request of this session left with the moved start: a compaction then needs the same start to read the cache.
let startMoved = false
let lastMainAt: number | undefined
// The main-loop requests of 1 GPT model that can still give a cache read: OpenAI saves a copy at the end of each. The key tells a rewind or a compaction from the same messages.
let copiesAt: { model: string; at: { n: number; key: string }[] } | undefined
const copyKey = (m: BodyMessage) => JSON.stringify(blocksOf(m).map(b => b?.tool_use_id ?? b?.text ?? b?.type))
let session: string | undefined
const emptyCounts = () => ({ all: 0, checked: 0, main: 0 })
let counts = emptyCounts()
const durationsMs: number[] = []
// The first finished main turn of the process ran the sweep and the seat check.
let firstTurnDone = false

export function p95Ms(samples: readonly number[]): number {
  return [...samples].sort((a, b) => a - b)[Math.ceil(0.95 * samples.length) - 1] ?? 0
}

export function hookTime(): { count: number; p95Ms: number } {
  return { count: durationsMs.length, p95Ms: p95Ms(durationsMs) }
}

export function requestsSeen(sessionId: string): { all: number; checked: number; main: number } {
  return session === sessionId ? { ...counts } : emptyCounts()
}

export function dropSettings(): void {
  settings = undefined
  settingsRead++
}

async function readSettings($: EngineInterface, at: number): Promise<Config> {
  const read = ++settingsRead
  // Fresh: a jump must see a setting turned off in the file at once.
  const config = await readConfig($, true)
  // An older background read must not undo a recheck or an explicit drop.
  if (read === settingsRead) settings = { config, at }
  return config
}

/** The API finds a cache entry about 20 blocks before a mark, and no farther. */
const LOOK_BACK = 15

/** The start of the first run that waits for a jump: the next jump reads the cache up to the message before it. */
function firstWaiting(messages: readonly BodyMessage[], isNote: (m: BodyMessage) => boolean, excluded?: ReadonlySet<string>): number {
  const notes = new Set<number>()
  for (const [i, m] of messages.entries()) if (isNote(m)) notes.add(i)
  const turns = turnsOf(messages, notes)
  for (const [i, turn] of turns.entries()) {
    const run = runsIn(messages, turn, notes, excluded)[0]
    if (run && (i === turns.length - 1 || isFinished(messages, turn))) return run.start
  }
  return Infinity
}

function jumpRules(config: Config): JumpRules {
  return { thresholdTokens: config.pruneThreshold, keepTurns: config.pruneKeepTurns, idle: config.pruneIdle, insideTurn: config.pruneInsideTurn }
}

function queue<T>(work: () => Promise<T>): Promise<T> {
  const result = tail.then(work)
  tail = result.then(() => undefined, () => undefined)
  return result
}

const measured = new Map<string, { raw: number; compactions: number }>()
// The first call of the pick that pruneBreakEven refused last in each session: 1 event for each new first run.
const heldBack = new Map<string, string>()
const streamKey = (id: string, agent?: string) => `${id}:${agent ?? ''}`
// shortcut: a request the hook does not rewrite leaves raw stale, so the next jump's extra write reads low; track every request when that matters.
function growth(id: string, agent: string | undefined, text: string): number | undefined {
  const prev = measured.get(streamKey(id, agent))
  return prev ? Math.max(0, bodyTokens(text) - prev.raw) : undefined
}

export function resetFetch(): void {
  overruns = 0
  measured.clear()
  heldBack.clear()
  tail = Promise.resolve()
  dry = unsent = told = skipped = undefined
  resetSwitches()
  resetGuard()
  dropSettings()
  lastMainAt = copiesAt = session = sub = undefined
  counts = emptyCounts()
  durationsMs.length = 0
  firstTurnDone = false
  resetReads()
  forgetPictures()
}

export function isEngineMessages(origin: { plugin: string }, e: { url: string; init?: { method?: string } }): boolean {
  return origin.plugin === 'engine' && e.init?.method === 'POST' && e.url.split('?', 1)[0]!.endsWith('/v1/messages')
}

export function isModelRequest(origin: { plugin: string }, e: { url: string; init?: { method?: string; body?: unknown } }): boolean {
  return isEngineMessages(origin, e) && typeof e.init?.body === 'string'
}

/** The tokens the window has left beside a raw body, below 0 for a body over it; undefined when either size is unknown. */
async function windowLeft($: EngineInterface, raw?: number): Promise<number | undefined> {
  if (raw === undefined) return undefined
  try {
    const { window } = (await $.session.usage()).context
    return window > 0 ? window - raw : undefined
  } catch {
    return undefined
  }
}

async function sizeWarning($: EngineInterface, raw?: number): Promise<string> {
  return (await windowLeft($, raw) ?? 0) < 0 ? ' The conversation is larger than the context window: run /compact.' : ''
}

/** No source is left to apply the stored prune: the request goes whole, and the prune stays off in this session. */
async function giveUp($: EngineInterface, cause: Cause, text?: string): Promise<void> {
  await queue(() => releaseNow($, cause)).catch(() => undefined)
  try {
    $.ui.toast(`contextmon: the stored prune could not be applied (${cause}). This session sends the full conversation from now on, and the prune is off in it.` + await sizeWarning($, text === undefined ? undefined : bodyTokens(text)))
  } catch { /* A toast must not stop the request. */ }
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

function sumCopies(runs: readonly StoredRun[]): number {
  return runs.reduce((sum, { copies: c }) => sum + (typeof c === 'number' && Number.isFinite(c) && c > 0 ? c : 0), 0)
}

async function saveJump($: EngineInterface, state: PruneState, original: readonly BodyMessage[], messages: BodyMessage[], runs: Span[], automatic: boolean, epoch: boolean, config: Config, cutStart: number, keepsPictures: boolean, cutEnd?: BodyMessage) {
  let file: string | undefined
  try {
    const next = await claimNext($, await ensureDir($))
    file = next.file
    const image = imageWriter($, file)
    const { images, imageChars } = await storeImages(messages, runs, image)
    const plan = planJump(messages, runs, { ...next, images, isPicture: isKeptPicture, sessionId: await $.session.id(), iso: new Date(await $.clock.now()).toISOString() })
    copyTokens(original, state.runs, messages, runs).forEach((n, i) => { if (n > 0) plan.runs[i]!.copies = n })
    const done = replace(messages, runs.map((span, i) => ({ span, run: plan.runs[i]! })))
    const archive = { file, fileText: plan.fileText, image, origin: original, ...(keepsPictures ? { keeps: isKeptPicture } : {}) }
    const added = cutEnd && (config.pruneSkills || config.pruneImages || config.pruneAgentOutput || config.pruneRepeats)
      ? await planCuts(done.messages, config, state.cuts ?? [], { start: cutStart, end: done.messages.indexOf(cutEnd) }, archive) : undefined
    const cuts = [...state.cuts ?? [], ...(added?.cuts ?? []).map(c => ({ ...c, run: plan.runs[0]!.first }))]
    await $.fs.write(file, archive.fileText)
    await saveState($, {
      ...(cuts.length ? { cuts } : {}), ...(state.restored === undefined ? {} : { restored: state.restored }), runs: [...state.runs, ...plan.runs], fails: 0,
      flag: automatic ? state.flag : undefined,
      calls: { ...state.calls, ...removedCalls(messages, runs) },
    })
    if (epoch) await writeTag($, plan.runs[0]!.first).catch(() => undefined)
    if (added) {
      if (config.pruneImages && images.size) {
        const stat = added.stats.get('image') ?? { count: 0, chars: 0 }
        stat.count += images.size; stat.chars += imageChars
        added.stats.set('image', stat)
      }
      cutEvents($, added.stats)
    }
    return { ...plan, done, cuts, firstCut: added?.firstChange ?? Infinity }
  } catch {
    if (file !== undefined) await $.process.run(['rm', '-f', '--', file], RUN).catch(() => undefined)
    await fail($, state, 'write')
  }
}

// shortcut: the runs of subagent bodies stay in memory, so a pruned subagent that outlives the process sends 1 full request; store them when that costs.
let sub: { session: string; runs: StoredRun[]; warned: Set<string>; noCheck: Set<string>; calls: Map<string, Record<string, number>>; off?: true } | undefined
/** A run names its own tool call ids, so 1 list serves every subagent of the session; past the cap the subagent of the oldest run sends its full body. */
const SUB_RUNS_MAX = 400
/** 1 inside jump per subagent turn: each later jump removed the research a read-only agent needs at once to write its reply, so it gathered again (613 requests against 32). */
const SUB_INSIDE_LIMIT = 1
/** The first call id of each subagent run whose limit was logged, so the skip row is written once. */
const limitLogged = new Set<string>()

// Which subagents got the batch rule at their first request. A rule that comes or goes in the middle of a run changes the
// start of every later request: the cache of the run is lost, and the API can refuse the thinking blocks after it.
// shortcut: in memory, so a subagent that goes on after a restart goes on without the rule; store the set when that matters.
const batchRuled = new Set<string>()

/** The body with the batch rule at the end of the first prompt, for a subagent that starts with `on` or got the rule at its start; undefined for any other request. */
export function withBatchRule(text: string, agent: string | undefined, on: boolean): string | undefined {
  if (agent === undefined || (!on && !batchRuled.has(agent))) return undefined
  const body = parseBody(text)
  if (!body || !isSubagent(body, agent)) return undefined
  const [first, ...rest] = body.messages
  if (first?.role !== 'user') return undefined
  // A fork starts with the replies of its parent, so it never counts as a start.
  if (on && !body.messages.some(m => m.role === 'assistant')) {
    if (batchRuled.size >= 1000) batchRuled.delete(batchRuled.values().next().value!)
    batchRuled.add(agent)
  }
  if (!batchRuled.has(agent)) return undefined
  return JSON.stringify({ ...body, messages: [{ ...first, content: [...blocksOf(first), { type: 'text', text: wrapNote(BATCH_TEXT) }] }, ...rest] })
}

function stopSub($: EngineInterface, id: string, reason: string): void {
  sub = { session: id, runs: [], warned: new Set(), noCheck: new Set(), calls: new Map(), off: true }
  void logEvent($, 'prune-off', 0, 'sub ' + reason)
  $.ui.toast(`contextmon: subagent requests stay whole from now on in this session: ${reason}.`)
}

function resultId(m: BodyMessage): string | undefined {
  const id = m.role === 'user' ? blocksOf(m).findLast(b => b?.type === 'tool_result')?.tool_use_id : undefined
  return typeof id === 'string' ? id : undefined
}

/** A subagent request: the rules of the automatic jump, with no idle jump, because no clock of the main loop times a subagent's cache. */
async function rewriteSub($: EngineInterface, id: string, state: PruneState, body: Body, config: Config, pool: NonNullable<typeof sub>, text: string, now: number, agent: string | undefined): Promise<{ body: string; pruned: boolean; copies: number; sub: true; readback: boolean } | { readback: true } | 'off' | undefined> {
  const chars = text.length
  let readback = false
  if (agent !== undefined) {
    const { reads, reruns } = checkCalls(body.messages, pool.calls.get(agent) ?? {}, agent)
    readback = isReadBack(body.messages)
    for (const { tool, tokens } of reads) void logEvent($, 'prune-read', tokens, tool, agent)
    for (const { tool, tokens } of reruns) void logEvent($, 'prune-rerun', tokens, tool, agent)
    // The read-back step books its whole cost after the reply.
    if (reruns.length && !readback) void addSaved($, { rerun: streamPrice(agent).write5m * reruns.reduce((n, { tokens }) => n + tokens, 0) }, true)
  }
  const earlier = [...state.runs, ...pool.runs]
  const stored = replaceStored(body.messages, earlier)
  const pictureCalls = config.keepPictures ? keptCalls(stored.messages) : undefined
  const excluded = new Set([...excludedTools(body) ?? [], ...pictureCalls ?? []])
  let copies = sumCopies(stored.replaced)
  let messages = stored.messages
  const textOf = (m: BodyMessage) => blocksOf(m).filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('').trim()
  let warnedAt = -1
  const warnAt = (i: number) => {
    const m = messages[i]!
    messages[i] = { ...m, content: [...blocksOf(m), { type: 'text', text: wrapNote(CHECK_TEXT) }] }
    warnedAt = i
  }
  if (pool.warned.size) for (const [i, m] of messages.entries()) {
    const id = resultId(m)
    if (id !== undefined && pool.warned.has(id)) warnAt(i)
  }
  const notes = new Set<number>()
  for (const [i, m] of messages.entries()) if (stored.notes.has(m)) notes.add(i)
  const turns = turnsOf(messages, notes).map(turn => ({ ...turn, finished: isFinished(messages, turn), runs: runsIn(messages, turn, notes, excluded) }))
  const waitingAt = turns.find((t, i) => t.runs.length && (t.finished || i === turns.length - 1))?.runs[0]?.start ?? Infinity
  const markAt = waitingAt === Infinity ? -1 : settled(messages, waitingAt - 1)
  const marks = countMarks(body)
  const stamp = engineMark(body)
  const canMark = marks < 4 && stamp !== undefined && markTarget(messages, markAt) !== undefined
  // Only this pool's notes count: a main-session note in the body is no jump of this agent.
  const own = new Set(pool.runs.map(r => r.first))
  const last = turns.at(-1)
  const inside = last !== undefined && !isFresh(messages, last)
  const start = last?.start ?? Infinity
  // The floor counts this turn only: a fork carries the messages of its parent, and the length of an image says nothing of its tokens.
  const from = last === undefined ? 0 : Math.max(0, body.messages.indexOf(messages[last.start]!))
  const enough = body.messages.slice(from).filter(m => m.role === 'assistant').length >= SUB_MIN_REQUESTS
    && bodyTokens(from > 0 ? JSON.stringify({ ...body, messages: body.messages.slice(from) }) : text) >= SUB_FLOOR_TOKENS
  if (inside && !enough && !stored.notes.size && warnedAt < 0) return readback ? { readback: true as const } : undefined
  const limitBy = messages.flatMap((m, i) => i >= start && m.role !== 'assistant' && own.has(stored.notes.get(m) ?? '') ? [stored.notes.get(m)!] : [])
  const limited = limitBy.length >= SUB_INSIDE_LIMIT && inside
  if (limited && !limitLogged.has(limitBy[0]!)) {
    if (limitLogged.size >= 1000) limitLogged.delete(limitLogged.values().next().value!)
    limitLogged.add(limitBy[0]!)
    void logEvent($, 'prune-skip', 0, 'sub-limit', agent)
  }
  const noCheck = () => {
    const id = resultId(messages[warnedAt]!)!
    if (pool.noCheck.has(id)) return
    pool.noCheck.add(id)
    void logEvent($, 'prune-skip', 0, 'sub-nocheck', agent)
  }
  let picked: AutoPick | 'nomark' | 'stopped' | 'limit' | 'check'
  if (!canMark) picked = 'nomark'
  else if (state.stopped !== undefined) picked = 'stopped'
  else if (limited) picked = 'limit'
  else if (!inside) picked = autoPick(messages, turns, notes, jumpRules(config), false, excluded)
  else if (!config.pruneInsideTurn) picked = 'turn'
  else if (warnedAt < start && !enough) picked = 'under'
  else {
    const warned = warnedAt >= start
    const replies = warned ? messages.slice(warnedAt + 1).filter(m => m.role === 'assistant') : []
    const checkpoint = replies.slice(0, CHECK_WAIT).find(m => textOf(m).length >= CHECK_MIN_CHARS)
    // With pruneSubSilent, an agent that wrote no checkpoint in the wait jumps too: its state is in the files it wrote.
    const silent = warned && !checkpoint
    if (silent && !(config.pruneSubSilent && replies.length >= CHECK_WAIT)) {
      picked = 'check'
      if (replies.length >= CHECK_WAIT) noCheck()
    } else {
      // Keep the warned call/result pair too when the checkpoint arrives after another call.
      const runs = insideRuns(messages, last, turns.slice(0, -1).filter(t => t.finished), notes, warned ? warnedAt : Infinity, excluded)
      if (typeof runs === 'string') picked = runs
      else {
        const removed = runs.flatMap(r => messages.slice(r.start, r.end).filter(m => !isRider(m)))
        picked = estimate(removed, { start: 0, end: removed.length }) >= 2000 ? { runs, reason: silent ? 'silent' : 'inside' } : 'under'
      }
    }
  }
  if (typeof picked !== 'string') {
    const fresh = await readSettings($, now)
    if (!fresh.pruneEnabled || !fresh.pruneSubagents) return 'off'
    if (!inside) picked = autoPick(messages, turns, notes, jumpRules(fresh), false, excluded)
    else if (!fresh.pruneInsideTurn) picked = 'turn'
    else if (warnedAt < start) {
      const at = messages.findLastIndex(m => !isRider(m))
      const id = resultId(messages[at]!)
      if (id !== undefined) {
        if (pool.warned.size >= 200) {
          const oldest = pool.warned.values().next().value!
          pool.warned.delete(oldest)
          pool.noCheck.delete(oldest)
        }
        pool.warned.add(id)
        warnAt(at)
        void logEvent($, 'prune-warn', 0, 'sub-check', agent)
      }
      picked = 'check'
    } else if (picked.reason === 'silent' && !fresh.pruneSubSilent) {
      picked = 'check'
      noCheck()
    }
  }
  let jump = 0
  let aheadAt: number | undefined
  let added: { runs: StoredRun[]; notes: { has(m: BodyMessage): boolean } } | undefined
  if (typeof picked !== 'string') {
    let file: string | undefined
    try {
      const next = await claimNext($, await ensureDir($))
      file = next.file
      const { images } = await storeImages(messages, picked.runs, imageWriter($, file))
      const plan = planJump(messages, picked.runs, { ...next, images, isPicture: isKeptPicture, sessionId: id, iso: new Date(await $.clock.now()).toISOString() })
      copyTokens(body.messages, earlier, messages, picked.runs).forEach((n, i) => { if (n > 0) plan.runs[i]!.copies = n })
      await $.fs.write(file, plan.fileText)
      const done = replace(messages, picked.runs.map((span, i) => ({ span, run: plan.runs[i]! })))
      // As in the main gate: the body from the first changed message is written again.
      let same = 0
      while (same < done.messages.length && done.messages[same] === messages[same]) same++
      const subKept = estimate(done.messages, { start: Math.min(same, picked.runs[0]!.start), end: done.messages.length })
      copies += sumCopies(plan.runs)
      pool.runs.push(...plan.runs)
      if (pool.runs.length > SUB_RUNS_MAX) pool.runs.splice(0, pool.runs.length - SUB_RUNS_MAX)
      if (agent !== undefined) {
        if (!pool.calls.has(agent) && pool.calls.size >= 50) pool.calls.delete(pool.calls.keys().next().value!)
        pool.calls.set(agent, { ...pool.calls.get(agent), ...removedCalls(messages, picked.runs) })
      }
      messages = done.messages
      added = { runs: plan.runs, notes: done.notes }
      const at = firstWaiting(messages, m => stored.notes.has(m) || done.notes.has(m), excluded) - 1
      if (at !== Infinity && messages.slice(markAt + 1, at + 1).reduce((n, m) => n + blocksOf(m).length, 0) > LOOK_BACK) {
        const target = settled(messages, at)
        if (target > markAt) aheadAt = target
      }
      jump = plan.calls
      void logEvent($, 'prune', plan.tokens, 'sub-' + picked.reason, agent)
      if (agent !== undefined) noteSubJump(agent, growth(id, agent, text), subKept)
    } catch {
      if (file !== undefined) await $.process.run(['rm', '-f', '--', file], RUN).catch(() => undefined)
      stopSub($, id, 'write')
      return undefined
    }
  }
  // A subagent jumps 1 time a turn, so no later jump removes what it fetches again: the copies it holds leave the count on each request.
  // shortcut: a kept message that repeats removed text counts as a copy too, so removed reads low by its size; skip the kept tail when that matters.
  const noted = messages.findLastIndex(m => stored.notes.has(m) || added?.notes.has(m) === true)
  if (noted >= 0) copies += copyTokens(body.messages, [...stored.replaced, ...(added?.runs ?? [])], messages, [{ start: noted + 1, end: messages.length }])[0]!
  let mark: number | undefined
  let ahead: number | undefined
  if (canMark) {
    if (aheadAt !== undefined) {
      if (marks >= 3) body = dropFirstMark(body, messages)
      ahead = setMark(messages, aheadAt, stamp, body)
    }
    mark = setMark(messages, markAt, stamp, body)
  }
  const sections = config.pruneRepeatParts ? dedupeSections(messages) : messages
  const rewritten = sections !== messages || warnedAt >= 0 || stored.notes.size || jump || mark !== undefined ? JSON.stringify({ ...body, messages: sections }) : undefined
  logError($, `contextmon: prune sub: messages=${body.messages.length} stored=${stored.notes.size}/${pool.runs.length} jump=${jump} mark=${mark ?? '-'}${ahead === undefined ? '' : '+' + ahead} marks=${marks} why=${typeof picked === 'string' ? picked : '-'} rule=${typeof picked === 'string' ? '-' : picked.reason} chars=${chars}/${rewritten?.length ?? chars}`)
  if (rewritten === undefined) return readback ? { readback: true as const } : undefined
  return { body: rewritten, copies, pruned: stored.notes.size > 0 || jump > 0, sub: true, readback }
}

// The fetch layer sets the length of a string body itself, so a new body drops a stale Content-Length.
function withBody<E extends { init?: Record<string, unknown> }>(e: E, body: string): E {
  const headers = e.init?.headers
  const proto = typeof headers === 'object' && headers !== null ? Object.getPrototypeOf(headers) : undefined
  // Only a plain record of any realm is copied; any other headers value goes on as the same object.
  const record = typeof headers === 'object' && headers !== null && !Array.isArray(headers) && (proto === null || Object.getPrototypeOf(proto) === null)
  const kept = record && Object.keys(headers).some(k => k.toLowerCase() === 'content-length')
    ? Object.fromEntries(Object.entries(headers!).filter(([k]) => k.toLowerCase() !== 'content-length'))
    : headers
  return { ...e, init: { ...e.init, body, ...(kept === headers ? {} : { headers: kept }) } }
}

/** Rewrites one request at a time; undefined leaves the engine's body untouched. */
// deny: the stored prune cannot be applied; handleFetch releases the session.
/** The subagent id Claude Code sends on a subagent's request, when it has a plain id form. */
export function agentHeader(headers: unknown): string | undefined {
  if (typeof headers !== 'object' || headers === null) return undefined
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === 'x-claude-code-agent-id') return typeof v === 'string' && /^[\w-]{1,64}$/.test(v) ? v : undefined
  return undefined
}

export async function rewrite($: EngineInterface, text: string, agent?: string, info: { main?: boolean } = {}): Promise<{ body: string; first?: string; carriedPrune?: boolean; pruned: boolean; copies?: number; agent?: number; sub?: true; main?: boolean; readback?: boolean } | { readback: true } | { deny: Cause } | undefined> {
  const queued = Date.now()
  return queue(async () => {
    const started = Date.now()
    try {
      const id = await $.session.id()
      if (session !== id) {
        session = id
        lastMainAt = copiesAt = undefined
        batchRuled.clear()
        sharedRefused = subStartRefused = noMark = startMoved = false
        counts = emptyCounts()
        durationsMs.length = 0
      }
      counts.all++
      const now = await $.clock.now()
      const copy = settings
      let config = copy?.config ?? await readSettings($, now)
      if (copy && !copy.refreshing && now - copy.at > 30_000) {
        copy.refreshing = true
        void readSettings($, now)
      }
      let state = await loadState($)
      const names = await tagsOf($)
      const isTagged = tagged(names, id)
      if (state.runs.length && state.off === undefined && isTagged === false) {
        await writeTag($, state.runs[0]!.first).catch(() => undefined)
      }
      if (state.off !== undefined || !state.runs.length) {
        const cause = engineBody(state, isTagged, text, 'error')
        if (cause !== 'pass') return { deny: cause }
      }
      if (!state.runs.length && state.off === undefined && isTagged === false && names) {
        const taken = await adopt($, text, names, id, agent)
        if (taken === 'failed') return undefined
        if (taken) state = taken
      }
      const dryOnly = !state.runs.length && !state.cuts?.length && !state.flag && !config.pruneEnabled
      let body = parseBody(text)
      const lineKind = body && bodyKind(body, agent)
      if (lineKind === 'main') noteRequestLine()
      // With no request line (another base URL), only the request of a main-loop step in flight counts as main.
      const byStep = !!body && lineKind === 'unknown' && isStepTail(tailKey(body.messages))
      const kind = byStep ? 'main' : lineKind
      info.main = kind === 'main'
      if (body && typeof body.model === 'string' && (agent !== undefined || kind === 'main')) noteModel(agent, body.model)
      if (state.off !== undefined || (dryOnly && dry !== id)) return undefined
      if (!body) {
        if (dryOnly || agent !== undefined) return undefined
        await fail($, state, 'shape')
        const cause = engineBody(state, isTagged, text, 'shape')
        return cause === 'pass' ? undefined : { deny: cause }
      }

      counts.checked++
      if (dryOnly && kind !== 'main') return undefined
      if (kind === 'main') counts.main++
      if (config.pruneEnabled && config.pruneSubagents && isSubagent(body, agent)) {
        const pool: NonNullable<typeof sub> = sub?.session === id ? sub : (limitLogged.clear(), sub = { session: id, runs: [], warned: new Set(), noCheck: new Set(), calls: new Map() })
        if (!pool.off) {
          const done = await rewriteSub($, id, state, body, config, pool, text, now, agent)
          if (done !== 'off') return done
        }
      }
      const stored = replaceStored(body.messages, state.runs)
      // A picture that a stored cut removes is not counted.
      const pictureCalls = config.keepPictures ? keptCalls(applyCuts(stored.messages, state.cuts ?? [], body.messages)) : undefined
      const excluded = new Set([...excludedTools(body) ?? [], ...pictureCalls ?? []])
      let copies = sumCopies(stored.replaced)
      if (stored.missed > 0 && skipped !== id) {
        skipped = id
        void logEvent($, 'prune-skip', 0, 'run')
      }
      let messages = stored.messages
      let cuts = state.cuts ?? []
      let ends = copiesAt?.model === body.model ? copiesAt!.at : []
      const gone = ends.findIndex(({ n, key }) => n > messages.length || copyKey(messages[n - 1]!) !== key)
      if (gone >= 0) ends = ends.slice(0, gone)
      const earlier = unsent
      let unacknowledgedAt = Infinity
      const main = mainStep()
      const open = main.inFlight > 0 && kind !== 'other'
      const activeMain = main.inFlight > 0 && kind === 'main'
      let waiting = 0
      let marks = 0
      let why = '-'
      let rule = '-'
      let jump = 0
      let readback = false
      let mark: number | undefined
      let aheadAt: number | undefined
      let ahead: number | undefined
      let newFirst: string | undefined
      try {
        const notes = new Set<number>()
        for (const [i, m] of messages.entries()) {
          if (!stored.notes.has(m)) continue
          notes.add(i)
          if (earlier === stored.notes.get(m)) unacknowledgedAt = Math.min(unacknowledgedAt, i)
        }
        const turns = turnsOf(messages, notes).map(turn => ({ ...turn, finished: isFinished(messages, turn), runs: runsIn(messages, turn, notes, excluded) }))
        waiting = turns.reduce((n, turn) => n + turn.runs.length, 0)
        const waitingAt = turns.find((t, i) => t.runs.length && (t.finished || i === turns.length - 1))?.runs[0]?.start ?? Infinity
        const firstChange = Math.min(waitingAt, unacknowledgedAt)
        let markAt = firstChange === Infinity ? -1 : settled(messages, firstChange - 1)
        marks = countMarks(body)
        const stamp = engineMark(body)
        const hasMarkSlot = marks < 4 && stamp !== undefined && markTarget(messages, markAt) !== undefined
        const canMark = !noMark && hasMarkSlot
        if (dry === id && kind === 'main') {
          dry = undefined
          try {
            const picked = !open ? 'gate' : state.stopped !== undefined ? 'stopped' : jumpRuns(messages, turns, notes, { keep: 0 }, excluded)
            if (typeof picked === 'string' || !canMark) {
              const reason = typeof picked === 'string' ? picked : 'marks'
              void logEvent($, 'prune-dry', 0, reason)
              $.ui.toast(`contextmon: dry run: a prune now cuts nothing (${reason}).`)
            } else {
              const plan = planJump(messages, picked, { file: '(dry run)', name: '(dry run)', images: new Map(), sessionId: id, iso: new Date(now).toISOString() })
              void logEvent($, 'prune-dry', plan.tokens, `${picked.length} runs`)
              $.ui.toast(`contextmon: dry run: a prune now replaces ${picked.length} runs, about ${plan.tokens} tokens. Nothing changed.`)
            }
          } catch (err) {
            logError($, `contextmon: dry run failed: ${err}`)
          }
          if (dryOnly) return undefined
        }
        const flag = state.flag
        if (activeMain) {
          const { reads, reruns } = checkCalls(body.messages, state.calls ?? {})
          readback = isReadBack(body.messages)
          for (const { tool, tokens } of reads) void logEvent($, 'prune-read', tokens, tool)
          for (const { tool, tokens } of reruns) void logEvent($, 'prune-rerun', tokens, tool)
          // Booked when first seen: the command already ran again, whatever happens to this request, and checkCalls judges a call 1 time.
          // shortcut: a main session on the 5 min cache counts a 1 hour write; use its measured lifetime when the prices differ.
          // The read-back step books its whole cost after the reply.
          if (reruns.length && !readback) void addSaved($, { rerun: streamPrice().write1h * reruns.reduce((n, { tokens }) => n + tokens, 0) })
        }
        let runs: Span[] | undefined
        let gateKept: number | undefined
        if (flag) {
          const picked = !open ? 'gate' : state.stopped !== undefined ? 'stopped' : jumpRuns(messages, turns, notes, flag, excluded)
          if (typeof picked === 'string') {
            why = picked
            if (picked === 'nothing') {
              state = { ...state, flag: undefined }
              await remember($, state)
              void logEvent($, 'prune-skip', 0, 'nothing')
            }
          } else {
            runs = picked
            rule = 'keep' in flag ? 'manual' : 'inside'
          }
        }
        const gpt = isGpt(typeof body.model === 'string' ? body.model : undefined)
        const automatic = !runs && activeMain && config.pruneEnabled && state.stopped === undefined
        let idleGap = false
        if (automatic) {
          const ttl = gpt ? '30m'
            : stamp && typeof stamp === 'object' && 'ttl' in stamp && stamp.ttl === '1h' ? '1h' : '5m'
          idleGap = lastMainAt !== undefined && now - lastMainAt > TTL_MS[ttl] + 60_000
          if (idleGap) ends = []
          const rules = jumpRules(config)
          // An expired copy is no reason to keep text.
          const price = priceOf(typeof body.model === 'string' ? body.model : undefined)
          const reach = gpt && !idleGap ? (all: Span[]) => inReach(messages, all, ends.map(c => c.n), price) : undefined
          let picked: AutoPick | 'off' = autoPick(messages, turns, notes, rules, idleGap, excluded, reach)
          if (typeof picked !== 'string' && canMark) {   // a body with 4 marks cannot jump: it does not wait for the settings file
            config = await readSettings($, now)
            const updated = jumpRules(config)
            if (!config.pruneEnabled) picked = 'off'
            else if (updated.thresholdTokens !== rules.thresholdTokens || updated.keepTurns !== rules.keepTurns
              || updated.idle !== rules.idle || updated.insideTurn !== rules.insideTurn) {
              picked = autoPick(messages, turns, notes, updated, idleGap, excluded, reach)
            }
          }
          if (typeof picked === 'string') why = picked
          else {
            why = '-'
            runs = picked.runs
            rule = picked.reason
            // An expired cache writes all again with or without the jump. With no measured request (after a reload) the new part is unknown: the whole kept tail counts as written again.
            const gated = config.pruneBreakEven && canMark && !idleGap
            const measuredGrowth = gated ? growth(id, agent, text) : undefined
            const grown = gated ? measuredGrowth ?? 0 : undefined
            if (grown !== undefined) {
              const dryPlan = planJump(messages, runs, { file: shownPrunePath((await pruneDir($)) + '/p0.md'), name: 'p0', isPicture: isKeptPicture, sessionId: id, iso: '' })
              // Measured on the body the jump sends, from its first changed message: the notes and the text a run keeps are written again.
              const after = replace(messages, runs.map((span, i) => ({ span, run: dryPlan.runs[i]! }))).messages
              let same = 0
              while (same < after.length && after[same] === messages[same]) same++
              // The cache mark stands before the first run, so a call that the note keeps in place is written again too.
              const from = Math.min(same, runs[0]!.start)
              const kept = estimate(after, { start: from, end: after.length })
              gateKept = kept
              const removed = Math.max(0, estimate(messages, { start: from, end: messages.length }) - kept)
              // shortcut: the cuts of the jump (images, repeats, skills) are not priced, so the gate refuses a little more than the prices say; price the planned cuts when such a refusal shows up.
              const again = Math.max(0, kept - grown)
              const price = priceOf(typeof body.model === 'string' ? body.model : undefined)
              const pass = paysBack(removed, again, price)
              const gate = () => logEvent($, 'prune-gate', removed, `${rule} kept ${kept} grown ${grown} head ${estimate(messages, { start: 0, end: from })} from ${from}/${messages.length}${measuredGrowth === undefined ? ' unmeasured' : ''} ${pass ? 'pass' : 'refuse'}`)
              if (pass) void gate()
              else {
                why = `breakeven:${removed}/${again}`
                const first = dryPlan.runs[0]!.first
                if (heldBack.get(id) !== first) {
                  void logEvent($, 'prune-skip', removed, 'break-even')
                  void gate()
                  // The gate's own price model (paysBack).
                  void addSaved($, { held: Math.max(0, (price.write1h - price.read) * again - price.read * removed * (1 + BREAK_EVEN_REQUESTS)) })
                }
                heldBack.set(id, first)
                runs = undefined
              }
            } else void logEvent($, 'prune-gate', 0, `${rule} ${!config.pruneBreakEven ? 'off' : !canMark ? 'marks' : 'idle'}`)
          }
        }
        if (runs) {
          if (automatic ? !canMark : !hasMarkSlot) {
            why = 'marks'
            void logEvent($, 'prune-skip', 0, why)
          } else {
            const finished = turns.slice(0, -1).filter(t => t.finished)
            const keep = !automatic && flag && 'keep' in flag ? flag.keep : config.pruneKeepTurns
            const kept = finished[Math.max(0, finished.length - keep)] ?? turns.at(-1)!
            // Inside a turn only a subagent result in the replaced part goes: a skill or an image there can still be in use.
            const inside = rule === 'inside'
            const cutEnd = config.pruneEnabled && kind === 'main' ? messages[inside ? runs.at(-1)!.end : kept.start] : undefined
            const cutConfig = inside ? { ...config, pruneSkills: false, pruneImages: false, pruneRepeats: false } : config
            const turnStart = turns.find(t => t.end > runs[0]!.start)!.start
            // Below this request's mark a new cut would make the API write every later message again; on an expired cache it costs nothing.
            // On GPT the text before the first run holds the saved copy.
            const cutStart = idleGap ? turnStart : Math.max(turnStart, markAt, gpt && automatic ? settled(messages, runs[0]!.start - 1) + 1 : 0)
            const plan = await saveJump($, state, body.messages, messages, runs, automatic, stored.notes.size === 0, cutConfig, cutStart, pictureCalls !== undefined, cutEnd)
            if (plan) {
              copies += sumCopies(plan.runs)
              newFirst = plan.runs[0]!.first
              const done = plan.done
              cuts = plan.cuts
              if (plan.firstCut < firstChange) markAt = settled(messages, plan.firstCut - 1)
              const changed = Math.min(settled(messages, runs[0]!.start - 1) + 1, plan.firstCut)
              ends = ends.filter(c => c.n <= changed)
              messages = done.messages
              const at = firstWaiting(messages, m => stored.notes.has(m) || done.notes.has(m), excluded) - 1
              if (at !== Infinity && messages.slice(markAt + 1, at + 1).reduce((n, m) => n + blocksOf(m).length, 0) > LOOK_BACK) {
                const target = settled(messages, at)
                if (target > markAt) aheadAt = target
              }
              if (unacknowledgedAt === Infinity || unsent !== earlier) unsent = newFirst
              jump = plan.calls
              void logEvent($, 'prune', plan.tokens, rule)
              void addBy($, rule === 'inside' ? 'pruneInsideTurn' : rule === 'idle' ? 'pruneIdle' : 'pruneEnabled', plan.tokens)
              noteJump(growth(id, agent, text), gateKept)
            } else why = 'failed'
          }
        }
        if (canMark && (stored.notes.size || jump || (flag && open) || (activeMain && config.pruneEnabled))) {
          // The next jump needs a cache entry before the first run that stays. Past the look-back from this jump's mark,
          // only a mark of this request writes it. A request holds 4 marks, so the first mark gives way.
          if (aheadAt !== undefined) {
            if (marks >= 3) body = dropFirstMark(body, messages)
            ahead = setMark(messages, aheadAt, stamp, body)
          }
          mark = setMark(messages, markAt, stamp, body)
        }
      } catch {
        if (newFirst !== undefined) return { deny: 'error' } as const
        await fail($, await loadState($), 'error').catch(() => undefined)
        messages = stored.messages
        mark = ahead = undefined
        why = 'failed'
      }

      if (activeMain) {
        lastMainAt = now
        const last = messages.at(-1)
        copiesAt = last && typeof body.model === 'string' && isGpt(body.model) ? { model: body.model, at: [...ends, { n: messages.length, key: copyKey(last) }] } : undefined
      }
      let agentTokens = 0
      const before = messages
      let carriedPrune = stored.replaced.length > 0 || newFirst !== undefined
      if (kind === 'main') {
        const opener = blocksOf(body.messages.find(m => m.role === 'user') ?? { role: 'user', content: [] })[0]
        const summary = opener?.type === 'text' && typeof opener.text === 'string' && opener.text.startsWith('This session is being continued from a previous conversation') ? opener.text : undefined
        // Each compaction writes a new summary, so the first request that shows an unseen summary is the first after it.
        const seen = summary === undefined ? undefined : summary.length + ':' + hashText(summary)
        // Stored whatever pruneRestored says: a later flip then finds the summary seen and cuts nothing below the mark.
        // shortcut: with pruneEnabled off the summary stays unseen, so turning it on later cuts the restored files 1 time below the mark; store it then too when that shows.
        if (seen !== undefined && state.restored !== seen) {
          // The copy count starts again after a compaction, so a stored cut would name another copy; a cut of this request's jump is counted on the new body.
          const kept = cuts.filter(c => newFirst !== undefined && c.run === newFirst)
          const dropped = kept.length !== cuts.length
          cuts = kept
          if (config.pruneEnabled) {
            // shortcut: a file the user attaches to the prompt of this first request is cut too, upgrade when the restored blocks can be told apart.
            const firstAssistant = messages.findIndex(m => m.role === 'assistant')
            const added = config.pruneRestored && state.stopped !== BY_COMMAND ? await planCuts(messages, config, cuts, { start: 0, end: firstAssistant < 0 ? messages.length : firstAssistant }) : undefined
            if (added) cuts = [...cuts, ...added.cuts]
            const latest = await loadState($)
            const spans = storedSpans(body.messages, latest.runs)
            const runs = latest.runs.filter((_, i) => spans[i] !== undefined)
            // Stored runs can regain a missing tag, but a tag without runs signals lost state.
            if (runs.length === 0) await dropTags($).catch(() => undefined)
            await saveState($, { ...latest, runs, cuts: cuts.length ? cuts : undefined, restored: seen })
            if (added) cutEvents($, added.stats)
          } else if (dropped) await saveState($, { ...await loadState($), cuts: cuts.length ? cuts : undefined })
        }
      }
      // A compaction and other copies of the main conversation read its cache only with the same cuts.
      if (kind === 'main' || (agent === undefined && !isSubagent(body))) {
        // A switch flip leaves the stored cuts: dropping one would change a message below the mark.
        if (cuts.length) {
          agentTokens = estimateChars(agentCutChars(messages, cuts))
          messages = applyCuts(messages, cuts, body.messages)
          carriedPrune ||= messages !== before
        }
        // shortcut: a flip of pruneRepeatParts, or a repeat cut whose later copy left, rewrites the request 1 time; store the decision per section when that costs.
        if (config.pruneEnabled && config.pruneRepeatParts) messages = dedupeSections(messages)
      }
      const rewritten = messages !== before || stored.notes.size || newFirst !== undefined || mark !== undefined ? JSON.stringify({ ...body, messages }) : undefined
      logError($, `contextmon: prune fetch: messages=${body.messages.length} stored=${stored.notes.size}/${state.runs.length} jump=${jump} waiting=${waiting} mark=${mark ?? '-'}${ahead === undefined ? '' : '+' + ahead} marks=${marks} main=${main.inFlight} gate=${kind}${byStep ? '/step' : ''} step=${main.messageCount ?? '-'} why=${why} rule=${rule} chars=${text.length}/${rewritten?.length ?? text.length} wait=${started - queued} ms=${Date.now() - started}`)
      if (rewritten === undefined) return readback ? { readback: true as const } : undefined
      const first = unsent === newFirst || (unsent === earlier && unacknowledgedAt !== Infinity) ? unsent : undefined
      const pruned = messages !== before || carriedPrune
      return { body: rewritten, copies, pruned, carriedPrune, agent: agentTokens, readback, main: kind === 'main', ...(first === undefined ? {} : { first }) }
    } finally {
      durationsMs.push(Date.now() - started)
      if (durationsMs.length > 200) durationsMs.shift()
    }
  }).catch(async () => {
    const cause = await mayPass($, text, 'error')
    return cause === 'pass' ? undefined : { deny: cause }
  })
}

type FetchStatus = { status: number; headers?: Record<string, string> }
const overflow = (value?: FetchStatus): boolean => value?.status === 400 && Object.entries(value.headers ?? {}).some(([k, v]) => k.toLowerCase() === 'x-gateway-error' && v === 'prompt_too_long')

export async function handleFetch<E extends { url: string; init?: Record<string, unknown> }, R extends { value?: FetchStatus }>($: EngineInterface, e: E, origin: { plugin: string }, next: ((e: E) => Promise<R>) & { signal?: { aborted: boolean } }): Promise<R> {
  if (!isModelRequest(origin, e)) {
    if (isEngineMessages(origin, e)) {
      const cause = await queue(() => mayPass($, undefined, 'shape'))
      if (cause !== 'pass') await giveUp($, cause)
    }
    return next(e)
  }
  const text = e.init!.body as string
  const [shape, faulty, noResend] = await readSwitches($)
  const agent = agentHeader(e.init?.headers)
  if (shape === '1') {
    const body = parseBody(text)
    if (body) {
      const { keys, roles, riders, blocks, marks, model, tools, system } = shapeOf(body)
      const { inFlight, messageCount } = mainStep()
      logError($, `contextmon: prune shape: keys=${keys} roles=${roles} riders=${riders} blocks=${blocks} marks=${marks} model=${model} tools=${tools} system=${system} main=${inFlight} gate=${bodyKind(body, agent)} step=${messageCount ?? '-'} chars=${text.length}`)
    }
  }
  const checkAbort = () => {
    if (next.signal?.aborted) throw new Error('contextmon: the request left without this hook')
  }
  // A request that already left stores no archive and no state.
  // shortcut: a request that leaves while the rewrite runs still stores both; pass the signal into the rewrite when that costs a cache write.
  checkAbort()
  const info: { main?: boolean } = {}
  const r = await rewrite($, text, agent, info)
  // A failed config read must not fail a model request.
  const late = await (async () => settings?.config ?? await readSettings($, await $.clock.now()))().catch(() => undefined)
  const share = late?.shareStartCache ? { sections: late.shareStartParts } : undefined
  let start: ReturnType<typeof startSizes>
  const send = async (rewritten?: string): Promise<R> => {
    const ruled = withBatchRule(rewritten ?? text, agent, late?.subBatchRule === true)
    const outgoing = ruled ?? rewritten
    // A subagent request never takes the main start mark, whatever its system text says.
    const main = share && !sharedRefused && agent === undefined ? moveStartMark(outgoing ?? text, share.sections) : undefined
    const side = main === undefined && startMoved && share && !sharedRefused && agent === undefined ? moveStartMark(outgoing ?? text, share.sections, true) : undefined
    const moved = main ?? side ?? (late?.shareSubStart && !subStartRefused ? markSubStart(outgoing ?? text, agent) : undefined)
    const plain = outgoing === undefined ? e : withBody(e, outgoing)
    checkAbort()
    if (info.main) overruns = 0
    const first = await next(moved === undefined ? plain : withBody(e, moved))
    if (overflow(first.value)) return first
    const refused = first.value?.status
    if (main !== undefined && refused !== undefined && refused < 400) startMoved = true
    if (moved !== undefined && side === undefined && refused !== undefined && refused < 400) {
      start = startSizes(outgoing ?? text, moved)
      // A subagent with no agent header has no stream of its own to credit.
      if (start && (main !== undefined || agent !== undefined)) noteSent(agent, { left: bodyTokens(moved), removed: 0, over: 0, ceiling: 0, readback: false, start })
    }
    if ((moved === undefined && ruled === undefined) || (refused !== 400 && refused !== 401 && refused !== 403 && refused !== 413 && refused !== 422)) return first
    if (ruled !== undefined) {
      // The batch rule must not fail a request: the body goes again 1 time without it, and after 400, 413 or 422 the subagent goes on without the rule, so its later requests keep the start that passed; after 401 or 403 the rule stays unless the body without it passes.
      const auth = refused === 401 || refused === 403
      if (!auth) batchRuled.delete(agent!)
      logError($, `contextmon: batch rule: status ${refused}, sent again without the rule`)
      checkAbort()
      const again = await next(rewritten === undefined ? e : withBody(e, rewritten))
      // A real authentication failure also gives 401 or 403: the rule goes only when the body without it passes.
      if (auth && again.value !== undefined && again.value.status < 400) batchRuled.delete(agent!)
      return again
    }
    // The moved mark must not fail a request: the body goes again 1 time with the mark in its old place, and the code below judges that answer.
    logError($, `contextmon: shared start: status ${refused}, sent again without the moved mark`)
    checkAbort()
    const again = await next(plain)
    if (again.value !== undefined && again.value.status < 400) {
      if (side !== undefined) startMoved = false
      else if (main !== undefined) sharedRefused = true
      else subStartRefused = true
    }
    return again
  }
  if (!r) return send()
  if (!('body' in r) && !('deny' in r)) {
    const res = await send()
    const status = res.value?.status
    if (status !== undefined && status < 400) noteSent(agent, { left: 0, removed: 0, over: 0, ceiling: 0, readback: true, start })
    return res
  }
  if ('deny' in r) {
    await giveUp($, r.deny, text)
    return send()
  }
  const body = faulty === '1' ? fault(r.body, text) : r.body
  const res = await send(body)
  if (overflow(res.value)) return res
  const status = res.value?.status
  if (status !== undefined && status < 400) {
    await (async () => {
      // shortcut: in the main session a copy still in context before the next jump stays uncounted, so removed reads high until that jump; count in-context copies when that matters.
      const raw = bodyTokens(text)
      const full = Math.max(0, raw - (r.copies ?? 0))
      // The ceiling sets the compactions avoided and the sawtooth baseline the prune figures are priced against.
      // shortcut: a subagent request takes the main session's window, read the subagent's own window when the engine gives it to the hook.
      let window = 0
      try { window = (await $.session.usage()).context.window } catch { /* no estimate without a reading */ }
      const ceiling = r.sub === true ? window : Math.min(COMPACT_AT, window)
      // shortcut: the ratio of the sent body stands in for the removed text's own ratio, measure the removed text when the row drifts.
      const kk = ratio(agent)
      const real = full * kk
      const count = compactions(real, ceiling)
      const key = streamKey(await $.session.id(), agent)
      const prev = measured.get(key)
      // A side request of the main stream (a title, a suggestion) carries a small copy of the context: it neither books a credit nor moves the count.
      const own = r.sub === true || r.main === true
      const fresh = own && prev !== undefined && count > prev.compactions
      if (own && !prev && measured.size >= 200) measured.delete(measured.keys().next().value!)
      // The count only grows, so a ratio or copies that dip and come back book no second credit; a host compaction at least halves the engine's body and starts it again.
      if (own) measured.set(key, { raw, compactions: prev !== undefined && raw >= prev.raw / 2 ? Math.max(count, prev.compactions) : count })
      // The prune alone: what this request left out of the engine's own body, with no model of a session without it.
      const left = bodyTokens(body)
      // Over is only a body the prune made bigger than the engine's: copies lower removed, they never turn into a loss.
      const removed = Math.max(0, full - left), over = Math.max(0, left - raw)
      // Priced against a session with no prune, which compacts: right after its compaction a request can count a loss.
      const base = sawtooth(real, ceiling) / kk
      noteSent(agent, { left, removed: Math.max(0, base - left), over: Math.max(0, left - (base < full ? base : raw)), ceiling: fresh ? ceiling : 0, readback: r.readback === true, start })
      void addSaved($, { sent: left, removed, over, agent: r.agent ?? 0, plainCut: removed, plainOver: over }, r.sub === true)
    })().catch(() => undefined)
  }
  if (r.sub) {
    if (status !== 401 && status !== 403 && status !== 400 && status !== 413 && status !== 422) return res
    // A subagent must not fail for a prune: the engine's body goes out once. When it passes, the rewrite was the cause.
    // shortcut: this second send books its cost and no read-back; note it when prune-status events of subagents show in the log.
    checkAbort()
    let again: R
    try {
      again = await next(e)
    } catch {
      return res
    }
    const second = again.value?.status
    if (second !== undefined && second < 400) await queue(async () => stopSub($, await $.session.id(), `status ${status}`)).catch(() => undefined)
    return again
  }
  if (status !== undefined && status < 400 && r.first !== undefined && r.first === unsent) unsent = undefined
  const releaseRefused = async (clearRuns: boolean) => {
    await queue(() => releaseNow($, 'refused', clearRuns)).catch(() => undefined)
    try {
      $.ui.toast(`contextmon: this API route refused a pruned request (status ${status}) and accepted the full one. This session sends the full conversation from now on, and the prune is off in it.`)
    } catch { /* A toast must not stop the request. */ }
  }
  const storedRefusal = (status === 400 || status === 422) && r.first === undefined
  if ((status === 401 || status === 403 || storedRefusal) && r.pruned && noResend !== '1') {
    checkAbort()
    let again: R
    try {
      again = await next(e)
    } catch {
      return res
    }
    const second = again.value?.status
    if (second !== undefined && second < 400) {
      if (!r.carriedPrune) return again
      void logEvent($, 'prune-status', 0, `status ${status}`)
      if (r.first !== undefined) dropJump()
      await releaseRefused(storedRefusal)
    }
    if (!storedRefusal || (second !== undefined && second < 400)) return again
  }
  if (status !== 400 && status !== 413 && status !== 422) return res
  if (noResend === '1') logError($, `contextmon: prune status: ${status} again=-`)
  if (r.pruned) {
    void logEvent($, 'prune-status', 0, `status ${status}`)
    if (r.first !== undefined && status !== 413 && noResend !== '1') {
      const undone = await queue(async () => {
        const state = await loadState($)
        const i = state.runs.findIndex(run => run.first === r.first)
        if (i < 0) return undefined
        const gone = new Set(state.runs.slice(i).map(run => run.first))
        const cuts = state.cuts?.filter(c => c.run === undefined || !gone.has(c.run))
        const restored = { ...state, cuts: cuts?.length ? cuts : undefined, runs: state.runs.slice(0, i), flag: undefined, stopped: `status ${status}` }
        await setMemory($, restored)
        // A stale file would bring the refused run back after a restart.
        await writeState($, restored).catch(() => dropStateFile($))
        if (unsent === r.first) unsent = undefined
        if (i === 0) await dropTags($)
        return { before: state, after: restored }
      })
      if (undone) {
        dropJump()
        let tries = `status ${status}`, reported = false
        const stopJumps = () => {
          if (reported) return
          reported = true
          void logEvent($, 'prune-off', 0, tries)
          try {
            $.ui.toast(`contextmon: the API refused a jump (status ${status}). The jump is undone and the prune makes no new jump in this session.`)
          } catch { /* A toast must not stop the request. */ }
        }
        // The engine's own body was refused too, so the jump was not the cause: it comes back, and jumps go on. A jump that is at fault is undone again as soon as the engine's body passes.
        const keepJump = () => queue(async () => {
          const { before, after } = undone
          const now = await loadState($)
          if (now.stopped !== after.stopped || now.runs.length !== after.runs.length) return
          const back = { ...now, runs: before.runs, cuts: before.cuts, stopped: before.stopped }
          await setMemory($, back)
          await writeState($, back).catch(() => dropStateFile($))
          unsent ??= r.first
          reported = true
          void logEvent($, 'prune-status', 0, tries + ', jump kept')
        })
        try {
          checkAbort()
          // shortcut: this retry books its cost and no saving of the runs that stay; measure it as a first send when prune-status events show in the log.
          const retry = await rewrite($, text, agent)
          if (retry && 'deny' in retry) {
            stopJumps()
            await giveUp($, retry.deny, text)
            checkAbort()
            return next(e)
          }
          checkAbort()
          const kept = retry && 'body' in retry
          const again = await next(kept ? withBody(e, retry.body) : e)
          const second = again.value?.status
          tries += `, ${kept ? 'undone' : 'full'} ${second ?? '-'}`
          if ((second !== 400 && second !== 422) || overflow(again.value)) return again
          if (!kept) {
            await keepJump().catch(() => undefined)
            return again
          }
          // The runs that stay can carry the fault: the engine's body goes out 1 time, and when it passes the session sends it from now on.
          checkAbort()
          let whole: R
          try {
            whole = await next(e)
          } catch {
            return again
          }
          const third = whole.value?.status
          tries += `, full ${third ?? '-'}`
          if (third === 400 || third === 422) await keepJump().catch(() => undefined)
          else if (third !== undefined && third < 400) {
            stopJumps()
            await releaseRefused(true)
          }
          return whole
        } finally {
          stopJumps()
        }
      }
    }
    const id = await $.session.id()
    if (told !== id) {
      told = id
      $.ui.toast(`contextmon: the API answered status ${status} to a pruned request. If each request fails, /contextmon prune release sends the full conversation.`)
    }
    return res
  }
  if (noResend === '1') return res
  // Only the extra mark differs from the engine's body: that body goes out 1 time, and only when it passes was the mark the cause.
  checkAbort()
  let bare: R
  try {
    bare = await next(e)
  } catch {
    return res
  }
  const second = bare.value?.status
  if (second !== undefined && second < 400) {
    noMark = true
    void logEvent($, 'prune-skip', 0, `mark-refused ${status}`)
  }
  return bare
}

/** Why no automatic jump runs in this session, if so. */
export function pruneOff(state: PruneState): string | undefined {
  return state.off ?? state.stopped ?? (noMark ? 'the API refused its cache mark, so only manual jumps run' : undefined)
}

export function requestDry($: EngineInterface): Promise<string> {
  return queue(async () => {
    const state = await loadState($)
    const off = state.off ?? state.stopped
    if (off !== undefined) return FETCH_TEXT.off(off)
    if (state.flag) return FETCH_TEXT.pending
    dry = await $.session.id()
    return FETCH_TEXT.dry
  })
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

/** /contextmon prune off and on: no new jump in this session, stored runs stay. It logs no prune-off: that event counts the stops nobody asked for. */
export function requestSwitch($: EngineInterface, on: boolean): Promise<string> {
  return queue(async () => {
    const state = await loadState($)
    const off = state.off ?? state.stopped
    if (off !== undefined && !(on && off === BY_COMMAND)) return FETCH_TEXT.off(off)
    const next = { ...state, stopped: on ? undefined : BY_COMMAND, flag: on ? state.flag : undefined }
    await setMemory($, next)
    const saved = await saveState($, next).then(() => true, () => false)
    if (on) return FETCH_TEXT.switchedOn + (saved ? '' : ' The state file could not be written: a new process of this session can have the prune off again.')
    return FETCH_TEXT.switchedOff + (saved ? '' : FETCH_TEXT.partly)
  })
}

async function releaseNow($: EngineInterface, reason?: string, clearRuns = false): Promise<boolean> {
  const state = await loadState($)
  const next = { ...state, ...(clearRuns ? { runs: [] } : {}), off: 'released', flag: undefined }
  await setMemory($, next)
  let ok = state.off !== 'state'
  if (ok) await saveState($, next).catch(() => { ok = false })
  await dropTags($).catch(() => { ok = false })
  void logEvent($, 'prune-release', 0, reason)
  return ok
}

export async function requestRelease($: EngineInterface): Promise<string> {
  return queue(async () => {
    const state = await loadState($)
    const names = await tagsOf($)
    const id = await sessionId($)
    if (!state.runs.length && !state.cuts?.length && tagged(names, id) === false && !(sub?.session === id && sub.runs.length)) {
      const config = await readConfig($)
      if (!config.pruneEnabled || !config.pruneRepeatParts) return FETCH_TEXT.nothing
    }
    const ok = await releaseNow($)
    return FETCH_TEXT.released + (ok ? '' : FETCH_TEXT.partly) + await sizeWarning($, measured.get(streamKey(id))?.raw)
  })
}

// Overruns since the last main request that the hook finished in time.
let overruns = 0

export async function catchFetch<E extends { url: string; init?: Record<string, unknown> }, R>($: EngineInterface, e: E, next: ((e: E) => Promise<R>) & { called: boolean; origin: { plugin: string }; error?: { kind: string } }): Promise<R | undefined> {
  if (next.called) return next(e)
  if (!isEngineMessages(next.origin, e)) return undefined
  const body = e.init?.body
  const text = typeof body === 'string' ? body : undefined
  // The hook outran its budget: this request goes whole and the stored prune stays. A second overrun in a row releases, so a hook that is always late stops costing its budget; only a conversation known to fit the window releases, because the API refuses a larger one whole.
  if (next.error?.kind === 'timeout' && (++overruns < 2 || (await windowLeft($, text === undefined ? undefined : bodyTokens(text)) ?? -1) < 0)) {
    void logEvent($, 'prune-skip', 0, 'timeout')
    return undefined
  }
  const cause = await mayPass($, text, 'error')
  if (cause !== 'pass') await giveUp($, cause, text)
  return undefined
}

export const NO_SEAT_TEXT = 'contextmon: the prune saw no model request in this session, so it does nothing: it has no seat, or this API route is not one it reads. See “Seat” in the repository README. pruneEnabled off stops this message.'

export const NO_LINE_TEXT = 'contextmon: the prune checked model requests in this session but found no main-loop request, so it does nothing. A likely cause: the first system block has no request line (for example with CLAUDE_CODE_ATTRIBUTION_HEADER=0), and no request matched the messages of a main-loop step. See “Seat” in the repository README. pruneEnabled off stops this message.'

export function registerFetch(on: On): void {
  on('http.fetch', ($, e, next) => handleFetch($, e, next.origin, next)).catch(catchFetch)
  on('turn.complete', { reason: ['answer'] }, async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined || firstTurnDone) return r
    firstTurnDone = true
    try {
      const id = await $.session.id()
      void sweepOld($, id)
      if ((await readConfig($)).pruneEnabled) {
        const { all, checked, main } = requestsSeen(id)
        if (all === 0) $.ui.toast(NO_SEAT_TEXT)
        else if (checked > 0 && main === 0) $.ui.toast(NO_LINE_TEXT)
      }
    } catch (err) {
      logError($, `contextmon: the first turn's checks: ${err}`)
    }
    return r
  })
}
