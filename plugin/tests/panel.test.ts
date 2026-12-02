import { expect, test, type Engine } from 'claude-code/testing'

import { DEFAULTS, parseConfig } from '../hooks/config'
import { GROUPS, numberOptions, PANE, typedValue } from '../hooks/panel'
import { engine } from './engine'
import { settle } from './fake'

const bind = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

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
  const ui = await $.ui.mount({ plugin: 'contextmon', surface: 'terminal', component: 'Pane', requestId: PANE, props: { title: 'contextmon', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } })
  await settle()
  await ui.press({ key: 'pruneSkills' })
  await settle()
  expect(JSON.parse(b.writes.at(-1)!)).toEqual({ pruneSkills: true })
  expect(await ui.find({ key: 'reset-pruneEnabled' })).toBeUndefined()
  expect((await ui.find({ key: 'reset-pruneSkills' }))?.props.label).toBe('↺ Off')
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
  await ui.press({ key: 'reset-thresholdPct' })
  await settle()
  expect(parseConfig(b.writes.at(-1)).thresholdPct).toBe(20)
  expect(await ui.find({ key: 'reset-thresholdPct' })).toBeUndefined()
})
