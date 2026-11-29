import type { On } from 'claude-code'
import { expect, mock, test, type Engine } from 'claude-code/testing'

import { HELP_TEXT, QUESTIONS, optionsFor, parseArgs, statusText, valueFrom } from '../hooks/command'
import { DEFAULTS } from '../hooks/config'
import { FETCH_TEXT } from '../hooks/fetchflow'
import { dropMemory } from '../hooks/prunestate'
import { engine } from './engine'

const bind = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
const run = ($: Engine, args = '') => $.command.run({ command: 'contextmon', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })

test('parseArgs', () => {
  expect([' ', 'on', ' OFF ', 'config', 'x', 'on off', ' Prune ', 'prune 3', 'prune INSIDE', 'prune 11', 'prune x', 'prune 1 2'].map(parseArgs))
    .toEqual(['status', 'on', 'off', 'config', 'help', 'help', { prune: { keep: 0 } }, { prune: { keep: 3 } }, { prune: { inside: true } }, 'help', 'help', 'help'])
})
test('prune questions follow the compact settings', () => {
  expect(QUESTIONS.map(q => q.key).slice(-5)).toEqual(['pruneEnabled', 'pruneThresholdTokens', 'pruneKeepTurns', 'pruneIdle', 'pruneInsideTurn'])
})
test('optionsFor: the current value first, 4 labels at most', () => {
  expect(optionsFor('thresholdPct', DEFAULTS)).toEqual(['20 (now)', '30', '40'])
  expect(optionsFor('thresholdPct', { ...DEFAULTS, thresholdPct: 25 })).toEqual(['25 (now)', '20', '30', '40'])
  expect(optionsFor('pruneThresholdTokens', { ...DEFAULTS, pruneThresholdTokens: 15000 })).toEqual(['15000 (now)', '5000', '10000', '20000'])
  expect(optionsFor('pruneKeepTurns', DEFAULTS)).toEqual(['1 (now)', '0', '2'])
  expect(optionsFor('pruneEnabled', DEFAULTS)).toEqual(['Off (now)', 'On'])
  expect(optionsFor('enabled', DEFAULTS)).toEqual(['On (now)', 'Off'])
  expect(optionsFor('workflowWaitPts', DEFAULTS)).toEqual(['5 (now)', 'Off', '10'])
  expect(optionsFor('onTimeout', DEFAULTS)).toEqual(['Nothing (now)', 'Compact'])
})
test('valueFrom: labels, numbers in range, nothing else', () => {
  expect(valueFrom('enabled', 'Off')).toBe(false)
  expect(valueFrom('enabled', 'On (now)')).toBe(true)
  expect(valueFrom('onTimeout', 'Compact')).toBe('compact')
  expect(valueFrom('workflowWaitPts', 'Off')).toBe(0)
  expect(valueFrom('workflowWaitPts', '7')).toBeUndefined()
  expect(valueFrom('pruneThresholdTokens', '20000')).toBe(20000)
  expect(valueFrom('pruneKeepTurns', '0')).toBe(0)
  expect(valueFrom('thresholdPct', '30')).toBe(30)
  expect(valueFrom('answerTimeoutMin', '0')).toBe(0)
  for (const bad of ['abc', '-5', '1e9', '20.5', '0', '']) expect(valueFrom('thresholdPct', bad)).toBeUndefined()
})
test('statusText: names the state, each setting, the context and the lifetime', () => {
  const text = statusText(DEFAULTS, 33.6, '1h')
  expect(text.endsWith(' Prune off: jump at 10000 tokens; 1 newest turns whole; idle on; inside turn on.')).toBe(true)
  expect(text.startsWith('on. Threshold 20%')).toBe(true)
  for (const part of ['20%', '34%', '10 min', '1h', 'nothing', '10 points', '20 points', '5 points']) expect(text).toContain(part)
  expect(statusText({ ...DEFAULTS, enabled: false, workflowWaitPts: 0 }, 1, '5m')).toContain('Workflow wait off')
})
test('command_registers_at_session_start', async ($, on) => {
  const names: string[] = []
  on('command.register', (_, e) => {
    names.push(e.name)
    return { value: { command: e.name } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  expect(names).toEqual([])
  await bind($)
  expect(names).toEqual(['contextmon'])
})
test('on_and_off_write_enabled', async ($, on) => {
  const b = engine(on)
  await bind($)
  expect(await run($, 'off')).toEqual({ text: 'off.' })
  expect(await run($, 'on')).toEqual({ text: 'on.' })
  expect(b.writes.map(text => JSON.parse(text))).toEqual([{ enabled: false }, { enabled: true }])
})
test('on_clears_this_sessions_off_state', async ($, on) => {
  const b = engine(on, { marks: new Map([['ca-1', 'off'], ['ca-2', 'off']]) })
  await bind($)
  await run($, 'on')
  expect(b.marks.get('ca-1')).toBe('idle')
  expect(b.marks.get('ca-2')).toBe('off')
})
test('unknown_argument_prints_the_help', async ($, on) => {
  engine(on)
  await bind($)
  expect(await run($, 'unknown')).toEqual({ text: HELP_TEXT })
})
test('status_reads_live_context_config_and_cache', async ($, on) => {
  const config = { enabled: false }
  const b = engine(on, { config, cacheLines: '{"ephemeral_1h_input_tokens":10}' })
  await bind($)
  b.s.pct = 33.6
  expect(await run($)).toEqual({ text: statusText({ ...DEFAULTS, enabled: false }, 33.6, '1h') })
})

async function openConfig($: Engine, on: On) {
  const clock = mock.clock(on)
  const b = engine(on)
  await bind($)
  expect(await run($, 'config')).toEqual({ text: 'the config dialog opens.' })
  await clock.settle()
  return { ...b, settle: clock.settle }
}

test('config_dialog_writes_each_answer', async ($, on) => {
  const b = await openConfig($, on)
  for (const [i, label] of ['Off', '30', '5', 'Compact', '5', '10', 'Off', 'On', '20000', '0', 'Off', 'Off'].entries()) {
    expect(b.open[i]?.header).toBe('contextmon')
    b.open[i]!.answer(label)
    await b.settle()
  }
  expect(b.open.length).toBe(12)
  expect(b.writes.length).toBe(12)
  expect(JSON.parse(b.writes[11]!)).toEqual({
    enabled: false, thresholdPct: 30, answerTimeoutMin: 5, onTimeout: 'compact', remindEveryPts: 5, urgencyStepPts: 10, workflowWaitPts: 0,
    pruneEnabled: true, pruneThresholdTokens: 20000, pruneKeepTurns: 0, pruneIdle: false, pruneInsideTurn: false,
  })
  // The engine draws the plugin's name before a log line: the line carries none of its own.
  expect(b.logs.length).toBe(1)
  expect(b.logs[0]!.startsWith('off. Threshold 30%')).toBe(true)
})
test('config_dialog_esc_keeps_earlier_answers', async ($, on) => {
  const b = await openConfig($, on)
  b.open[0]!.answer('Off')
  await b.settle()
  b.open[1]!.answer('30')
  await b.settle()
  b.open[2]!.fail()
  await b.settle()
  expect(b.open.length).toBe(3)
  expect(b.writes.map(text => JSON.parse(text))).toEqual([{ enabled: false }, { enabled: false, thresholdPct: 30 }])
})
test('config_dialog_bad_other_keeps_the_value', async ($, on) => {
  const b = await openConfig($, on)
  b.open[0]!.answer('Off')
  await b.settle()
  b.open[1]!.other('abc')
  await b.settle()
  expect(b.toasts).toEqual(['contextmon: thresholdPct stays 20: "abc" is not valid.'])
  expect(b.writes.map(text => JSON.parse(text))).toEqual([{ enabled: false }])
  expect(b.open.length).toBe(3)
  b.open[2]!.fail()
  await b.settle()
})
test('prune_stores_the_flag_and_starts_no_compaction', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  dropMemory()
  await bind($)
  expect((await run($, 'prune 1')).text).toBe(FETCH_TEXT.flagged({ keep: 1 }))
  expect(JSON.parse(b.files.get('/h/.claude/contextmon/prune/ca-1/state.json')!).flag).toEqual({ keep: 1 })
  await clock.settle()                       // a compaction that waits on the clock would show now
  expect(b.commands).toEqual([])
  expect(b.compacts).toEqual([])
})
