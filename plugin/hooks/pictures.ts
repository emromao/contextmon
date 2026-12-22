// keepPictures: the screenshots of the MCP tools the user lists stay in the requests. The call hook remembers each picture by a key,
// because a request can hold it in the result of another tool (a script or its poll) with no trace of the MCP tool name.
import type { On } from 'claude-code'

import { blocksOf, type Block, type BodyMessage } from './body'
import { readConfig } from './config'
import { imageOf, imageSum } from './cuts'
import { logError } from './events'

/** At this many remembered pictures in a request none is exempt, so the next jump cuts them in 1 step. */
export const KEEP_PICTURES_MAX = 40
const REMEMBERED_MAX = 1000
// shortcut: in memory, so after a restart older screenshots prune like any image; store the keys when that matters.
const remembered = new Set<string>()

export function forgetPictures(): void { remembered.clear() }

function keyOf(block: Block): string | undefined {
  const image = imageOf(block)
  return image && image.data.length + ':' + imageSum(image.data)
}

export function isKeptPicture(block: Block): boolean {
  const key = remembered.size ? keyOf(block) : undefined
  return key !== undefined && remembered.has(key)
}

export const toolNames = (list: string): string[] => list.split(/\s+/).filter(Boolean)

/** The ids of the calls whose result holds a remembered picture; undefined when the messages hold KEEP_PICTURES_MAX or more. */
export function keptCalls(messages: readonly BodyMessage[]): Set<string> | undefined {
  const ids = new Set<string>()
  if (!remembered.size) return ids
  let count = 0
  for (const m of messages) {
    if (m.role !== 'user') continue
    for (const b of blocksOf(m)) {
      const n = (b?.type !== 'tool_result' ? [b] : Array.isArray(b.content) ? b.content : []).filter(isKeptPicture).length
      count += n
      if (n && typeof b.tool_use_id === 'string') ids.add(b.tool_use_id)
    }
  }
  return count < KEEP_PICTURES_MAX ? ids : undefined
}

export function registerPictures(on: On): void {
  on('tool.call', { tool: /^mcp__/ }, async ($, e, next) => {
    const r = await next(e)
    try {
      const { keepPictures, keepPictureTools } = await readConfig($)
      const listed = keepPictures && toolNames(keepPictureTools).some(name => name.endsWith('*') ? e.tool.startsWith(name.slice(0, -1)) : e.tool === name)
      if (listed && Array.isArray(r.result)) for (const block of r.result) {
        const key = keyOf(block)
        if (key === undefined) continue
        // A picture seen again counts as the newest.
        remembered.delete(key)
        if (remembered.size >= REMEMBERED_MAX) remembered.delete(remembered.values().next().value!)
        remembered.add(key)
      }
    } catch (err) { logError($, `contextmon: remembering a screenshot: ${err}`) }
    return r
  })
}
