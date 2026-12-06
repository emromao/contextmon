// Ported result router; modified for contextmon.
import { type Limits, genericCut, grepCut, isFileView, passesGain, within } from './cut'
import { commandCut, FAILURE_SAFE, familyOf, type Family, peel, viewsFiles } from './commands'
import { diffCut } from './diff'
import { logCut } from './log'
import type { ShortenOptions } from './options'
import { pathsCut } from './paths'
import { isStructured, namesFile, readsSaved, shapeOf } from './shape'
import { structuredCut } from './structured'

/** One tool result: `command` is the Bash command that printed it (none for another tool). */
export type ShortenInput = { text: string; savedAt: string; limits: Limits; command?: string; isError: boolean; tool: string }

/** The cut a result took, used for per-kind accounting. */
export type Cut = 'repl' | 'generic' | 'grep' | 'json-min' | 'json-table' | 'structured-outline' | 'log' | 'diff' | 'paths' | `cmd:${Family}`

type Found = { text: string; cut: Cut }
export type Step = { name: Cut | 'structured'; run: (gzipRatio?: number) => Found | undefined }

const step = (name: Cut, make: (gzipRatio?: number) => string | undefined): Step => ({
  name,
  run: gzipRatio => {
    const text = make(gzipRatio)
    return text === undefined ? undefined : { text, cut: name }
  },
})

/** The cuts `input` may take, in order; none means it passes whole. */
export function plan(input: ShortenInput, opts: ShortenOptions): Step[] {
  const { text, savedAt, limits, command } = input
  if (input.tool === 'Read' || text.trimStart().startsWith('<persisted-output>') || within(text, limits)) return []
  // A read of a saved result is how the model gets its data back: never cut again, whatever its shape (Review Focus 3).
  if (command !== undefined && readsSaved(command)) return []
  const inner = command === undefined ? undefined : peel(command, opts.wrappers)
  const family = inner === undefined ? undefined : familyOf(inner)
  const filter = opts.commands && family !== undefined && opts.commandFamilies.includes(family) ? [step(`cmd:${family}`, ratio => commandCut(family, text, savedAt, limits, opts, ratio))] : []
  if (input.isError) return family !== undefined && FAILURE_SAFE.has(family) ? filter : []
  const shape = shapeOf(text, inner ?? command)
  const log = step('log', ratio => logCut(text, savedAt, limits, opts, ratio))
  if (command !== undefined && (isFileView(inner ?? command) || viewsFiles(command))) return opts.logs && opts.logFileViews && shape === 'log' ? [log] : []
  if (opts.structured && isStructured(shape)) {
    return command !== undefined && namesFile(inner ?? command) ? [] : [{ name: 'structured', run: () => structuredCut(shape, text, savedAt, limits, opts) }]
  }
  const byShape =
    shape === 'diff' && opts.diffs ? [step('diff', () => diffCut(text, savedAt, limits, opts))]
    : shape === 'log' && opts.logs ? [log]
    : shape === 'paths' && opts.paths ? [step('paths', () => pathsCut(text, savedAt, limits))]
    : []
  const steps = [...filter, ...byShape]
  if (opts.grep && shape === 'grep') steps.push(step('grep', () => grepCut(text.split('\n').filter(line => line !== ''), savedAt, limits, opts)))
  else if (opts.generic) steps.push(step('generic', () => genericCut(text.split('\n'), savedAt, opts)))
  return steps
}

/** First planned cut that meets the minimum gain wins. */
export function routeSteps(input: ShortenInput, opts: ShortenOptions, steps: Step[], gzipRatio?: number): Found | undefined {
  for (const { run } of steps) {
    const found = run(gzipRatio)
    if (found !== undefined && passesGain(found.text, input.text, opts.minGain)) return found
  }
  return undefined
}

/** Whether the route on `steps` can reach the log cut or the logs filter, and Log gzip is on. */
export function gzipWanted(steps: readonly Step[], opts: ShortenOptions): boolean {
  return opts.logGzip && steps.some(({ name }) => name === 'log' || name === 'cmd:logs')
}
