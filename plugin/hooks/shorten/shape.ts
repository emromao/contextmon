// What a tool result is, read from its text and the command that printed it, so the output diet can
// choose a cut that keeps its meaning. Structured data needs a strong signal: text that only looks like
// key-value lines (ansible `ok: [host]`, `kubectl describe`, `systemctl status`, `git log` headers) never
// counts, and a weak look falls through to the next check. Pure: the same text and command give the same shape.

export type Shape = 'json' | 'yaml' | 'toml' | 'ini' | 'env' | 'xml' | 'pem' | 'base64' | 'csv' | 'diff' | 'log' | 'doc' | 'paths' | 'grep' | 'other'

const STRUCTURED: ReadonlySet<Shape> = new Set<Shape>(['json', 'yaml', 'toml', 'ini', 'env', 'xml', 'pem', 'base64', 'csv'])

/** Whether a shape is data the diet must never cut by lines: json, yaml, toml, ini, env, xml, pem, base64, csv. */
export const isStructured = (s: Shape): boolean => STRUCTURED.has(s)

/**
 * A shell command as segments (split at an unquoted |, &, ;, newline, parenthesis or backtick) of words, with
 * quotes and backslashes resolved. An output redirection (`2>&1`, `>out`) is dropped with its target; an input
 * one (`< in`) keeps its file as a word, since the program reads it. Not a shell parser: enough to find each
 * program and its arguments.
 */
function segments(command: string): string[][] {
  const out: string[][] = [[]]
  let word: string | undefined
  let quote = ''
  let target = false
  const end = () => {
    if (word !== undefined && !target) out[out.length - 1]!.push(word)
    else if (word !== undefined) target = false
    word = undefined
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    // A backslash escapes any character outside quotes; inside double quotes only before $, `, " or a backslash.
    if (c === '\\' && (quote === '' || (quote === '"' && /[$`"\\]/.test(command[i + 1] ?? '')))) word = (word ?? '') + (command[++i] ?? '')
    else if (quote !== '') {
      if (c === quote) quote = ''
      else word = (word ?? '') + c
    } else if (c === "'" || c === '"') {
      quote = c
      word ??= ''
    } else if (c === '>') {
      if (word !== undefined && /^\d+$/.test(word)) word = undefined // the 2 of 2>
      end()
      while (/[>&|]/.test(command[i + 1] ?? '')) i++
      target = true
    } else if (c === '<') {
      end()
      // 2 or more `<` is a heredoc: its delimiter word is a target, not an argument; a single `<` keeps its file as a word.
      while (command[i + 1] === '<') {
        i++
        target = true
      }
    } else if ('|&;\n()`'.includes(c)) {
      end()
      target = false
      out.push([])
    } else if (c === ' ' || c === '\t' || c === '\r') end()
    else word = (word ?? '') + c
  }
  end()
  return out.filter(words => words.length > 0)
}

/** A program word's last path part (`/usr/bin/jq` -> `jq`). */
const program = (word: string): string => word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1)

// Programs that print a file as it is, or a slice of it: only their file name says what the text is.
const PURE_READERS: ReadonlySet<string> = new Set(['cat', 'head', 'tail', 'less', 'more', 'nl', 'sed', 'yq', 'jq'])
const FILE_SHAPE: Readonly<Record<string, Shape>> = { yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'ini', env: 'env', xml: 'xml' }

/** The shape a pure reader's file name gives (`cat deploy.yml`): one program, no chain; any other program gives none. */
function fileShape(command: string): Shape | undefined {
  const all = segments(command)
  if (all.length !== 1 || !PURE_READERS.has(program(all[0]![0]!))) return undefined
  for (const arg of all[0]!.slice(1)) {
    const ext = /\.(ya?ml|toml|ini|env|xml)$/i.exec(arg)?.[1]
    if (ext !== undefined && !arg.startsWith('-')) return FILE_SHAPE[ext.toLowerCase()]
  }
  return undefined
}

// Programs that read a file named in their arguments; jq, yq and sed take their filter or script first.
const FILE_READERS: ReadonlySet<string> = new Set(['jq', 'yq', 'cat', 'head', 'tail', 'sed', 'less'])
const SCRIPTED: ReadonlySet<string> = new Set(['jq', 'yq', 'sed'])
const DATA_FILE = /\.(json|ya?ml|toml|csv|xml|env|ini)$/i
const isSaved = (word: string) => /(^|[\\/])tool-results[\\/]/.test(word) && !word.includes('://')

const isScript = (word: string) => ['node', 'python3'].includes(program(word))

/**
 * Whether the command reads a tool result Claude Code or the diet saved (a path inside a `tool-results`
 * folder; for `node` and `python3` never the script itself), whatever shape it prints: `jq -c '.[]'` of a
 * saved file prints a log, `jq '.items[]'` other text. The router passes such a result whole (Review Focus 3).
 */
export function readsSaved(command: string): boolean {
  return segments(command).some(([name, ...args]) => (isScript(name!) ? args.slice(1) : [name!, ...args]).some(isSaved))
}

/**
 * Whether the command reads a file on disk, so its output is a file the model already has: `jq`, `yq`, `cat`,
 * `head`, `tail`, `sed` or `less` with a path argument, `node` or `python3` with a later data-file argument
 * (never the script itself), or any path inside a `tool-results` folder (readsSaved).
 */
export function namesFile(command: string): boolean {
  if (readsSaved(command)) return true
  return segments(command).some(([name, ...args]) => {
    const prog = program(name!)
    if (isScript(name!)) return args.slice(1).some(arg => DATA_FILE.test(arg))
    if (!FILE_READERS.has(prog)) return false
    // An option, a number (head -n 40) and the name and value of jq's --arg name no file.
    const plain: string[] = []
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (prog === 'jq' && (arg === '--arg' || arg === '--argjson')) i += 2
      else if (!arg.startsWith('-') && !/^\+?\d+$/.test(arg)) plain.push(arg)
    }
    if (prog === 'yq' && /^(e|eval|ea|eval-all)$/.test(plain[0] ?? '')) plain.shift()
    return plain.length > (SCRIPTED.has(prog) ? 1 : 0)
  })
}

// An object or array that JSON.parse takes; a bare number or string is no data.
function parses(text: string): boolean {
  if (!/^[ \t\r\n]*[[{]/.test(text)) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

const SHORT_LINE = 200

/** Where the JSON sits in a tool result: prefix + body + suffix is the text, and JSON.parse takes the body. */
export interface JsonBody {
  prefix: string
  body: string
  suffix: string
}

/** The JSON in `rest` whole, with a 3-digit status glued after its last } or ], or minus one short non-JSON first or last line. */
function around(prefix: string, rest: string): JsonBody | undefined {
  if (parses(rest)) return { prefix, body: rest, suffix: '' }
  const glued = /[}\]]\d{3}\s*$/.exec(rest)
  if (glued !== null && parses(rest.slice(0, glued.index + 1))) return { prefix, body: rest.slice(0, glued.index + 1), suffix: rest.slice(glued.index + 1) }
  const t = rest.trimEnd()
  const first = t.indexOf('\n')
  if (first < 0) return undefined
  const last = t.lastIndexOf('\n')
  const dropped = (line: string) => line.length <= SHORT_LINE && line.trim() !== '' && !parses(line)
  if (dropped(t.slice(0, first)) && parses(rest.slice(first + 1))) return { prefix: prefix + rest.slice(0, first + 1), body: rest.slice(first + 1), suffix: '' }
  if (dropped(t.slice(last + 1)) && parses(t.slice(0, last))) return { prefix, body: rest.slice(0, last), suffix: rest.slice(last) }
  return undefined
}

// curl -L follows 50 redirects at most by default: 51 header blocks. The cap bounds the work on a text made of header blocks.
const HEADER_BLOCKS_MAX = 51

/**
 * The JSON of a tool result, or undefined when it holds none: the whole text, or without a curl status (one
 * short line before or after, or 3 digits glued after the closing } or ]), or after the header blocks that
 * `curl -i` and `-iL` print (each from an `HTTP/x NNN` line to its blank line). The minify and
 * the router both read the body through this, and print prefix and suffix verbatim.
 */
export function jsonBody(text: string): JsonBody | undefined {
  let prefix = /^[ \t\r\n]*\n/.exec(text)?.[0] ?? ''
  let rest = text.slice(prefix.length)
  for (let blocks = 0; ; blocks++) {
    const found = around(prefix, rest)
    if (found !== undefined) return found
    const end = blocks < HEADER_BLOCKS_MAX && /^HTTP\/[\d.]+ \d{3}/.test(rest) ? /\n\r?\n/.exec(rest) : null
    if (end === null) return undefined
    prefix += rest.slice(0, end.index + end[0].length)
    rest = rest.slice(end.index + end[0].length)
  }
}

const HUNK = /^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/m
const HEADING = /^#{1,6}[ \t]+\S/
const SUB_HEADING = /^#{2,4}[ \t]/
const FENCE_END = /^(---|\.\.\.)\s*$/
const YAML_START = /^---\s*$/
const API_VERSION = /^apiVersion:(\s|$)/
// No prose: blank, indented, a # line, a '- ' item, a --- or ... document marker, or a key line.
const NOT_PROSE = /^(\s|$|#|- |(---|\.\.\.)\s*$)|^[\w.-]+:(\s|$)/

/**
 * A Markdown page: 3 or more headings after a blank line or at the start, one of them ## to ####, no shebang.
 * Under front matter the body also needs one prose line (ruling): YAML whose ## lines are comments has none,
 * and YAML is never line-cut.
 */
function isDoc(lines: string[]): boolean {
  if (lines[0]!.startsWith('#!') || API_VERSION.test(lines[0]!)) return false
  // Front matter: the body starts after its closing line. A --- with none is YAML whose ## lines are comments.
  const fenced = YAML_START.test(lines[0]!)
  const close = fenced ? lines.findIndex((line, i) => i > 0 && FENCE_END.test(line)) : -1
  if (fenced && close < 0) return false
  const body = lines.slice(close + 1)
  const heads = body.filter((line, i) => HEADING.test(line) && (i === 0 || body[i - 1]!.trim() === ''))
  return heads.length >= 3 && heads.some(head => SUB_HEADING.test(head)) && (!fenced || body.some(line => !NOT_PROSE.test(line)))
}

const SECTION = /^\[\[?[\w.\- "']+\]\]?\s*$/
const KEY_VALUE = /^\s*("[^"]*"|[\w.\-]+)\s*=\s*(.*)$/
const TOML_VALUE = /^("|'|[+-]?\d|true\b|false\b|\[|\{|[+-]?(inf|nan)\b)/

/** The shape the text's first line proves: YAML, XML, PEM, or a [section] then key = value (TOML or INI). */
function startShape(lines: string[]): Shape | undefined {
  const first = lines[0]!
  if (YAML_START.test(first) || API_VERSION.test(first)) return 'yaml'
  if (/^<\?xml[\s?]/.test(first)) return 'xml'
  if (/^-----BEGIN [A-Z0-9 ]+-----\s*$/.test(first)) return 'pem'
  if (!SECTION.test(first)) return undefined
  const next = lines.slice(1).find(line => line.trim() !== '' && !/^\s*[#;]/.test(line))
  if (next === undefined || !KEY_VALUE.test(next)) return undefined
  const toml = lines.every(line => {
    const value = KEY_VALUE.exec(line)?.[2]
    return value === undefined || TOML_VALUE.test(value)
  })
  return toml ? 'toml' : 'ini'
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** Wrapped base64: every line of its alphabet, all but the last of one width of 60 or more, both letter cases. */
function isBase64(found: string[], text: string): boolean {
  const width = found[0]!.length
  if (width < 60 || !/[a-z]/.test(text) || !/[A-Z]/.test(text)) return false
  return found.every((line, i) => BASE64.test(line) && (i === found.length - 1 ? line.length <= width : line.length === width))
}

const TIME = /\d{1,2}:\d{2}:\d{2}/
const LEVEL = /\b(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRIT|CRITICAL|PANIC|SEVERE)\b|\blevel=\w|"(level|severity)"\s*:/
const STACK = /^\s+at [\w$.<>/]+[.(]|^Caused by: |^\s+\.\.\. \d+ (more|common frames omitted)|^Traceback \(most recent call last\):|^\s+File ".+", line \d+/

const fieldCount = (line: string, sep: string) => {
  let n = 1
  let quoted = false
  for (const c of line) {
    if (c === '"') quoted = !quoted
    else if (c === sep && !quoted) n++
  }
  return n
}

/**
 * CSV or TSV: 3 or more fields on the header line and the same count on each of 3 or more lines. A header with
 * a clock time or a level word is a log line whose messages happen to hold the same commas.
 */
function isCsv(found: string[]): boolean {
  if (found.length < 3 || TIME.test(found[0]!) || LEVEL.test(found[0]!)) return false
  const sep = (found[0]!.match(/\t/g)?.length ?? 0) >= 2 ? '\t' : ','
  const n = fieldCount(found[0]!, sep)
  return n >= 3 && found.every(line => fieldCount(line, sep) === n)
}

// grep -n's `path:line:match`; a log line's clock time (Nov 03 10:00:12, 2026-11-03T10:00:12) would read as path:line.
const GREP_LINE = /^[^\s:]+:\d+:/
const CLOCK = /^\S*\d{2}:\d{2}:\d{2}/
const isGrepLine = (line: string) => GREP_LINE.test(line) && !CLOCK.test(line)

// One path on each line: absolute, ./, ../, ~/ or a drive (spaces allowed), or a bare a/b with no space; never a colon after the drive.
const PATH_LINE = /^(?:(?:[A-Za-z]:)?[\\/]|\.{1,2}[\\/]|~[\\/])[^\t:]*$|^\.$|^[\w@.+\-]+[\\/][^\s:]*$/

/** A log: half or more of its lines carry a time near the start, a level word, or a stack-trace frame. */
function isLog(found: string[]): boolean {
  if (found.length < 3) return false
  let hits = 0
  let pyFrame = false
  for (const line of found) {
    // A Python frame's source line is the indented line right after it.
    if (TIME.test(line.slice(0, 40)) || LEVEL.test(line) || STACK.test(line) || (pyFrame && /^\s/.test(line))) hits++
    pyFrame = /^\s+File ".+", line \d+/.test(line)
  }
  return hits * 2 >= found.length
}

/**
 * The shape of a tool result. `command` is the Bash command that printed it, after the router peels its
 * wrappers (diet/commands.ts peel); a raw command still works, a wrapper only hides a reader's file name.
 * JSON is what jsonBody finds; JSON Lines go to the log cut; a file name marks YAML, TOML, INI, .env or XML
 * only after a pure reader (cat, head, tail, less, more, nl, sed, yq, jq), else the text's own start decides.
 */
export function shapeOf(text: string, command?: string): Shape {
  const head = text.replace(/^\s*\n/, '')
  const lines = head.trimEnd().split('\n')
  const found = lines.map(line => line.replace(/\r$/, '')).filter(line => line.trim() !== '')
  if (found.length === 0) return 'other'
  if (jsonBody(text) !== undefined) return 'json'
  if (found.length >= 2 && found.every(line => /^\s*\{/.test(line) && parses(line))) return 'log'
  // Hunk lines make a diff before any YAML check: diff -u output starts with `--- a/x`.
  if (HUNK.test(head)) return 'diff'
  const named = command === undefined ? undefined : fileShape(command)
  if (named !== undefined) return named
  if (isDoc(lines)) return 'doc'
  const start = startShape(lines)
  if (start !== undefined) return start
  const all = text.split('\n').filter(line => line !== '')
  if (all.every(isGrepLine)) return 'grep'
  if (isBase64(found, head)) return 'base64'
  if (isCsv(found)) return 'csv'
  if (found.length >= 2 && found.every(line => PATH_LINE.test(line))) return 'paths'
  if (isLog(found)) return 'log'
  return 'other'
}
