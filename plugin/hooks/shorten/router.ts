// Ported result router; modified for contextmon.
import { type Limits, isFileView, passesGain, within } from './cut'
import { peel, viewsFiles } from './commands'
import type { ShortenOptions } from './options'
import { namesFile, readsSaved } from './shape'
import { structuredCut } from './structured'

/** One tool result: `command` is the Bash command that printed it (none for another tool). */
export type ShortenInput = { text: string; savedAt: string; limits: Limits; command?: string; isError: boolean; tool: string }

/** The cut a result took, used for per-kind accounting. */
type Cut = 'json-min' | 'json-table'

type Found = { text: string; cut: Cut }
type Step = { run: () => Found | undefined }

/** The cuts `input` may take, in order; none means it passes whole. */
export function plan(input: ShortenInput, opts: ShortenOptions): Step[] {
  const { text, savedAt, limits, command } = input
  if (!opts.structured || input.isError || input.tool === 'Read' || within(text, limits) || text.trimStart().startsWith('<persisted-output>')) return []
  // A read of a saved result is how the model gets its data back: never cut again, whatever its shape (Review Focus 3).
  if (command !== undefined && readsSaved(command)) return []
  const inner = command === undefined ? undefined : peel(command, opts.wrappers)
  if (command !== undefined && (isFileView(inner ?? command) || viewsFiles(command))) return []
  if (command !== undefined && namesFile(inner ?? command)) return []
  return [{ run: () => structuredCut(text, savedAt, limits, opts) }]
}

/** First planned cut that meets the minimum gain wins. */
export function routeSteps(input: ShortenInput, opts: ShortenOptions, steps: Step[]): Found | undefined {
  for (const { run } of steps) {
    const found = run()
    if (found !== undefined && passesGain(found.text, input.text, opts.minGain)) return found
  }
  return undefined
}
