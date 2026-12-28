import type { EngineInterface } from 'claude-code'

import { claudeDir, RUN } from './config'

export type EventName = 'arm' | 'ask' | 'yes' | 'other' | 'next' | 'off' | 'esc' | 'timeout' | 'refused' | 'compact' | 'compact-failed' | 'dropped' | 'prune' | 'prune-warn' | 'prune-dry' | 'prune-status' | 'prune-cache' | 'prune-skip' | 'prune-gate' | 'compact-avoided' | 'prune-off' | 'prune-read' | 'prune-rerun' | 'prune-release' | 'prune-adopt' | 'prune-cut' | 'entry-cut' | 'cache-alarm' | 'cold-ask' | 'cold-peer-out' | 'cold-peer-in' | 'handoff-stop' | 'handoff-yield' | 'handoff-brief' | 'scout-return'

// Past 16 MiB, keep the newest half starting at a whole line: sed 1d drops the cut line. No pipe: it hides a failed tail, and the log would shrink to a part. $$: 2 sessions that cut at once never share a temp file.
// shortcut: a line another session appends during the cut can be lost, lock the file when that matters.
const SCRIPT = 'umask 077 && mkdir -p -- "$1" && chmod go-rwx -- "$1" && printf \'%s\\n\' "$2" >> "$1/events.jsonl" && chmod go-rwx -- "$1/events.jsonl" && if [ "$(wc -c < "$1/events.jsonl")" -gt 16777216 ]; then t="$1/events.jsonl.$$"; tail -c 8388608 "$1/events.jsonl" > "$t.cut.tmp" && sed 1d "$t.cut.tmp" > "$t.tmp" && mv -f -- "$t.tmp" "$1/events.jsonl"; rm -f -- "$t.cut.tmp" "$t.tmp"; fi'

// One write at a time, in call order: 2 appends that race can swap their lines.
let tail: Promise<void> = Promise.resolve()

/** Appends 1 line to the events log, after the lines of the calls before it; never rejects. `agent`: the subagent id, absent for the main loop. `extra`: event-specific string fields. */
export function logEvent($: EngineInterface, event: EventName, tokens: number, reason?: string, agent?: string, extra?: Record<string, string>): Promise<void> {
  // Read at the call: a line that waits in the queue keeps its own time and session, also across a conversation swap.
  // Each read holds its own failure, a thrown one too, so none stays loose while the line waits.
  const now = (async () => $.clock.now())().catch(() => undefined)
  const id = (async () => $.session.id())().catch(() => undefined)
  tail = tail.then(async () => {
    try {
      const [ms, session] = [await now, await id]
      if (ms === undefined || session === undefined) return
      const ts = new Date(ms).toISOString()
      const line = JSON.stringify({ ts, session, event, tokens, ...(reason === undefined ? {} : { reason }), ...(agent === undefined ? {} : { agent }), ...extra })
      await $.process.run(['sh', '-c', SCRIPT, 'sh', `${await claudeDir($)}/contextmon`, line], RUN)
    } catch {
      // The events log must not hold up a hook.
    }
  })
  return tail
}

// The log holds few such rows, but a command reads the file, because it can reach 16 MiB.
const STOPS = 'grep -hE -- \'"event":"prune-(off|release)"|"reason":"mark-refused \' "$1" | tail -n 500'

/** The sessions whose prune stopped by itself in the last 7 days and the latest reason; undefined for none or a failed read. A release by command has no reason and does not count. */
export async function recentStops($: EngineInterface): Promise<{ sessions: number; reason: string } | undefined> {
  try {
    const since = (await $.clock.now()) - 7 * 86_400_000
    const { stdout } = await $.process.run(['sh', '-c', STOPS, 'sh', `${await claudeDir($)}/contextmon/events.jsonl`], RUN)
    const rows = stdout.split('\n').flatMap(line => {
      try {
        const row = JSON.parse(line) as { ts?: unknown; session?: unknown; reason?: unknown } | null
        return typeof row?.ts === 'string' && typeof row.session === 'string' && typeof row.reason === 'string' && Date.parse(row.ts) >= since ? [{ session: row.session, reason: row.reason }] : []
      } catch {
        return []
      }
    })
    return rows.length ? { sessions: new Set(rows.map(r => r.session)).size, reason: rows.at(-1)!.reason } : undefined
  } catch (err) {
    logError($, `contextmon: the log's prune stops: ${err}`)
    return undefined
  }
}

export function logError($: EngineInterface, text: string): void {
  $.ui.log(text, { to: 'debug' })
}
