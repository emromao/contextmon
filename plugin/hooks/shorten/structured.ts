// Ported from headroom smart_crusher/compaction/formatter.rs (commit 8d3e9e5), Apache License 2.0, Copyright headroomlabs-ai; modified for contextmon; see ../../THIRD-PARTY.md.
// Only the table form (tableOf, cell, ambiguous) is ported: headroom's `[N]{cols}` declaration and CSV cell
// quoting, and compactor.rs's entry rule (2 items or more, all objects), cut down to the lossless case of
// same-shape objects with scalar values and no type tags. The minify is independent.
//
// Structured data is never cut by lines: a JSON, YAML, TOML, INI, .env, XML, PEM, base64 or CSV result reaches
// the model whole, or, for JSON, in a lossless form, so the model never rebuilds a document from a cut copy.
// Pure: the same text, path, bars and options give the same string. Only JSON can take a cut.
import { type Limits, within } from './cut'
import type { ShortenOptions } from './options'
import { jsonBody, type Shape } from './shape'

export type StructuredCut = { text: string; cut: 'json-min' | 'json-table' }

const TABLE_GAIN = 0.15
// shortcut: a JSON over 32 times the chars bar passes whole unread, because the minify of a 10 MB body takes 300 ms and its forms do not fit; raise the factor when a real table needs it.
const READ_MAX = 32

const smaller = (slim: string, text: string, minGain: number) => slim.length <= text.length * (1 - minGain / 100)
const join = (...parts: string[]) => parts.filter(part => part !== '').join('\n')
// A string literal (unrolled, so the regex stays linear on a long one), or JSON whitespace between tokens.
const OUTSIDE_STRINGS = /("[^"\\]*(?:\\.[^"\\]*)*")|[ \t\n\r]+/g

/** The body minus every whitespace character outside its string literals. Never re-serialized: 1.50, a big integer and a duplicate key stay. */
const minify = (body: string) => body.replace(OUTSIDE_STRINGS, '$1')

type Scalar = string | number | boolean | null
const isScalar = (v: unknown): v is Scalar => typeof v === 'string' ? !/\p{Cc}/u.test(v) : v === null || typeof v === 'number' || typeof v === 'boolean'
const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const COLUMN = /^[\w.$@-]+$/

// headroom is_ambiguous_json_text: a string a reader could take for a JSON value.
function ambiguous(s: string): boolean {
  // No trim: cell quotes a string with outer whitespace before it asks, and a trim regex is quadratic on inner padding.
  return /^[[{"\-0-9]/.test(s) || ['true', 'false', 'null', 'NaN', 'Infinity'].includes(s)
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
function tableOf(body: string, min: string, lines: number): string | undefined {
  const items: unknown = JSON.parse(body)
  if (!Array.isArray(items) || items.length < 2 || items.length + 2 > lines || !isPlain(items[0])) return undefined
  const keys = Object.keys(items[0])
  if (keys.length === 0 || !keys.every(key => COLUMN.test(key))) return undefined
  const shape = JSON.stringify(keys)
  const same = items.every(item => isPlain(item) && JSON.stringify(Object.keys(item)) === shape && Object.values(item).every(isScalar))
  if (!same || JSON.stringify(items) !== min) return undefined
  return join(`[${items.length}]{${keys.join(',')}}:`, ...items.map(item => keys.map(key => cell(item[key] as Scalar)).join(',')))
}

/** JSON: the table or the minified body when it fits the bars and is minGain smaller; over the bars after that, the JSON passes whole. */
function jsonCut(text: string, savedAt: string, limits: Limits, opts: ShortenOptions): StructuredCut | undefined {
  const found = jsonBody(text)
  if (found === undefined) return undefined
  const { prefix, body, suffix } = found
  const min = minify(body)
  const table = opts.jsonTable ? tableOf(body, min, limits.lines) : undefined
  const forms: StructuredCut[] = []
  if (table !== undefined && table.length <= min.length * (1 - TABLE_GAIN)) {
    const note = `[shortened: a JSON array as a lossless table (a quoted cell is always a string); the JSON is in ${savedAt}]`
    forms.push({ text: join(note, prefix.trimEnd(), table, suffix.trim()), cut: 'json-table' })
  }
  // The note tells the model the text is no copy of the file, so an Edit goes through the saved original.
  const minNote = `[shortened: the JSON minified, its whitespace outside strings removed; the original is in ${savedAt}]`
  if (opts.jsonMinify) forms.push({ text: join(minNote, prefix + min + suffix), cut: 'json-min' })
  const fit = forms.find(form => within(form.text, limits))
  if (fit !== undefined) return smaller(fit.text, text, opts.minGain) ? fit : undefined
  return undefined
}

/**
 * The cut of a structured tool result, or undefined: the result passes whole, never a line cut (the router's gate
 * rule). Within both bars: undefined. JSON: the minified body under a note that names the saved file (row jsonMinify)
 * or, with row jsonTable, the table when 15% smaller, if it fits the bars and is minGain smaller; over the bars after that, the JSON passes whole.
 * YAML, TOML, INI, .env, XML, PEM, base64 and CSV always pass whole.
 */
export function structuredCut(text: string, savedAt: string, limits: Limits, opts: ShortenOptions, shape: Shape = 'json'): StructuredCut | undefined {
  if (shape !== 'json' || within(text, limits) || text.length > READ_MAX * limits.chars) return undefined
  return jsonCut(text, savedAt, limits, opts)
}
