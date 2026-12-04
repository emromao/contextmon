// Ported from headroom smart_crusher/compaction/formatter.rs (commit 8d3e9e5), Apache License 2.0, Copyright headroomlabs-ai; modified for contextmon; see ../../../THIRD-PARTY.md.
// Only the table form (tableOf, cell, ambiguous) is ported: headroom's `[N]{cols}` declaration and CSV cell
// quoting, and compactor.rs's entry rule (2 items or more, all objects), cut down to the lossless case of
// same-shape objects with scalar values and no type tags. The minify, the outlines and the CSV cut are independent.
//
// Structured data is never cut by lines: a JSON, YAML, TOML, INI, .env, XML, PEM, base64 or CSV result reaches
// the model whole, in a lossless form, or as an outline that names the saved file and holds none of its values,
// so the model never rebuilds a document from a cut copy. Pure: the same text, path, bars and options give the
// same string. The router (diet/router.ts) calls it for a structured shapeOf.
import { type Limits, within } from './cut'
import type { ShortenOptions } from './options'
import { isStructured, jsonBody, type Shape } from './shape'

export type StructuredCut = { text: string; cut: 'json-min' | 'json-table' | 'structured-outline' }

// An outline's lines, its note included (the spec's 60; the brief's 61 bound holds too).
const MAX_LINES = 60
const TABLE_GAIN = 0.15

const smaller = (slim: string, text: string, minGain: number) => slim.length <= text.length * (1 - minGain / 100)
const join = (...parts: string[]) => parts.filter(part => part !== '').join('\n')
// The first max-1 of `total` lines and a count, when there are more than max; `lines` may hold only the first max.
const cap = (lines: string[], total = lines.length, max = MAX_LINES - 1) =>
  total > max ? [...lines.slice(0, max - 1), `… ${total - max + 1} more entries`] : lines

/** The note and its lines, 60 in all; past the chars bar, the first lines that fit and a count. The note stays; no line is clipped. */
function fit(note: string, lines: string[], chars: number): string {
  const all = join(note, ...cap(lines))
  if (all.length <= chars) return all
  let size = `${note}\n… ${lines.length} more entries`.length
  let k = 0
  for (; k < Math.min(lines.length, MAX_LINES - 2) && size + 1 + lines[k]!.length <= chars; k++) size += 1 + lines[k]!.length
  return join(note, ...lines.slice(0, k), `… ${lines.length - k} more entries`)
}

/** The 1-based line of each offset in `text`; the offsets ascend. */
function linesAt(text: string, offsets: number[]): number[] {
  let line = 1
  let pos = 0
  return offsets.map(at => {
    for (; pos < at; pos++) if (text.charCodeAt(pos) === 10) line++
    return line
  })
}

// A string literal (unrolled, so the regex stays linear on a long one), or JSON whitespace between tokens.
const OUTSIDE_STRINGS = /("[^"\\]*(?:\\.[^"\\]*)*")|[ \t\n\r]+/g

/** The body minus every whitespace character outside its string literals. Never re-serialized: 1.50, a big integer and a duplicate key stay. */
const minify = (body: string) => body.replace(OUTSIDE_STRINGS, '$1')

type Scalar = string | number | boolean | null
const isScalar = (v: unknown): v is Scalar => v === null || ['string', 'number', 'boolean'].includes(typeof v)
const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const COLUMN = /^[\w.$@-]+$/

// headroom is_ambiguous_json_text: a string a reader could take for a JSON value.
function ambiguous(s: string): boolean {
  const t = s.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, '')
  return /^[[{"\-0-9]/.test(t) || ['true', 'false', 'null', 'NaN', 'Infinity'].includes(t)
}

// headroom json_scalar_to_csv: null, a boolean or a number bare; a string quoted ("" for ") when it is empty, holds
// a comma, a quote or a line break, or reads as a JSON value, or when it starts or ends with a space.
function cell(v: Scalar): string {
  if (typeof v !== 'string') return String(v)
  return v === '' || /[,"\n\r]|^\s|\s$/.test(v) || ambiguous(v) ? `"${v.replace(/"/g, '""')}"` : v
}

/**
 * headroom's table form: `[N]{col1,col2}:` and one CSV row per object. This cut keeps the lossless case only: 2 or more
 * objects with the same keys in the same order and scalar values, in a body JSON.stringify writes back as it is
 * (no big integer, 1.50, duplicate key, escape or key order it would change).
 */
function tableOf(body: string, min: string): string | undefined {
  const items: unknown = JSON.parse(body)
  if (!Array.isArray(items) || items.length < 2 || !isPlain(items[0])) return undefined
  const keys = Object.keys(items[0])
  const shape = keys.join('\n')
  const same = items.every(item => isPlain(item) && Object.keys(item).join('\n') === shape && Object.values(item).every(isScalar))
  if (keys.length === 0 || !keys.every(key => COLUMN.test(key)) || !same || JSON.stringify(items) !== min) return undefined
  return join(`[${items.length}]{${keys.join(',')}}:`, ...items.map(item => keys.map(key => cell(item[key] as Scalar)).join(',')))
}

/** JSON: the table or the minified body when it fits the bars and is minGain smaller; over the bars after that, the JSON passes whole. */
function jsonCut(text: string, savedAt: string, limits: Limits, opts: ShortenOptions): StructuredCut | undefined {
  const found = jsonBody(text)
  if (found === undefined) return undefined
  const { prefix, body, suffix } = found
  const min = minify(body)
  const table = opts.jsonTable ? tableOf(body, min) : undefined
  const forms: StructuredCut[] = []
  if (table !== undefined && table.length <= min.length * (1 - TABLE_GAIN)) {
    const note = `[shortened: a JSON array as a lossless table (a quoted cell is always a string); the JSON is in ${savedAt}]`
    forms.push({ text: join(note, prefix.trimEnd(), table, suffix.trim()), cut: 'json-table' })
  }
  if (opts.jsonMinify) forms.push({ text: prefix + min + suffix, cut: 'json-min' })
  const fit = forms.find(form => within(form.text, limits))
  if (fit !== undefined) return smaller(fit.text, text, opts.minGain) ? fit : undefined
  return undefined
}

const YAML_KEY = /^(- +)?([^\s#%-].*?)\s*:(\s|$)/
const SECTION_LINE = /^\s*(\[\[?[^\]\r\n]+\]\]?)/
const BARE_KEY = /^("[^"]*"|[\w.-]+)\s*=/
const ENV_KEY = /^(?:export\s+)?([A-Za-z_][\w.]*)=/

/** `line N: key` for each top-level YAML key or document marker, .env key, or TOML/INI section (and key before the first one). */
function keyLines(shape: Shape, text: string): string[] {
  const out: string[] = []
  let section = false
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '')
    let key: string | undefined
    if (shape === 'yaml') {
      const m = YAML_KEY.exec(line)
      key = /^---(\s|$)/.test(line) ? '---' : m !== null ? `${m[1] ? '- ' : ''}${m[2]}` : /^-(\s|$)/.test(line) ? '-' : undefined
    } else if (shape === 'env') key = ENV_KEY.exec(line)?.[1]
    else {
      key = SECTION_LINE.exec(line)?.[1]
      if (key !== undefined) section = true
      else if (!section) key = BARE_KEY.exec(line)?.[1]
    }
    if (key !== undefined) out.push(`line ${i + 1}: ${key}`)
  })
  return out
}

// shortcut: a > inside an attribute value ends its tag early, so the outline may name a wrong element; a real XML parser if that shows.
const XML_TAG = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[?!][^>]*>|<(\/?)([^\s/>]+)[^>]*?(\/?)>/g

/** `line N: <name>` for the XML root element and, indented, each of its children. */
function xmlLines(text: string): string[] {
  const at: number[] = []
  const names: string[] = []
  let depth = 0
  for (const m of text.matchAll(XML_TAG)) {
    if (m[2] === undefined) continue
    if (m[1] === '/') depth--
    else {
      if (depth <= 1) at.push(m.index!), names.push(`${depth === 1 ? '  ' : ''}<${m[2]}>`)
      if (m[3] !== '/') depth++
    }
  }
  return linesAt(text, at).map((n, k) => `line ${n}: ${names[k]}`)
}

const LABEL: Partial<Record<Shape, string>> = { yaml: 'YAML', toml: 'TOML', ini: 'INI', env: '.env', xml: 'XML' }
const TOLD: Partial<Record<Shape, string>> = {
  toml: 'top-level keys and sections',
  ini: 'top-level keys and sections',
  xml: 'the root element and its children',
}

/** YAML, TOML, INI, .env, XML: no lossless compaction (comments and order carry meaning), an outline with line numbers, within the chars bar. */
function outline(shape: Shape, text: string, savedAt: string, chars: number): StructuredCut | undefined {
  const found = shape === 'xml' ? xmlLines(text) : keyLines(shape, text)
  if (found.length === 0) return undefined
  const what = `${LABEL[shape]} outline (${TOLD[shape] ?? 'top-level keys'}, with their line numbers)`
  const note = `[shortened: ${what}; the whole document is in ${savedAt}. Read the lines you need; this outline is not the data.]`
  return { text: fit(note, found, chars), cut: 'structured-outline' }
}

/** PEM and base64: one line with the kind and the size. */
function blobLine(shape: Shape, text: string, savedAt: string): string {
  const kinds = [...text.matchAll(/^-----BEGIN ([A-Z0-9 ]+)-----/gm)].map(m => m[1]!)
  const what =
    shape === 'pem'
      ? `PEM ${kinds.join(', ')} (${kinds.length} block${kinds.length === 1 ? '' : 's'}), ${text.length} chars`
      : `base64, ${text.length} chars on ${text.trimEnd().split('\n').length} lines`
  return `[shortened: ${what}; the whole text is in ${savedAt}. Read the file; this line is not the data.]`
}

const HEAD_ROWS = 20
const TAIL_ROWS = 5

/** CSV or TSV, whole rows only: the header, the first 20 and the last 5 rows; a quoted field may span lines. */
function csvCut(text: string, savedAt: string): string | undefined {
  const records: string[] = []
  let open = false
  for (const line of text.replace(/^\s*\n/, '').trimEnd().split('\n')) {
    if (open) records[records.length - 1] += `\n${line}`
    else records.push(line)
    if ((line.match(/"/g)?.length ?? 0) % 2 === 1) open = !open
  }
  const [header, ...rows] = records
  const n = rows.length
  if (n <= HEAD_ROWS + TAIL_ROWS) return undefined
  const note = `[shortened: CSV, ${n} rows: the header, rows 1–${HEAD_ROWS} and ${n - TAIL_ROWS + 1}–${n} shown; all ${n} rows in ${savedAt}]`
  return [note, header!, ...rows.slice(0, HEAD_ROWS), `… rows ${HEAD_ROWS + 1}–${n - TAIL_ROWS} omitted`, ...rows.slice(-TAIL_ROWS)].join('\n')
}

/**
 * The cut of a structured tool result (shapeOf gave json, yaml, toml, ini, env, xml, pem, base64 or csv), or
 * undefined: the result passes whole, never a line cut (the router's gate rule). Within both bars: undefined. JSON:
 * the minified body (row jsonMinify) or, with row jsonTable, the table when 15% smaller, if it fits the bars and is
 * minGain smaller; over the bars after that, the JSON passes whole. YAML, TOML, INI, .env, XML: an
 * outline of top-level keys, sections or elements, within the chars bar. PEM, base64: one line. CSV: whole rows.
 * No line is ever clipped.
 */
export function structuredCut(shape: Shape, text: string, savedAt: string, limits: Limits, opts: ShortenOptions): StructuredCut | undefined {
  if (!isStructured(shape) || within(text, limits)) return undefined
  if (shape === 'json') return jsonCut(text, savedAt, limits, opts)
  if (!opts.outline) return undefined
  if (shape === 'pem' || shape === 'base64') return { text: blobLine(shape, text, savedAt), cut: 'structured-outline' }
  if (shape !== 'csv') return outline(shape, text, savedAt, limits.chars)
  const slim = csvCut(text, savedAt)
  return slim === undefined ? undefined : { text: slim, cut: 'structured-outline' }
}
