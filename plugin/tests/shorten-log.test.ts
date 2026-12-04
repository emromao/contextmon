import { expect, test } from 'claude-code/testing'
import { fake } from './fake'

import { gzipRatio } from '../hooks/shorten/gzip'
import { logBudget, logCut, scoreLine, templateOf } from '../hooks/shorten/log'
import type { ShortenOptions } from '../hooks/shorten/options'
import type { Limits } from '../hooks/shorten/cut'
import * as F from './shorten-fixtures'

const SAVED = '/h/.claude/projects/-w/s/tool-results/shortened-1.txt'
const LIMITS: Limits = { chars: 100_000, lines: 120 }
const OPTS: ShortenOptions = F.opts()
const WIDE: ShortenOptions = { ...OPTS, logLines: 1000 }
const range = (n: number) => Array.from({ length: n }, (_, i) => i)
// A letters-only word for n, from g-z: no digit, no hex letter, no level word, so each n is its own template.
const word = (n: number): string => (n < 20 ? '' : word(Math.floor(n / 20))) + String.fromCharCode(103 + (n % 20))
const info = (i: number) => `2026-11-05T10:00:00Z INFO worker ${word(i)} synced shelf ${word(i * 7 + 3)}`
const body = (cut: string) => cut.split('\n').slice(2)
const head = (cut: string) => /^\[shortened: log, (\d+)\/(\d+) lines, (\d+) repeats collapsed(?:, (\d+) of (\d+) error lines shown)?; all (\d+) in (.+)\]$/.exec(cut.split('\n')[0]!)
const cut = (text: string, opts = OPTS, ratio?: number, limits = LIMITS) => {
  const out = logCut(text, SAVED, limits, opts, ratio)
  expect(out).toBeDefined()
  return out!
}
// The ruling's error words, an oracle apart from log.ts: a level word scoreLine scores 1, Exception, Traceback;
// a zero count (failed=0) is none. Each such line is in the cut, or the first line counts it.
const ERROR_WORD = /\b(?:error|fatal|critical|panic|failed|fail|exception|traceback)\b(?!(?:=|":\s*)0(?![\w.]))/i
const errorsOf = (text: string) => text.split('\n').filter(line => ERROR_WORD.test(line))
type Trace = (k: number) => readonly string[]
// n traces, each followed by `gap` info lines.
const traced = (trace: Trace, gap = 30, n = 5) => range(n).flatMap(k => [...trace(k), ...range(gap).map(j => info(k * 40 + j))]).join('\n')
/** Of trace k's lines that trace 0 does not have in the same place, the cut shows exactly its error lines. */
const showsOnlyErrors = (trace: Trace, k: number, out: string) => {
  const own = trace(k).filter((line, j) => line !== trace(0)[j])
  expect(own.filter(line => body(out).includes(line))).toEqual(own.filter(line => ERROR_WORD.test(line)))
}
/** How many error lines of `text` the cut does not show (each shown line covers one; lineClip allowed). */
const lost = (text: string, out: string, opts: ShortenOptions) => {
  const shown = body(out)
  const clip = (line: string) => (opts.lineClip > 0 && line.length > opts.lineClip ? `${line.slice(0, opts.lineClip)} [… line cut]` : line)
  return errorsOf(text).filter(line => {
    const at = shown.indexOf(clip(line))
    if (at >= 0) shown.splice(at, 1)
    return at < 0
  }).length
}
const pyRaise: Trace = k => [
  'Traceback (most recent call last):',
  ...range(4).flatMap(j => [`  File "/srv/${word(k * 20 + j)}.py", line 3, in ${word(k * 20 + j)}`, `    raise_${word(k * 20 + j)}("connection failed")`]),
  `RuntimeError: connection to shard${k + 1} failed`,
]
const pyGroup: Trace = k => [
  'Traceback (most recent call last):',
  `  File "/srv/${word(k)}.py", line 12, in ${word(k)}`,
  '    raise ExceptionGroup("shard failed", errs)',
  '  | ExceptionGroup: shard failures (1 sub-exception)',
  '  +-+---------------- 1 ----------------',
  '    | Traceback (most recent call last):',
  `    |   File "/srv/error.py", line 5, in fail_${word(k)}`,
  `    |     raise ValueError("shard${k + 1} failed")`,
  `    | ValueError: shard${k + 1} failed`,
  '    +------------------------------------',
]
const goNested: Trace = k => [
  `panic: first ${word(k)} failed [recovered]`,
  `\tpanic: shard${k + 1} connection failed`,
  '',
  'goroutine 1 [running]:',
  `github.com/acme/app/error.fail_${word(k)}()`,
  `\t/srv/app/error/fail_${word(k)}.go:9 +0x45`,
  'panic({0x4b2f40?, 0xc000012345?})',
  '\t/usr/local/go/src/runtime/panic.go:770 +0x132',
  `main.inlined_${word(k)}(...)`,
  `\t/srv/app/error/inline_${word(k)}.go:4`,
  'main.main()',
  '\t/srv/app/main.go:12 +0x5d',
  'exit status 2',
]
const rustCauses: Trace = k => [
  "thread 'main' panicked at src/main.rs:20:10:",
  'called `Result::unwrap()` on an `Err` value: ',
  `    0: sync ${word(k)} failed`,
  `    1: shard${k + 1} connection failed`,
  'stack backtrace:',
  '   0: rust_begin_unwind',
  '             at /rustc/abc/library/std/src/panicking.rs:597:5',
  `   1: myapp::error::fail_${word(k)}`,
  `             at ./src/error/fail_${word(k)}.rs:8:5`,
  '   2: main',
  'note: Some details are omitted, run with `RUST_BACKTRACE=full` for a verbose backtrace.',
]

test('shorten_log_template: lines that differ only in a timestamp, a number, a UUID, a hex id, an IP or a duration share one template', () => {
  const a = '2026-11-05T10:00:01.123Z worker 3 job 1b4e28ba-2fa1-11d2-883f-0016d3cca427 sha 9f86d081884c7d65 from 10.0.0.12 took 8ms'
  const b = '2026-11-06T23:59:58.007Z worker 17 job 6fa459ea-ee8a-3ca4-894e-db77e160355e sha a3c1f00d7e22b041 from 203.0.113.200 took 1532ms'
  expect(templateOf(a)).toBe(templateOf(b))
  expect(templateOf('Nov 05 10:00:05 web-1 app[2211]: GET /healthz 200 8ms')).toBe(templateOf('Dec 15 22:13:01 web-2 app[987]: GET /healthz 503 41ms'))
  expect(templateOf(a)).not.toBe(templateOf(a.replace('worker', 'reader')))
  expect(templateOf('2026-11-05 10:00:01,123 ERROR [sync] retry 0x7ffd5a2c')).toBe(templateOf('2026-11-05 11:30:59,004 ERROR [sync] retry 0x1f'))
})

test('shorten_log_score: level words, a stack line and a summary line give the headroom scores', () => {
  const at = (line: string) => Math.round(scoreLine(line) * 100) / 100
  for (const line of ['ERROR db down', 'FATAL out of memory', 'FAIL tests/a.test.ts', 'thread main: panic in worker']) expect(at(line)).toBe(1)
  expect([at('WARN slow'), at('INFO up'), at('DEBUG x=1'), at('TRACE enter'), at('plain line')]).toEqual([0.5, 0.1, 0.05, 0.02, 0.1])
  expect(at('\tat com.example.Shop.run(Shop.java:42)')).toBe(0.4)
  expect(at('Traceback (most recent call last):')).toBe(0.4)
  expect([at('Total: 12 checks'), at('Process ended with exit code 2'), at('=== 3 passed in 1.20s ===')]).toEqual([0.5, 0.5, 0.5])
  expect(at('WARN Total queue 9 jobs')).toBe(0.5)
  expect(at('Summary: WARN 3 of 9')).toBe(0.9)
  // A JSON log line: its level field wins over a word in the message.
  expect(at('{"level":"warn","msg":"retry failed"}')).toBe(0.5)
  expect(at('{"severity":"ERROR","msg":"info page missing"}')).toBe(1)
  // A zero count (key=0, JSON "key":0) names no level; a nonzero one, or a hex code, still does.
  expect([at('vm-3 : ok=12 unreachable=0 failed=0 skipped=2'), at('{"batch":7,"failed":0}'), at('vm-4 : ok=9 failed=1'), at('ERROR code=0x1f')]).toEqual([0.1, 0.1, 1, 1])
})

test('shorten_log_repeats: JOURNALCTL folds its 500 health checks into one line with the count and the line range', () => {
  const out = cut(F.JOURNALCTL)
  expect(out.split('\n')[0]).toBe(`[shortened: log, 9/508 lines, 499 repeats collapsed; all 508 in ${SAVED}]`)
  const health = body(out).filter(line => line.includes('/healthz'))
  expect(health.length).toBe(1)
  expect(health[0]).toEndWith('(×500, lines 4–505)')
  expect(out).toContain('ERROR payment gateway returned 502 for order 88123')
  expect(out).toContain('WARN slow query on orders took 1532ms')
  expect(out).toContain('app.service: Deactivated successfully.')
})

test('shorten_log_errors: every error stays; 10 of them (the first 9 and the last) get 3 lines of context, the others are bare', () => {
  // Controller ruling: the 10-error cap limits only the errors that get context; it never drops an error line.
  const errAt = range(30).map(k => 20 + k * 12)
  const lines = range(400).map(i => (errAt.includes(i) ? `2026-11-05T10:00:00Z ERROR shelf ${word(i)} lost` : info(i)))
  const out = body(cut(lines.join('\n'), WIDE))
  expect(out.filter(line => line.includes(' ERROR '))).toEqual(errAt.map(i => lines[i]!))
  const context = (i: number) => [i - 3, i - 2, i - 1, i + 1, i + 2, i + 3].map(j => out.includes(lines[j]!))
  expect(errAt.map(context)).toEqual(errAt.map((_, k) => Array(6).fill(k < 9 || k === 29)))
})

test('shorten_log_error_fold: a zero count names no level and a fold keeps its level, so the failed=1 host of a long recap stays', () => {
  // Review: failed=0 scored as an error, so 50 recap hosts were 50 errors and the 10-error pick lost vm-27.
  const host = (i: number) => `vm-${i} : ok=12 changed=0 unreachable=0 failed=${i === 27 ? 1 : 0} skipped=2`
  const out = body(cut([...range(200).map(info), 'PLAY RECAP *********', ...range(50).map(host)].join('\n')))
  expect(out).toContain(host(27))
  expect(out).toContain(`${host(0)} (×49, lines 202–251)`)
  // Ruling: an error line never folds, so 500 retries keep the first logLines (100), and the first line counts them.
  const retries = range(500).map(i => `2026-11-05T10:00:00Z ERROR connect to db refused (attempt ${i + 1})`)
  const burst = cut([...range(100).map(info), ...retries].join('\n'))
  expect(body(burst)).toEqual(retries.slice(0, 100))
  expect(head(burst)!.slice(4, 6)).toEqual(['100', '500'])
})

test('shorten_log_error_names: error lines never fold, so every failing host (vm-27, web-3, 10.0.0.5) stays', () => {
  // Review: failed=1 on vm-27 and vm-40 folded into one 'vm-27 … (×2)' line, and of 3 fatal web-N lines only web-3 showed.
  const host = (i: number) => `vm-${i} : ok=12 changed=0 unreachable=0 failed=${i === 27 || i === 40 ? 1 : 0} skipped=2`
  const recap = body(cut([...range(200).map(info), 'PLAY RECAP *********', ...range(50).map(host)].join('\n')))
  expect([recap.includes(host(27)), recap.includes(host(40))]).toEqual([true, true])
  const webs = [3, 9, 14]
  const fatal = (n: number) => `fatal: [web-${n}]: FAILED! => {"changed": false, "msg": "non-zero return code", "rc": 1}`
  const total = (n: number) => `web-${n} : ok=7 changed=1 unreachable=0 failed=1 skipped=0`
  const out = body(cut([...range(100).map(info), ...webs.map(fatal), ...range(100).map(i => info(i + 100)), 'PLAY RECAP ***', ...webs.map(total)].join('\n')))
  expect(webs.flatMap(n => [out.includes(fatal(n)), out.includes(total(n))])).toEqual(Array(6).fill(true))
  // Controller ruling: two hosts that differ only in an IP both stay.
  const byIp = (ip: string) => `fatal: [${ip}]: FAILED! => {"changed": false, "msg": "non-zero return code", "rc": 1}`
  const ips = body(cut([...range(100).map(info), byIp('10.0.0.5'), byIp('10.0.0.9'), ...range(100).map(i => info(i + 100))].join('\n')))
  expect([ips.includes(byIp('10.0.0.5')), ips.includes(byIp('10.0.0.9'))]).toEqual([true, true])
})

test('shorten_log_all_errors: past the 10 that get context, every error line stays bare, so all 21 failing hosts of 150 show', () => {
  // Controller ruling: the 150-host probe, every 7th host failed (21), lost 11 of them to the 10-error pick.
  const host = (i: number) => `vm-${i} : ok=12 changed=0 unreachable=0 failed=${i % 7 === 0 ? 1 : 0} skipped=2`
  const hosts = range(150).map(i => i + 1)
  const out = cut([...range(200).map(info), 'PLAY RECAP *********', ...hosts.map(host)].join('\n'))
  const failing = hosts.filter(i => i % 7 === 0)
  expect(failing.length).toBe(21)
  expect(failing.filter(i => body(out).includes(host(i)))).toEqual(failing)
  expect(head(out)![4]).toBeUndefined()
})

test('shorten_log_traces: at most 3 stack traces of at most 20 lines, runtime frames collapsed (JAVA_TRACE, PYTHON_TRACE)', () => {
  // The knee budget may drop a later trace that repeats the first: at most 3, at least the first.
  const java = cut(F.JAVA_TRACE)
  const causes = body(java).filter(line => line.startsWith('Caused by:')).length
  expect(causes).toBeGreaterThanOrEqual(1)
  expect(causes).toBeLessThanOrEqual(3)
  expect(java).toContain('frames collapsed]')
  // Head 3 frames and 5 app frames stay; later frames of a long trace fold into the marker.
  expect(java).not.toContain('OrderService.step8(')
  const py = cut(F.PYTHON_TRACE)
  // Each chained traceback is one trace that ends on its exception line.
  expect(py).toContain('httpx.ReadTimeout: timed out after 30s (batch 700)')
  expect(body(py).filter(line => line.startsWith('httpx.ReadTimeout: timed out after 30s')).length).toBeLessThanOrEqual(3)
  expect(py).toContain('frames collapsed]')
  expect(py).not.toContain('(batch 703)')
  for (const text of [java, py]) {
    const stack = body(text).filter(line => /^\s/.test(line) || /^(Caused by:|Traceback|The above|httpcore\.|httpx\.)/.test(line) || line === '')
    expect(stack.length).toBeLessThanOrEqual(60)
  }
  // Five traces that share no template: the cap keeps exactly the first 3, each within 20 lines.
  const shelves = range(5).flatMap(k => [
    `2026-11-05T10:00:00Z ERROR shelf ${word(k)} broke`,
    'Traceback (most recent call last):',
    ...range(14).flatMap(j => [`  File "/srv/${word(k * 20 + j)}.py", line 3, in ${word(k * 20 + j)}`, `    ${word(k * 20 + j)}()`]),
    `ValueError: shelf ${word(k)} is empty`,
    ...range(8).map(j => info(k * 10 + j)),
  ])
  const five = body(cut(shelves.join('\n'), WIDE))
  expect(five.filter(line => line.startsWith('ValueError:')).length).toBe(3)
  // Traceback is an error word: traces 4 and 5 show that line (and their ERROR line), no frame.
  expect(five.filter(line => line.startsWith('Traceback')).length).toBe(5)
  expect([3, 4].flatMap(k => range(14).map(j => `/srv/${word(k * 20 + j)}.py"`)).filter(file => five.some(line => line.includes(file)))).toEqual([])
  expect(five.filter(line => /^ |^Traceback|^ValueError/.test(line)).length).toBeLessThanOrEqual(60)
  expect(five).toContain(`ValueError: shelf ${word(2)} is empty`)
})

test('shorten_log_trace_errors: a trace past the third keeps only its error lines, as bare lines, and the count covers every trace', () => {
  // Controller ruling: 5 traces ending 'RuntimeError: connection to shardN failed' lost shard4 and shard5 with no count.
  const five = cut(traced(pyRaise), WIDE)
  expect(range(5).filter(k => body(five).includes(pyRaise(k).at(-1)!))).toEqual(range(5))
  // Traces 4 and 5 show their error lines (the `connection failed` echoes, the exception), no frame.
  for (const k of [3, 4]) showsOnlyErrors(pyRaise, k, five)
  expect(head(five)![4]).toBeUndefined()
  // More error lines than logLines or the chars bar allows: the first ones stay, in order, and the first line counts them.
  const log = traced(pyRaise, 5, 30)
  const capped = cut(log, { ...OPTS, logLines: 20 })
  expect(head(capped)!.slice(4, 6)).toEqual(['20', String(errorsOf(log).length)])
  expect(body(capped)).toEqual(errorsOf(log).slice(0, 20))
  const tight = cut(log, WIDE, undefined, { chars: 600, lines: 120 })
  expect(tight.length).toBeLessThanOrEqual(600)
  const [, n, , , e, f] = head(tight)!
  expect([Number(n), Number(f)]).toEqual([Number(e), errorsOf(log).length])
  expect(body(tight)).toEqual(errorsOf(log).slice(0, Number(e)))
})

test('shorten_log_trace_kinds: an error line in a trace (an ExceptionGroup `| ValueError:`, a go `\\tpanic:`, a rust cause) stays; past the third trace only error lines show', () => {
  // Review: 5 such traces kept the error lines of traces 1-3 only, and the first line counted none of the lost ones.
  for (const [trace, errorAt] of [[pyGroup, [8]], [goNested, [0, 1]], [rustCauses, [2, 3]]] as const) {
    const log = traced(trace)
    const five = cut(log, WIDE)
    for (const at of errorAt) expect(range(5).filter(k => body(five).includes(trace(k)[at]!))).toEqual(range(5))
    for (const k of [3, 4]) showsOnlyErrors(trace, k, five)
    expect(head(five)![4]).toBeUndefined()
    // Ruling: F counts every input line with an error word, frames and echoes too (`/error/`, `panic(`, `fail_`).
    expect(head(cut(log, { ...OPTS, logLines: 3 }))!.slice(4, 6)).toEqual(['3', String(errorsOf(log).length)])
  }
  // A gutter line right under a plain frame's echo is no echo: it is wider, but not in the frame's own indent.
  const plain = (k: number) => ['Traceback (most recent call last):', `  File "/srv/${word(k)}.py", line 3, in run`, '    work()', `  | ValueError: shard${k + 1} failed`]
  const mixed = cut(traced(plain), WIDE)
  expect(range(5).filter(k => body(mixed).includes(plain(k)[3]!))).toEqual(range(5))
})

test('shorten_log_error_property: every error line of every fixture and probe is in the cut, or the first line says E of F (ruling)', () => {
  const recap = [...range(200).map(info), 'PLAY RECAP ***', ...range(150).map(i => `vm-${i + 1} : ok=12 changed=0 failed=${(i + 1) % 7 === 0 ? 1 : 0} skipped=2`)].join('\n')
  const ips = [...range(100).map(info), ...range(40).map(i => `fatal: [10.0.${i % 3}.${i + 5}]: FAILED! => {"msg": "non-zero return code", "rc": 1}`), ...range(100).map(i => info(i + 100))].join('\n')
  // Reviewer probes: a rust cause read as a symbol, rust panics that run into timestamp lines, go panics that differ in a number.
  const rustDb: Trace = k => ["thread 'main' panicked at src/db.rs:41:9:", 'called `Result::unwrap()` on an `Err` value: ', `    0: db.shard${k + 1}.failed`, '    1: connection refused', 'stack backtrace:', '   0: rust_begin_unwind', '   1: app::db::open', 'note: run with `RUST_BACKTRACE=1`']
  const rustTimed: Trace = k => [`thread 'main' panicked at src/main.rs:${k + 9}:5:`, `shard${k + 1} failed`, ...range(6).map(j => `2026-11-05T10:00:0${j}Z ${j % 3 ? 'INFO' : 'ERROR'} worker ${word(k * 10 + j)} retry`)]
  const goSecond: Trace = k => [`panic: second ${k + 1} failed`, '', 'goroutine 1 [running]:', 'main.main()', '\t/srv/app/main.go:12 +0x5d', 'exit status 2']
  const probes = [recap, ips, ...[pyRaise, pyGroup, goNested, rustCauses, rustDb, rustTimed, goSecond].map(trace => traced(trace))]
  const texts = [...Object.values(F).filter((one): one is string => typeof one === 'string'), ...probes]
  let cuts = 0
  for (const text of texts)
    for (const [opts, limits] of [[OPTS, LIMITS], [WIDE, LIMITS], [{ ...OPTS, logLines: 3 }, LIMITS], [WIDE, { chars: 900, lines: 120 }]] as const) {
      const out = logCut(text, SAVED, limits, opts)
      if (out === undefined) continue
      cuts++
      const [miss, all] = [lost(text, out, opts), errorsOf(text).length]
      const [, n, , , e, f] = head(out)!
      expect([text.slice(0, 30), Number(n) <= opts.logLines, e, f]).toEqual([text.slice(0, 30), true, ...(miss === 0 ? [undefined, undefined] : [String(all - miss), String(all)])])
    }
  // Most texts cut at most option sets, so the property is not met by passing every text whole.
  expect(cuts).toBeGreaterThanOrEqual(probes.length * 4)
})

test('shorten_log_warnings_summaries: at most 5 warnings, every summary line, the first 10 and the last 20 lines', () => {
  const lines = range(300).map(i => {
    if (i >= 100 && i < 112) return `2026-11-05T10:00:00Z WARN shelf ${word(i)} is slow`
    if (i >= 150 && i < 165) return `Total ${word(i)} shelves: 4`
    return info(i)
  })
  const out = body(cut(lines.join('\n'), WIDE))
  expect(out.filter(line => line.includes(' WARN ')).length).toBe(5)
  for (const i of range(15)) expect(out).toContain(lines[150 + i]!)
  for (const i of [...range(10), ...range(20).map(j => 280 + j)]) expect(out).toContain(lines[i]!)
})

test('shorten_log_cap: never more lines than logLines; when the errors alone pass it or the chars bar, the first line counts the ones shown', () => {
  const errAt = range(400).filter(i => i >= 40 && i < 360 && i % 4 === 0)
  const lines = range(400).map(i => (errAt.includes(i) ? `2026-11-05T10:00:00Z ERROR shelf ${word(i)} lost` : i % 4 === 1 ? `Total ${word(i)} shelves: 4` : info(i)))
  const out = cut(lines.join('\n'), { ...OPTS, logLines: 20 })
  // The errors go first, in order: the first 20 of the 80 fill the cap, and the first line says so.
  expect(body(out)).toEqual(errAt.slice(0, 20).map(i => lines[i]!))
  expect(out.split('\n')[0]).toBe(`[shortened: log, 20/400 lines, 0 repeats collapsed, 20 of 80 error lines shown; all 400 in ${SAVED}]`)
  // The chars bar: the errors that fit stay, in order, and the count says how many.
  const tight = cut(lines.join('\n'), WIDE, undefined, { chars: 1500, lines: 120 })
  expect(tight.length).toBeLessThanOrEqual(1500)
  const [, n, , , e, f] = head(tight)!
  expect([Number(n), Number(f)]).toEqual([Number(e), 80])
  expect(Number(e)).toBeLessThan(80)
  expect(body(tight)).toEqual(errAt.slice(0, Number(e)).map(i => lines[i]!))
})

test('shorten_log_budget: a text that barely compresses gets up to 20% more lines; without gzip the unique-template share points the same way', () => {
  const unique = range(200).map(i => templateOf(info(i)))
  const low = logBudget(unique, 1000, 0.1)
  const high = logBudget(unique, 1000, 0.9)
  expect(high).toBeGreaterThan(low)
  expect(high).toBeLessThanOrEqual(Math.floor(low * 1.2))
  // All unique: the share (1) sizes it like a text that barely compresses.
  expect(logBudget(unique, 1000)).toBe(high)
  // 50 templates over 200 lines: the share (0.25) sizes it near a text that compresses well.
  const repeated = range(200).map(i => templateOf(info(i % 50)))
  expect(logBudget(repeated, 1000)).toBeGreaterThanOrEqual(logBudget(repeated, 1000, 0.1))
  expect(logBudget(repeated, 1000)).toBeLessThan(logBudget(repeated, 1000, 0.9))
  expect(logBudget(unique, 150, 0.9)).toBe(150)
  // A ratio out of range or not finite falls back to the share.
  expect(logBudget(repeated, 1000, Number.NaN)).toBe(logBudget(repeated, 1000))
})

test('shorten_log_gzip_row: with logGzip off the cut ignores the ratio', () => {
  const text = range(300).map(info).join('\n')
  const off = { ...WIDE, logGzip: false }
  expect(logCut(text, SAVED, LIMITS, off, 0.9)).toBe(logCut(text, SAVED, LIMITS, off, 0.1))
})

test('shorten_log_min_gain: a log of all-unique lines whose cut is not minGain smaller passes whole', () => {
  const text = range(32).map(info).join('\n')
  expect(logCut(text, SAVED, LIMITS, OPTS)).toBeUndefined()
  expect(logCut(text, SAVED, LIMITS, OPTS, 0.1)).toBeUndefined()
})

test('shorten_log_no_repeats: a long log with no repeated line and no gzip still gets a cut at least minGain smaller (Review Focus 5)', () => {
  const text = range(300).map(info).join('\n')
  const out = cut(text)
  expect(out.length).toBeLessThanOrEqual(text.length * 0.9)
  expect(head(out)![3]).toBe('0')
  expect(out.split('\n')[0]).toEndWith(`all 300 in ${SAVED}]`)
})

test('shorten_log_clip: each line passes lineClip and the whole cut stays within the chars bar', () => {
  const long = range(300).map(i => `${info(i)} ${'payload '.repeat(30 + (i % 7))}`)
  long[0] = `${info(0)} ${'x'.repeat(2000)}`
  const out = cut(long.join('\n'), OPTS, undefined, { chars: 6000, lines: 120 })
  expect(out.length).toBeLessThanOrEqual(6000)
  expect(body(out)[0]).toBe(`${long[0]!.slice(0, 400)} [… line cut]`)
  expect(Number(head(out)![1])).toBe(body(out).length)
  const whole = cut(long.join('\n'), { ...OPTS, lineClip: 0 })
  expect(body(whole)[0]).toBe(long[0])
  // JSON Lines (spec: they go to the log cut) fold by template too: info and warn are one line each; the 6 errors never fold.
  const json = cut(F.JSON_LINES)
  expect(body(json).length).toBe(8)
  expect(body(json).filter(line => line.includes('"level":"error"'))).toEqual(errorsOf(F.JSON_LINES))
})

test('shorten_log_deterministic: the same text, path and options give the same cut', () => {
  expect(logCut(F.JAVA_TRACE, SAVED, LIMITS, OPTS, 0.3)).toBe(logCut(F.JAVA_TRACE, SAVED, LIMITS, OPTS, 0.3))
})

test('shorten_log_gzip_ratio: compressed size over the text bytes, from gzip -1 through sh with the text on stdin', async () => {
  const text = 'é'.repeat(100) // 200 bytes, 100 chars
  const { $, runs } = fake({ answer: () => ({ stdout: '     50\n' }) })
  const run = $.process.run
  $.process.run = (argv, init) => {
    expect(init).toEqual({ cwd: '/', stdin: text, timeoutMs: 2000 })
    return run(argv, init)
  }
  expect(await gzipRatio($, text)).toBe(0.25)
  expect(runs[0]).toEqual(['sh', '-c', 'command -v gzip >/dev/null 2>&1 || exit 127; gzip -1 -c | wc -c'])
})

test('shorten_log_gzip_fail: no gzip, a failed or timed-out run or no usable size gives undefined', async () => {
  const text = 'a log line\n'.repeat(50)
  const replies: (() => { exitCode: number; stdout: string })[] = [
    () => { throw new Error('timed out after 2000 ms') },
    () => ({ exitCode: 127, stdout: '', stderr: '' }),
    () => ({ exitCode: 0, stdout: '0\n', stderr: 'gzip: not found' }),
    () => ({ exitCode: 1, stdout: '120\n', stderr: 'gzip: broken pipe' }),
    () => ({ exitCode: 0, stdout: 'abc\n', stderr: '' }),
    () => ({ exitCode: 0, stdout: '', stderr: '' }),
    () => ({ exitCode: 0, stdout: '9999\n', stderr: '' }),
  ]
  for (const reply of replies) expect(await gzipRatio(fake({ answer: reply }).$, text)).toBeUndefined()
  expect(await gzipRatio(fake({ answer: () => ({ stdout: '20' }) }).$, '')).toBeUndefined()
})
