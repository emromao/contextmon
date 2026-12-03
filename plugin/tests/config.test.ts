import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { type Config, LEVELS, COMPACT_LEVELS, PRUNE_LEVELS, levelOf, writeKeys, checked, claudeDir, DEFAULTS, parseConfig, readConfig, withKey, writeKey } from '../hooks/config'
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

const PRUNE_DEFAULTS = { pruneEnabled: true, pruneThresholdTokens: 5000, pruneKeepTurns: 0, pruneIdle: true, pruneInsideTurn: true, pruneSubagents: true, pruneImages: false, pruneAgentResults: false, pruneSkills: false, pruneRepeats: false, pruneRestoredFiles: false, pruneRepeatSections: false, entryRepeats: false, entrySkills: false }

test('prune settings: defaults, bounds and invalid values', () => {
  expect(parseConfig(undefined)).toEqual({ ...DEFAULTS, ...PRUNE_DEFAULTS })
  for (const [raw, valid] of [[999, undefined], [1000, 1000], [500000, 500000], [500001, undefined], [1000.4, 1000]]) {
    expect(checked('pruneThresholdTokens', raw)).toBe(valid)
  }
  for (const [raw, valid] of [[-1, undefined], [0, 0], [10, 10], [11, undefined]]) {
    expect(checked('pruneKeepTurns', raw)).toBe(valid)
  }
  expect(checked('pruneEnabled', 'yes')).toBeUndefined()
  expect(parseConfig('{"pruneEnabled":"yes","pruneKeepTurns":3}')).toEqual({ ...DEFAULTS, ...PRUNE_DEFAULTS, pruneKeepTurns: 3 })
})

test('parseConfig: good values are kept, a bad value reads as its default', () => {
  const all = { enabled: false, thresholdPct: 35, answerTimeoutMin: 0, onTimeout: 'compact', remindEveryPts: 5, urgencyStepPts: 50, workflowWaitPts: 0, shareStartCache: true, shareStartSections: true, showAdvanced: true, ...PRUNE_DEFAULTS }
  expect(parseConfig(JSON.stringify(all))).toEqual(all)
  expect(parseConfig('{"enabled":"yes","thresholdPct":0,"answerTimeoutMin":51,"onTimeout":"x","remindEveryPts":4,"urgencyStepPts":"20","workflowWaitPts":11}')).toEqual(DEFAULTS)
  expect(parseConfig('{"thresholdPct":20.6}').thresholdPct).toBe(21)
  expect(parseConfig('{"thresholdPct":1e9}').thresholdPct).toBe(20)
})

test('withKey: sets 1 key, keeps the others, starts a bad file from {}, refuses a bad value', () => {
  expect(JSON.parse(withKey('{"other":1,"thresholdPct":20}', 'thresholdPct', 30))).toEqual({ other: 1, thresholdPct: 30 })
  expect(withKey(undefined, 'enabled', false)).toBe('{\n  "enabled": false\n}\n')
  expect(JSON.parse(withKey('[]', 'enabled', true))).toEqual({ enabled: true })
  expect(() => withKey('{}', 'thresholdPct', 0)).toThrow('contextmon: thresholdPct is not valid')
})

test('readConfig: an unreadable file gives the defaults', async () => {
  expect(await readConfig(fake({ files: { [CONFIG]: '{"thresholdPct":40}' }, fails: ['read'] }).$)).toEqual(DEFAULTS)
  expect(await readConfig(fake().$)).toEqual(DEFAULTS)
  expect((await readConfig(fake({ files: { [CONFIG]: '{"thresholdPct":40}' } }).$)).thresholdPct).toBe(40)
})

test('writeKey: writes a temp file, then renames it over the config file', async () => {
  const t = fake({ files: { [CONFIG]: '{"other":1}' } })
  await writeKey(t.$, 'thresholdPct', 30)
  const temp = t.runs[0]![1]!
  expect(temp).toMatch(/^\/h\/\.claude\/contextmon\/\.config\.json\.[0-9a-f-]{36}\.tmp$/)
  expect(t.runs).toEqual([['rename', temp, CONFIG]])
  expect(JSON.parse(t.files.get(CONFIG)!)).toEqual({ other: 1, thresholdPct: 30 })
  expect(t.files.has(temp)).toBe(false)
})

test('writeKey: a failed rename removes the temp file and rejects', async () => {
  const t = fake({ files: { [CONFIG]: '{"other":1}' }, fails: ['rename'] })
  await expect(writeKey(t.$, 'enabled', false)).rejects.toThrow('rename failed')
  expect(Object.fromEntries(t.files)).toEqual({ [CONFIG]: '{"other":1}' })
})

test('the two levels set every setting; the pane state stays out of them', () => {
  expect(Object.keys({ ...PRUNE_LEVELS.max, ...COMPACT_LEVELS.max }).sort()).toEqual(Object.keys(DEFAULTS).filter(k => k !== 'showAdvanced').sort())
  expect(PRUNE_LEVELS.medium).toMatchObject({ shareStartCache: false, shareStartSections: false })
  expect(PRUNE_LEVELS.high).toMatchObject({ shareStartCache: true, shareStartSections: true })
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
  expect(levelOf({ ...DEFAULTS, thresholdPct: 21 }, COMPACT_LEVELS)).toBe('custom')
})

test('writeKeys validates the batch before writing and keeps unknown keys', async () => {
  const t = fake({ files: { [CONFIG]: '{"future":2}' } })
  await expect(writeKeys(t.$, { enabled: false, thresholdPct: 0 })).rejects.toThrow('contextmon: thresholdPct is not valid')
  expect(t.runs).toHaveLength(0)
  await writeKeys(t.$, { enabled: false, thresholdPct: 30 })
  expect(t.runs).toHaveLength(1)
  expect(JSON.parse(t.files.get(CONFIG)!)).toEqual({ future: 2, enabled: false, thresholdPct: 30 })
})
