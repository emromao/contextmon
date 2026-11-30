import type { EngineInterface } from 'claude-code'

import { countMarks, engineMark, parseBody } from './body'

let switches: Promise<(string | undefined)[]> | undefined

export function resetSwitches(): void {
  switches = undefined
}

export function readSwitches($: EngineInterface): Promise<(string | undefined)[]> {
  const reading = switches ??= Promise.all([
    async () => $.env.get('CONTEXTMON_PRUNE_SHAPE'),
    async () => $.env.get('CONTEXTMON_PRUNE_FAULT'),
    async () => $.env.get('CONTEXTMON_PRUNE_NORESEND'),
  ].map(read => read()))
  return reading.catch(() => {
    if (switches === reading) switches = undefined
    return []
  })
}

export function fault(text: string, original: string): string {
  const body = parseBody(text)!
  const stamp = engineMark(parseBody(original)!)
  if (stamp === undefined) return text
  let marks = countMarks(body)
  for (const { content } of body.messages) {
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (marks >= 5) return JSON.stringify(body)
      if (block && typeof block === 'object' && !Array.isArray(block) && !Object.hasOwn(block, 'cache_control')) {
        block.cache_control = stamp
        marks++
      }
    }
  }
  return JSON.stringify(body)
}
