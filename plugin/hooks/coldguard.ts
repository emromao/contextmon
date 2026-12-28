import type { EngineInterface, On, PromptSubmitInput } from 'claude-code'

import { lastRequestMs, sessionTtl } from './cache'
import { claudeDir, readConfig, RUN } from './config'
import { logError, logEvent } from './events'
import { TTL_MS } from './rules'

export const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
// Only a model reply warms the cache: a command or a notice after a resume writes a newer row, and an API error is a <synthetic> reply.
export const REPLIES = 'f=$(ls -t -- "$1"/projects/*/"$2".jsonl 2>/dev/null | head -n 1); [ -n "$f" ] || exit 0; tail -c 8388608 -- "$f" | grep \'"isSidechain":false\' | grep \'"type":"assistant"\' | grep -v \'"model":"<synthetic>"\''
export const SCRIPT = REPLIES + ' | grep -o \'"timestamp":"[^" ]*"\' | tail -n 1 | cut -d \'"\' -f 4'

export async function ownColdFacts($: EngineInterface, minimum: number, lastMs: number | undefined) {
  const tokens = (await $.session.usage()).context.tokens
  if (tokens === undefined || tokens < minimum) return
  const id = await $.session.id()
  if (lastMs === undefined) {
    if (!SESSION_ID.test(id)) return
    const { stdout, exitCode } = await $.process.run(['sh', '-c', SCRIPT, 'sh', await claudeDir($), id], RUN)
    if (exitCode !== 0) return logError($, `contextmon: transcript read exited ${exitCode}`)
    lastMs = Date.parse(stdout.trim())
    if (!Number.isFinite(lastMs)) return
  }
  const ttl = await sessionTtl($, id)
  if (await $.clock.now() - lastMs <= TTL_MS[ttl]) return
  return { ttl, tokens }
}

export async function coldGuard($: EngineInterface, e: PromptSubmitInput, lastMs: number | undefined) {
  if (e.origin.kind !== 'composer' || e.command !== undefined || e.isMeta || e.turnId !== undefined) return
  const cfg = await readConfig($)
  if (!cfg.coldGuard) return
  const facts = await ownColdFacts($, cfg.coldGuardMinTokens, lastMs)
  if (!facts) return
  const { ttl, tokens } = facts
  const question = `Cache cold (TTL ${ttl}): this send re-caches ~${Math.round(tokens / 1000)}K tokens. Send it?`
  const cancel = e.attachments?.length ? 'Cancel (attachments are lost)' : 'Cancel'
  const choice = await $.ui.ask(question, ['Send', cancel]).then(answer => answer === 'Send' ? 'send' : 'cancel', () => 'error')
  void logEvent($, 'cold-ask', tokens, choice, undefined, { ttl })
  // An ask that fails sends: a broken dialog must not block every prompt.
  if (choice === 'cancel') return { drop: 'Not sent: the cache is cold. Your text is back in the prompt.' }
}

export function registerColdGuard(on: On): void {
  on('prompt.submit', { origin: [{ kind: 'composer' }] }, async ($, e, next) => {
    const result = await coldGuard($, e, lastRequestMs()).catch(error => void logError($, `contextmon: cold guard: ${error}`))
    return result ?? next(e)
  })
}
