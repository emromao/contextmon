import type { EngineInterface, On } from 'claude-code'
import { expect, mock, test, type Engine } from 'claude-code/testing'

import { HELP_TEXT, NO_REQUEST_TEXT, parseArgs, pruneAnswer, registerCommand, sessionText, statusText } from '../hooks/command'
import { DEFAULTS } from '../hooks/config'
import { FETCH_TEXT, resetFetch, rewrite } from '../hooks/fetchflow'
import { save } from '../hooks/panel'
import { dropMemory, pruneDir } from '../hooks/prunestate'
import { engine } from './engine'
import { fake, settle } from './fake'

const bind = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
const run = ($: Engine, args = '') => $.command.run({ command: 'contextmon', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })

test('parseArgs', () => {
  expect([' ', 'on', ' OFF ', 'config', 'x', 'on off', ' Prune ', 'prune 3', 'prune INSIDE', 'prune 11', 'prune x', 'prune 1 2'].map(parseArgs))
    .toEqual(['panel', 'on', 'off', 'help', 'help', 'help', { prune: { keep: 0 } }, { prune: { keep: 3 } }, { prune: { inside: true } }, 'help', 'help', 'help'])
  expect(['prune  2', 'prune\t inside', ' prune   dry '].map(parseArgs)).toEqual([{ prune: { keep: 2 } }, { prune: { inside: true } }, 'dry'])
  expect(parseArgs('prune dry')).toBe('dry')
  expect(parseArgs('prune release')).toBe('release')
  expect(['prune off', ' Prune  ON '].map(parseArgs)).toEqual(['prune off', 'prune on'])
})
test('statusText: names the state, each setting, the context and the lifetime', () => {
  const text = statusText({ ...DEFAULTS, cpcTimeoutMin: 10, pruneEnabled: false, priceWeights: 'list' }, 96000, '1h')
  expect(text.startsWith('on. Context 96k; cache lifetime 1h. Compact suggestion: cpcEnabled on; cpcThresholdTokens 200000; cpcTimeoutMin 10;')).toBe(true)
  expect(text).toContain(' Prune: pruneEnabled off;')
  expect(text).toContain('priceWeights list')
  expect(text).toContain('loopHandoffWrites none')
  expect(text.endsWith('Levels: pruning custom; compact suggestion custom.')).toBe(true)
  // showAdvanced is the pane's own state.
  for (const key of Object.keys(DEFAULTS).filter(key => key !== 'showAdvanced')) expect(text).toContain(` ${key} `)
  expect(statusText(DEFAULTS, 1, '1h').endsWith('Levels: pruning medium; compact suggestion high.')).toBe(true)
  expect(statusText(DEFAULTS, 96000, '1h', 200000)).toContain('; threshold 100k on this 200k window.')
})
const noRequests = { all: 0, checked: 0, main: 0 }
const emptyState = { runs: [], fails: 0 }

test('sessionText reports run and request counts and why prune stopped', () => {
  expect(sessionText(noRequests, emptyState)).toBe(' This session: 0 runs replaced; 0 model requests seen; 0 main-loop bodies of 0 checked.')
  const runs = [{ first: 'a', last: 'b', note: '1' }, { first: 'c', last: 'd', note: '2' }]
  expect(sessionText({ all: 3, checked: 3, main: 2 }, { runs, fails: 0, off: 'status 400' }, { count: 3, p95Ms: 7 }))
    .toBe(' This session: 2 runs replaced; 3 model requests seen; 2 main-loop bodies of 3 checked; prune off: status 400; hook time p95 7 ms.')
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
  expect(b.writes.map(text => JSON.parse(text))).toEqual([{ cpcEnabled: false }, { cpcEnabled: true }])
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

test('prune_off_and_on_change_the_session_and_no_setting', async ($, on) => {
  resetFetch()
  dropMemory()
  const b = engine(on)
  await bind($)
  const stopped = () => JSON.parse(b.files.get('/h/.claude/contextmon/prune/ca-1/state.json')!).stopped
  expect(await run($, 'prune off')).toEqual({ text: FETCH_TEXT.switchedOff })
  expect(stopped()).toBe('by command')
  expect(await run($, 'prune on')).toEqual({ text: FETCH_TEXT.switchedOn })
  expect(stopped()).toBeUndefined()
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
  const config = { cpcEnabled: false }
  const b = engine(on, { config, cacheLines: '{"ephemeral_1h_input_tokens":10}' })
  await bind($)
  b.s.tokens = 96000
  expect(await run($)).toEqual({ text: statusText({ ...DEFAULTS, cpcEnabled: false }, 96000, '1h') + sessionText(noRequests, emptyState) })
})

test('off and a pane change make the next rewrite reread settings', async () => {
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
  await save(f.$, 'cpcThresholdTokens', 300000)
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
  // Where no surface draws the pane, the command answers with the status text.
  f.$.ui.open = async () => ({ isPlaced: false, reason: 'no surface in a test' })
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
  expect(text).toMatch(/ This session: 1 runs replaced; 2 model requests seen; 2 main-loop bodies of 2 checked; hook time p95 \d+ ms\.$/)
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

test('session start warns once on an unknown platform', async ($, on) => {
  const b = engine(on)
  on('session.info', () => ({ value: { platform: 'unknown' } }) as never)
  await bind($)
  expect(b.toasts).toEqual(['contextmon supports Linux and macOS only.'])
})

test('on Windows session start shows 1 toast and registers no command', async ($, on) => {
  const b = engine(on, { configText: '{' })
  on('session.info', () => ({ value: { platform: 'windows' } }) as never)
  await bind($)
  expect(b.registered).toBe(0)
  // No broken config toast beside it.
  expect(b.toasts).toEqual(['contextmon is off: Windows is not supported.'])
})

test('session start warns once about ineffective settings', async ($, on) => {
  const b = engine(on, { env: { DISABLE_PROMPT_CACHING: '1' }, config: { shareStartCache: true } })
  await bind($)
  expect(b.toasts).toEqual(['contextmon: not in effect: shareStartCache: DISABLE_PROMPT_CACHING set in user settings or shell'])
})

const IGNORED = (names: string) => `contextmon: config.json has keys this version ignores: ${names}. Their settings keep the defaults.`
test('session start names a key this version does not know', async ($, on) => {
  const b = engine(on, { configText: '{"enabled": false}' })
  await bind($)
  expect(b.toasts).toEqual([IGNORED('enabled')])
})
test('session start names an old key that did not convert', async ($, on) => {
  const b = engine(on, { configText: '{"cpcThresholdPct": 40}' })
  await bind($)
  expect(b.toasts).toEqual([IGNORED('cpcThresholdPct')])
})
test('session start names a value it refuses', async ($, on) => {
  const b = engine(on, { configText: '{"cpcThresholdTokens": "150000"}' })
  await bind($)
  expect(b.toasts).toEqual([IGNORED('cpcThresholdTokens')])
})
