import { expect, test, type Engine } from 'claude-code/testing'

import { DEFAULTS, SHORTEN_LEVELS, SHORTEN_SWITCHES } from '../hooks/config'
import { ABOUT, ABOUT_MAX, GROUPS, numberOptions, PANE, typedValue } from '../hooks/panel'
import { engine } from './engine'
import { settle } from './fake'

const bind = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

const mount = ($: Engine) => $.ui.mount({ plugin: 'contextmon', surface: 'terminal', component: 'Pane', requestId: PANE, props: { title: 'contextmon', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } })

test('each description fits 1 line of a narrow pane', () => {
  for (const [key, about] of Object.entries(ABOUT)) expect([key, about.length <= ABOUT_MAX]).toEqual([key, true])
})

test('numberOptions: 0 of workflowWaitPts reads disabled', () => {
  expect(numberOptions('workflowWaitPts', 5).map(o => o.label)).toEqual(['disabled', '5', '10'])
  expect(numberOptions('answerTimeoutMin', 5)[0]).toEqual({ value: '0', label: '0' })
})

test('numberOptions: the presets and the current value, ascending', () => {
  expect(numberOptions('thresholdPct', 20).map(o => o.value)).toEqual(['20', '30', '40'])
  expect(numberOptions('thresholdPct', 25).map(o => o.value)).toEqual(['20', '25', '30', '40'])
  expect(numberOptions('pruneThresholdTokens', 15000).map(o => o.label)).toEqual(['5000', '10000', '15000', '20000'])
})
test('every setting has a control in the pane', () => {
  expect(GROUPS.flatMap(g => g.keys).sort()).toEqual(Object.keys(DEFAULTS).filter(k => k !== 'showAdvanced' && k !== 'shortenLevel').sort())
})
test('typedValue: whole numbers in range, nothing else', () => {
  expect(typedValue('thresholdPct', ' 35 ')).toBe(35)
  expect(typedValue('answerTimeoutMin', '0')).toBe(0)
  for (const bad of ['abc', '-5', '1e9', '20.5', '0', '', '999']) expect(typedValue('thresholdPct', bad)).toBeUndefined()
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
  expect(await ui.find({ key: 'pick-thresholdPct:30' })).toBeUndefined()
  await ui.press({ key: 'set-thresholdPct' })
  await settle()
  expect((await ui.find({ key: 'pick-thresholdPct:20' }))?.props.label).toBe('● 20')
  await ui.press({ key: 'pick-thresholdPct:30' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!)).toEqual({ showAdvanced: true, pruneSkills: true, thresholdPct: 30 })
  expect(await ui.find({ key: 'pick-thresholdPct:30' })).toBeUndefined()
  await ui.press({ key: 'set-thresholdPct' })
  await settle()
  expect((await ui.find({ key: 'pick-thresholdPct:30' }))?.props.label).toBe('● 30')
  expect((await ui.find({ key: 'pick-thresholdPct:20' }))?.props.label).toBe('  20')
  await ui.input({ key: 'thresholdPct-other', text: '500' })
  await settle()
  expect(b.writes.length).toBe(2)
  expect(b.toasts.length).toBe(1)
  expect(b.toasts[0]!.startsWith('contextmon: thresholdPct stays 30: "500"')).toBe(true)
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
  expect((await ui.find({ key: 'set-workflowWaitPts' }))?.props.label).toBe(' 5      ▾ ')
  expect((await ui.find({ key: 'set-onTimeout' }))?.props.label).toBe(' compact ▾ ')
  expect((await ui.find({ key: 'level-prune:off' }))?.text).toBe(' off ')
  expect(await ui.find({ type: 'Text', text: 'Prune when a turn starts after the cache expired' })).toBeDefined()
  // Every control starts 1 space after the longest setting name, in the level rows too.
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  for (const name of ['shortenMinGainPercent', 'enabled'.padEnd(21), 'Pruning'.padEnd(23), 'Show advanced'.padEnd(23)]) expect(texts).toContain(name)
})

test('pane shows and saves the three levels', async ($, on) => {
  const b = engine(on, { configText: '{"future":1}' })
  await bind($)
  const ui = await mount($)
  await settle()
  const text = (value: string) => ui.find({ type: 'Text', text: value })
  expect(await text('Levels')).toBeDefined()
  for (const [which, current] of [['prune', 'medium'], ['compact', 'high'], ['shorten', 'off']]) {
    for (const level of ['off', 'low', 'medium', 'high', 'max', 'custom']) {
      const button = await ui.find({ key: 'level-' + which + ':' + level })
      expect(button?.props.label).toBe(level)
      expect(button?.children[0]).toMatchObject({ props: { backgroundColor: level === current ? '#1f7a1f' : '#000000' } })
    }
  }
  const inactive = 'Prune inactive: no model request seen in this session (README, Seat).'
  expect(await text(inactive)).toBeDefined()
  // The warning is the last line of the pane, below the Close button.
  expect((await ui.findAll({ type: 'Text' })).at(-1)?.text).toBe(inactive)
  b.s.seen = 1
  await ui.press({ key: 'level-prune:max' })
  await settle()
  expect(await text(inactive)).toBeUndefined()
  expect(b.writes).toHaveLength(1)
  expect(JSON.parse(b.writes[0]!)).toMatchObject({ pruneRepeats: true, pruneRepeatSections: true, pruneThresholdTokens: 2500, future: 1 })
  await ui.press({ key: 'level-compact:off' })
  await settle()
  expect(JSON.parse(b.writes[1]!).enabled).toBe(false)
  expect(await ui.find({ key: 'pruneImages' })).toBeUndefined()
  await ui.press({ key: 'showAdvanced' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!).showAdvanced).toBe(true)
  expect(await text('Shorten tool output (full text kept in a file)')).toBeDefined()
  for (const key of [...SHORTEN_SWITCHES, 'set-shortenMinChars', 'set-shortenMinLines', 'set-shortenMinGainPercent']) expect(await ui.find({ key })).toBeDefined()
  await ui.press({ key: 'level-shorten:high' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!)).toMatchObject({ ...SHORTEN_LEVELS.high, shortenLevel: 'high', future: 1 })
  expect((await ui.find({ key: 'level-shorten:high' }))?.children[0]).toMatchObject({ props: { backgroundColor: '#1f7a1f' } })
  await ui.press({ key: 'shortenGrep' })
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
