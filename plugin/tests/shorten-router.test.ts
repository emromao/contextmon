// Ported router tests; modified for contextmon.
import { describe, expect, test } from 'claude-code/testing'

import type { ShortenOptions } from '../hooks/shorten/options'
import { plan, routeSteps, type ShortenInput } from '../hooks/shorten/router'
import { isStructured, shapeOf } from '../hooks/shorten/shape'
import * as F from './shorten-fixtures'

const DIR = '/h/.claude/projects/-w/s/tool-results'
const SAVED = `${DIR}/shortened-1.txt`
const BARS = { chars: 6000, lines: 120 }
const SMALL = { chars: 2000, lines: 40 }
const ALL_ON = F.opts()
const OPTS = F.opts({ jsonTable: false })
const rows = (over: Partial<ShortenOptions>) => ({ ...OPTS, ...over })
const route = (i: ShortenInput, o: ShortenOptions) => routeSteps(i, o, plan(i, o))

const input = (text: string, more: Partial<ShortenInput> = {}): ShortenInput => ({ text, savedAt: SAVED, limits: BARS, isError: false, tool: 'Bash', ...more })
const range = (n: number) => Array.from({ length: n }, (_, i) => i)

const FIXTURES = Object.entries(F).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
// The structured fixtures: with the Structured row on (its default) they pass whole or take a structured cut, never a line cut.
// ENV_FILE is not one: only a reader's .env file name makes it structured.
const STRUCTURED = ['GRAFANA_DASHBOARD', 'COMPACT_JSON', 'SNOW_RESULT', 'CURL_JSON_WITH_STATUS', 'CURL_JSON_GLUED_STATUS', 'CURL_I_JSON', 'CURL_IL_JSON', 'YAML_MANIFEST', 'TOML_FILE', 'PEM_BLOCK', 'CSV_EXPORT']
const STRUCTURED_CUTS = ['json-min', 'json-table']
describe('with only the structured cuts on', () => {
  test('an unshaped long text passes whole', () => {
    expect(route(input(F.ANSIBLE_RUN, { limits: SMALL }), OPTS)).toBeUndefined()
  })

  test('a Read passes whole even with a log shape', () => {
    expect(plan(input(F.JOURNALCTL, { tool: 'Read' }), ALL_ON)).toEqual([])
  })
  test('the exceptions are exactly the structured fixtures', () => {
    for (const [name, text] of FIXTURES) expect([name, isStructured(shapeOf(text))]).toEqual([name, STRUCTURED.includes(name)])
    expect(FIXTURES.length).toBeGreaterThan(STRUCTURED.length + 10)
  })

  test('every fixture but the structured ones passes whole', () => {
    for (const limits of [BARS, SMALL]) {
      for (const [name, text] of FIXTURES) {
        const got = route(input(text, { limits }), OPTS)
        if (STRUCTURED.includes(name)) {
          if (got !== undefined) expect(STRUCTURED_CUTS).toContain(got.cut)
          continue
        }
        expect([name, got]).toEqual([name, undefined])
      }
    }
  })

  test('a long grep -n result passes whole, with every row on too', () => {
    const hits = range(400).map(i => `src/file${i % 20}.ts:${i + 1}:const value${i} = compute(${i})`).join('\n')
    expect(shapeOf(hits)).toBe('grep')
    for (const opts of [OPTS, ALL_ON]) expect(route(input(hits), opts)).toBeUndefined()
  })

  test('with the Structured row off too, every fixture passes whole', () => {
    for (const [name, text] of FIXTURES) expect([name, route(input(text, { limits: SMALL }), rows({ structured: false }))]).toEqual([name, undefined])
  })

  test('a failed result, a file view and a persisted preview pass whole; within the bars passes', () => {
    for (const [, text] of FIXTURES) {
      expect(route(input(text, { limits: SMALL, isError: true }), OPTS)).toBeUndefined()
      expect(route(input(text, { limits: SMALL, command: 'cat out.txt' }), OPTS)).toBeUndefined()
    }
    expect(route(input(`<persisted-output>\nOutput too large.\n${F.JOURNALCTL}`), ALL_ON)).toBeUndefined()
    expect(route(input('short\ntext'), ALL_ON)).toBeUndefined()
  })
})

test('long log and path results pass whole with both JSON switches on', () => {
  for (const text of [F.JOURNALCTL, F.GLOB_LIST]) expect(route(input(text), ALL_ON)).toBeUndefined()
})

describe('structured data', () => {
  test('JSON with no lossless form that fits passes whole, never a line cut (Review Focus 1)', () => {
    for (const opts of [OPTS, ALL_ON]) {
      for (const text of [F.COMPACT_JSON, F.CURL_JSON_GLUED_STATUS, F.CURL_I_JSON, F.CURL_IL_JSON]) {
        expect(route(input(text, { command: 'curl -s https://h/api' }), opts)).toBeUndefined()
      }
    }
    expect(route(input(F.CURL_JSON_WITH_STATUS, { limits: SMALL, command: "curl -s -w '\\n%{http_code}' https://h/api/search" }), OPTS)).toBeUndefined()
    // A pretty JSON whose minified form fits the bars still takes json-min, the status line kept verbatim.
    const pretty = JSON.stringify(range(40).map(i => ({ id: i, name: `item ${i}`, tags: [i % 5] })), null, 2)
    expect(route(input(`HTTP/2 200\n${pretty}`, { limits: SMALL, command: "curl -s -w '\\n%{http_code}' https://h/api/search" }), OPTS)?.cut).toBe('json-min')
  })

  test('a huge nested one-line JSON from curl passes whole', () => {
    const nest = (d: number): unknown => (d === 0 ? range(40).map(i => ({ id: i, name: `item ${i}`, tags: ['a', 'b'] })) : { level: d, child: nest(d - 1), list: range(30) })
    const text = JSON.stringify({ data: range(20).map(() => nest(6)) })
    expect(text.split('\n').length).toBe(1)
    expect(route(input(text, { command: 'curl -s https://h/api/tree' }), ALL_ON)).toBeUndefined()
  })

  test('structured output of a command that names a file passes whole, wrappers peeled first', () => {
    for (const command of ['jq . dashboards/api.json', 'sudo jq . /srv/api.json', 'timeout 10 jq . api.json', "ssh h 'cat /srv/deploy.yaml'", 'python3 tools/show.py api.json']) {
      expect(route(input(F.GRAFANA_DASHBOARD, { limits: SMALL, command }), ALL_ON)).toBeUndefined()
    }
    expect(route(input(F.GRAFANA_DASHBOARD, { limits: SMALL, command: 'curl -s https://h/api/dashboards/uid/x' }), ALL_ON)).toBeUndefined()
  })

  test('a structured cut that is not minGain smaller passes whole', () => {
    // A pretty JSON loses its whitespace only: a gain above 10% and far below 90%.
    const pretty = input(JSON.stringify(range(40).map(i => ({ id: i, name: `item ${i}`, tags: [i % 5] })), null, 2), { limits: SMALL })
    expect(route(pretty, rows({ minGain: 10 }))?.cut).toBe('json-min')
    expect(route(pretty, rows({ minGain: 90 }))).toBeUndefined()
  })

  test('a structured fixture takes no cut but a structured one, at any minGain and with every row on', () => {
    for (const opts of [OPTS, ALL_ON, rows({ minGain: 0 }), rows({ minGain: 50 }), rows({ minGain: 90 })]) {
      for (const name of STRUCTURED) {
        const got = route(input(F[name as keyof typeof F] as string, { limits: SMALL, command: 'curl -s https://h/api' }), opts)
        if (got !== undefined) expect(STRUCTURED_CUTS).toContain(got.cut)
      }
    }
  })

  test('ansible, kubectl describe and systemctl status are no YAML: they pass whole (Review Focus 2)', () => {
    // Grown past the bars: more events, more journal lines under the status.
    const events = range(100).map(i => `  Warning  BackOff    ${i + 3}m                kubelet            Back-off restarting failed container web (attempt ${i + 2})`)
    const kubectl = `${F.KUBECTL_DESCRIBE.trimEnd()}\n${events.join('\n')}`
    const systemctl = [F.SYSTEMCTL_STATUS, ...F.JOURNALCTL.split('\n').slice(3, 120)].join('\n')
    const cases: Array<[string, string]> = [[F.ANSIBLE_RUN, 'ansible-playbook -i hosts site.yml'], [kubectl, 'kubectl describe pod web'], [systemctl, 'systemctl status app']]
    for (const [text, command] of cases) {
      expect(isStructured(shapeOf(text, command))).toBe(false)
      expect(route(input(text, { limits: SMALL, command }), OPTS)).toBeUndefined()
    }
  })
})

describe('a read of a saved tool result passes whole, whatever its shape (Review Focus 3)', () => {
  const items = JSON.parse(F.SNOW_RESULT) as unknown[]
  const slice = JSON.stringify({ items: items.slice(0, 50) }, null, 2)
  const pretty = items.map(item => JSON.stringify(item, null, 2)).join('\n')
  const compact = items.map(item => JSON.stringify(item)).join('\n')

  test('jq of the saved file, pretty (other) and -c (log), node and python on it, a tail of it', () => {
    expect([shapeOf(slice), shapeOf(pretty), shapeOf(compact)]).toEqual(['json', 'other', 'log'])
    const reads: Array<[string, string]> = [
      [slice, `jq '.items[0:50]' ${DIR}/shortened-x.txt`],
      [pretty, `jq '.items[]' ${DIR}/shortened-x.txt`],
      [compact, `jq -c '.items[]' ${DIR}/shortened-x.txt | head -n 60`],
      [compact, `node -e 'console.log(1)' ${DIR}/b5e.txt`],
      [pretty, `python3 /tmp/show.py ${DIR}/b5e.txt`],
      [F.JOURNALCTL, `tail -n 300 ${DIR}/shortened-x.txt`],
    ]
    for (const [text, command] of reads) expect(route(input(text, { limits: SMALL, command }), ALL_ON)).toBeUndefined()
  })
})
