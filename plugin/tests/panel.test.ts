import { expect, test, type Engine } from 'claude-code/testing'

import { DEFAULTS } from '../hooks/config'
import { GROUPS, numberOptions, PANE, typedValue } from '../hooks/panel'
import { engine } from './engine'
import { settle } from './fake'

const bind = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

const mount = ($: Engine) => $.ui.mount({ plugin: 'contextmon', surface: 'terminal', component: 'Pane', requestId: PANE, props: { title: 'contextmon', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } })

test('numberOptions: the presets and the current value, ascending', () => {
  expect(numberOptions('thresholdPct', 20).map(o => o.value)).toEqual(['20', '30', '40'])
  expect(numberOptions('thresholdPct', 25).map(o => o.value)).toEqual(['20', '25', '30', '40'])
  expect(numberOptions('pruneThresholdTokens', 15000).map(o => o.label)).toEqual(['5000', '10000', '15000', '20000'])
})
test('every setting has a control in the pane', () => {
  expect(GROUPS.flatMap(g => g.keys).sort()).toEqual(Object.keys(DEFAULTS).sort())
})
test('typedValue: whole numbers in range, nothing else', () => {
  expect(typedValue('thresholdPct', ' 35 ')).toBe(35)
  expect(typedValue('answerTimeoutMin', '0')).toBe(0)
  for (const bad of ['abc', '-5', '1e9', '20.5', '0', '', '999']) expect(typedValue('thresholdPct', bad)).toBeUndefined()
})
test('pane_saves_a_toggle_and_a_pick_and_refuses_a_bad_number', async ($, on) => {
  const b = engine(on)
  await bind($)
  const ui = await mount($)
  await settle()
  await ui.press({ key: 'pruneSkills' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!)).toEqual({ pruneSkills: true })
  expect(await ui.find({ key: 'reset-pruneSkills' })).toBeUndefined()
  expect(await ui.find({ key: 'pick-thresholdPct:30' })).toBeUndefined()
  await ui.press({ key: 'set-thresholdPct' })
  await settle()
  expect((await ui.find({ key: 'pick-thresholdPct:20' }))?.props.label).toBe('● 20')
  await ui.press({ key: 'pick-thresholdPct:30' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!)).toEqual({ pruneSkills: true, thresholdPct: 30 })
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
  engine(on)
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
  expect(await ui.find({ type: 'Text', text: 'The idle jump runs' })).toBeDefined()
})

test('pane shows and saves the two levels', async ($, on) => {
  const b = engine(on, { configText: '{"future":1}' })
  await bind($)
  const ui = await mount($)
  await settle()
  const text = (value: string) => ui.find({ type: 'Text', text: value })
  expect(await text('Levels')).toBeDefined()
  for (const [which, current] of [['prune', 'medium'], ['compact', 'high']]) {
    for (const level of ['off', 'low', 'medium', 'high', 'max']) {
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
  await ui.press({ key: 'pruneImages' })
  await settle()
  expect(await text('custom')).toBeDefined()
})
