import type { EngineInterface } from 'claude-code'

import { claudeDir, RUN } from './config'

export type EventName = 'arm' | 'ask' | 'yes' | 'other' | 'next' | 'off' | 'esc' | 'timeout' | 'refused' | 'compact' | 'compact-failed' | 'dropped'

// shortcut: no rotation, about 100 bytes an event; add one when a file passes a few MB.
const SCRIPT = 'mkdir -p -- "$1" && printf \'%s\\n\' "$2" >> "$1/events.jsonl"'

// One write at a time, in call order: 2 appends that race can swap their lines.
let tail: Promise<void> = Promise.resolve()

/** Appends 1 line to the events log, after the lines of the calls before it; never rejects. */
export function logEvent($: EngineInterface, event: EventName, tokens: number, reason?: string): Promise<void> {
  tail = tail.then(async () => {
    try {
      const ts = new Date(await $.clock.now()).toISOString()
      const session = await $.session.id()
      const line = JSON.stringify({ ts, session, event, tokens, ...(reason === undefined ? {} : { reason }) })
      await $.process.run(['sh', '-c', SCRIPT, 'sh', `${await claudeDir($)}/contextmon`, line], RUN)
    } catch {
      // The events log must not hold up a hook.
    }
  })
  return tail
}

export function logError($: EngineInterface, text: string): void {
  $.ui.log(text, { to: 'debug' })
}
