import { describe, expect, test } from 'claude-code/testing'

import { type ShortenOptions } from '../hooks/shorten/options'
import { jsonBody, type Shape } from '../hooks/shorten/shape'
import { structuredCut } from '../hooks/shorten/structured'
import * as F from './shorten-fixtures'

const SAVED = '/h/.claude/projects/-w/s/tool-results/shortened-1.txt'
const OPTS = F.opts()
const TIGHT = { chars: 300, lines: 10 }
const BARS = { chars: 6000, lines: 120 }
const range = (n: number) => Array.from({ length: n }, (_, i) => i)
const cut = (shape: Shape, text: string, limits = TIGHT, opts: ShortenOptions = OPTS) => structuredCut(shape, text, SAVED, limits, opts)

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

// The keys and the string values (4 chars or more, never part of a key) of a structured text.
function keysAndValues(shape: Shape, text: string): { keys: string[]; values: string[] } {
  const keys: string[] = []
  const values: string[] = []
  if (shape === 'json') {
    const walk = (v: unknown): void => {
      if (typeof v === 'string') values.push(v)
      else if (Array.isArray(v)) v.forEach(walk)
      else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) keys.push(k), walk(x)
    }
    walk(JSON.parse(jsonBody(text)!.body))
  } else {
    for (const line of text.split('\n')) {
      const m = /^\s*(?:- )?([^:=\s]+)\s*(?::\s|=)\s*(.*)$/.exec(line)
      if (m === null) continue
      keys.push(m[1]!)
      values.push(m[2]!.replace(/^["'[]+|["',\]]+$/g, ''))
    }
  }
  return { keys, values: values.filter(v => v.length >= 4 && !keys.some(k => k.includes(v))) }
}

const STRUCTURED: Array<[string, Shape, string]> = [
  ['GRAFANA_DASHBOARD', 'json', F.GRAFANA_DASHBOARD], ['COMPACT_JSON', 'json', F.COMPACT_JSON], ['SNOW_RESULT', 'json', F.SNOW_RESULT],
  ['CURL_JSON_WITH_STATUS', 'json', F.CURL_JSON_WITH_STATUS], ['CURL_JSON_GLUED_STATUS', 'json', F.CURL_JSON_GLUED_STATUS],
  ['CURL_I_JSON', 'json', F.CURL_I_JSON], ['CURL_IL_JSON', 'json', F.CURL_IL_JSON], ['YAML_MANIFEST', 'yaml', F.YAML_MANIFEST],
  ['TOML_FILE', 'toml', F.TOML_FILE], ['ENV_FILE', 'env', F.ENV_FILE], ['PEM_BLOCK', 'pem', F.PEM_BLOCK],
]

describe('structuredCut: the property every structured fixture keeps', () => {
  // CSV is left out: its cut shows whole rows by the spec's own rule (its own test below).
  test('undefined, a lossless form, or a first line naming the saved file and no body line or value after it', () => {
    const optionSets = [OPTS, { ...OPTS, jsonTable: true }, { ...OPTS, jsonMinify: false }]
    for (const [name, shape, text] of STRUCTURED) {
      const body = shape === 'json' ? jsonBody(text)! : { prefix: '', body: text, suffix: '' }
      const bodyLines = new Set(body.body.split('\n').map(line => line.trim()).filter(line => line !== ''))
      const { values } = keysAndValues(shape, text)
      for (const limits of [TIGHT, BARS, { chars: 100000, lines: 5 }])
        for (const opts of optionSets) {
          const r = cut(shape, text, limits, opts)
          const where = `${name} ${JSON.stringify(limits)} table=${opts.jsonTable} min=${opts.jsonMinify}`
          if (r === undefined) continue
          expect(r.text.includes('[… line cut]'), where).toBe(false)
          expect(cut(shape, text, limits, opts), where).toEqual(r)
          if (r.cut === 'json-min') {
            expect(r.text, where).toBe(body.prefix + stripped(body.body) + body.suffix)
            expect(JSON.parse(jsonBody(r.text)!.body), where).toEqual(JSON.parse(body.body))
            continue
          }
          const [first, ...rest] = r.text.split('\n')
          expect(first!.includes(SAVED), where).toBe(true)
          if (r.cut === 'json-table') {
            expect(decodeTable(r.text), where).toEqual(JSON.parse(body.body))
            continue
          }
          // The curl status or header lines around a JSON body are printed as they are.
          for (const line of rest.filter(one => !body.prefix.includes(one) && !body.suffix.includes(one))) {
            expect(bodyLines.has(line.trim()), `${where}: ${line}`).toBe(false)
            expect(values.find(value => line.includes(value)), `${where}: ${line}`).toBeUndefined()
          }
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
    expect(r).toEqual({ text: stripped(F.GRAFANA_DASHBOARD), cut: 'json-min' })
    // Without the minify the JSON has no cut that fits: it passes whole.
    expect(cut('json', F.GRAFANA_DASHBOARD, BARS, { ...OPTS, jsonMinify: false })).toBeUndefined()
  })

  test('minify never re-serializes: big integers, 1.50, duplicate keys and string spaces stay as they are', () => {
    const text = '{\n  "id": 9223372036854775807,\n  "price": 1.50,\n  "name": "a  b \\" c\\n",\n  "dup": 1,\n  "dup": 2,\n  "list": [ 1e5 , -0.0 ]\n}'
    const r = cut('json', text, { chars: 6000, lines: 3 })!
    expect(r.cut).toBe('json-min')
    expect(r.text).toBe(stripped(text))
    expect(r.text).toBe('{"id":9223372036854775807,"price":1.50,"name":"a  b \\" c\\n","dup":1,"dup":2,"list":[1e5,-0.0]}')
  })

  test('a curl status line before or after the body is kept verbatim around the minified body', () => {
    expect(cut('json', `HTTP/2 200\n${F.GRAFANA_DASHBOARD}`, BARS)!.text).toBe(`HTTP/2 200\n${stripped(F.GRAFANA_DASHBOARD)}`)
    expect(cut('json', `${F.GRAFANA_DASHBOARD}\n200`, BARS)!.text).toBe(`${stripped(F.GRAFANA_DASHBOARD)}\n200`)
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
    const row = (i: number) => ({ id: i, code: String(i), flag: i % 2 === 0, gone: null, note: i % 3 ? 'null' : '', text: `a, "b"\nc ${i}` })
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

describe('structuredCut: YAML, TOML, INI, .env, XML', () => {
  const SHORT = { chars: 1000, lines: 2 }
  const check = (text: string, r: { text: string; cut: string }) => {
    expect(r.cut).toBe('structured-outline')
    const [first, ...rest] = r.text.split('\n')
    expect(first!.includes(SAVED)).toBe(true)
    const source = text.split('\n')
    return rest.map(line => {
      const [, n, key] = /^line (\d+): (.+)$/.exec(line)!
      expect(source[Number(n) - 1]!.trimStart().startsWith(key!.trim().replace(/^(- )+/, '').replace(/>$/, '')), line).toBe(true)
      return key!
    })
  }

  test('YAML_MANIFEST over the bars: top-level keys and document markers with their line numbers, no value text', () => {
    const keys = check(F.YAML_MANIFEST, cut('yaml', F.YAML_MANIFEST, SHORT)!)
    const doc = (last: string) => ['apiVersion', 'kind', 'metadata', last]
    expect(keys).toEqual([...doc('spec'), '---', ...doc('spec'), '---', ...doc('data')])
  })

  test('TOML_FILE over the bars: its sections with their line numbers', () => {
    const keys = check(F.TOML_FILE, cut('toml', F.TOML_FILE, SHORT)!)
    expect(keys).toEqual(['[project]', '[project.scripts]', '[build-system]', '[tool.ruff]', '[tool.pytest.ini_options]', '[[tool.mypy.overrides]]'])
  })

  test('ENV_FILE over the bars: its keys with their line numbers', () => {
    const keys = check(F.ENV_FILE, cut('env', F.ENV_FILE, SHORT)!)
    expect(keys.slice(0, 4)).toEqual(['APP_ENV', 'APP_PORT', 'LOG_LEVEL', 'DB_HOST'])
    expect(keys.length).toBe(23)
  })

  test('INI keys before the first section, and an XML root with its child elements', () => {
    const ini = ['debug = true', '[server]', 'host = example.com', 'port = 8080', '[paths]', 'data = /var/lib/app'].join('\n')
    expect(check(ini, cut('ini', ini, SHORT)!)).toEqual(['debug', '[server]', '[paths]'])
    const xml = [
      '<?xml version="1.0"?>', '<!-- a <fake> comment -->', '<catalog id="7">', '  <book id="1"><title>Alpha</title></book>', '  <book id="2"/>',
      '  <![CDATA[<raw>]]>', '  <shelf>', '    <slot/>', '  </shelf>', '</catalog>',
    ].join('\n')
    expect(check(xml, cut('xml', xml, SHORT)!)).toEqual(['<catalog>', '  <book>', '  <book>', '  <shelf>'])
  })

  test('long keys: the first key lines that fit the chars bar and a count, 60 lines at most, no line clipped', () => {
    for (const [n, size] of [[60, 300], [200, 2]] as const) {
      const yaml = range(n).map(i => `k${i}${'x'.repeat(size)}: v`).join('\n')
      const r = cut('yaml', yaml, BARS)!
      const keys = check(yaml, { ...r, text: r.text.replace(/\n… \d+ more entries$/, '') }).length
      expect([r.text.length <= BARS.chars, r.text.split('\n').length <= 60, r.text.endsWith(`\n… ${n - keys} more entries`)]).toEqual([true, true, true])
      expect(keys).toBeGreaterThanOrEqual(size === 2 ? 58 : 15)
    }
  })

  test('a YAML text with no top-level key is no cut', () => {
    expect(cut('yaml', '  indented: value\n'.repeat(40))).toBeUndefined()
  })
})

describe('structuredCut: PEM, base64, CSV', () => {
  test('PEM_BLOCK: one line with the kind, the size and the saved path', () => {
    const r = cut('pem', F.PEM_BLOCK)!
    const text = `[shortened: PEM CERTIFICATE (1 block), ${F.PEM_BLOCK.length} chars; the whole text is in ${SAVED}. Read the file; this line is not the data.]`
    expect(r).toEqual({ text, cut: 'structured-outline' })
    const chain = `${F.PEM_BLOCK}\n${F.PEM_BLOCK.replace(/CERTIFICATE/g, 'PRIVATE KEY')}`
    expect(cut('pem', chain)!.text).toMatch(/^\[shortened: PEM CERTIFICATE, PRIVATE KEY \(2 blocks\), \d+ chars; /)
  })

  test('base64: one line with the size and the saved path', () => {
    const b64 = F.PEM_BLOCK.split('\n').slice(1, -1).join('\n')
    const r = cut('base64', b64)!
    expect(r.text).toBe(`[shortened: base64, ${b64.length} chars on 19 lines; the whole text is in ${SAVED}. Read the file; this line is not the data.]`)
  })

  test('CSV_EXPORT: the header, rows 1-20, the last 5, the row count and the path, every row whole', () => {
    const r = cut('csv', F.CSV_EXPORT, BARS)!
    expect(r.cut).toBe('structured-outline')
    const rows = F.CSV_EXPORT.split('\n')
    const lines = r.text.split('\n')
    expect(lines[0]).toBe(`[shortened: CSV, 200 rows: the header, rows 1–20 and 196–200 shown; all 200 rows in ${SAVED}]`)
    expect(lines.slice(1)).toEqual([rows[0], ...rows.slice(1, 21), '… rows 21–195 omitted', ...rows.slice(-5)])
  })

  test('CSV: a quoted field over two lines and a 900-char row stay whole; 25 rows or fewer is no cut', () => {
    const wide = `${'x'.repeat(900)},y,z`
    const csv = ['a,b,c', '"one\ntwo",2,3', wide, ...range(40).map(i => `${i},${i},${i}`)].join('\n')
    const lines = cut('csv', csv, { chars: 500, lines: 20 })!.text.split('\n')
    expect(lines.slice(1, 5)).toEqual(['a,b,c', '"one', 'two",2,3', wide])
    expect(lines[0]).toContain('42 rows')
    expect(cut('csv', ['a,b,c', ...range(25).map(i => `${'v'.repeat(40)},${i},${i}`)].join('\n'))).toBeUndefined()
  })
})

test('structuredCut gives no outline with outline off', () => {
  expect(structuredCut('yaml', F.YAML_MANIFEST.repeat(10), SAVED, BARS, F.opts({ outline: false }))).toBeUndefined()
})
