// The log sizer's repetition measure: the host's gzip (the deflate of zlib), since a hooks module has
// no Node and no WebAssembly, so no zlib of its own. One short process, only for a log over the bars.
import type { EngineInterface } from 'claude-code'

import { RUN } from '../config'

// A pipeline's status is wc's: without gzip, wc prints 0 and exits 0, so the missing gzip exits 127 first.
const GZIP_SIZE: readonly string[] = ['sh', '-c', 'command -v gzip >/dev/null 2>&1 || exit 127; gzip -1 -c | wc -c']

/**
 * gzip -1's size of `text` over its UTF-8 bytes; undefined when gzip is missing, fails, runs over 2 s or
 * prints no size that makes a ratio in (0, 1.5].
 */
export async function gzipRatio($: EngineInterface, text: string): Promise<number | undefined> {
  const bytes = new TextEncoder().encode(text).length
  const run = await $.process.run(GZIP_SIZE, { ...RUN, stdin: text, timeoutMs: 2000 }).catch(() => undefined)
  if (run?.exitCode !== 0) return undefined
  const ratio = Number(run.stdout.trim()) / bytes
  return Number.isFinite(ratio) && ratio > 0 && ratio <= 1.5 ? ratio : undefined
}
