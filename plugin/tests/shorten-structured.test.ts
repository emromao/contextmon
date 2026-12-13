import { describe, expect, test } from 'claude-code/testing'

import { type ShortenOptions } from '../hooks/shorten/options'
import { jsonBody, type Shape } from '../hooks/shorten/shape'
import { structuredCut } from '../hooks/shorten/structured'
import * as F from './shorten-fixtures'

const SAVED = '/h/.claude/projects/-w/s/tool-results/shortened-1.txt'
const OPTS = F.opts()
const TIGHT = { chars: 300, lines: 10 }
const BARS = { chars: 6000, lines: 120 }
const MIN_NOTE = `[shortened: the JSON minified, its whitespace outside strings removed; the original is in ${SAVED}]`
const range = (n: number) => Array.from({ length: n }, (_, i) => i)
const cut = (shape: Shape, text: string, limits = TIGHT, opts: ShortenOptions = OPTS) => structuredCut(text, SAVED, limits, opts, shape)

// The test's own oracle for a lossless minify: every JSON whitespace character outside a string literal removed.
function stripped(text: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (inString) {
      out += c
      if (c === '\\') out += text[++i]
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
      out += c
    } else if (!' \t\n\r'.includes(c)) out += c
  }
  return out
}

// The JSON a json-table cut stands for: a quoted cell is a string; a bare one a number, true, false or null when JSON reads it so, else a string.
function decodeTable(text: string): unknown[] {
  const lines = text.split('\n')
  const at = lines.findIndex(line => /^\[\d+\]\{.*\}:$/.test(line))
  const [, , cols] = /^\[(\d+)\]\{(.*)\}:$/.exec(lines[at]!)!
  const keys = cols!.split(',')
  const rest = lines.slice(at + 1).join('\n')
  const bare = (cell: string) => {
    try {
      const v: unknown = JSON.parse(cell)
      return v === null || typeof v === 'number' || typeof v === 'boolean' ? v : cell
    } catch {
      return cell
    }
  }
  const rows: unknown[][] = []
  let row: unknown[] = []
  let cell = ''
  let quoted = false
  let open = false
  for (let i = 0; i <= rest.length; i++) {
    const c = rest[i]
    if (open) {
      if (c === '"' && rest[i + 1] === '"') (cell += '"'), i++
      else if (c === '"') open = false
      else cell += c
    } else if (c === '"') open = quoted = true
    else if (c === ',' || c === '\n' || c === undefined) {
      row.push(quoted ? cell : bare(cell))
      cell = ''
      quoted = false
      if (c !== ',') rows.push(row), (row = [])
    } else cell += c
  }
  return rows.map(cells => Object.fromEntries(keys.map((key, i) => [key, cells[i]])))
}

const STRUCTURED: Array<[string, Shape, string]> = [
  ['GRAFANA_DASHBOARD', 'json', F.GRAFANA_DASHBOARD], ['COMPACT_JSON', 'json', F.COMPACT_JSON], ['SNOW_RESULT', 'json', F.SNOW_RESULT],
  ['CURL_JSON_WITH_STATUS', 'json', F.CURL_JSON_WITH_STATUS], ['CURL_JSON_GLUED_STATUS', 'json', F.CURL_JSON_GLUED_STATUS],
  ['CURL_I_JSON', 'json', F.CURL_I_JSON], ['CURL_IL_JSON', 'json', F.CURL_IL_JSON], ['YAML_MANIFEST', 'yaml', F.YAML_MANIFEST],
  ['TOML_FILE', 'toml', F.TOML_FILE], ['ENV_FILE', 'env', F.ENV_FILE], ['PEM_BLOCK', 'pem', F.PEM_BLOCK],
]

describe('structuredCut: the property every structured fixture keeps', () => {
  test('undefined or a lossless form: the minified body, or a table whose first line names the saved file', () => {
    const optionSets = [OPTS, { ...OPTS, jsonTable: true }, { ...OPTS, jsonMinify: false }]
    for (const [name, shape, text] of STRUCTURED) {
      const body = shape === 'json' ? jsonBody(text)! : { prefix: '', body: text, suffix: '' }
      for (const limits of [TIGHT, BARS, { chars: 100000, lines: 5 }])
        for (const opts of optionSets) {
          const r = cut(shape, text, limits, opts)
          const where = `${name} ${JSON.stringify(limits)} table=${opts.jsonTable} min=${opts.jsonMinify}`
          if (r === undefined) continue
          expect(r.text.includes('[… line cut]'), where).toBe(false)
          expect(cut(shape, text, limits, opts), where).toEqual(r)
          if (r.cut === 'json-min') {
            expect(r.text, where).toBe(`${MIN_NOTE}\n${body.prefix}${stripped(body.body)}${body.suffix}`)
            expect(JSON.parse(jsonBody(r.text.slice(MIN_NOTE.length + 1))!.body), where).toEqual(JSON.parse(body.body))
            continue
          }
          expect(r.cut, where).toBe('json-table')
          expect(r.text.split('\n')[0]!.includes(SAVED), where).toBe(true)
          expect(decodeTable(r.text), where).toEqual(JSON.parse(body.body))
        }
    }
  })

  test('a text within both bars is no cut', () => {
    for (const [, shape, text] of STRUCTURED) expect(cut(shape, text, { chars: 100000, lines: 2000 })).toBeUndefined()
  })

  test('a shape that is no structured data is no cut', () => {
    expect(cut('log', F.JOURNALCTL)).toBeUndefined()
    expect(cut('other', F.ANSIBLE_RUN)).toBeUndefined()
  })
})

describe('structuredCut: JSON', () => {
  test('GRAFANA_DASHBOARD within the bars after minify: json-min, the original minus its whitespace', () => {
    const r = cut('json', F.GRAFANA_DASHBOARD, BARS)!
    expect(F.GRAFANA_DASHBOARD.split('\n').length).toBeGreaterThan(BARS.lines)
    expect(r).toEqual({ text: `${MIN_NOTE}\n${stripped(F.GRAFANA_DASHBOARD)}`, cut: 'json-min' })
    // Without the minify the JSON has no cut that fits: it passes whole.
    expect(cut('json', F.GRAFANA_DASHBOARD, BARS, { ...OPTS, jsonMinify: false })).toBeUndefined()
  })

  test('minify never re-serializes: big integers, 1.50, duplicate keys and string spaces stay as they are', () => {
    // Wide indentation, so the minified form under its note is still minGain smaller.
    const text = '{\n  "id": 9223372036854775807,\n  "price": 1.50,\n  "name": "a  b \\" c\\n",\n  "dup": 1,\n  "dup": 2,\n  "list": [ 1e5 , -0.0 ]\n}'.replace(/\n  /g, '\n' + ' '.repeat(80))
    const r = cut('json', text, { chars: 6000, lines: 3 })!
    expect(r.cut).toBe('json-min')
    expect(r.text).toBe(`${MIN_NOTE}\n${stripped(text)}`)
    expect(r.text.split('\n')[1]).toBe('{"id":9223372036854775807,"price":1.50,"name":"a  b \\" c\\n","dup":1,"dup":2,"list":[1e5,-0.0]}')
  })

  test('a curl status line before or after the body is kept verbatim around the minified body', () => {
    expect(cut('json', `HTTP/2 200\n${F.GRAFANA_DASHBOARD}`, BARS)!.text).toBe(`${MIN_NOTE}\nHTTP/2 200\n${stripped(F.GRAFANA_DASHBOARD)}`)
    expect(cut('json', `${F.GRAFANA_DASHBOARD}\n200`, BARS)!.text).toBe(`${MIN_NOTE}\n${stripped(F.GRAFANA_DASHBOARD)}\n200`)
  })

  test('jsonTable on SNOW_RESULT: a lossless [60]{…}: table, used only when 15% smaller than the minified JSON', () => {
    const limits = { chars: F.SNOW_RESULT.length - 1, lines: 120 }
    expect(cut('json', F.SNOW_RESULT, limits, F.opts({ jsonTable: false }))).toBeUndefined()
    const r = cut('json', F.SNOW_RESULT, limits, { ...OPTS, jsonTable: true })!
    expect(r.cut).toBe('json-table')
    const lines = r.text.split('\n')
    expect(lines[1]).toMatch(/^\[60\]\{sys_id,number,short_description,/)
    expect(lines.slice(1).join('\n').length).toBeLessThanOrEqual(F.SNOW_RESULT.length * 0.85)
    expect(decodeTable(r.text)).toEqual(JSON.parse(F.SNOW_RESULT))
    // A string that reads as a number or a literal is quoted, so it comes back a string.
    const row = (i: number) => ({ id: i, code: String(i), flag: i % 2 === 0, gone: null, note: i % 3 ? 'null' : '', text: `a, "b" c ${i}` })
    const mixed = JSON.stringify(range(40).map(row))
    const m = cut('json', mixed, { chars: mixed.length - 1, lines: 120 }, { ...OPTS, jsonTable: true })!
    expect(m.cut).toBe('json-table')
    expect(decodeTable(m.text)).toEqual(JSON.parse(mixed))
  })

  test('jsonTable declines a table under 15% gain, keys out of order, nested values, or numbers JSON.parse would change', () => {
    const table = { ...OPTS, jsonTable: true }
    const long = JSON.stringify(range(30).map(i => ({ k: `${'x'.repeat(300)}${i}` })))
    const big = JSON.stringify(range(40).map(i => ({ id: i, name: `n${i}` }))).replace('"id":7,', '"id":9223372036854775807,')
    const nested = JSON.stringify(range(40).map(i => ({ id: i, tags: ['a', 'b'] })))
    const order = JSON.stringify(range(40).map(i => (i === 5 ? { name: 'x', id: i } : { id: i, name: `n${i}` })))
    for (const text of [long, big, nested, order]) expect(cut('json', text, { chars: text.length - 1, lines: 120 }, table)?.cut).not.toBe('json-table')
  })

  test('adversarial JSON: deep nesting and a large one-line document pass whole and never throw', () => {
    const deep = `${'['.repeat(20000)}${']'.repeat(20000)}`
    expect(cut('json', deep, BARS)).toBeUndefined()
    const large = JSON.stringify({ items: range(60000).map(i => ({ id: i, name: `item ${i}`, tags: [i % 7] })), total: 60000 })
    expect(cut('json', large, BARS)).toBeUndefined()
  })
})

test('structuredCut: YAML, TOML, INI, .env, XML, PEM, base64 and CSV pass whole at any bars', () => {
  const ini = ['debug = true', '[server]', 'host = example.com', 'port = 8080', '[paths]', 'data = /var/lib/app'].join('\n')
  const xml = ['<?xml version="1.0"?>', '<catalog id="7">', '  <book id="1"><title>Alpha</title></book>', '  <book id="2"/>', '</catalog>'].join('\n')
  const cases: Array<[Shape, string]> = [
    ['yaml', F.YAML_MANIFEST.repeat(10)], ['toml', F.TOML_FILE], ['env', F.ENV_FILE], ['ini', ini], ['xml', xml],
    ['pem', F.PEM_BLOCK], ['base64', F.PEM_BLOCK.split('\n').slice(1, -1).join('\n')], ['csv', F.CSV_EXPORT],
  ]
  for (const [shape, text] of cases)
    for (const limits of [{ chars: 1000, lines: 2 }, TIGHT, BARS]) expect([shape, cut(shape, text, limits)]).toEqual([shape, undefined])
})

test('the table: a key with a line break is no 2 columns, and inner padding in a cell costs no quadratic scan', () => {
  const opts = { ...OPTS, jsonTable: true, jsonMinify: true }
  const rows = [...range(40).map(i => ({ a: i, b: i })), { 'a\nb': 3 }]
  expect(cut('json', JSON.stringify(rows, null, 4), BARS, opts)?.text ?? '').not.toContain('undefined')
  const padded = JSON.stringify([{ a: 'x' + ' '.repeat(60000) + 'y', b: 1 }, { a: 'z', b: 2 }], null, 4)
  const startMs = Date.now()
  cut('json', padded, TIGHT, opts)
  expect(Date.now() - startMs).toBeLessThan(5000)
})

test('non-JSON whitespace around a body passes whole', () => {
  for (const ws of ['\ufeff', '\xa0', '\f', '\v', '\u2028']) {
    for (const text of [ws + F.SNOW_RESULT, F.SNOW_RESULT + ws]) expect(cut('json', text, TIGHT, { ...OPTS, jsonTable: true })).toBeUndefined()
  }
})

test('a control character in a cell falls back to minify', () => {
  for (const c of ['\x00', '\t', '\n', '\r', '\x1b', '\x7f', '\x85']) {
    const text = JSON.stringify(range(60).map(i => ({ record: i, value: c })), null, 2)
    expect(cut('json', text, BARS, { ...OPTS, jsonTable: true })?.cut).toBe('json-min')
  }
})

test('a JSON over 32 times the chars bar passes whole unread, one under it is still minified', () => {
  expect(cut('json', '[' + ' '.repeat(32 * TIGHT.chars) + '1]')).toBeUndefined()
  expect(cut('json', '[' + ' '.repeat(31 * TIGHT.chars) + '1]')?.cut).toBe('json-min')
})
