import type { EngineInterface, On, SessionAppendInput } from 'claude-code'

import { estimateChars } from '../body'
import { claudeDir, readConfig, RUN, SHORTEN_SWITCHES } from '../config'
import { logError, logEvent } from '../events'
import { sessionId } from '../prunestate'
import { addShortened } from '../saved'
import { shortenTool, textOf } from './cut'
import { gzipRatio } from './gzip'
import { optionsOf } from './options'
import { Recovery } from './recovery'
import { replCut } from './repl'
import { type Cut, gzipWanted, plan, routeSteps } from './router'

const commands = new Map<string, string>()
const exempt = new Map<string, boolean>()
const recovery = new Recovery()

async function recovered($: EngineInterface, agent: string, text: string) {
  for (const kind of recovery.read(agent, text)) {
    await addShortened($, kind, { recovered: 1 })
    await logEvent($, 'shorten-read', 0, kind, agent)
  }
}

async function shorten($: EngineInterface, e: SessionAppendInput) {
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
  if (!results.length || e.origin.kind !== 'tool') return e
  const tool = e.origin.tool
  const repl = tool === 'REPL' || tool === 'Poll'
  if (!repl && !shortenTool(tool)) return e
  const cfg = await readConfig($)
  if (repl ? !cfg.shortenRepl || exempt.get(agent) : !SHORTEN_SWITCHES.some(key => cfg[key])) return e
  const opts = optionsOf(cfg)
  const limits = { chars: cfg.shortenMinChars, lines: cfg.shortenMinLines }
  const dir = `${await claudeDir($)}/contextmon/shorten/${await sessionId($)}`
  const cuts = []
  for (const { block, i, id, command } of results) {
    if (e.origin.tool === 'Bash' && (!command || command.includes(dir + '/'))) continue
    const text = textOf(block.content)
    if (text === undefined) continue
    const savedAt = dir + '/' + id + '.txt'
    let cut: { text: string; cut: Cut } | undefined
    if (repl) {
      const result = replCut(text, cfg.shortenReplChars, savedAt, tool === 'Poll')
      if (result !== undefined) cut = { text: result, cut: 'repl' }
    } else {
      const input = { text, savedAt, limits, command, tool: e.origin.tool, isError: block.is_error === true }
      const steps = plan(input, opts)
      cut = routeSteps(input, opts, steps, gzipWanted(steps, opts) ? await gzipRatio($, text) : undefined)
    }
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
    content[i] = { ...content[i]!, content: text }
    const tokens = estimateChars(before - text.length)
    await addShortened($, cut, { count: 1, before, after: text.length, tokens })
    await logEvent($, 'shorten', tokens, cut, agent)
    recovery.cut(agent, savedAt, cut)
  }
  return { ...e, message: { ...e.message, content } }
}

export function registerShorten(on: On): void {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.tool_use_id !== undefined) {
      commands.set(e.tool_use_id, e.command)
      if (commands.size > 500) commands.delete(commands.keys().next().value!)
    }
    await recovered($, e.agentId ?? 'main', e.command)
    return next(e)
  })
  on('tool.call', { tool: 'REPL' }, async ($, e, next) => {
    const agent = e.agentId ?? 'main'
    // shortcut: the exemption ends at the agent's next REPL call, so a read-back delivered after it can take the cut again; count owed read-backs when the event log shows 1 file cut 2 times.
    exempt.set(agent, /\/contextmon\/(shorten|prune)\//.test(e.code))
    if (exempt.size > 500) exempt.delete(exempt.keys().next().value!)
    await recovered($, agent, e.code)
    return next(e)
  })
  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    await recovered($, e.agentId ?? 'main', e.file_path)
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
