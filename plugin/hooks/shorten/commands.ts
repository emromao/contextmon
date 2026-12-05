// The command filters: a known command's output with its noise taken out, the command found after peeling
// the wrappers around it (`cd x &&`, a `( … )` subshell, bash-parse's wrappers such as `env`, `timeout` and
// `sudo`, then `ssh` and extra wrapper programs). A failure-safe filter also runs on a failed result, so each one is a
// drop-list: it removes only the noise it names and keeps every other line, an indented continuation block
// (ansible's result_format = yaml) included. Pure: the router (router.ts) runs it.
import { commands } from './bash-parse'
import { FILE_VIEWS, type Limits, passesGain } from './cut'
import { diffCut } from './diff'
import { logCut } from './log'
import type { ShortenOptions } from './options'

export type Family = 'git-log' | 'git-diff' | 'git-net' | 'pytest' | 'lint' | 'ansible' | 'logs' | 'install'

/**
 * The families whose filter keeps every error line, so it runs on a failed result too: all but git-log, git-diff
 * and logs (the log cut samples error lines up to logLines, so a failed log result passes whole).
 */
export const FAILURE_SAFE: ReadonlySet<Family> = new Set<Family>(['git-net', 'pytest', 'lint', 'ansible', 'install'])

// --- Peeling

/**
 * The command inside its wrappers, as typed: bash-parse peels a `( … )`, assignments and the wrappers it knows
 * (env, timeout, sudo with its options, …); a leading `cd <dir>` goes; `ssh` or a program in `extraWrappers`
 * (matched on its basename) gives its last single-quoted argument, peeled again. Undefined when more than one
 * command is left (a pipe, `;`, `&&`, `||`, a `$( )`) or the command does not parse.
 */
export function peel(command: string, extraWrappers: readonly string[]): string | undefined {
  const all = commands(command, true)
  if (all === undefined) return undefined
  // A leading cd changes the folder, not what the command prints.
  while (all.length > 1 && all[0]!.name === 'cd') all.shift()
  if (all.length !== 1) return undefined
  const { name, args, text, raw = [] } = all[0]!
  if (name === 'ssh' || extraWrappers.includes(name)) {
    const k = raw.findLastIndex((word, i) => i > 0 && word.startsWith("'"))
    if (k > 0 && args[k - 1] !== undefined) return peel(args[k - 1]!, extraWrappers)
  }
  return text
}

// cd moves the folder, and echo and printf print the model's own separators: none of them prints file text.
const BETWEEN_VIEWS: readonly string[] = ['cd', 'echo', 'printf']

/**
 * Whether a line of several commands only views files: each command apart from `cd`, `echo` and `printf` is a file
 * view (`cd x; sed -n 1,40p a; echo ---; sed -n 1,40p b`, `cat a | head -50`). peel gives no command for such a line.
 * shortcut: `commands` leaves out a command whose name is an expansion (`"$tool"; cat a`), as peel does, so the output of
 * that command passes whole beside the view; count the unread names in `commands` when that output must take a cut.
 */
export function viewsFiles(command: string): boolean {
  const views = commands(command)?.filter(c => !BETWEEN_VIEWS.includes(c.name))
  return views !== undefined && views.length > 0 && views.every(c => FILE_VIEWS.includes(c.name))
}

// --- Families

// git log flags that print more than the commit header (a format, a patch, a stat): no git-log family,
// so a patch reaches the diff cut by its shape.
const GIT_LOG_SHAPE = /^(?:--oneline|--format|--pretty|-p|-u|--patch|--stat|--numstat|--shortstat|--name-only|--name-status|--raw|--graph|--summary|--dirstat|--cc)(?:=|$)|^-L/
const PYTHON = /^(?:python[\d.]*|py)$/

function gitFamily(args: readonly (string | undefined)[]): Family | undefined {
  let i = 0
  // git's own options before the subcommand; -C and -c take a value.
  while (i < args.length && args[i]?.startsWith('-')) i += /^-[Cc]$/.test(args[i]!) ? 2 : 1
  const [sub, ...rest] = args.slice(i)
  if (sub === 'log') return rest.some(arg => arg !== undefined && GIT_LOG_SHAPE.test(arg)) ? undefined : 'git-log'
  if (sub === 'show' || sub === 'diff') return 'git-diff'
  return ['fetch', 'pull', 'push', 'clone'].includes(sub ?? '') ? 'git-net' : undefined
}

/** The family of a peeled command (peel), undefined for a command no filter knows. pytest matched on the program's basename. */
export function familyOf(inner: string): Family | undefined {
  const all = commands(inner)
  if (all?.length !== 1) return undefined
  const { name: prog, args } = all[0]!
  const [a, b, c] = args
  if (prog === 'git') return gitFamily(args)
  if (['pytest', 'py.test'].includes(prog) || (PYTHON.test(prog) && a === '-m' && b === 'pytest') || (prog === 'uv' && a === 'run' && b === 'pytest')) return 'pytest'
  if ((prog === 'ruff' && a === 'check') || prog === 'shellcheck') return 'lint'
  if (prog === 'ansible-playbook') return 'ansible'
  if (prog === 'journalctl' || (['docker', 'kubectl'].includes(prog) && a === 'logs')) return 'logs'
  if (prog === 'npm' && ['install', 'i', 'ci', 'add'].includes(a ?? '')) return 'install'
  if ((/^pip[\d.]*$/.test(prog) && a === 'install') || (PYTHON.test(prog) && a === '-m' && b === 'pip' && c === 'install')) return 'install'
  return undefined
}

// --- Drop-lists: each names its noise; every other line stays

const blank = (line: string) => line.trim() === ''

// git's progress meters; a line of `\r` updates is progress when every piece is.
const GIT_PROGRESS = /^(?:remote: )?(?:(?:Enumerating|Counting|Compressing|Receiving|Writing|Unpacking) objects|Resolving deltas|Updating files|Checking out files|Filtering content): |^\s*\d{1,3}% \(\d+\/\d+\)/
const gitNet = (lines: readonly string[]) =>
  lines.map(line => {
    const pieces = line.split('\r').filter(piece => !blank(piece))
    return pieces.length > 0 && pieces.every(piece => GIT_PROGRESS.test(piece))
  })

// A section header (=== FAILURES ===, ___ test_x ___, --- Captured stdout ---) ends the run, and with it the progress lines.
const PYTEST_SECTION = /^(?:=+|_+|-+) \S.* (?:=+|_+|-+)$/
const PYTEST_PROGRESS = /^\S*(?:\.py|\/)\S* [.sxXFE]+(?: +\[ *\d+%\])?$|^[.sxXFE]+ +\[ *\d+%\]$/
const PYTEST_PASS = /^\S+::\S.* (?:PASSED|SKIPPED|XFAIL)\b.*\[ *\d+%\]$/
function pytest(lines: readonly string[]): boolean[] {
  const end = lines.findIndex(line => PYTEST_SECTION.test(line) && !line.includes(' test session starts '))
  return lines.map((line, i) => (end < 0 || i < end) && (PYTEST_PROGRESS.test(line) || PYTEST_PASS.test(line)))
}

// A payload-free result: `ok: [h]`, `skipping: [h]`, with a loop's `=> (item=x)`; a payload (`=> {…}`, `=> ` and an
// indented yaml block) keeps the line.
const ANSIBLE_QUIET = /^(?:ok|skipping): \[[^\]]+\](?: => \(item=.*\))? *$/
const ANSIBLE_TASK = /^(?:TASK|RUNNING HANDLER) \[.*\] \*{3,}\s*$/
const ANSIBLE_BANNER = /^(?:PLAY|TASK|RUNNING HANDLER)\b.* \*{3,}\s*$/
function ansible(lines: readonly string[]): boolean[] {
  const drop = lines.map((line, i) => ANSIBLE_QUIET.test(line) && !/^\s+\S/.test(lines[i + 1] ?? ''))
  // A task banner goes with its blank lines once every other line under it went.
  for (let start = 0; start < lines.length; start++) {
    if (!ANSIBLE_TASK.test(lines[start]!)) continue
    let end = start + 1
    while (end < lines.length && !ANSIBLE_BANNER.test(lines[end]!)) end++
    const under = Array.from({ length: end - start - 1 }, (_, k) => start + 1 + k)
    if (under.some(i => drop[i]) && under.every(i => drop[i] || blank(lines[i]!))) for (const i of [start, ...under]) drop[i] = true
    start = end - 1
  }
  return drop
}

// pip's resolver and download lines and its finished build steps (`... done`) at pip's own indent (0-2 spaces), its
// progress bars (3 or 5 spaces, under their Downloading line); npm's fetch and timing logs. A deeper line is a
// continuation block's (a subprocess's output) and stays.
const INSTALL_NOISE = /^ {0,2}(?:Collecting|Downloading|Using cached) \S|^ {1,2}\S.*\.\.\. done$|^ {0,5}[━╸╺]{2,}|^ {0,5}\|[█▉▊▋▌▍▎▏ ]*█|^npm (?:http fetch|timing) /
function install(lines: readonly string[]): boolean[] {
  // A failed build's subprocess output, `╰─> [N lines of output]` to `[end of output]`, stays whole.
  let inBlock = false
  return lines.map(line => {
    if (/╰─> \[\d+ lines? of output\]/.test(line)) inBlock = true
    else if (inBlock && line.trim() === '[end of output]') return (inBlock = false)
    return !inBlock && INSTALL_NOISE.test(line)
  })
}

const DROPS: Readonly<Record<'git-net' | 'pytest' | 'ansible' | 'install', readonly [string, (lines: readonly string[]) => boolean[]]>> = {
  'git-net': ['progress lines', gitNet],
  pytest: ['pass dots and progress lines', pytest],
  ansible: ['payload-free ok and skipping lines', ansible],
  install: ['download and progress lines', install],
}

/** The lines `drop` leaves, under a note; undefined when it drops none. */
function dropCut(family: Family, what: string, lines: readonly string[], drop: readonly boolean[], savedAt: string): string | undefined {
  const kept = lines.filter((_, i) => !drop[i])
  if (kept.length === lines.length) return undefined
  return `[shortened: ${family}, ${kept.length}/${lines.length} lines, ${what} dropped; all ${lines.length} in ${savedAt}]\n\n${kept.join('\n')}`
}

// --- Lint: grouped by rule code

type Hit = { at: string; code: string }
type Block = { start: number; end: number; hits: Hit[] }

const SC_HEAD = /^In (.+) line (\d+):$/
const SC_MARK = /^\s*\^.* (SC\d+) \(\w+\): /
const SC_END = /^For more information:$/
// ruff's concise line (and the head of its pre-0.12 full form), and the 0.12+ full form: `CODE msg` then ` --> file:line:col`.
const RUFF_LINE = /^(\S.*?):(\d+):\d+: ([A-Z]+\d+)\b/
const RUFF_CODE = /^([A-Z]+\d+)\b/
const RUFF_AT = /^\s*--> (.+?):(\d+):\d+$/
// A line under a pre-0.12 full-form head: its snippet (`  |`, `3 | code`) and `  = help:`.
const RUFF_UNDER = /^\s|^\d+ *\|/

/** Each lint hit's lines with its (file:line, code) pairs; a shellcheck block can hold several codes. */
function lintBlocks(lines: readonly string[]): Block[] {
  const atOf = (i: number) => (RUFF_CODE.test(lines[i]!) ? RUFF_AT.exec(lines[i + 1] ?? '') : null)
  const isHead = (i: number) => SC_HEAD.test(lines[i]!) || RUFF_LINE.test(lines[i]!) || atOf(i) !== null
  const blocks: Block[] = []
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!
    const sc = SC_HEAD.exec(line)
    const concise = RUFF_LINE.exec(line)
    const at = atOf(i)
    let end = i + 1
    let hits: Hit[] = []
    if (sc) {
      while (end < lines.length && !SC_HEAD.test(lines[end]!) && !SC_END.test(lines[end]!)) end++
      while (end > i + 1 && blank(lines[end - 1]!)) end--
      hits = lines.slice(i + 1, end).flatMap(l => {
        const mark = SC_MARK.exec(l)
        return mark ? [{ at: `${sc[1]}:${sc[2]}`, code: mark[1]! }] : []
      })
    } else if (concise) {
      while (end < lines.length && RUFF_UNDER.test(lines[end]!) && !isHead(end)) end++
      hits = [{ at: `${concise[1]}:${concise[2]}`, code: concise[3]! }]
    } else if (at) {
      end = i + 2
      while (end < lines.length && !blank(lines[end]!) && !isHead(end)) end++
      hits = [{ at: `${at[1]}:${at[2]}`, code: RUFF_CODE.exec(line)![1]! }]
    }
    if (hits.length > 0) blocks.push({ start: i, end, hits })
    i = hits.length > 0 ? end : i + 1
  }
  return blocks
}

/** Each rule code's first hit in full, then `CODE also at: file:line, …` for its other hits; every other line stays. */
function lintCut(lines: readonly string[], savedAt: string): string | undefined {
  const blocks = lintBlocks(lines)
  const first = new Map<string, Block>()
  for (const b of blocks) for (const hit of b.hits) if (!first.has(hit.code)) first.set(hit.code, b)
  const shown = new Set(first.values())
  const also = new Map<string, string[]>()
  let folded = 0
  for (const b of blocks.filter(one => !shown.has(one))) {
    folded += b.hits.length
    for (const hit of b.hits) also.set(hit.code, [...(also.get(hit.code) ?? []), hit.at])
  }
  if (folded === 0) return undefined
  const out: string[] = []
  for (let i = 0, next = 0; i < lines.length; ) {
    const b = blocks[next]
    if (b?.start === i) {
      next++
      if (shown.has(b)) out.push(...lines.slice(b.start, b.end))
      for (const [code, block] of first) if (block === b && also.has(code)) out.push(`${code} also at: ${also.get(code)!.join(', ')}`)
      i = b.end
    } else {
      // A folded hit leaves its blank separator: one blank line in a row is enough.
      if (!(blank(lines[i]!) && out.length > 0 && blank(out[out.length - 1]!))) out.push(lines[i]!)
      i++
    }
  }
  return `[shortened: lint, ${out.length}/${lines.length} lines, ${folded} hits as file:line lists; all ${lines.length} in ${savedAt}]\n\n${out.join('\n')}`
}

// --- git log: one line per commit

const COMMIT = /^commit ([0-9a-f]{7,40})\b/
const MONTHS = 'JanFebMarAprMayJunJulAugSepOctNovDec'

/** `Mon Nov 1 10:00:00 2026 +0000` (git's default) as 2026-11-01; an ISO date as its day; any other as it is. */
function shortDate(raw: string): string {
  const iso = /^\d{4}-\d{2}-\d{2}/.exec(raw)
  if (iso) return iso[0]
  const m = /^\w{3} (\w{3}) (\d{1,2}) \d{2}:\d{2}:\d{2} (\d{4})/.exec(raw)
  const month = m ? MONTHS.indexOf(m[1]!) : -1
  return m && month >= 0 && month % 3 === 0 ? `${m[3]}-${String(month / 3 + 1).padStart(2, '0')}-${m[2]!.padStart(2, '0')}` : raw
}

/** Short hash, date and subject of each commit; undefined for a line git log's default form has not (a stat, a graph, a note). */
function gitLogCut(lines: readonly string[], savedAt: string): string | undefined {
  const commits: Array<{ hash: string; date: string; subject?: string }> = []
  let header = false
  for (const line of lines) {
    const head = COMMIT.exec(line)
    const last = commits[commits.length - 1]
    if (head) {
      commits.push({ hash: head[1]!.slice(0, 7), date: '' })
      header = true
    } else if (last === undefined) {
      if (!blank(line)) return undefined
    } else if (header && /^(?:Merge|Author):/.test(line)) continue
    else if (header && line.startsWith('Date:')) last.date = shortDate(line.slice(5).trim())
    else if (line === '') header = false
    else if (!header && line.startsWith('    ')) last.subject ??= line.trim()
    else return undefined
  }
  if (commits.length === 0) return undefined
  const body = commits.map(c => [c.hash, c.date, c.subject].filter(part => part).join(' '))
  return `[shortened: git-log, ${commits.length} commits, one line each (hash, date, subject); all ${lines.length} lines in ${savedAt}]\n\n${body.join('\n')}`
}

/**
 * The filter of `family` on a command's output, undefined when it does not apply or is not `opts.minGain`%
 * smaller: git-log one line per commit, git-diff the diff cut, logs the log cut, lint grouped by rule code,
 * the others a drop-list. A drop-list or lint cut may stay over the bars: it never drops a line it does not name.
 */
export function commandCut(family: Family, text: string, savedAt: string, limits: Limits, opts: ShortenOptions, gzipRatio?: number): string | undefined {
  const lines = text.split('\n')
  const cut =
    family === 'git-log' ? gitLogCut(lines, savedAt)
    : family === 'git-diff' ? diffCut(text, savedAt, limits, opts)
    : family === 'logs' ? logCut(text, savedAt, limits, opts, gzipRatio)
    : family === 'lint' ? lintCut(lines, savedAt)
    : dropCut(family, DROPS[family][0], lines, DROPS[family][1](lines), savedAt)
  return cut !== undefined && passesGain(cut, text, opts.minGain) ? cut : undefined
}
