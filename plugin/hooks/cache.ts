import type { EngineInterface, On } from 'claude-code'

import { claudeDir, RUN } from './config'
import { logError, logEvent } from './events'
import { addSaved } from './saved'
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

/** The session's cache lifetime, from its transcript; never rejects: a bad id, a failed or cut read is 5m. */
export async function sessionTtl($: EngineInterface, sessionId: string): Promise<Ttl> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return '5m'
  try {
    const { stdout, exitCode } = await $.process.run(['sh', '-c', SCRIPT, 'sh', await claudeDir($), sessionId], RUN)
    // A killed or failed script can leave a cut output: the short lifetime is the safe one.
    return exitCode === 0 ? ttlOf(stdout.split('\n')) : '5m'
  } catch {
    return '5m'
  }
}

let last: number | undefined
type Step = { messageCount: number; jumped?: true; grown?: number }
const steps = new Set<Step>()

export function lastRequestMs(): number | undefined {
  return last
}

/** A step of the main loop starts; the returned function ends it and returns the jump's growth, or false for no jump. */
export function enterMainStep(messageCount: number): () => false | { grown?: number } {
  const step: Step = { messageCount }
  steps.add(step)
  return () => (steps.delete(step), step.jumped ? { grown: step.grown } : false)
}

// Subagents whose next step's request carries a jump; the fetch hook knows the agent by its request header.
const subJumps = new Map<string, number | undefined>()

/** The request of a subagent made a jump; its step logs the cache numbers. */
export function noteSubJump(agent: string, grown?: number): void {
  if (!subJumps.has(agent) && subJumps.size >= 200) subJumps.delete(subJumps.keys().next().value!)
  subJumps.set(agent, grown)
}

/** The request of the newest step in flight made a jump. */
export function noteJump(grown?: number): void {
  const step = [...steps].at(-1)
  if (step) { step.jumped = true; step.grown = grown }
}

/** What a jump's request read from the cache and wrote, with the engine's causes of its latest miss; never rejects. */
async function logCache($: EngineInterface, usage: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number }, at: Promise<number>, grown: number | undefined, agent?: string): Promise<void> {
  const prev = streams.get(agent ?? 'main')
  const write = usage.cache_creation_input_tokens ?? 0
  const now = await at
  const expired = prev !== undefined && now - prev.atMs > await lifetime($, agent, now - prev.atMs)
  const extra = expired ? 0 : Math.max(0, write - (grown ?? 0))
  void addSaved($, { rewrite: extra }, agent !== undefined)
  const causes = await $.session.usage().then(u => u.promptCache?.lastMissCauses, () => undefined)
  await logEvent($, 'prune-cache', usage.cache_read_input_tokens ?? 0, `write ${write}, extra ${extra}` + (causes?.length ? ', miss ' + causes.join('+') : ''), agent)
}

export function mainStep(): { inFlight: number; messageCount?: number } {
  return { inFlight: steps.size, ...[...steps].at(-1) }
}

type Streams = Map<string, { prefix: number; atMs: number; misses: number }>

// Only the main loop past 5 minutes needs the transcript read for its lifetime.
async function lifetime($: EngineInterface, agent: string | undefined, elapsed: number): Promise<number> {
  return agent === undefined && elapsed > TTL_MS['5m'] && await sessionTtl($, await $.session.id().catch(() => '')) === '1h' ? TTL_MS['1h'] : TTL_MS['5m']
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
      await logEvent($, 'cache-alarm', write, `${name}: 3 misses, read ${read} of ${prev.prefix}` + (causes?.length ? ', latest miss ' + causes.join('+') : ''), agentId)
      await $.ui.toast(`contextmon: ${name} missed the prompt cache on 3 requests in a row. Each request now writes about ${Math.round(write / 1000)}k tokens again.` + (causes?.length ? ` The engine's latest miss cause: ${causes.join(', ')} (it can come from another request).` : ''))
    }
  } catch (error) {
    try { await logError($, String(error)) } catch { /* Debug output must not break the step. */ }
  }
}

// Module state, as the engine lets a registering call return nothing to keep.
const streams: Streams = new Map()

/** Forgets the misses counted: after a swap they say nothing of the new conversation. */
export function resetCache(): void { streams.clear() }

export function registerCache(on: On): void {
  on('turn.step', async function* ($, step, next) {
    // A failed clock gives NaN: the alarm then never counts the step.
    const at = $.clock.now().catch(() => NaN)
    if (step.agentId !== undefined) {
      const result = yield* next(step)
      const grown = subJumps.get(step.agentId)
      if (subJumps.delete(step.agentId) && result.usage) void logCache($, result.usage, at, grown, step.agentId)
      await alarm(streams, $, step.agentId, at, result.usage)
      return result
    }
    // The cache lifetime counts from the main loop's last model request.
    const leave = enterMainStep(step.messageCount)
    try {
      void at.then(t => { if (Number.isFinite(t)) last = t })
      const result = yield* next(step)
      const jump = leave()
      if (jump && result.usage) void logCache($, result.usage, at, jump.grown)
      await alarm(streams, $, undefined, at, result.usage)
      return result
    } finally {
      leave()
    }
  })
}
