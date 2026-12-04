// Path grouping: a Glob list or find output (one path on each line) as one `dir/ (N): a, b, c` line per
// folder, a path with no folder as `(N): a`. Every name is listed while the grouped text fits the bars, so
// it is lossless (the router's minGain step judges its size); over them each folder keeps its first 20 names
// and `+K more`, and when that is still over the bars or not shorter than the input the cut declines.
// Pure and deterministic.
import type { Limits } from './cut'

const PER_FOLDER = 20

/** The paths grouped by folder; undefined with no path, a name holding ", " (the list would not rebuild), or a
 * 20-per-folder text over the bars or not shorter than the input (a declined cut lets the router fall through). */
export function pathsCut(text: string, savedAt: string, limits: Limits): string | undefined {
  const folders = new Map<string, string[]>()
  let total = 0
  for (const raw of text.split('\n')) {
    const path = raw.replace(/\r$/, '')
    if (path === '') continue
    const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1
    const name = path.slice(cut)
    if (name.includes(', ')) return undefined
    const dir = path.slice(0, cut)
    const names = folders.get(dir)
    if (names) names.push(name)
    else folders.set(dir, [name])
    total++
  }
  if (total === 0) return undefined

  const group = (max: number) =>
    [...folders].map(([dir, names]) => {
      const more = names.length > max ? [`+${names.length - max} more`] : []
      return `${dir === '' ? '' : `${dir} `}(${names.length}): ${[...names.slice(0, max), ...more].join(', ')}`
    })
  const fits = (slim: string) => slim.split('\n').length <= limits.lines && slim.length <= limits.chars
  const whole = [`[shortened: paths grouped by folder, all ${total} listed; also in ${savedAt}]`, '', ...group(Infinity)].join('\n')
  if (fits(whole)) return whole

  const shown = [...folders.values()].reduce((n, names) => n + Math.min(PER_FOLDER, names.length), 0)
  const note = `[shortened: paths grouped by folder, ${shown}/${total} listed (first ${PER_FOLDER} per folder); all ${total} in ${savedAt}]`
  const slim = [note, '', ...group(PER_FOLDER)].join('\n')
  return fits(slim) && slim.length < text.length ? slim : undefined
}
