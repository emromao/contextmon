import type { EngineInterface } from 'claude-code'

import type { StoredCut, StoredRun, Flag, PruneState } from '../types'
import { claudeDir, RUN } from './config'

export type { StoredRun, Flag, PruneState }

const KEPT = { plugin: 'contextmon', key: 'prune' } as const
// The engine keeps at most 100,000 characters a value with the conversation.
const KEPT_MAX_CHARS = 95_000

// shortcut: memory assumes one process per session, coordinate it when sharing sessions.
const memory = new Map<string, PruneState>()
let tail: Promise<void> = Promise.resolve()

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/

export async function sessionId($: EngineInterface): Promise<string> {
  const id = await $.session.id()
  if (!SESSION_ID.test(id)) throw new Error('contextmon: invalid session id')
  return id
}

export async function tagsDir($: EngineInterface): Promise<string> {
  return (await claudeDir($)) + '/contextmon/tags'
}

export async function pruneRoot($: EngineInterface): Promise<string> {
  return (await claudeDir($)) + '/contextmon/prune'
}

/** The session's prune directory; rejects for an unfit session id. */
export async function pruneDir($: EngineInterface): Promise<string> {
  const id = await sessionId($)
  return (await pruneRoot($)) + '/' + id
}

function isRun(value: unknown): value is StoredRun {
  const run = value as Partial<StoredRun> | null
  return typeof run?.first === 'string' && typeof run.last === 'string' && typeof run.note === 'string'
    && (run.ids === undefined || (Array.isArray(run.ids) && run.ids.every(id => typeof id === 'string')))
    && (run.kept === undefined || run.kept === true)
    && (run.drop === undefined || (Array.isArray(run.drop) && run.drop.every(whole)))
}

function whole(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

async function readState($: EngineInterface, path: string): Promise<PruneState | undefined> {
  if (!(await $.fs.exists(path))) return undefined
  return parseState(JSON.parse(await $.fs.read(path)))
}

function parseState(raw: unknown): PruneState {
  const data = raw as Record<string, unknown> | null
  if (!Array.isArray(data?.runs)) throw new Error('contextmon: invalid prune state')
  const state: PruneState = { runs: data.runs.filter(isRun), fails: whole(data.fails) ? data.fails : 0 }
  if (Array.isArray(data.cuts)) state.cuts = data.cuts.filter((cut): cut is StoredCut => cut && typeof cut.key === 'string' && whole(cut.nth)
    && ['image', 'agent', 'skill', 'repeat', 'file'].includes(cut.kind) && cut.key.startsWith(cut.kind + ':')
    && (cut.kind === 'repeat' ? cut.note === undefined : typeof cut.note === 'string')
    // A segment cut of 0.4.61 and before counted copies after the jump: its number names another copy now.
    && !cut.key.startsWith('repeat:segment:'))
  const flag = data.flag as { keep?: unknown; inside?: unknown } | null | undefined
  if (whole(flag?.keep) && flag.keep <= 10) state.flag = { keep: flag.keep }
  else if (flag?.inside === true) state.flag = { inside: true }
  if (typeof data.stopped === 'string') state.stopped = data.stopped
  if (typeof data.off === 'string') state.off = data.off
  if (typeof data.restored === 'string') state.restored = data.restored
  if (data.calls && typeof data.calls === 'object' && !Array.isArray(data.calls)) {
    state.calls = Object.fromEntries(Object.entries(data.calls).filter(([, tokens]) => whole(tokens)))
  }
  return state
}

/** Reads another session's state without consulting memory. */
export async function stateOf($: EngineInterface, sessionId: string): Promise<PruneState | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined
  try {
    return await readState($, (await pruneRoot($)) + '/' + sessionId + '/state.json')
  } catch {
    return undefined
  }
}

/** The session's state: from memory, else from disk or the transcript; never rejects. */
export async function loadState($: EngineInterface): Promise<PruneState> {
  try {
    const id = await sessionId($)
    const cached = memory.get(id)
    if (cached) return cached
    const dir = (await pruneRoot($)) + '/' + id
    let read = await readState($, dir + '/state.json').catch(() => null)
    const unreadable = read === null
    if (!read) {
      try {
        const copy = (await $.state.get(KEPT)).value
        if (copy && typeof copy === 'object' && copy.id === id) {
          read = parseState(copy.state)
          // The folder left with its files (the 30-day sweep): what names them goes, so the full text is sent.
          if ((read.runs.length || read.cuts?.length) && !await $.fs.exists(dir)) {
            const cuts = read.cuts?.filter(c => c.run === undefined && (c.kind === 'file' || c.kind === 'repeat'))
            read = { ...read, runs: [], cuts: cuts?.length ? cuts : undefined }
            await $.state.set(KEPT, { id, state: read }, { lasts: 'transcript' })
          }
        }
      } catch { /* No usable copy. */ }
    }
    const state = memory.get(id) ?? read ?? (unreadable ? { runs: [], fails: 0, off: 'state' } : { runs: [], fails: 0 })
    memory.set(id, state)
    return state
  } catch {
    return { runs: [], fails: 0 }
  }
}

async function ensureSessionDir($: EngineInterface, id: string): Promise<string> {
  const root = await pruneRoot($)
  const dir = root + '/' + id
  const made = await $.process.run(['mkdir', '-p', '-m', '700', '--', root, dir], RUN)
  if (made.exitCode !== 0) throw new Error(made.stderr.trim() || 'contextmon: could not create prune directories')
  return dir
}

export async function ensureDir($: EngineInterface): Promise<string> {
  return ensureSessionDir($, await sessionId($))
}

function queueWrite($: EngineInterface, state: PruneState, updateMemory: boolean): Promise<void> {
  const write = tail.then(async () => {
    const id = await sessionId($)
    // shortcut: above the limit the transcript copy holds the oldest runs that fit, so a lost file sends the newer runs whole until the next jump; a state whose other parts pass the limit keeps an older copy. Split the value when a session needs more.
    let over = JSON.stringify({ id, state }).length - KEPT_MAX_CHARS
    let runs = state.runs.length
    let cuts = state.cuts?.length ?? 0
    // An item leaves with its comma, the last of its list with none.
    const chars = (item: unknown, left: number) => JSON.stringify(item).length + (left > 1 ? 1 : 0)
    while (over > 0 && runs > 0) {
      const run = state.runs[runs - 1]!
      over -= chars(run, runs--)
      // A cut goes with the run whose jump made it.
      for (const c of state.cuts ?? []) if (c.run === run.first) over -= chars(c, cuts--)
    }
    const gone = new Set(state.runs.slice(runs).map(run => run.first))
    const value = { id, state: gone.size ? { ...state, runs: state.runs.slice(0, runs), cuts: state.cuts?.filter(c => c.run === undefined || !gone.has(c.run)) } : state }
    // The parts that no run takes with it can pass the limit alone.
    if (JSON.stringify(value).length <= KEPT_MAX_CHARS) {
      try {
        await $.state.set(KEPT, value, { lasts: 'transcript' })
      } catch { /* The file below is the first source. */ }
    }
    const dir = await ensureSessionDir($, id)
    const temp = dir + '/.state.json.' + crypto.randomUUID() + '.tmp'
    try {
      await $.fs.write(temp, JSON.stringify(state))
      await $.fs.rename(temp, dir + '/state.json')
    } catch (err) {
      await $.fs.remove(temp).catch(() => undefined)
      throw err
    }
    if (updateMemory) memory.set(id, state)
  })
  tail = write.catch(() => undefined)
  return write
}

/** Removes the session's state file, so a restart reads the transcript copy in its place; never rejects. */
export async function dropStateFile($: EngineInterface): Promise<void> {
  try {
    await $.fs.remove((await pruneDir($)) + '/state.json')
  } catch { /* Missing, or the disk refuses this too. */ }
}

/** Writes the whole state file in call order, without changing memory. */
export async function writeState($: EngineInterface, state: PruneState): Promise<void> {
  return queueWrite($, state, false)
}

export async function saveState($: EngineInterface, state: PruneState): Promise<void> {
  return queueWrite($, state, true)
}

export async function setMemory($: EngineInterface, state: PruneState): Promise<void> {
  memory.set(await sessionId($), state)
}

/** The next p<N>.md of the directory: 1 plus the highest N. */
export async function nextFile($: EngineInterface, dir: string): Promise<{ file: string; name: string }> {
  let highest = 0n
  for (const { name } of await $.fs.list(dir)) {
    const match = /^p(\d+)\.md$/.exec(name)
    if (!match) continue
    const n = BigInt(match[1]!)
    if (n > highest) highest = n
  }
  const name = 'p' + (highest + 1n)
  return { file: dir + '/' + name + '.md', name }
}

/** Creates the next p<N>.md empty, so a second process on the session picks another N; 5 tries.
 * A failure after the claim leaves the empty file: no note names it, nextFile counts past it, the 30-day sweep removes it. */
export async function claimNext($: EngineInterface, dir: string): Promise<{ file: string; name: string }> {
  for (let i = 0; i < 5; i++) {
    const next = await nextFile($, dir)
    if ((await $.fs.write(next.file, '', { ifVersion: 0 })).isSet) return next
  }
  throw new Error('contextmon: could not claim a prune file')
}

export function dropMemory(): void {
  memory.clear()
}
