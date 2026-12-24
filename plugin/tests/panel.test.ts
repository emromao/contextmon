import { expect, test, type Engine } from 'claude-code/testing'

import { DEFAULTS, EXPERIMENTAL } from '../hooks/config'
import { ABOUT, EXPERIMENTAL_TAG, ROW_LEAD, ROW_MAX, GROUPS, numberOptions, PANE, registerPanel, switchShares, typedValue } from '../hooks/panel'
import { dropMemory } from '../hooks/prunestate'
import { PRICE } from '../hooks/saved'
import { engine, turnEnd } from './engine'
import { settle } from './fake'

const bind = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

const mount = ($: Engine) => $.ui.mount({ plugin: 'contextmon', surface: 'terminal', component: 'Pane', requestId: PANE, props: { title: 'contextmon', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } })

test('seven-day shares use the baseline cost', () => {
  const total = { held: 0, alias: 0, aliasLine: 0, aliasTokens: 0, shared: 0, sent: 10, cost: 900, gain: 100, loss: 0, steps: 1, removed: 200, over: 100, agent: 0, rerun: 0, rewrite: 0, avoided: 0, plain: 0, plainCut: 0, plainOver: 0, handoff: 0, handoffBack: 0 }
  const week = { span: 7, days: 1, plainDays: 0, total, by: { pruneEnabled: 4, pruneImages: 6, entryRepeats: 7 }, main: { ...total, gain: 50 }, sub: { ...total, gain: 60 }, split: 0 }
  const entryShare = (n: number) => Math.round(n * PRICE.write1h / 10) + '%'
  const cfg = DEFAULTS
  expect(switchShares({ ...cfg, pruneImages: true, pruneIdle: false, pruneSubagents: true, entryRepeats: true }, week)).toMatchObject({ pruneEnabled: '10%', pruneSubagents: '6%', pruneImages: '~3%', pruneIdle: '—', entryRepeats: entryShare(7) })
  expect(switchShares({ ...cfg, pruneImages: true }, { ...week, by: { pruneImages: 1 }, main: { ...total, gain: 1100 } }).pruneImages).toBe('~99%')
  const switches = switchShares({ ...cfg, pruneBreakEven: true, scratchpadAlias: true, shareStartCache: true, shareStartParts: true }, { ...week, total: { ...total, held: 50, cost: 880, aliasLine: 40, shared: 60 }, by: { shareStartCache: 3, shareStartParts: 1 } })
  expect(switches).toMatchObject({ pruneEnabled: '10%', pruneBreakEven: '~5%', scratchpadAlias: '-4%', shareStartCache: '~5%', shareStartParts: '~2%' })
  expect(switches.subBatchRule).toBeUndefined()
})

test('each description fits 1 line of a narrow pane', () => {
  // A row: the lead, a share field of 6 with its gap where the setting has one, the description, the tag with its gap.
  const shares = switchShares(DEFAULTS, undefined)
  for (const [key, about] of Object.entries(ABOUT)) {
    const width = ROW_LEAD + (key in shares ? 7 : 0) + about.length + ((EXPERIMENTAL as readonly string[]).includes(key) ? 1 + EXPERIMENTAL_TAG.length : 0)
    expect([key, width <= ROW_MAX]).toEqual([key, true])
  }
})

test('numberOptions: 0 of cpcWorkflowTokens reads disabled', () => {
  expect(numberOptions('cpcWorkflowTokens', 25000).map(o => o.label)).toEqual(['disabled', '25000', '50000'])
  expect(numberOptions('cpcTimeoutMin', 5)[0]).toEqual({ value: '0', label: '0' })
})

test('numberOptions: the presets and the current value, ascending', () => {
  expect(numberOptions('cpcThresholdTokens', 150000).map(o => o.value)).toEqual(['100000', '150000', '200000', '300000', '400000'])
  expect(numberOptions('cpcThresholdTokens', 250000).map(o => o.value)).toEqual(['100000', '150000', '200000', '250000', '300000', '400000'])
  expect(numberOptions('pruneThreshold', 15000).map(o => o.label)).toEqual(['5000', '10000', '15000', '20000'])
})
test('every setting has a control in the pane', () => {
  expect(GROUPS.flatMap(g => g.keys).sort()).toEqual(Object.keys(DEFAULTS).filter(k => k !== 'showAdvanced').sort())
})
test('typedValue: whole numbers in range, nothing else', () => {
  expect(typedValue('cpcThresholdTokens', ' 350000 ')).toBe(350000)
  expect(typedValue('cpcTimeoutMin', '0')).toBe(0)
  for (const bad of ['abc', '-5', '1e9', '150000.5', '0', '', '999']) expect(typedValue('cpcThresholdTokens', bad)).toBeUndefined()
})
test('pane_saves_a_toggle_and_a_pick_and_refuses_a_bad_number', async ($, on) => {
  const b = engine(on, { config: { showAdvanced: true } })
  await bind($)
  const ui = await mount($)
  await settle()
  await ui.press({ key: 'pruneSkills' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!)).toEqual({ showAdvanced: true, pruneSkills: true })
  expect(await ui.find({ key: 'reset-pruneSkills' })).toBeUndefined()
  expect(await ui.find({ key: 'pick-cpcThresholdTokens:300000' })).toBeUndefined()
  await ui.press({ key: 'set-cpcThresholdTokens' })
  await settle()
  expect((await ui.find({ key: 'pick-cpcThresholdTokens:200000' }))?.props.label).toBe('● 200000')
  await ui.press({ key: 'pick-cpcThresholdTokens:300000' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!)).toEqual({ showAdvanced: true, pruneSkills: true, cpcThresholdTokens: 300000 })
  expect(await ui.find({ key: 'pick-cpcThresholdTokens:300000' })).toBeUndefined()
  await ui.press({ key: 'set-cpcThresholdTokens' })
  await settle()
  expect((await ui.find({ key: 'pick-cpcThresholdTokens:300000' }))?.props.label).toBe('● 300000')
  expect((await ui.find({ key: 'pick-cpcThresholdTokens:150000' }))?.props.label).toBe('  150000')
  await ui.input({ key: 'cpcThresholdTokens-other', text: '500' })
  await settle()
  expect(b.writes.length).toBe(2)
  expect(b.toasts.length).toBe(1)
  await ui.input({ key: 'loopHandoffWrites-other', text: 'deploy wrap' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!).loopHandoffWrites).toBe('deploy wrap')
  await ui.input({ key: 'keepPictureTools-other', text: 'mcp__a__*' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!).keepPictureTools).toBe('mcp__a__*')
  expect(b.toasts[0]!.startsWith('contextmon: cpcThresholdTokens stays 300000: "500"')).toBe(true)
})

test('the first Escape in an other field keeps the pane, the next one closes it', () => {
  // The test kit cannot raise ui.key, so the 2 handlers run directly.
  const hooks: Record<string, (...args: unknown[]) => unknown> = {}
  registerPanel(((event: string, ...rest: unknown[]) => { hooks[event] = rest.at(-1) as never }) as never)
  const passed = () => 'passed on'
  const focus = (element: string) => hooks['ui.focus']!({}, { element }, passed)
  const escape = () => hooks['ui.key']!({}, { key: 'escape' }, passed)
  focus('cpcThresholdTokens-other')
  expect(escape()).toEqual({})
  expect(escape()).toBe('passed on')
  focus('cpcThresholdTokens-other')
  focus('set-cpcTimeoutMin')
  expect(escape()).toBe('passed on')
})

test('pane paints the whole toggle and pick, and describes each setting', async ($, on) => {
  engine(on, { config: { showAdvanced: true } })
  await bind($)
  const ui = await mount($)
  await settle()
  const sides = async (key: string) => (await ui.find({ key }))?.children.map(c => (c as { props: { backgroundColor?: string } }).props.backgroundColor)
  expect((await ui.find({ key: 'pruneEnabled' }))?.props.plain).toBe(true)
  expect((await ui.find({ key: 'pruneEnabled' }))?.text).toBe(' On | Off ')
  expect(await sides('pruneEnabled')).toEqual(['#1f7a1f', '#000000', '#000000'])
  expect(await sides('pruneImages')).toEqual(['#000000', '#000000', '#b3261e'])
  // A pick is as wide as a toggle; a value that does not fit widens it.
  expect((await ui.find({ key: 'set-cpcWorkflowTokens' }))?.props.label).toBe(' 25000  ▾ ')
  expect((await ui.find({ key: 'set-cpcOnTimeout' }))?.props.label).toBe(' compact ▾ ')
  await ui.press({ key: 'set-priceWeights' })
  await settle()
  await ui.press({ key: 'pick-priceWeights:list' })
  await settle()
  expect(await ui.find({ type: 'Text', text: 'Metrics · cost: list weights at $4 per 1M input tokens' })).toBeDefined()
  expect((await ui.find({ key: 'level-prune:off' }))?.text).toBe(' off ')
  expect(await ui.find({ type: 'Text', text: 'Prune at turn start on an expired cache' })).toBeDefined()
  // Every control starts 1 space after the longest setting name, in the level rows too.
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  for (const name of ['cpcEnabled'.padEnd(18), 'Pruning'.padEnd(20), 'Show advanced'.padEnd(20)]) expect(texts).toContain(name)
})

test('pane shows and saves the two levels', async ($, on) => {
  const b = engine(on, { configText: '{"future":1}' })
  await bind($)
  const ui = await mount($)
  await settle()
  const text = (value: string) => ui.find({ type: 'Text', text: value })
  expect(await text('Levels')).toBeDefined()
  for (const [which, current] of [['prune', 'medium'], ['compact', 'high']]) {
    for (const level of ['off', 'low', 'medium', 'high', 'max', 'custom']) {
      const button = await ui.find({ key: 'level-' + which + ':' + level })
      expect(button?.props.label).toBe(level)
      expect(button?.children[0]).toMatchObject({ props: { backgroundColor: level === current ? '#1f7a1f' : '#000000' } })
    }
  }
  expect(await ui.find({ key: 'level-shorten:off' })).toBeUndefined()
  const inactive = 'Prune inactive: no model request seen in this session (see “Seat” in the repository README).'
  expect(await text(inactive)).toBeDefined()
  // The warning is the last line of the pane, below the Close button.
  expect((await ui.findAll({ type: 'Text' })).at(-1)?.text).toBe(inactive)
  b.s.seen = 1
  await ui.press({ key: 'level-prune:max' })
  await settle()
  expect(await text(inactive)).toBeUndefined()
  expect(b.writes).toHaveLength(1)
  expect(JSON.parse(b.writes[0]!)).toMatchObject({ pruneRepeats: true, pruneRepeatParts: true, pruneThreshold: 2500, future: 1 })
  await ui.press({ key: 'level-compact:off' })
  await settle()
  expect(JSON.parse(b.writes[1]!).cpcEnabled).toBe(false)
  expect(await ui.find({ key: 'pruneImages' })).toBeUndefined()
  await ui.press({ key: 'showAdvanced' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!).showAdvanced).toBe(true)
  expect(await text('Shorten tool output (full text kept in a file)')).toBeUndefined()
  expect(await ui.find({ key: 'shortenJson' })).toBeUndefined()
  await ui.press({ key: 'pruneImages' })
  await settle()
  expect((await ui.find({ key: 'level-prune:custom' }))?.children[0]).toMatchObject({ props: { backgroundColor: '#1f7a1f' } })
  expect((await ui.find({ key: 'level-prune:max' }))?.children[0]).toMatchObject({ props: { backgroundColor: '#000000' } })
})

test('pane hides the settings until advanced is shown; the custom level shows them', async ($, on) => {
  const b = engine(on, { config: { pruneKeepTurns: 3 } })
  await bind($)
  const ui = await mount($)
  await settle()
  expect(await ui.find({ key: 'pruneEnabled' })).toBeUndefined()
  expect((await ui.find({ key: 'level-prune:custom' }))?.children[0]).toMatchObject({ props: { backgroundColor: '#1f7a1f' } })
  expect((await ui.find({ key: 'level-compact:custom' }))?.children[0]).toMatchObject({ props: { backgroundColor: '#000000' } })
  await ui.press({ key: 'level-prune:custom' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!)).toEqual({ pruneKeepTurns: 3, showAdvanced: true })
  expect(await ui.find({ key: 'pruneEnabled' })).toBeDefined()
  await ui.press({ key: 'showAdvanced' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!).showAdvanced).toBe(false)
  expect(await ui.find({ key: 'pruneEnabled' })).toBeUndefined()
})

test('the cache warning replaces the enabled row description until switched off', async ($, on) => {
  engine(on, { env: { DISABLE_PROMPT_CACHING: '1' }, config: { showAdvanced: true, shareStartParts: true } })
  await bind($)
  const ui = await mount($)
  await settle()
  const text = (value: string) => ui.find({ type: 'Text', text: value })
  const note = 'not in effect: DISABLE_PROMPT_CACHING set in user settings or shell'
  expect(await text(note)).toBeDefined()
  expect(await text(ABOUT.shareStartParts)).toBeUndefined()
  expect(await text(ABOUT.shareStartCache)).toBeDefined()
  await ui.press({ key: 'shareStartParts' })
  await settle()
  expect(await text(note)).toBeUndefined()
  expect(await text(ABOUT.shareStartParts)).toBeDefined()
})

test('a subagent turn end leaves the pane alone; a main one refreshes it', async ($, on) => {
  const b = engine(on)
  await $.turn.complete({ ...(turnEnd() as object), agentId: 'a1' } as never)
  await settle()
  expect(b.panesAsked).toBe(0)
  await $.turn.complete(turnEnd())
  await settle()
  expect(b.panesAsked).toBeGreaterThan(0)
})

test('the pane counts the sessions whose prune stopped by itself in the last 7 days', async ($, on) => {
  const row = (day: number, session: string, reason?: string) => JSON.stringify({ ts: `2026-12-${day}T00:00:00.000Z`, session, event: 'prune-off', tokens: 0, reason })
  engine(on, { stopRows: [row(10, 'old', 'shape'), row(19, 'a', 'write'), row(20, 'a', 'status 400'), row(21, 'b', 'mark-refused 400'), row(21, 'by-command'), '{"torn'].join('\n') })
  on('clock.now', () => ({ value: Date.parse('2026-12-22T00:00:00.000Z') }) as never)
  await bind($)
  const ui = await mount($)
  await settle()
  expect(await ui.find({ type: 'Text', text: 'Prune stopped by itself in 2 sessions of the last 7 days, latest reason: mark-refused 400.' })).toBeDefined()
})

test('the pane says why no automatic jump runs in this session', async ($, on) => {
  const b = engine(on)
  dropMemory()
  b.files.set('/h/.claude/contextmon/prune/ca-1/state.json', JSON.stringify({ runs: [], fails: 0, stopped: 'status 400' }))
  await bind($)
  const ui = await mount($)
  await settle()
  expect(await ui.find({ type: 'Text', text: 'Prune off in this session: status 400.' })).toBeDefined()
  dropMemory()
})
