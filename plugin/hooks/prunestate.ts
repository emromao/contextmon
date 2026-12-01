import type { EngineInterface } from 'claude-code'

import { claudeDir, RUN } from './config'

export type StoredRun = { first: string; last: string; note: string; kept?: true; drop?: number[] }
export type Flag = { keep: number } | { inside: true }
/** stopped: no new jump (replacements go on). off: no replacement at all. */
export type PruneState = { runs: StoredRun[]; fails: number; flag?: Flag; stopped?: string; off?: string; calls?: Record<string, number> }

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

async function pruneRoot($: EngineInterface): Promise<string> {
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
    && (run.kept === undefined || run.kept === true)
    && (run.drop === undefined || (Array.isArray(run.drop) && run.drop.every(whole)))
}

function whole(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

async function readState($: EngineInterface, path: string): Promise<PruneState | undefined> {
  if (!(await $.fs.exists(path))) return undefined
  const raw = JSON.parse(await $.fs.read(path)) as Record<string, unknown> | null
  if (!Array.isArray(raw?.runs)) throw new Error('contextmon: invalid prune state')
  const state: PruneState = { runs: raw.runs.filter(isRun), fails: whole(raw.fails) ? raw.fails : 0 }
  const flag = raw.flag as { keep?: unknown; inside?: unknown } | null | undefined
  if (whole(flag?.keep) && flag.keep <= 10) state.flag = { keep: flag.keep }
  else if (flag?.inside === true) state.flag = { inside: true }
  if (typeof raw.stopped === 'string') state.stopped = raw.stopped
  if (typeof raw.off === 'string') state.off = raw.off
  if (raw.calls && typeof raw.calls === 'object' && !Array.isArray(raw.calls)) {
    state.calls = Object.fromEntries(Object.entries(raw.calls).filter(([, tokens]) => whole(tokens)))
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

/** The session's state: from memory, else from disk; never rejects. */
export async function loadState($: EngineInterface): Promise<PruneState> {
  try {
    const id = await sessionId($)
    const cached = memory.get(id)
    if (cached) return cached
    const read = await readState($, (await pruneRoot($)) + '/' + id + '/state.json')
      .catch(() => ({ runs: [], fails: 0, off: 'state' }))
    const state = memory.get(id) ?? read ?? { runs: [], fails: 0 }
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
    const dir = await ensureSessionDir($, id)
    const temp = dir + '/.state.json.' + crypto.randomUUID() + '.tmp'
    try {
      await $.fs.write(temp, JSON.stringify(state))
      const moved = await $.process.run(['mv', '-f', '--', temp, dir + '/state.json'], RUN)
      if (moved.exitCode !== 0) throw new Error(moved.stderr.trim() || 'contextmon: could not write prune state')
    } catch (err) {
      await $.process.run(['rm', '-f', '--', temp], RUN).catch(() => undefined)
      throw err
    }
    if (updateMemory) memory.set(id, state)
  })
  tail = write.catch(() => undefined)
  return write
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

export function dropMemory(): void {
  memory.clear()
}
