import type { EngineInterface, On } from 'claude-code'
import { expect, mock, test, type Engine } from 'claude-code/testing'

import { HELP_TEXT, NO_REQUEST_TEXT, QUESTIONS, optionsFor, parseArgs, pruneAnswer, registerCommand, sessionText, statusText, valueFrom } from '../hooks/command'
import { DEFAULTS } from '../hooks/config'
import { FETCH_TEXT, resetFetch, rewrite } from '../hooks/fetchflow'
import { dropMemory, pruneDir } from '../hooks/prunestate'
import { engine } from './engine'
import { fake, settle } from './fake'

const bind = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
const run = ($: Engine, args = '') => $.command.run({ command: 'contextmon', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })

test('parseArgs', () => {
  expect([' ', 'on', ' OFF ', 'config', 'x', 'on off', ' Prune ', 'prune 3', 'prune INSIDE', 'prune 11', 'prune x', 'prune 1 2'].map(parseArgs))
    .toEqual(['status', 'on', 'off', 'config', 'help', 'help', { prune: { keep: 0 } }, { prune: { keep: 3 } }, { prune: { inside: true } }, 'help', 'help', 'help'])
  expect(parseArgs('prune release')).toBe('release')
})
test('prune questions follow the compact settings', () => {
  expect(QUESTIONS.map(q => q.key).slice(-8)).toEqual(['pruneEnabled', 'pruneThresholdTokens', 'pruneKeepTurns', 'pruneIdle', 'pruneInsideTurn', 'pruneSubagents', 'entryRepeats', 'entrySkills'])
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
  expect(text.endsWith(' Prune off: jump at 10000 tokens; 1 newest turns whole; idle on; inside turn on; subagents off. Entry: repeats off; skills off.')).toBe(true)
  expect(text.startsWith('on. Threshold 20%')).toBe(true)
  for (const part of ['20%', '34%', '10 min', '1h', 'nothing', '10 points', '20 points', '5 points']) expect(text).toContain(part)
  expect(statusText({ ...DEFAULTS, enabled: false, workflowWaitPts: 0 }, 1, '5m')).toContain('Workflow wait off')
})
const noRequests = { all: 0, checked: 0, main: 0 }
const emptyState = { runs: [], fails: 0 }

test('sessionText reports run and request counts and why prune stopped', () => {
  expect(sessionText(noRequests, emptyState)).toBe(' This session: 0 runs replaced; 0 model requests seen; 0 main-loop bodies of 0 checked.')
  const runs = [{ first: 'a', last: 'b', note: '1' }, { first: 'c', last: 'd', note: '2' }]
  expect(sessionText({ all: 3, checked: 3, main: 2 }, { runs, fails: 0, off: 'status 400' }))
    .toBe(' This session: 2 runs replaced; 3 model requests seen; 2 main-loop bodies of 3 checked; prune off: status 400.')
  expect(sessionText(noRequests, { ...emptyState, stopped: 'write' })).toContain('; prune off: write.')
  expect(sessionText(noRequests, { ...emptyState, off: 'state' })).toContain('; prune off: state.')
})

test('pruneAnswer warns only before the first model request', () => {
  expect(pruneAnswer('x.', { all: 0 })).toBe('x.' + NO_REQUEST_TEXT)
  expect(pruneAnswer('x.', { all: 1 })).toBe('x.')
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
test('prune_release_answers_without_writing_a_setting', async ($, on) => {
  resetFetch()
  dropMemory()
  const b = engine(on)
  await bind($)
  const state = '/h/.claude/contextmon/prune/ca-1/state.json'
  b.files.set(state, JSON.stringify({ runs: [{ first: 't1', last: 't1', note: 'N' }], fails: 0 }))
  expect(await run($, 'prune release')).toEqual({ text: FETCH_TEXT.released })
  expect(JSON.parse(b.files.get(state)!).off).toBe('released')
  expect(b.writes).toEqual([])
})

test('unknown_argument_prints_the_help', async ($, on) => {
  engine(on)
  await bind($)
  expect(await run($, 'unknown')).toEqual({ text: HELP_TEXT })
})
test('status_reads_live_context_config_and_cache', async ($, on) => {
  resetFetch()
  dropMemory()
  const config = { enabled: false }
  const b = engine(on, { config, cacheLines: '{"ephemeral_1h_input_tokens":10}' })
  await bind($)
  b.s.pct = 33.6
  expect(await run($)).toEqual({ text: statusText({ ...DEFAULTS, enabled: false }, 33.6, '1h') + sessionText(noRequests, emptyState) })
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
  for (const [i, label] of ['Off', '30', '5', 'Compact', '5', '10', 'Off', 'On', '20000', '0', 'Off', 'Off', 'On', 'On', 'On'].entries()) {
    expect(b.open[i]?.header).toBe('contextmon')
    b.open[i]!.answer(label)
    await b.settle()
  }
  expect(b.open.length).toBe(15)
  expect(b.writes.length).toBe(15)
  expect(JSON.parse(b.writes[14]!)).toEqual({
    enabled: false, thresholdPct: 30, answerTimeoutMin: 5, onTimeout: 'compact', remindEveryPts: 5, urgencyStepPts: 10, workflowWaitPts: 0,
    pruneEnabled: true, pruneThresholdTokens: 20000, pruneKeepTurns: 0, pruneIdle: false, pruneInsideTurn: false, pruneSubagents: true,
    entryRepeats: true, entrySkills: true,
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
test('off and a config answer make the next rewrite reread settings', async () => {
  resetFetch()
  dropMemory()
  let reads = 0
  const f = fake()
  const read = f.$.fs.read
  f.$.fs.read = new Proxy(read, {
    apply(target, receiver, args) {
      if (String(args[0]).endsWith('/contextmon/config.json')) reads++
      return Reflect.apply(target, receiver, args)
    },
  })
  // The test runner loads the real command in a separate module instance from rewrite.
  let command!: ($: EngineInterface, e: { args: string }) => Promise<{ text: string }>
  registerCommand(((event: string, _: unknown, hook: typeof command) => {
    if (event === 'command.run') command = hook
  }) as On)
  f.$.clock.after = (_, fn) => { void Promise.resolve().then(fn); return { cancel: () => {} } }
  const answers = ['On']
  f.$.ui.ask = async () => {
    const answer = answers.shift()
    if (answer === undefined) throw new Error('dialog closed')
    return answer
  }
  f.$.session.usage = async () => ({ context: { window: 100 } }) as Awaited<ReturnType<EngineInterface['session']['usage']>>
  const request = () => rewrite(f.$, '{}')
  const expectReread = async () => {
    const before = reads
    await request()
    expect(reads).toBe(before + 1)
    await request()
    expect(reads).toBe(before + 1)
  }
  await expectReread()
  expect(await command(f.$, { args: 'off' })).toEqual({ text: 'off.' })
  await expectReread()
  expect(await command(f.$, { args: 'config' })).toEqual({ text: 'the config dialog opens.' })
  await settle()
  await expectReread()
})

test('the status answer reads the stored runs and the request counts', async () => {
  resetFetch()
  dropMemory()
  const f = fake()
  f.files.set((await pruneDir(f.$)) + '/state.json', JSON.stringify({
    runs: [{ first: 't1', last: 't2', note: 'N1' }], fails: 0,
  }))
  f.$.session.usage = async () => ({ context: { window: 100 } }) as Awaited<ReturnType<EngineInterface['session']['usage']>>
  let command!: ($: EngineInterface, e: { args: string }) => Promise<{ text: string }>
  registerCommand(((event: string, _: unknown, hook: typeof command) => {
    if (event === 'command.run') command = hook
  }) as On)
  const body = JSON.stringify({
    model: 'm',
    system: [{ type: 'text', text: 'x; cc_turn_origin=human;' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'p' }] }],
  })
  await rewrite(f.$, body)
  await rewrite(f.$, body)
  const { text } = await command(f.$, { args: '' })
  expect(text.endsWith(' This session: 1 runs replaced; 2 model requests seen; 2 main-loop bodies of 2 checked.')).toBe(true)
})

test('prune_stores_the_flag_and_starts_no_compaction', async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on)
  resetFetch()
  dropMemory()
  await bind($)
  expect((await run($, 'prune')).text).toBe(FETCH_TEXT.flagged({ keep: 0 }) + NO_REQUEST_TEXT)
  expect(JSON.parse(b.files.get('/h/.claude/contextmon/prune/ca-1/state.json')!).flag).toEqual({ keep: 0 })
  await clock.settle()                       // a compaction that waits on the clock would show now
  expect(b.commands).toEqual([])
  expect(b.compacts).toEqual([])
})
