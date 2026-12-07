import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { type Config, type Level, LEVELS, COMPACT_LEVELS, PRUNE_LEVELS, SHORTEN_LEVELS, SHORTEN_SWITCHES, levelOf, writeKeys, checked, claudeDir, DEFAULTS, EXPERIMENTAL, parseConfig, readConfig, withKey, writeKey } from '../hooks/config'
import { fake } from './fake'

const CONFIG = '/h/.claude/contextmon/config.json'

test('claudeDir: resolves a relative dir against an absolute PWD', async () => {
  for (const [dir, pwd, expected] of [
    ['rel/dir', '/work', '/work/rel/dir'],
    ['rel/dir', '/', '/rel/dir'],
    ['/abs', '/work', '/abs'],
    ['rel/dir', undefined, 'rel/dir'],
  ]) {
    const env: Record<string, string | undefined> = { CLAUDE_CONFIG_DIR: dir, PWD: pwd }
    const $ = { env: { get: async (name: string) => env[name] } } as unknown as EngineInterface
    expect(await claudeDir($)).toBe(expected)
  }
})

test('parseConfig: no text, bad JSON and a non-object give the defaults', () => {
  for (const t of [undefined, '', '{', '[]', '"x"', 'null']) expect(parseConfig(t)).toEqual(DEFAULTS)
})

test('experimental settings are off by default', () => {
  expect(EXPERIMENTAL).toContain('pruneSubagents')
  for (const level of ['off', 'low', 'medium'] as const) expect(PRUNE_LEVELS[level]).toMatchObject({ pruneSubagents: false, pruneBreakEven: false, subBatchRule: false, pruneRepeats: false })
  for (const level of ['high', 'max'] as const) expect(PRUNE_LEVELS[level]).toMatchObject({ pruneSubagents: true, pruneBreakEven: true, subBatchRule: true, pruneRepeats: true })
  for (const level of LEVELS) expect(PRUNE_LEVELS[level]).toMatchObject({ pruneSubSilent: false, pruneSubClear: false, pruneSubNotes: false })
  expect(PRUNE_LEVELS.high).toMatchObject({ entrySkills: false, pruneRepeatParts: false })
  expect(PRUNE_LEVELS.max).toMatchObject({ entrySkills: true, pruneRepeatParts: true })
  expect(SHORTEN_LEVELS.low).toMatchObject({ shortenJson: true, shortenJsonTable: true, shortenPaths: false })
  expect(SHORTEN_LEVELS.medium.shortenPaths).toBe(true)
  for (const key of EXPERIMENTAL) expect(DEFAULTS[key]).toBe(false)
})

const PRUNE_DEFAULTS = { pruneEnabled: true, pruneThreshold: 5000, pruneKeepTurns: 0, pruneIdle: true, pruneInsideTurn: true, pruneBreakEven: false, pruneSubagents: false, pruneSubSilent: false, pruneSubClear: false, pruneSubNotes: false, pruneImages: false, pruneAgentOutput: false, pruneSkills: false, pruneRepeats: false, pruneRestored: false, pruneRepeatParts: false, entryRepeats: false, entrySkills: false }

test('prune settings: defaults, bounds and invalid values', () => {
  expect(parseConfig(undefined)).toEqual({ ...DEFAULTS, ...PRUNE_DEFAULTS })
  for (const [raw, valid] of [[999, undefined], [1000, 1000], [500000, 500000], [500001, undefined], [1000.4, 1000]]) {
    expect(checked('pruneThreshold', raw)).toBe(valid)
  }
  for (const [raw, valid] of [[-1, undefined], [0, 0], [10, 10], [11, undefined]]) {
    expect(checked('pruneKeepTurns', raw)).toBe(valid)
  }
  expect(checked('pruneEnabled', 'yes')).toBeUndefined()
  expect(parseConfig('{"pruneEnabled":"yes","pruneKeepTurns":3}')).toEqual({ ...DEFAULTS, ...PRUNE_DEFAULTS, pruneKeepTurns: 3 })
})

test('parseConfig: good values are kept, a bad value reads as its default', () => {
  const all = { cpcEnabled: false, cpcThresholdPct: 35, cpcTimeoutMin: 0, cpcOnTimeout: 'compact', cpcRemindPts: 5, cpcUrgencyPts: 50, cpcWorkflowPts: 0, shareStartCache: true, shareStartParts: true, subBatchRule: true, scratchpadAlias: true, showAdvanced: true, ...PRUNE_DEFAULTS, ...SHORTEN_LEVELS.max, shortenLevel: 'medium' }
  expect(parseConfig(JSON.stringify(all))).toEqual(all)
  expect(parseConfig('{"cpcEnabled":"yes","cpcThresholdPct":0,"cpcTimeoutMin":51,"cpcOnTimeout":"x","cpcRemindPts":4,"cpcUrgencyPts":"20","cpcWorkflowPts":11}')).toEqual(DEFAULTS)
  expect(parseConfig('{"cpcThresholdPct":20.6}').cpcThresholdPct).toBe(21)
  expect(parseConfig('{"cpcThresholdPct":1e9}').cpcThresholdPct).toBe(15)
})

test('withKey: sets 1 key, keeps the others, starts a bad file from {}, refuses a bad value', () => {
  expect(JSON.parse(withKey('{"other":1,"cpcThresholdPct":20}', 'cpcThresholdPct', 30))).toEqual({ other: 1, cpcThresholdPct: 30 })
  expect(withKey(undefined, 'cpcEnabled', false)).toBe('{\n  "cpcEnabled": false\n}\n')
  expect(JSON.parse(withKey('[]', 'cpcEnabled', true))).toEqual({ cpcEnabled: true })
  expect(() => withKey('{}', 'cpcThresholdPct', 0)).toThrow('contextmon: cpcThresholdPct is not valid')
})

test('legacy keys migrate together; new keys win on read and write', async () => {
  const legacy = { enabled: false, thresholdPct: 33, answerTimeoutMin: 0, onTimeout: 'nothing', remindEveryPts: 6, urgencyStepPts: 7, workflowWaitPts: 1, pruneAgentResults: true, pruneThresholdTokens: 2000, pruneRepeatSections: true, pruneRestoredFiles: true, shareStartSections: true, shortenMinGainPercent: 20 }
  const current = { cpcEnabled: false, cpcThresholdPct: 33, cpcTimeoutMin: 0, cpcOnTimeout: 'nothing', cpcRemindPts: 6, cpcUrgencyPts: 7, cpcWorkflowPts: 1, pruneAgentOutput: true, pruneThreshold: 2000, pruneRepeatParts: true, pruneRestored: true, shareStartParts: true, shortenMinGain: 20 }
  expect(parseConfig(JSON.stringify(legacy))).toEqual(parseConfig(JSON.stringify(current)))
  const text = JSON.stringify({ ...legacy, cpcEnabled: true })
  expect(parseConfig(text).cpcEnabled).toBe(true)
  const expected = { ...current, cpcEnabled: true, showAdvanced: true }
  expect(JSON.parse(withKey(text, 'showAdvanced', true))).toEqual(expected)
  const t = fake({ files: { [CONFIG]: text } })
  await writeKeys(t.$, { showAdvanced: true })
  expect(JSON.parse(t.files.get(CONFIG)!)).toEqual(expected)
})

test('readConfig: an unreadable file gives the defaults', async () => {
  expect(await readConfig(fake({ files: { [CONFIG]: '{"cpcThresholdPct":40}' }, fails: ['read'] }).$)).toEqual(DEFAULTS)
  expect(await readConfig(fake().$)).toEqual(DEFAULTS)
  expect((await readConfig(fake({ files: { [CONFIG]: '{"cpcThresholdPct":40}' } }).$)).cpcThresholdPct).toBe(40)
})

test('writeKey: writes a temp file, then renames it over the config file', async () => {
  const t = fake({ files: { [CONFIG]: '{"other":1}' } })
  await writeKey(t.$, 'cpcThresholdPct', 30)
  const temp = t.runs[0]![1]!
  expect(temp).toMatch(/^\/h\/\.claude\/contextmon\/\.config\.json\.[0-9a-f-]{36}\.tmp$/)
  expect(t.runs).toEqual([['rename', temp, CONFIG]])
  expect(JSON.parse(t.files.get(CONFIG)!)).toEqual({ other: 1, cpcThresholdPct: 30 })
  expect(t.files.has(temp)).toBe(false)
})

test('writeKey: a failed rename removes the temp file and rejects', async () => {
  const t = fake({ files: { [CONFIG]: '{"other":1}' }, fails: ['rename'] })
  await expect(writeKey(t.$, 'cpcEnabled', false)).rejects.toThrow('rename failed')
  expect(Object.fromEntries(t.files)).toEqual({ [CONFIG]: '{"other":1}' })
})

test('the levels set every setting; the pane state and the base level stay out of them', () => {
  expect(Object.keys({ ...PRUNE_LEVELS.max, ...COMPACT_LEVELS.max, ...SHORTEN_LEVELS.max }).sort()).toEqual(Object.keys(DEFAULTS).filter(k => k !== 'showAdvanced' && k !== 'shortenLevel').sort())
  expect(PRUNE_LEVELS.medium).toMatchObject({ shareStartCache: false, shareStartParts: false })
  expect(PRUNE_LEVELS.high).toMatchObject({ shareStartCache: true, shareStartParts: true })
  expect(levelOf({ ...DEFAULTS, shareStartCache: true }, PRUNE_LEVELS)).toBe('custom')
  expect(DEFAULTS.showAdvanced).toBe(false)
  expect(parseConfig('{"showAdvanced":true}').showAdvanced).toBe(true)
})
test('levels match only their listed settings', () => {
  expect(levelOf(DEFAULTS, PRUNE_LEVELS)).toBe('medium')
  expect(levelOf(DEFAULTS, COMPACT_LEVELS)).toBe('high')
  for (const table of [PRUNE_LEVELS, COMPACT_LEVELS]) {
    for (const level of LEVELS) {
      for (const [key, value] of Object.entries(table[level])) expect(checked(key as keyof Config, value)).toBe(value)
      expect(levelOf({ ...DEFAULTS, ...table[level] }, table)).toBe(level)
    }
  }
  expect(levelOf({ ...DEFAULTS, pruneKeepTurns: 3 }, PRUNE_LEVELS)).toBe('custom')
  expect(levelOf({ ...DEFAULTS, cpcThresholdPct: 21 }, COMPACT_LEVELS)).toBe('custom')
})

test('writeKeys validates the batch before writing and keeps unknown keys', async () => {
  const t = fake({ files: { [CONFIG]: '{"future":2}' } })
  await expect(writeKeys(t.$, { cpcEnabled: false, cpcThresholdPct: 0 })).rejects.toThrow('contextmon: cpcThresholdPct is not valid')
  expect(t.runs).toHaveLength(0)
  await writeKeys(t.$, { cpcEnabled: false, cpcThresholdPct: 30 })
  expect(t.runs).toHaveLength(1)
  expect(JSON.parse(t.files.get(CONFIG)!)).toEqual({ future: 2, cpcEnabled: false, cpcThresholdPct: 30 })
})
test('shorten is off by default and its level reads off', () => {
  const cfg = parseConfig(undefined)
  expect(SHORTEN_SWITCHES.every(k => cfg[k] === false)).toBe(true)
  expect([cfg.shortenMinChars, cfg.shortenMinLines, cfg.shortenMinGain, cfg.shortenLevel]).toEqual([6000, 120, 10, 'off'])
  expect(levelOf(cfg, SHORTEN_LEVELS)).toBe('off')
})
test('shortenLevel fills only the shorten keys the file lacks', () => {
  const cfg = parseConfig(JSON.stringify({ shortenLevel: 'high', shortenGrep: false }))
  expect([cfg.shortenGeneric, cfg.shortenCommands, cfg.shortenGrep]).toEqual([true, true, false])
  expect(levelOf(cfg, SHORTEN_LEVELS)).toBe('custom')
  expect(levelOf(parseConfig(JSON.stringify({ shortenLevel: 'high' })), SHORTEN_LEVELS)).toBe('high')
})
test('a bad shortenLevel reads as off; bars are range-checked', () => {
  const cfg = parseConfig(JSON.stringify({ shortenLevel: 'loud', shortenMinChars: 10 }))
  expect([cfg.shortenLevel, cfg.shortenMinChars]).toEqual(['off', 6000])
})
test('shorten levels: low keeps every value, medium adds paths and shapes, high adds generic and commands, max lowers bars', () => {
  const on = (l: Level) => SHORTEN_SWITCHES.filter(k => SHORTEN_LEVELS[l][k] === true)
  expect(on('low')).toEqual(['shortenJson', 'shortenJsonTable'])
  expect(on('medium')).toEqual(['shortenJson', 'shortenJsonTable', 'shortenPaths', 'shortenLogs', 'shortenDiffs', 'shortenGrep', 'shortenOutline'])
  expect(on('high')).toEqual([...SHORTEN_SWITCHES])
  expect([SHORTEN_LEVELS.max.shortenMinChars, SHORTEN_LEVELS.max.shortenMinLines]).toEqual([4000, 80])
  expect(on('off')).toEqual([])
})
