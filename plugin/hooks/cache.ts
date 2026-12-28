import type { EngineInterface, On } from 'claude-code'

import { tailKey } from './body'
import { claudeDir, RUN } from './config'
import { logError, logEvent } from './events'
import { noteMainStep, noteSubStep } from './handoff/hook'
import { addBy, addSaved, COMPACT_CACHED, COMPACT_RESTART, COMPACT_SUMMARY, isGpt, PRICE, priceOf } from './saved'
import { TTL_MS, type Ttl } from './rules'

// The last 5 cache writes of the main loop, from the newest transcript of the session; 8 MiB of tail bounds the read.
const SCRIPT = 'f=$(ls -t -- "$1"/projects/*/"$2".jsonl 2>/dev/null | head -n 1); [ -n "$f" ] || exit 0; tail -c 8388608 -- "$f" | grep \'"isSidechain":false\' | grep -o \'"cache_creation":{[^}]*}\' | grep \'_input_tokens":[1-9]\' | tail -n 5'

/** The lifetime of the last row with a cache write; a row with a 5 min write, or no row, is 5m. */
export function ttlOf(lines: readonly string[]): Ttl {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const hour = Number(/"ephemeral_1h_input_tokens":(\d+)/.exec(line)?.[1] ?? 0)
    const fiveMinutes = Number(/"ephemeral_5m_input_tokens":(\d+)/.exec(line)?.[1] ?? 0)
    if (fiveMinutes > 0) return '5m'
    if (hour > 0) return '1h'
  }
  return '5m'
}

/** The session's cache lifetime, from its model or transcript; never rejects: a bad id, a failed or cut read is 5m. */
export async function sessionTtl($: EngineInterface, sessionId: string): Promise<Ttl> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return '5m'
  try {
    if (isGpt(await $.session.model())) return '30m'
  } catch { /* An unknown model follows the transcript. */ }
  return transcriptTtl($, sessionId)
}

export async function transcriptTtl($: EngineInterface, sessionId: string): Promise<Ttl> {
  try {
    const { stdout, exitCode } = await $.process.run(['sh', '-c', SCRIPT, 'sh', await claudeDir($), sessionId], RUN)
    // A killed or failed script can leave a cut output: the short lifetime is the safe one.
    return exitCode === 0 ? ttlOf(stdout.split('\n')) : '5m'
  } catch {
    return '5m'
  }
}

let last: number | undefined
/** What the fetch hook measured of 1 sent request, in estimated tokens; ceiling: of a compaction the session with no prune made at this request, else 0; readback: the request only reads removed text back. */
export type Sent = { left: number; removed: number; over: number; ceiling: number; readback: boolean; start?: { base: number; block: number; sections: number; fresh: boolean } }
// kept: the gate's estimate of the sent body from the jump's first changed message.
// tail: the step's tailKey, read while no request with the request line was seen.
type Step = { messageCount: number; jumped: boolean; grown?: number; kept?: number; sent?: Sent; tail?: string }
const steps = new Set<Step>()
// A route that keeps the request line needs no step key.
let requestLine = false

export function noteRequestLine(): void { requestLine = true }

/** A main-loop step in flight has this tailKey. */
export function isStepTail(tail: string | undefined): boolean {
  return tail !== undefined && [...steps].some(step => step.tail === tail)
}

export function lastRequestMs(): number | undefined {
  return last
}

/** A step of the main loop starts; the returned function ends it and returns its jump and fetch measurements. */
export function enterMainStep(messageCount: number, tail?: string): () => Step {
  const step: Step = { messageCount, jumped: false, ...(tail === undefined ? {} : { tail }) }
  steps.add(step)
  return () => (steps.delete(step), step)
}

// Subagents whose next step's request carries a jump; the fetch hook knows the agent by its request header.
const subJumps = new Map<string, { grown?: number; kept?: number }>()

// shortcut: 1 note for each subagent, so 2 steps of 1 subagent in flight share it; key the note by request when a subagent overlaps its own steps.
const subSent = new Map<string, Sent>()

export function noteSent(agent: string | undefined, sent: Sent): void {
  // shortcut: with 2 main steps in flight the numbers go to the newest step; key the note by request when steps overlap.
  if (agent === undefined) {
    const step = [...steps].at(-1)
    if (step) step.sent = sent
  } else {
    if (!subSent.has(agent) && subSent.size >= 200) subSent.delete(subSent.keys().next().value!)
    subSent.set(agent, sent)
  }
}

/** The request of a subagent made a jump; its step logs the cache numbers. */
export function noteSubJump(agent: string, grown?: number, kept?: number): void {
  if (!subJumps.has(agent) && subJumps.size >= 200) subJumps.delete(subJumps.keys().next().value!)
  subJumps.set(agent, { grown, kept })
}

/** The request of the newest step in flight made a jump. */
export function noteJump(grown?: number, kept?: number): void {
  const step = [...steps].at(-1)
  if (step) { step.jumped = true; step.grown = grown; step.kept = kept }
}

/** The jump of the newest step in flight was undone. */
// shortcut: with 2 main steps in flight the newest step loses its jump, as in noteSent; key the jump by request when steps overlap.
export function dropJump(): void {
  const step = [...steps].at(-1)
  if (step) { step.jumped = false; step.grown = step.kept = undefined }
}

const tokens = (n: unknown): number => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0

/** The cost of 1 request in weighted tokens, with its counts; the 1 hour part of the write comes from either shape of the usage.
 * A write that names no lifetime counts as 5 minutes, as the engine's own cost count prices it. */
export function usageCost(usage: unknown, price: Record<keyof typeof PRICE, number> = PRICE): { cost: number; input: number; read: number; write: number; hour: number; five: number; out: number } {
  const u = usage && typeof usage === 'object' ? usage as Record<string, unknown> : {}
  const read = tokens(u.cache_read_input_tokens), write = tokens(u.cache_creation_input_tokens)
  const creation = u.cache_creation
  const hour = Math.min(write, tokens(u.ephemeral_1h_input_tokens) || tokens(creation && typeof creation === 'object' && 'ephemeral_1h_input_tokens' in creation ? creation.ephemeral_1h_input_tokens : 0)), five = write - hour
  const input = tokens(u.input_tokens), out = tokens(u.output_tokens)
  return { cost: price.in * input + price.read * read + price.write1h * hour + price.write5m * five + price.out * out, input, read, write, hour, five, out }
}

/** A compaction's own request, when the engine made one: no turn step holds it, so its cost is added here, at the stream's model. */
export function noteCompaction($: EngineInterface, usage: unknown, agent?: string): void {
  if (usage) void addSaved($, { cost: usageCost(usage, streamPrice(agent)).cost }, agent !== undefined)
}

/** Prices every request with usage and logs only jumps; never rejects. */
async function priceStep($: EngineInterface, usage: unknown, at: Promise<number>, { jumped, grown, kept, sent }: Omit<Step, 'messageCount'>, agent?: string): Promise<void> {
  const key = agent ?? 'main', prev = streams.get(key)
  try {
    const model = models.get(key)
    const price = priceOf(model)
    const { cost, input, read, write, hour, five, out } = usageCost(usage, price)
    const w = hour > 0 ? price.write1h : five > 0 ? price.write5m : agent === undefined ? price.write1h : price.write5m
    const now = await at
    const expired = prev !== undefined && now - prev.atMs > await lifetime($, agent, now - prev.atMs)
    const p = expired ? w : price.read
    const k = sent && sent.left > 0 ? Math.min(2, Math.max(0.5, (input + read + write) / sent.left)) : 1
    if (sent && sent.left > 0) {
      if (!ratios.has(key) && ratios.size >= 200) ratios.delete(ratios.keys().next().value!)
      ratios.set(key, k)
    }
    // A session with no prune never sends a read-back request: its whole cost counts as fetched again.
    const back = sent?.readback === true
    const gain = back ? 0 : (sent?.removed ?? 0) * k * p, loss = back ? 0 : (sent?.over ?? 0) * k * p
    let extra = jumped && !expired && !back ? Math.max(0, write - (grown ?? 0) * k) : 0
    // An unknown stream (after a reload) cannot tell expiry: past the kept tail the write is the expired cache's, not the jump's.
    if (prev === undefined && kept !== undefined) extra = Math.min(extra, kept * k)
    const rewrite = extra * (w - price.read)
    // A compaction reads the context, writes the summary as output, and with a live cache writes the part of the restart that is new; its start stays cached.
    const ceiling = sent?.ceiling ?? 0, avoided = ceiling ? ceiling * price.read + COMPACT_SUMMARY * price.out + (expired ? 0 : (COMPACT_RESTART - COMPACT_CACHED) * (w - price.read)) : 0
    let shared = 0
    // Only a first request or one after expiry would write the start again without the switch; a plugin reload forgets the stream, so a body with an answer in it is no first request.
    if (sent?.start && !isGpt(model) && (prev === undefined ? sent.start.fresh : expired)) {
      const { base, block, sections } = sent.start
      const blockRead = Math.min(block * k, Math.max(0, read - base * k)), parts = Math.min(blockRead, sections * k)
      shared = blockRead * (w - price.read)
      if (agent !== undefined) void addBy($, 'shareSubStart', blockRead)
      else {
        void addBy($, 'shareStartParts', parts)
        void addBy($, 'shareStartCache', blockRead - parts)
      }
    }
    void addSaved($, { shared, cost, gain, loss, rewrite, avoided, steps: 1, plain: input + read + write + out, ...(back ? { rerun: cost } : {}) }, agent !== undefined)
    if (avoided) void logEvent($, 'compact-avoided', Math.round(avoided), `ceiling ${ceiling} body ${input + read + write}${expired ? ' expired' : ''}`, agent)
    if (!jumped) return
    void logEvent($, 'prune-cache', read, `write ${write}, extra ${extra}`, agent)
  } catch (error) {
    try { await logError($, String(error)) } catch { /* Debug output must not break the step. */ }
  }
}

export function mainStep(): { inFlight: number; messageCount?: number } {
  return { inFlight: steps.size, messageCount: [...steps].at(-1)?.messageCount }
}

type Streams = Map<string, { prefix: number; atMs: number; misses: number }>

// Only the main loop past 5 minutes needs the session lookup for its lifetime.
async function lifetime($: EngineInterface, agent: string | undefined, elapsed: number): Promise<number> {
  return agent === undefined && elapsed > TTL_MS['5m'] ? TTL_MS[await sessionTtl($, await $.session.id().catch(() => ''))] : TTL_MS['5m']
}

/** Counts the cache misses in a row of 1 stream (the main loop or 1 subagent) and reports the 3rd; never rejects. `at` is the start of the request. */
async function alarm(streams: Streams, $: EngineInterface, agentId: string | undefined, at: Promise<number>, usage: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | null): Promise<void> {
  try {
    if (!usage) return
    const key = agentId ?? 'main'
    const now = await at
    const read = usage.cache_read_input_tokens ?? 0
    const write = usage.cache_creation_input_tokens ?? 0
    const seen = streams.get(key)
    const ttlMs = await lifetime($, agentId, seen ? now - seen.atMs : 0)
    // No await from here to the set: steps that overlap must not lose a count, and a failed report must not repeat.
    const prev = streams.get(key)
    if (!prev && streams.size >= 200) streams.delete(streams.keys().next().value!)
    // A request after the cache lifetime explains its own low read: it neither counts nor clears.
    const live = prev !== undefined && now - prev.atMs <= ttlMs
    // Under 20,000 tokens a miss costs too little to report.
    const misses = !prev ? 0 : !live ? prev.misses : prev.prefix >= 20000 && read < prev.prefix / 2 ? prev.misses + 1 : 0
    streams.set(key, { prefix: read + write, atMs: now, misses })
    if (prev && live && misses === 3) {
      const name = agentId === undefined ? 'main' : 'subagent ' + agentId.slice(0, 8)
      const causes = await $.session.usage().then(u => u.promptCache?.lastMissCauses, () => undefined)
      void logEvent($, 'cache-alarm', write, `${name}: 3 misses, read ${read} of ${prev.prefix}` + (causes?.length ? ', latest miss ' + causes.join('+') : ''), agentId)
      await $.ui.toast(`contextmon: ${name} missed the prompt cache on 3 requests in a row. Each request now writes about ${Math.round(write / 1000)}k tokens again.` + (causes?.length ? ` The engine's latest miss cause: ${causes.join(', ')} (it can come from another request).` : ''))
    }
  } catch (error) {
    try { await logError($, String(error)) } catch { /* Debug output must not break the step. */ }
  }
}

// Module state, as the engine lets a registering call return nothing to keep.
const streams: Streams = new Map()
// The real tokens over the estimated tokens of each stream's last measured request.
const ratios = new Map<string, number>()
// The model named by each stream's last request.
const models = new Map<string, string>()

export function noteModel(agent: string | undefined, model: string): void {
  const key = agent ?? 'main'
  if (!models.has(key) && models.size >= 200) models.delete(models.keys().next().value!)
  models.set(key, model)
}

/** The weights of the stream's request model; PRICE before any. */
export function streamPrice(agent?: string): typeof PRICE { return priceOf(models.get(agent ?? 'main')) }

/** The ratio of real to estimated tokens of the stream's last measured request; 1 when none. */
export function ratio(agent?: string): number { return ratios.get(agent ?? 'main') ?? 1 }

export function seedMain(atMs: number): void { streams.set('main', { prefix: 0, atMs, misses: 0 }) }

/** Forgets the misses and the last request time: after a swap they say nothing of the new conversation. */
export function resetCache(): void { streams.clear(); ratios.clear(); models.clear(); last = undefined; requestLine = false }

export function registerCache(on: On): void {
  on('turn.step', async function* ($, step, next) {
    // A failed clock gives NaN: the alarm then never counts the step.
    const at = $.clock.now().catch(() => NaN)
    if (step.agentId !== undefined) {
      let result
      try {
        result = yield* next(step)
      } finally {
        const { grown, kept } = subJumps.get(step.agentId) ?? {}, jumped = subJumps.delete(step.agentId)
        const sent = subSent.get(step.agentId)
        subSent.delete(step.agentId)
        if (result?.usage) {
          noteSubStep(step.agentId, result.usage)
          void priceStep($, result.usage, at, { jumped, grown, kept, sent }, step.agentId)
        }
      }
      await alarm(streams, $, step.agentId, at, result.usage)
      return result
    }
    // The cache lifetime counts from the main loop's last model request.
    let tail: string | undefined
    if (!requestLine) {
      try {
        tail = tailKey(await $.session.messages({ as: 'api' }))
      } catch (error) {
        logError($, `contextmon: step messages: ${error}`)
      }
    }
    const leave = enterMainStep(step.messageCount, tail)
    try {
      void at.then(t => { if (Number.isFinite(t)) last = t })
      const result = yield* next(step)
      noteMainStep(result.usage)
      const jump = leave()
      if (result.usage) void priceStep($, result.usage, at, jump)
      await alarm(streams, $, undefined, at, result.usage)
      return result
    } finally {
      leave()
    }
  })
}
