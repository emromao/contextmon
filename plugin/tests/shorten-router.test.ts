// Ported router tests; modified for contextmon.
import { describe, expect, test } from 'claude-code/testing'

import { commandCut } from '../hooks/shorten/commands'
import { logCut } from '../hooks/shorten/log'
import type { ShortenOptions } from '../hooks/shorten/options'
import { plan, routeSteps, gzipWanted, type ShortenInput } from '../hooks/shorten/router'
import { isStructured, shapeOf } from '../hooks/shorten/shape'
import { type Limits, genericCut, grepCut, passesGain, within } from '../hooks/shorten/cut'
import * as F from './shorten-fixtures'

const DIR = '/h/.claude/projects/-w/s/tool-results'
const SAVED = `${DIR}/shortened-1.txt`
const BARS = { chars: 6000, lines: 120 }
const SMALL = { chars: 2000, lines: 40 }
const ALL_ON = F.opts()
const OPTS = F.opts({ commands: false, logs: false, diffs: false, paths: false, jsonTable: false })
const rows = (over: Partial<ShortenOptions>) => ({ ...OPTS, ...over })
const route = (i: ShortenInput, o: ShortenOptions, ratio?: number) => routeSteps(i, o, plan(i, o), ratio)
const wantsGzip = (i: ShortenInput, o: ShortenOptions) => gzipWanted(plan(i, o), o)

/** Round 1's cut, the route's last step alone: the grep cut for grep -n text, else the generic cut, when minGain% smaller. */
function roundOne(text: string, limits: Limits): string | undefined {
  if (text.trimStart().startsWith('<persisted-output>') || within(text, limits)) return undefined
  const lines = text.split('\n')
  const slim = shapeOf(text) === 'grep' ? grepCut(lines.filter(line => line !== ''), SAVED, limits, OPTS) : genericCut(lines, SAVED, OPTS)
  return slim !== undefined && passesGain(slim, text, OPTS.minGain) ? slim : undefined
}
const input = (text: string, more: Partial<ShortenInput> = {}): ShortenInput => ({ text, savedAt: SAVED, limits: BARS, isError: false, tool: 'Bash', ...more })
const range = (n: number) => Array.from({ length: n }, (_, i) => i)

const FIXTURES = Object.entries(F).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
// The structured fixtures: with the Structured row on (its default) they pass whole or take a structured cut, never round 1's.
// ENV_FILE is not one: only a reader's .env file name makes it structured.
const STRUCTURED = ['GRAFANA_DASHBOARD', 'COMPACT_JSON', 'SNOW_RESULT', 'CURL_JSON_WITH_STATUS', 'CURL_JSON_GLUED_STATUS', 'CURL_I_JSON', 'CURL_IL_JSON', 'YAML_MANIFEST', 'TOML_FILE', 'PEM_BLOCK', 'CSV_EXPORT']
const STRUCTURED_CUTS = ['json-min', 'json-table', 'structured-outline']
const ERROR_LINE = /\b(error|errors|failed|fatal|unreachable)\b/i

// A log of distinct error lines (no digit outside the clock, so none folds): with logLines at 1000 and a wide chars
// bar the log cut keeps every one and declines; the generic cut (head, tail, 40 error lines) passes minGain.
const word = (i: number) => String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26) % 26, 97 + Math.floor(i / 676))
const UNIQUE_LOG = range(150).map(i => `2026-11-05T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z ERROR worker ${word(i)} failed stage ${word(i + 7)} of batch ${word(i + 3)}`).join('\n')
const NEW_FILE_DIFF = ['diff --git a/new.txt b/new.txt', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1,3000 @@', ...range(3000).map(i => `+line ${i}`)].join('\n')

describe('round 1 parity', () => {
  test('generic off: an unshaped long text passes whole', () => {
    expect(route(input(F.ANSIBLE_RUN, { limits: SMALL }), rows({ generic: false }))).toBeUndefined()
  })

  test('a Read passes whole even with a log shape', () => {
    expect(plan(input(F.JOURNALCTL, { tool: 'Read' }), ALL_ON)).toEqual([])
  })
  test('the exceptions are exactly the structured fixtures', () => {
    for (const [name, text] of FIXTURES) expect([name, isStructured(shapeOf(text))]).toEqual([name, STRUCTURED.includes(name)])
    expect(FIXTURES.length).toBeGreaterThan(STRUCTURED.length + 10)
  })

  test('with only the generic, grep and structured cuts every fixture but the structured ones gives round 1 byte for byte', () => {
    let cut = 0
    for (const limits of [BARS, SMALL]) {
      for (const [name, text] of FIXTURES) {
        const got = route(input(text, { limits }), OPTS)
        if (STRUCTURED.includes(name)) {
          if (got !== undefined) expect(STRUCTURED_CUTS).toContain(got.cut)
          continue
        }
        expect(got?.text).toBe(roundOne(text, limits))
        if (got !== undefined) {
          expect(['generic', 'grep']).toContain(got.cut)
          cut++
        }
      }
    }
    expect(cut).toBeGreaterThan(15)
  })

  test('with the Structured row off too, every fixture gives round 1', () => {
    for (const [, text] of FIXTURES) expect(route(input(text, { limits: SMALL }), rows({ structured: false }))?.text).toBe(roundOne(text, SMALL))
  })

  test('a failed result, a file view and a persisted preview pass whole as in round 1; within the bars passes', () => {
    for (const [, text] of FIXTURES) {
      expect(route(input(text, { limits: SMALL, isError: true }), OPTS)).toBeUndefined()
      expect(route(input(text, { limits: SMALL, command: 'cat out.txt' }), OPTS)).toBeUndefined()
    }
    expect(route(input(`<persisted-output>\nOutput too large.\n${F.JOURNALCTL}`), ALL_ON)).toBeUndefined()
    expect(route(input('short\ntext'), ALL_ON)).toBeUndefined()
  })
})

describe('1. a failed result reaches only its failure-safe filter', () => {
  const pytest = (opts: ShortenOptions) => route(input(F.PYTEST_FAIL, { limits: SMALL, isError: true, command: 'cd /work/shop && python3 -m pytest -q' }), opts)

  test('only the enabled failure-safe family is planned, lint excluded at high', () => {
    for (const [family, command] of [['git-net', 'git fetch'], ['pytest', 'pytest -q'], ['lint', 'ruff check .'], ['ansible', 'ansible-playbook site.yml'], ['install', 'npm install']] as const) {
      const failed = input(F.PYTEST_FAIL, { command, isError: true, limits: SMALL })
      expect(plan(failed, ALL_ON).map(s => s.name)).toEqual(family === 'lint' ? [] : [`cmd:${family}`])
      expect(plan(failed, rows({ commands: true, commandFamilies: [family] })).map(s => s.name)).toEqual([`cmd:${family}`])
    }
  })

  test('a failed pytest run takes its filter with Commands on, every error line kept; else it passes whole', () => {
    expect(pytest(OPTS)).toBeUndefined()
    const got = pytest(rows({ commands: true }))
    expect(got?.cut).toBe('cmd:pytest')
    for (const line of F.PYTEST_FAIL.split('\n').filter(l => ERROR_LINE.test(l))) expect(got!.text.split('\n')).toContain(line)
    expect(pytest(rows({ commands: true, commandFamilies: ['lint', 'ansible'] }))).toBeUndefined()
  })

  test('a failed ansible run keeps every error line through cmd:ansible', () => {
    const got = route(input(F.ANSIBLE_RUN, { limits: SMALL, isError: true, command: 'ansible-playbook -i hosts site.yml' }), rows({ commands: true }))
    expect(got?.cut).toBe('cmd:ansible')
    for (const line of F.ANSIBLE_RUN.split('\n').filter(l => ERROR_LINE.test(l))) expect(got!.text.split('\n')).toContain(line)
  })

  test('a failed journalctl passes whole: logs is not failure-safe, and no log, structured or generic cut runs', () => {
    expect(route(input(F.JOURNALCTL, { isError: true, command: 'journalctl -u app --no-pager' }), ALL_ON)).toBeUndefined()
  })

  test('a failure-safe filter that declines passes the result whole, never the generic cut', () => {
    // git push output with no progress line: the git-net drop-list drops nothing.
    expect(route(input(F.KUBECTL_DESCRIBE, { limits: SMALL, isError: true, command: 'git push origin main' }), ALL_ON)).toBeUndefined()
  })

  test('every fixture failed, with every row on, takes no cut but a failure-safe filter', () => {
    for (const command of [undefined, 'cat x.log', 'curl -s https://h/api', 'journalctl -u app', 'git diff', 'pytest -q', 'ansible-playbook site.yml']) {
      for (const [, text] of FIXTURES) {
        const got = route(input(text, { limits: SMALL, isError: true, command }), ALL_ON)
        if (got !== undefined) expect(['cmd:pytest', 'cmd:ansible', 'cmd:lint', 'cmd:git-net', 'cmd:install']).toContain(got.cut)
      }
    }
  })

})

describe('2. a file view passes whole, but a log-shaped one takes the log cut with Log file views on', () => {
  const view = (text: string, command = 'tail -n 600 /var/log/app.log') => input(text, { command })

  test('tail of a log: whole with logs off, the log cut with logs on', () => {
    expect(route(view(F.JOURNALCTL), OPTS)).toBeUndefined()
    const got = route(view(F.JOURNALCTL), rows({ logs: true }))
    expect(got?.cut).toBe('log')
    expect(got!.text.split('\n')[0]).toContain(SAVED)
  })

  test('a file view that is not a log passes whole with every row on', () => {
    for (const text of [F.GIT_DIFF_40_FILES, F.MARKDOWN_PAGE, F.GLOB_LIST, F.COMPACT_JSON, F.ANSIBLE_RUN]) expect(route(view(text, 'cat out.txt'), ALL_ON)).toBeUndefined()
  })

  test('a file view inside cd &&, A=B or sudo passes whole too', () => {
    for (const command of ['cd /x && cat out.txt', 'LC_ALL=C sed -n 1,400p out.txt', 'sudo cat /etc/out.txt']) expect(route(view(F.ANSIBLE_RUN, command), ALL_ON)).toBeUndefined()
  })

  test('a line of several file views passes whole too, with cd, echo or a pipe between them', () => {
    for (const command of ['cd /x; sed -n 1,400p a.txt; echo ---; sed -n 1,400p b.txt', 'cat out.txt | head -400', 'cd /x && cat a.txt && nl -ba b.txt', '/bin/cat out.txt']) expect(route(view(F.ANSIBLE_RUN, command), ALL_ON)).toBeUndefined()
    // A program beside the views prints its own output, and echo alone views no file.
    for (const command of ['cd /x; cat a.txt; ./worker --run', 'echo ---; ./worker --run', 'cd /x; echo ---']) expect(route(view(F.ANSIBLE_RUN, command), ALL_ON)).toBeDefined()
  })

  test('a log cut that declines on a file view passes whole; the same log out of a program gets the generic cut', () => {
    const big = rows({ logs: true, logLines: 1000 })
    expect(shapeOf(UNIQUE_LOG)).toBe('log')
    const wide = { chars: 100000, lines: 120 }
    expect(route({ ...view(UNIQUE_LOG), limits: wide }, big)).toBeUndefined()
    expect(route(input(UNIQUE_LOG, { limits: wide, command: './worker --run' }), big)?.cut).toBe('generic')
  })

})

describe('3. structured data, before any command filter', () => {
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

  test('a huge nested one-line JSON from curl passes whole, never generic', () => {
    const nest = (d: number): unknown => (d === 0 ? range(40).map(i => ({ id: i, name: `item ${i}`, tags: ['a', 'b'] })) : { level: d, child: nest(d - 1), list: range(30) })
    const text = JSON.stringify({ data: range(20).map(() => nest(6)) })
    expect(text.split('\n').length).toBe(1)
    expect(route(input(text, { command: 'curl -s https://h/api/tree' }), ALL_ON)).toBeUndefined()
  })

  test('structured output of a command with a filter takes the structured rule, not the filter', () => {
    expect(route(input(F.COMPACT_JSON, { command: 'git show HEAD:dashboards/api.json' }), ALL_ON)).toBeUndefined()
    expect(route(input(F.YAML_MANIFEST, { limits: SMALL, command: 'kubectl logs deploy/web' }), ALL_ON)?.cut).toBe('structured-outline')
  })

  test('structured output of a command that names a file passes whole, wrappers peeled first', () => {
    for (const command of ['jq . dashboards/api.json', 'sudo jq . /srv/api.json', 'timeout 10 jq . api.json', "ssh h 'cat /srv/deploy.yaml'", 'python3 tools/show.py api.json']) {
      expect(route(input(F.GRAFANA_DASHBOARD, { limits: SMALL, command }), ALL_ON)).toBeUndefined()
    }
    expect(route(input(F.GRAFANA_DASHBOARD, { limits: SMALL, command: 'curl -s https://h/api/dashboards/uid/x' }), ALL_ON)).toBeUndefined()
  })

  test('a structured cut that is not minGain smaller passes whole, never the generic cut', () => {
    // Measured: the outline is 36% smaller than these 200 short keys, the generic cut 52%.
    const keys = { ...input(['---', ...range(200).map(i => `k${i}: 1`)].join('\n')), limits: { chars: 100000, lines: 120 } }
    expect(route(keys, rows({ minGain: 30 }))?.cut).toBe('structured-outline')
    expect(route(keys, rows({ minGain: 40 }))).toBeUndefined()
    expect(route(keys, rows({ minGain: 40, structured: false }))?.cut).toBe('generic')
  })

  test('a structured fixture takes no cut but a structured one, at any minGain and with every row on', () => {
    for (const opts of [OPTS, ALL_ON, rows({ minGain: 0 }), rows({ minGain: 50 }), rows({ minGain: 90 })]) {
      for (const name of STRUCTURED) {
        const got = route(input(F[name as keyof typeof F] as string, { limits: SMALL, command: 'curl -s https://h/api' }), opts)
        if (got !== undefined) expect(STRUCTURED_CUTS).toContain(got.cut)
      }
    }
  })

  test('ansible, kubectl describe and systemctl status are no YAML: the generic cut or their filter (Review Focus 2)', () => {
    // Grown past the generic cut's 80 lines: more events, more journal lines under the status.
    const events = range(100).map(i => `  Warning  BackOff    ${i + 3}m                kubelet            Back-off restarting failed container web (attempt ${i + 2})`)
    const kubectl = `${F.KUBECTL_DESCRIBE.trimEnd()}\n${events.join('\n')}`
    const systemctl = [F.SYSTEMCTL_STATUS, ...F.JOURNALCTL.split('\n').slice(3, 120)].join('\n')
    const cases: Array<[string, string]> = [[F.ANSIBLE_RUN, 'ansible-playbook -i hosts site.yml'], [kubectl, 'kubectl describe pod web'], [systemctl, 'systemctl status app']]
    for (const [text, command] of cases) {
      const got = route(input(text, { limits: SMALL, command }), OPTS)
      expect(got?.cut).toBe('generic')
      expect(got!.text).toBe(roundOne(text, SMALL)!)
    }
    expect(route(input(F.ANSIBLE_RUN, { limits: SMALL, command: 'ansible-playbook site.yml' }), rows({ commands: true }))?.cut).toBe('cmd:ansible')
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

  test('the same jq -c stream of a file outside tool-results takes the log cut', () => {
    expect(route(input(compact, { limits: SMALL, command: "jq -c '.items[]' incidents.json" }), ALL_ON)?.cut).toBe('log')
  })
})

describe('4. command filters, 5. shapes, 6. the generic cut, 7. minGain last', () => {
  test('a family missing from Command families gets no filter', () => {
    const log = (opts: ShortenOptions) => route(input(F.GIT_LOG, { command: 'git log -n 40' }), opts)
    expect(log(rows({ commands: true }))?.cut).toBe('cmd:git-log')
    expect(log(rows({ commands: true, commandFamilies: ['pytest', 'lint'] }))?.text).toBe(roundOne(F.GIT_LOG, BARS))
    expect(log(rows({ commands: true, commandFamilies: [] }))?.cut).toBe('generic')
  })

  test('a filter that declines falls through to the shape cut', () => {
    // git fetch output with no progress line: git-net drops nothing, the log cut takes it.
    expect(route(input(F.JOURNALCTL, { command: 'git fetch origin' }), ALL_ON)?.cut).toBe('log')
  })

  test('each shape takes its cut with its row on', () => {
    expect(route(input(F.JSON_LINES), ALL_ON)?.cut).toBe('log')
    expect(route(input(F.GIT_DIFF_40_FILES), ALL_ON)?.cut).toBe('diff')
    expect(route(input(F.MARKDOWN_PAGE, { tool: 'WebFetch' }), ALL_ON)).toBeUndefined()
    expect(route(input(F.GLOB_LIST, { tool: 'Glob' }), ALL_ON)?.cut).toBe('paths')
    expect(route(input(F.JSON_LINES), OPTS)?.cut).toBe('generic')
  })

  test('the 40-file diff keeps its diff cut over the bars when it beats minGain; the 3000-line new file gets the generic cut', () => {
    const diffs = rows({ diffs: true })
    const got = route(input(F.GIT_DIFF_40_FILES), diffs)
    expect(got?.cut).toBe('diff')
    // Measured: the cut stays over the lines bar (every header kept) and is at least 10% smaller.
    expect(got!.text.split('\n').length).toBeGreaterThan(BARS.lines)
    expect(got!.text.length).toBeLessThanOrEqual(F.GIT_DIFF_40_FILES.length * 0.9)
    const big = route(input(NEW_FILE_DIFF), diffs)
    expect(big?.cut).toBe('generic')
    expect(big!.text).toBe(roundOne(NEW_FILE_DIFF, BARS)!)
  })

  test('a doc page gets the generic cut', () => {
    const page = range(150).flatMap(i => ['', `## Section ${i}`, `Text of section ${i}.`]).join('\n')
    expect(route(input(page, { tool: 'WebFetch' }), ALL_ON)?.cut).toBe('generic')
  })

  test('minGain is the last check: a cut not N% smaller passes whole', () => {
    expect(route(input(F.ANSIBLE_RUN, { limits: SMALL }), rows({ minGain: 0 }))?.cut).toBe('generic')
    expect(route(input(F.ANSIBLE_RUN, { limits: SMALL }), rows({ minGain: 90 }))).toBeUndefined()
    expect(route(input(F.ANSIBLE_RUN, { limits: SMALL, command: 'ansible-playbook site.yml' }), rows({ minGain: 90, commands: true }))).toBeUndefined()
  })

  test('the same input twice gives the same cut', () => {
    for (const [, text] of FIXTURES) expect(route(input(text, { limits: SMALL }), ALL_ON)).toEqual(route(input(text, { limits: SMALL }), ALL_ON))
  })
})

describe('wantsGzip: the route can reach the log cut, and Log gzip is on', () => {
  test('a log with Logs on, a logs-family command, a log-shaped file view', () => {
    expect(wantsGzip(input(F.JOURNALCTL), rows({ logs: true }))).toBe(true)
    expect(wantsGzip(input(F.JOURNALCTL, { command: 'journalctl -u app' }), rows({ commands: true }))).toBe(true)
    expect(wantsGzip(input(F.JOURNALCTL, { command: 'tail -n 600 app.log' }), rows({ logs: true }))).toBe(true)
  })

  test('never with Log gzip off, a failed result, a saved read, structured data, a text within the bars or the rows off', () => {
    expect(wantsGzip(input(F.JOURNALCTL), rows({ logs: true, logGzip: false }))).toBe(false)
    expect(wantsGzip(input(F.JOURNALCTL, { isError: true, command: 'journalctl -u app' }), ALL_ON)).toBe(false)
    expect(wantsGzip(input(F.JOURNALCTL, { command: `tail -n 600 ${DIR}/shortened-x.txt` }), ALL_ON)).toBe(false)
    expect(wantsGzip(input(F.COMPACT_JSON, { command: 'journalctl -o json-pretty' }), ALL_ON)).toBe(false)
    expect(wantsGzip(input('a\nb'), ALL_ON)).toBe(false)
    expect(wantsGzip(input(F.JOURNALCTL), OPTS)).toBe(false)
    expect(wantsGzip(input(F.JOURNALCTL, { command: 'tail -n 600 app.log' }), OPTS)).toBe(false)
  })

  test('the route hands the ratio to the log cut and to the logs filter', () => {
    for (const ratio of [undefined, 0.1, 0.9]) {
      expect(route(input(F.JAVA_TRACE), rows({ logs: true }), ratio)?.text).toBe(logCut(F.JAVA_TRACE, SAVED, BARS, rows({ logs: true }), ratio)!)
      const cmd = rows({ commands: true })
      expect(route(input(F.JOURNALCTL, { command: 'journalctl -u app' }), cmd, ratio)?.text).toBe(commandCut('logs', F.JOURNALCTL, SAVED, BARS, cmd, ratio)!)
    }
  })
})
