import type { EngineInterface } from 'claude-code'

import { RUN } from './config'
import { loadState, sessionId, tagsDir, type PruneState } from './prunestate'

export type Cause = 'state lost' | 'state unreadable' | 'tags unreadable' | 'shape' | 'error'
export const DENY = (cause: Cause): string =>
  `contextmon: this session was pruned, and the prune could not be applied (${cause}). The request was not sent. Type /contextmon prune release to send the full conversation from now on.`

const listed = new Map<string, string[]>()

export function resetGuard(): void {
  listed.clear()
}

export function tagName(sessionId: string, toolId: string): string {
  return sessionId + '.' + (/^[A-Za-z0-9_-]{20,128}$/.test(toolId) ? toolId : '-')
}

export async function tagsOf($: EngineInterface): Promise<string[] | undefined> {
  const id = await sessionId($)
  const cached = listed.get(id)
  if (cached) return cached
  const dir = await tagsDir($)
  let exists: boolean
  try {
    exists = await $.fs.exists(dir)
  } catch {
    return []
  }
  try {
    const names = exists ? (await $.fs.list(dir)).map(({ name }) => name) : []
    listed.set(id, names)
    return names
  } catch {
    return undefined
  }
}

export function tagged(names: readonly string[] | undefined, sessionId: string): boolean | undefined {
  return names?.some(name => name.startsWith(sessionId + '.'))
}

export async function writeTag($: EngineInterface, toolId: string): Promise<void> {
  const id = await sessionId($)
  const dir = await tagsDir($)
  const name = tagName(id, toolId)
  const made = await $.process.run(['mkdir', '-p', '-m', '700', '--', dir], RUN)
  if (made.exitCode !== 0) throw new Error(made.stderr.trim() || 'contextmon: could not create the tags directory')
  await $.fs.write(dir + '/' + name, new Date(await $.clock.now()).toISOString())
  const names = listed.get(id)
  if (names && !names.includes(name)) names.push(name)
}

export async function dropTags($: EngineInterface): Promise<void> {
  const names = await tagsOf($)
  if (!names) throw new Error('contextmon: could not list the tags directory')
  const id = await sessionId($)
  const prefix = id + '.'
  const own = names.filter(name => name.startsWith(prefix))
  if (!own.length) return
  const dir = await tagsDir($)
  const removed = await $.process.run(['rm', '-f', '--', ...own.map(name => dir + '/' + name)], RUN)
  if (removed.exitCode !== 0) throw new Error(removed.stderr.trim() || 'contextmon: could not remove the tags')
  listed.set(id, names.filter(name => !own.includes(name)))
}

export function engineBody(state: PruneState, isTagged: boolean | undefined, text: string | undefined, cause: 'shape' | 'error'): 'pass' | Cause {
  if (state.off !== undefined && state.off !== 'state') return 'pass'
  if (isTagged === undefined && (state.off === 'state' || !state.runs.length)) return 'tags unreadable'
  if (state.off === 'state') return isTagged ? 'state unreadable' : 'pass'
  if (!state.runs.length) return isTagged ? 'state lost' : 'pass'
  if (text === undefined || state.runs.some(({ first, last }) => text.includes(JSON.stringify(first)) || text.includes(JSON.stringify(last)))) return cause
  return 'pass'
}

export async function mayPass($: EngineInterface, text: string | undefined, cause: 'shape' | 'error'): Promise<'pass' | Cause> {
  const isTagged = await tagsOf($).then(async names => tagged(names, await sessionId($))).catch(() => false)
  return engineBody(await loadState($), isTagged, text, cause)
}
