import type { EngineInterface, On } from 'claude-code'

import { claudeDir, RUN } from './config'
import { logError, logEvent } from './events'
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
const steps = new Set<{ messageCount: number; jumped?: true }>()

export function lastRequestMs(): number | undefined {
  return last
}

/** A step of the main loop starts; the returned function ends it and tells if its request made a jump. */
export function enterMainStep(messageCount: number): () => boolean {
  const step: { messageCount: number; jumped?: true } = { messageCount }
  steps.add(step)
  return () => (steps.delete(step), step.jumped === true)
}

/** The request of the newest step in flight made a jump. */
export function noteJump(): void {
  const step = [...steps].at(-1)
  if (step) step.jumped = true
}

/** What a jump's request read from the cache and wrote, with the engine's causes of its latest miss; never rejects. */
async function logCache($: EngineInterface, usage: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number }): Promise<void> {
  const causes = await $.session.usage().then(u => u.promptCache?.lastMissCauses, () => undefined)
  await logEvent($, 'prune-cache', usage.cache_read_input_tokens ?? 0, `write ${usage.cache_creation_input_tokens ?? 0}` + (causes?.length ? ', miss ' + causes.join('+') : ''))
}

export function mainStep(): { inFlight: number; messageCount?: number } {
  return { inFlight: steps.size, ...[...steps].at(-1) }
}

type Streams = Map<string, { prefix: number; atMs: number; misses: number }>

/** Counts the cache misses in a row of 1 stream (the main loop or 1 subagent) and reports the 3rd; never rejects. */
async function alarm(streams: Streams, $: EngineInterface, agentId: string | undefined, usage: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | null): Promise<void> {
  try {
    if (!usage) return
    const key = agentId ?? 'main'
    const read = usage.cache_read_input_tokens ?? 0
    const write = usage.cache_creation_input_tokens ?? 0
    const now = await $.clock.now()
    const prev = streams.get(key)
    let misses = prev?.misses ?? 0
    if (prev) {
      const gap = now - prev.atMs
      // A request after the cache lifetime explains its own low read: it neither counts nor clears. Only an ambiguous gap needs a transcript read.
      if (gap <= TTL_MS['5m'] || (agentId === undefined && gap <= TTL_MS['1h'] && await sessionTtl($, await $.session.id()) === '1h')) {
        // Under 20,000 tokens a miss costs too little to report.
        misses = prev.prefix >= 20000 && read < prev.prefix / 2 ? misses + 1 : 0
        if (misses === 3) {
          const name = agentId === undefined ? 'main' : 'subagent ' + agentId.slice(0, 8)
          await logEvent($, 'cache-alarm', write, `${name}: 3 misses, read ${read} of ${prev.prefix}`)
          await $.ui.toast(`contextmon: ${name} missed the prompt cache on 3 requests in a row. Each request now writes about ${Math.round(write / 1000)}k tokens again.`)
        }
      }
    } else if (streams.size === 200) streams.delete(streams.keys().next().value!)
    streams.set(key, { prefix: read + write, atMs: now, misses })
  } catch (error) {
    try { await logError($, String(error)) } catch { /* Debug output must not break the step. */ }
  }
}

export function registerCache(on: On): void {
  const streams: Streams = new Map()
  on('turn.step', async function* ($, step, next) {
    if (step.agentId !== undefined) {
      const result = yield* next(step)
      await alarm(streams, $, step.agentId, result.usage)
      return result
    }
    // The cache lifetime counts from the main loop's last model request.
    const leave = enterMainStep(step.messageCount)
    try {
      void $.clock.now().then(t => void (last = t), () => undefined)
      const result = yield* next(step)
      if (leave() && result.usage) void logCache($, result.usage)
      await alarm(streams, $, undefined, result.usage)
      return result
    } finally {
      leave()
    }
  })
}
