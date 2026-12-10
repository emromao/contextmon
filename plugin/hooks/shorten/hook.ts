import type { EngineInterface, On, SessionAppendInput } from 'claude-code'

import { estimateChars } from '../body'
import { claudeDir, readConfig, RUN, SHORTEN_SWITCHES } from '../config'
import { logError, logEvent } from '../events'
import { sessionId } from '../prunestate'
import { streamPrice } from '../cache'
import { addSaved, addShortened } from '../saved'
import { shortenTool, textOf } from './cut'
import { optionsOf } from './options'
import { Recovery } from './recovery'
import { plan, routeSteps } from './router'

const commands = new Map<string, string>()
const recovery = new Recovery()

// The cut text would have been written to the cache once; later reads of it are left out, so this reads low.
const writePrice = (agentId?: string) => agentId !== undefined ? streamPrice(agentId).write5m : streamPrice().write1h

async function recovered($: EngineInterface, agentId: string | undefined, text: string) {
  const agent = agentId ?? 'main', sub = agentId !== undefined
  for (const { kind, tokens } of recovery.read(agent, text)) {
    await addShortened($, kind, { recovered: 1 })
    await addSaved($, { shortBack: tokens * writePrice(agentId) }, sub)
    await logEvent($, 'shorten-read', 0, kind, agent)
  }
}

export async function shorten($: EngineInterface, e: SessionAppendInput) {
  const agent = e.agentId ?? 'main'
  const results = e.message.content.flatMap((block, i) => {
    if (block.type !== 'tool_result') return []
    recovery.result(agent)
    const id = block.tool_use_id
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return []
    const command = commands.get(id)
    commands.delete(id)
    return [{ block, i, id, command }]
  })
  if (!results.length || e.origin.kind !== 'tool' || !shortenTool(e.origin.tool)) return e
  const cfg = await readConfig($)
  if (!SHORTEN_SWITCHES.some(key => cfg[key])) return e
  const opts = optionsOf(cfg)
  const limits = { chars: cfg.shortenMinChars, lines: cfg.shortenMinLines }
  const dir = `${await claudeDir($)}/contextmon/shorten/${await sessionId($)}`
  const cuts = []
  for (const { block, i, id, command } of results) {
    if (e.origin.tool === 'Bash' && (!command || command.includes(dir + '/'))) continue
    const text = textOf(block.content)
    if (text === undefined) continue
    const savedAt = dir + '/' + id + '.txt'
    const input = { text, savedAt, limits, command, tool: e.origin.tool, isError: block.is_error === true }
    const steps = plan(input, opts)
    const cut = routeSteps(input, opts, steps)
    if (!cut) continue
    if (!cuts.length) {
      const made = await $.process.run(['mkdir', '-p', '-m', '700', '--', dir], RUN)
      if (made.exitCode !== 0) throw new Error('could not create the shorten directory')
    }
    // Never replace the full text behind an earlier cut, even if a tool id repeats.
    if (!(await $.fs.write(savedAt, text, { ifVersion: 0 })).isSet) continue
    cuts.push({ ...cut, i, savedAt, before: text.length })
  }
  if (!cuts.length) return e
  const content = [...e.message.content]
  for (const { cut, text, i, savedAt, before } of cuts) {
    const block = content[i]!
    const parts = block.content
    content[i] = { ...block, content: Array.isArray(parts) && parts.length === 1 ? [{ ...parts[0], text }] : text }
    const tokens = estimateChars(before - text.length)
    await addShortened($, cut, { count: 1, before, after: text.length, tokens })
    await addSaved($, { short: tokens * writePrice(e.agentId) }, e.agentId !== undefined)
    await logEvent($, 'shorten', tokens, cut, agent)
    recovery.cut(agent, savedAt, cut, estimateChars(before))
  }
  return { ...e, message: { ...e.message, content } }
}

export function registerShorten(on: On): void {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.tool_use_id !== undefined) {
      commands.set(e.tool_use_id, e.command)
      if (commands.size > 500) commands.delete(commands.keys().next().value!)
    }
    await recovered($, e.agentId, e.command)
    return next(e)
  })
  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    await recovered($, e.agentId, e.file_path)
    return next(e)
  })

  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    const row = await shorten($, e).catch((err: unknown) => {
      logError($, `contextmon: shorten: ${err}`)
      return e
    })
    return next(row)
  }).catch(($, e, next) => {
    logError($, `contextmon: shorten: ${next.error.message ?? next.error.kind}`)
    return next(e)
  })
}
