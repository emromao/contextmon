import type { EngineInterface, On } from 'claude-code'

import { claudeDir, RUN } from './config'
import { logEvent } from './events'
import type { Ttl } from './rules'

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

export function registerCache(on: On): void {
  on('turn.step', async function* ($, step, next) {
    // The cache lifetime counts from the main loop's last model request.
    if (step.agentId !== undefined) return yield* next(step)
    const leave = enterMainStep(step.messageCount)
    try {
      void $.clock.now().then(t => void (last = t), () => undefined)
      const result = yield* next(step)
      if (leave() && result.usage) void logCache($, result.usage)
      return result
    } finally {
      leave()
    }
  })
}
