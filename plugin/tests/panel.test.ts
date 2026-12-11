import { expect, test, type Engine } from 'claude-code/testing'

import { DEFAULTS, EXPERIMENTAL, SHORTEN_LEVELS, SHORTEN_SWITCHES } from '../hooks/config'
import { ABOUT, EXPERIMENTAL_TAG, ROW_LEAD, ROW_MAX, GROUPS, numberOptions, PANE, switchShares, typedValue } from '../hooks/panel'
import { PRICE } from '../hooks/saved'
import { engine, turnEnd } from './engine'
import { settle } from './fake'

const bind = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

const mount = ($: Engine) => $.ui.mount({ plugin: 'contextmon', surface: 'terminal', component: 'Pane', requestId: PANE, props: { title: 'contextmon', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } })

test('seven-day shorten shares use baseline cost and include historical kinds in the total', () => {
  const total = { held: 0, alias: 0, aliasLine: 0, aliasTokens: 0, shared: 0, sent: 10, cost: 900, gain: 100, loss: 0, steps: 1, removed: 200, over: 100, agent: 0, rerun: 0, rewrite: 0, avoided: 0, short: 0, shortBack: 0, plain: 0, plainCut: 0, plainOver: 0, handoff: 0, handoffBack: 0 }
  const tally = (tokens: number) => ({ tokens, before: 0, after: 0, count: 1, recovered: 0 })
  const week = { span: 7, days: 1, plainDays: 0, total, by: { pruneEnabled: 4, pruneImages: 6, entryRepeats: 7 }, main: { ...total, gain: 50 }, sub: { ...total, gain: 60 }, split: 0, shorten: { 'cmd:pytest': tally(70), 'cmd:logs': tally(50), 'json-min': tally(4), log: tally(6) } }
  const entryShare = (n: number) => Math.round(n * PRICE.write1h / 10) + '%'
  const cfg = { ...DEFAULTS, shortenJson: true }
  expect(switchShares({ ...cfg, pruneImages: true, pruneIdle: false, pruneSubagents: true, entryRepeats: true }, week)).toMatchObject({ pruneEnabled: '10%', pruneSubagents: '6%', pruneImages: '~3%', pruneIdle: '—', entryRepeats: entryShare(7) })
  expect(switchShares({ ...cfg, pruneImages: true }, { ...week, by: { pruneImages: 1 }, main: { ...total, gain: 1100 } }).pruneImages).toBe('~99%')
  expect(switchShares(cfg, week)).toMatchObject({ shortenJsonTable: '—', shortenJson: entryShare(4), shortenTotal: entryShare(130) })
  expect(switchShares(cfg, { ...week, days: 0 }).shortenTotal).toBe('—')
  const switches = switchShares({ ...cfg, pruneBreakEven: true, scratchpadAlias: true, shareStartCache: true, shareStartParts: true }, { ...week, total: { ...total, held: 50, cost: 880, aliasLine: 40, shared: 60 }, by: { shareStartCache: 3, shareStartParts: 1 } })
  expect(switches).toMatchObject({ pruneEnabled: '10%', pruneBreakEven: '~5%', scratchpadAlias: '-4%', shareStartCache: '~5%', shareStartParts: '~2%' })
  expect(switches.subBatchRule).toBeUndefined()
  expect(switchShares(DEFAULTS, week).shortenTotal).toBe('—')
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
  expect(b.toasts[0]!.startsWith('contextmon: cpcThresholdTokens stays 300000: "500"')).toBe(true)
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
  for (const name of ['shortenJsonTable'.padEnd(18), 'cpcEnabled'.padEnd(18), 'Pruning'.padEnd(20), 'Show advanced'.padEnd(20)]) expect(texts).toContain(name)
})

test('pane shows and saves the three levels', async ($, on) => {
  const b = engine(on, { configText: '{"future":1}' })
  await bind($)
  const ui = await mount($)
  await settle()
  const text = (value: string) => ui.find({ type: 'Text', text: value })
  expect(await text('Levels')).toBeDefined()
  for (const [which, current] of [['prune', 'medium'], ['compact', 'high'], ['shorten', 'off']]) {
    for (const level of which === 'shorten' ? ['off', 'on', 'custom'] : ['off', 'low', 'medium', 'high', 'max', 'custom']) {
      const button = await ui.find({ key: 'level-' + which + ':' + level })
      expect(button?.props.label).toBe(level)
      expect(button?.children[0]).toMatchObject({ props: { backgroundColor: level === current ? '#1f7a1f' : '#000000' } })
    }
  }
  expect(await ui.find({ key: 'level-shorten:medium' })).toBeUndefined()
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
  expect(await text('Shorten tool output (full text kept in a file)')).toBeDefined()
  for (const key of [...SHORTEN_SWITCHES, 'set-shortenMinChars', 'set-shortenMinLines', 'set-shortenMinGain']) expect(await ui.find({ key })).toBeDefined()
  await ui.press({ key: 'level-shorten:on' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!)).toMatchObject({ ...SHORTEN_LEVELS.on, future: 1 })
  expect((await ui.find({ key: 'level-shorten:on' }))?.children[0]).toMatchObject({ props: { backgroundColor: '#1f7a1f' } })
  await ui.press({ key: 'shortenJson' })
  await settle()
  expect((await ui.find({ key: 'level-shorten:custom' }))?.children[0]).toMatchObject({ props: { backgroundColor: '#1f7a1f' } })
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
