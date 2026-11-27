import type { EngineInterface, On } from 'claude-code'

import { claudeDir } from './config'
import type { Ttl } from './rules'

const SCRIPT = 'f=$(ls -t -- "$1"/projects/*/"$2".jsonl 2>/dev/null | head -n 1); [ -n "$f" ] || exit 0; tail -c 8388608 -- "$f" | grep \'"isSidechain":false\' | grep -o \'"cache_creation":{[^}]*}\' | grep \'_input_tokens":[1-9]\' | tail -n 5'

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

export async function sessionTtl($: EngineInterface, sessionId: string): Promise<Ttl> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return '5m'
  try {
    const { stdout } = await $.process.run(['sh', '-c', SCRIPT, 'sh', await claudeDir($), sessionId], { timeoutMs: 5000 })
    return ttlOf(stdout.split('\n'))
  } catch {
    return '5m'
  }
}

let last: number | undefined

export function lastRequestMs(): number | undefined {
  return last
}

export function registerCache(on: On): void {
  on('turn.step', async function* ($, step, next) {
    // The cache lifetime counts from the main loop's last model request.
    if (step.agentId === undefined) void $.clock.now().then(t => void (last = t), () => undefined)
    return yield* next(step)
  })
}
