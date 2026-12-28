import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { type Config, LEVELS, COMPACT_LEVELS, PRUNE_LEVELS, levelOf, writeKeys, checked, configBroken, configNotes, claudeDir, dropConfig, DEFAULTS, EXPERIMENTAL, onWindows, parseConfig, readConfig, writeKey } from '../hooks/config'
import { fake } from './fake'
import { a, call, fetchTest, given, send, sent, u } from './fetchhelp'

const CONFIG = '/h/.claude/contextmon/config.json'

/** The config file's text after 1 key is written over `text`. */
async function written(text: string | undefined, key: keyof Config, value: unknown): Promise<string> {
  const t = fake({ files: text === undefined ? {} : { [CONFIG]: text } })
  await writeKey(t.$, key, value)
  return t.files.get(CONFIG)!
}

test('claudeDir: resolves a relative dir against an absolute PWD', async () => {
  for (const [dir, pwd, expected] of [
    ['rel/dir', '/work', '/work/rel/dir'],
    ['rel/dir', '/', '/rel/dir'],
    ['/abs', '/work', '/abs'],
    ['rel/dir', undefined, undefined],
    ['rel/dir', 'relative', undefined],
  ]) {
    const env: Record<string, string | undefined> = { CLAUDE_CONFIG_DIR: dir, PWD: pwd }
    const $ = { env: { get: async (name: string) => env[name] } } as unknown as EngineInterface
    dropConfig()
    if (expected === undefined) await expect(claudeDir($)).rejects.toThrow('relative CLAUDE_CONFIG_DIR requires an absolute PWD')
    else expect(await claudeDir($)).toBe(expected)
  }
})

test('readConfig: the hooks of 1 tool call share 1 read of the file, the environment and the platform', async () => {
  const f = fake({ files: { [CONFIG]: '{"pruneThreshold":7000}' } })
  const n = { file: 0, env: 0, info: 0 }
  const { read } = f.$.fs, { get } = f.$.env, { info } = f.$.session
  f.$.fs.read = (async (path: string) => (n.file++, read(path))) as typeof read
  f.$.env.get = (async (name: string) => (n.env++, get(name))) as typeof get
  f.$.session.info = (async () => (n.info++, info())) as typeof info
  const all = await Promise.all([readConfig(f.$), readConfig(f.$), readConfig(f.$)])
  all.push(await readConfig(f.$), await readConfig(f.$))
  expect(all.map(config => config.pruneThreshold)).toEqual([7000, 7000, 7000, 7000, 7000])
  expect(n).toEqual({ file: 1, env: 3, info: 1 })
  // Each caller holds its own copy.
  all[0]!.pruneThreshold = 1
  expect((await readConfig(f.$)).pruneThreshold).toBe(7000)
})

test('readConfig: a key saved here reads at once, a change from outside after 1 s', async () => {
  const f = fake({ files: { [CONFIG]: '{"pruneThreshold":7000}' } })
  expect((await readConfig(f.$)).pruneThreshold).toBe(7000)
  await writeKey(f.$, 'pruneThreshold', 8000)
  expect((await readConfig(f.$)).pruneThreshold).toBe(8000)
  f.files.set(CONFIG, '{"pruneThreshold":8500}')
  expect((await readConfig(f.$)).pruneThreshold).toBe(8000)
  // A jump reads the file now.
  expect((await readConfig(f.$, true)).pruneThreshold).toBe(8500)
  f.files.set(CONFIG, '{"pruneThreshold":8600}')
  f.clock.ms += 999
  expect((await readConfig(f.$)).pruneThreshold).toBe(8500)
  f.clock.ms += 1
  expect((await readConfig(f.$)).pruneThreshold).toBe(8600)
  // A clock set back does not hold the old read.
  f.files.set(CONFIG, '{"pruneThreshold":9000}')
  f.clock.ms -= 5000
  expect((await readConfig(f.$)).pruneThreshold).toBe(9000)
  // With no clock, each use reads the file.
  f.files.set(CONFIG, '{"pruneThreshold":9500}')
  const { now } = f.$.clock
  f.$.clock.now = () => { throw new Error('no clock') }
  expect((await readConfig(f.$)).pruneThreshold).toBe(9500)
  // The clock is back: the older read is gone.
  f.$.clock.now = now
  expect((await readConfig(f.$)).pruneThreshold).toBe(9500)
  // A save that finds the file broken drops the kept read: the settings are off at once.
  f.files.set(CONFIG, '{"pruneThreshold":9500,}')
  await expect(writeKey(f.$, 'showAdvanced', true)).rejects.toThrow('no JSON object')
  expect((await readConfig(f.$)).pruneEnabled).toBe(false)
})

test('claudeDir and onWindows: a failed read is not kept, a good read serves every later use', async () => {
  dropConfig()
  const env: Record<string, string | undefined> = { CLAUDE_CONFIG_DIR: 'rel' }
  let reads = 0
  let info = (): unknown => { throw new Error('no info') }
  const $ = { env: { get: async (name: string) => (reads++, env[name]) }, session: { info: async () => info() } } as unknown as EngineInterface
  await expect(claudeDir($)).rejects.toThrow('requires an absolute PWD')
  env.PWD = '/work'
  expect(await claudeDir($)).toBe('/work/rel')
  env.PWD = '/other'
  expect(await claudeDir($)).toBe('/work/rel')
  expect(reads).toBe(6)
  expect(await onWindows($)).toBe(false)
  info = () => ({ platform: 'windows' })
  expect(await onWindows($)).toBe(true)
  info = () => ({ platform: 'linux' })
  expect(await onWindows($)).toBe(true)
  dropConfig()
  expect(await onWindows($)).toBe(false)
  dropConfig()
})

test('parseConfig: no text, bad JSON and a non-object give the defaults', () => {
  for (const t of [undefined, '', '{', '[]', '"x"', 'null']) expect(parseConfig(t)).toEqual(DEFAULTS)
})

test('experimental settings are off by default', () => {
  expect(EXPERIMENTAL).toContain('pruneSubSilent')
  for (const level of ['off', 'low', 'medium'] as const) expect(PRUNE_LEVELS[level]).toMatchObject({ pruneSubagents: false, subBatchRule: false, pruneRepeats: false, shareSubStart: false, scratchpadAlias: false })
  for (const level of ['high', 'max'] as const) expect(PRUNE_LEVELS[level]).toMatchObject({ pruneSubagents: true, subBatchRule: true, shareSubStart: true, scratchpadAlias: true })
  // The break-even gate is no experiment: every level that prunes holds it, and so do the defaults.
  for (const level of LEVELS) expect(PRUNE_LEVELS[level]).toMatchObject({ pruneBreakEven: level !== 'off' })
  expect(DEFAULTS.pruneBreakEven).toBe(true)
  for (const level of LEVELS) expect(PRUNE_LEVELS[level]).toMatchObject({ pruneSubSilent: false })
  expect(PRUNE_LEVELS.high).toMatchObject({ entrySkills: false, pruneRepeatParts: false, pruneRepeats: false })
  expect(PRUNE_LEVELS.max).toMatchObject({ entrySkills: true, pruneRepeatParts: true, pruneRepeats: true })
  for (const key of EXPERIMENTAL) expect(DEFAULTS[key]).toBe(false)
})

const PRUNE_DEFAULTS = { pruneEnabled: true, pruneThreshold: 5000, pruneKeepTurns: 0, pruneIdle: true, pruneInsideTurn: true, pruneBreakEven: true, pruneSubagents: false, pruneSubSilent: false, pruneImages: false, pruneAgentOutput: false, pruneSkills: false, pruneRepeats: false, pruneRestored: false, pruneRepeatParts: false, entryRepeats: false, entrySkills: false }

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
  for (const [raw, expected] of [['plan', 'plan'], ['list', 'list'], ['other', 'plan']]) expect(parseConfig(JSON.stringify({ priceWeights: raw })).priceWeights).toBe(expected)
  const all = { priceWeights: 'list', loopHandoff: true, loopHandoffCalls: 3, loopHandoffStop: 10, loopHandoffWrites: 'deploy', keepPictures: true, keepPictureTools: 'mcp__a__*', cpcEnabled: false, cpcThresholdTokens: 350000, cpcTimeoutMin: 0, cpcOnTimeout: 'compact', cpcRemindTokens: 5000, cpcUrgencyTokens: 50000, cpcWorkflowTokens: 0, coldGuard: true, coldPeerOut: true, coldPeerIn: true, coldGuardMinTokens: 200000, shareStartCache: true, shareStartParts: true, shareSubStart: true, subBatchRule: true, scratchpadAlias: true, showAdvanced: true, ...PRUNE_DEFAULTS }
  expect(parseConfig(JSON.stringify(all))).toEqual(all)
  expect(parseConfig('{"cpcEnabled":"yes","cpcThresholdTokens":0,"cpcTimeoutMin":51,"cpcOnTimeout":"x","cpcRemindTokens":4,"cpcUrgencyTokens":"20","cpcWorkflowTokens":200001}')).toEqual(DEFAULTS)
  expect(parseConfig('{"cpcThresholdTokens":20000.6}').cpcThresholdTokens).toBe(20001)
  expect(parseConfig('{"cpcThresholdTokens":1e9}').cpcThresholdTokens).toBe(200000)
})

test('writeKey: the first token key on an old level file carries the converted level', async () => {
  const old = '{"cpcThresholdPct":30,"cpcRemindPts":10,"cpcUrgencyPts":20,"cpcWorkflowPts":3}'
  const next = await written(old, 'cpcRemindTokens', 25000)
  expect(parseConfig(next)).toMatchObject({ cpcThresholdTokens: 300000, cpcRemindTokens: 25000, cpcUrgencyTokens: 100000, cpcWorkflowTokens: 15000 })
  expect(JSON.parse(await written(next, 'cpcRemindTokens', 30000)).cpcThresholdTokens).toBe(300000)
  // The old keys go with the write; a file converted before that rule still holds them.
  expect(Object.keys(JSON.parse(next)).filter(key => /Pct$|Pts$/.test(key))).toEqual([])
  expect(configNotes(JSON.stringify({ ...JSON.parse(old), ...JSON.parse(next) }))).toEqual([])
})

test('writeKey: sets 1 key, keeps the others, starts a missing file, refuses a bad value', async () => {
  expect(JSON.parse(await written('{"other":1,"cpcThresholdTokens":20000}', 'cpcThresholdTokens', 300000))).toEqual({ other: 1, cpcThresholdTokens: 300000 })
  expect(await written(undefined, 'cpcEnabled', false)).toBe('{\n  "cpcEnabled": false\n}\n')
  await expect(written('{}', 'cpcThresholdTokens', 0)).rejects.toThrow('contextmon: cpcThresholdTokens is not valid')
})

test('writeKey: writes a temp file, then renames it over the config file', async () => {
  const t = fake({ files: { [CONFIG]: '{"other":1}' } })
  await writeKey(t.$, 'cpcThresholdTokens', 300000)
  const temp = t.runs[0]![1]!
  expect(temp).toMatch(/^\/h\/\.claude\/contextmon\/\.config\.json\.[0-9a-f-]{36}\.tmp$/)
  expect(t.runs).toEqual([['rename', temp, CONFIG]])
  expect(JSON.parse(t.files.get(CONFIG)!)).toEqual({ other: 1, cpcThresholdTokens: 300000 })
  expect(t.files.has(temp)).toBe(false)
})

test('writeKey: a failed rename removes the temp file and rejects', async () => {
  const t = fake({ files: { [CONFIG]: '{"other":1}' }, fails: ['rename'] })
  await expect(writeKey(t.$, 'cpcEnabled', false)).rejects.toThrow('rename failed')
  expect(Object.fromEntries(t.files)).toEqual({ [CONFIG]: '{"other":1}' })
})

test('the levels exclude pane state, price weights, handoff tuning and the kept screenshots', () => {
  expect(Object.keys({ ...PRUNE_LEVELS.max, ...COMPACT_LEVELS.max }).sort()).toEqual(Object.keys(DEFAULTS).filter(k => !['showAdvanced', 'priceWeights', 'loopHandoffCalls', 'loopHandoffStop', 'loopHandoffWrites', 'coldPeerOut', 'coldPeerIn', 'coldGuardMinTokens', 'keepPictures', 'keepPictureTools'].includes(k)).sort())
  for (const level of LEVELS) expect(PRUNE_LEVELS[level]).toMatchObject({ loopHandoff: level === 'high' || level === 'max' })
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
  expect(levelOf({ ...DEFAULTS, cpcThresholdTokens: 210000 }, COMPACT_LEVELS)).toBe('custom')
})

test('writeKeys validates the batch before writing and keeps unknown keys', async () => {
  const t = fake({ files: { [CONFIG]: '{"future":2}' } })
  await expect(writeKeys(t.$, { cpcEnabled: false, cpcThresholdTokens: 0 })).rejects.toThrow('contextmon: cpcThresholdTokens is not valid')
  expect(t.runs).toHaveLength(0)
  await writeKeys(t.$, { cpcEnabled: false, cpcThresholdTokens: 300000 })
  expect(t.runs).toHaveLength(1)
  expect(JSON.parse(t.files.get(CONFIG)!)).toEqual({ future: 2, cpcEnabled: false, cpcThresholdTokens: 300000 })
})
test('the keys of the removed tool output shortening read as no setting, with no note, and stay in the file', async () => {
  const old = { shortenJson: true, shortenJsonTable: true, shortenMinChars: 6000, shortenMinLines: 120, shortenMinGain: 10, ['shorten' + 'Level']: 'high' }
  const text = JSON.stringify({ ...old, future: 1 })
  expect(parseConfig(text)).toEqual(DEFAULTS)
  expect(Object.keys(DEFAULTS).filter(key => key.startsWith('shorten'))).toEqual([])
  expect(configNotes(text)).toEqual(['future'])
  expect(JSON.parse(await written(text, 'cpcEnabled', false))).toEqual({ ...old, future: 1, cpcEnabled: false })
})

test('invalid JSON and failed reads turn contextmon off', async () => {
  for (const t of [fake({ files: { [CONFIG]: '{' } }), fake({ files: { [CONFIG]: '{}' }, fails: ['read'] })]) {
    expect(await configBroken(t.$)).toBe(true)
    expect(await readConfig(t.$)).toMatchObject({ pruneEnabled: false, cpcEnabled: false, loopHandoff: false })
  }
})

test('an unresolved config directory uses defaults and is not broken', async () => {
  const { $ } = fake({ env: { CLAUDE_CONFIG_DIR: 'relative' } })
  expect(await readConfig($)).toEqual(DEFAULTS)
  expect(await configBroken($)).toBe(false)
})

test('missing settings use defaults; valid settings keep their values', async () => {
  const missing = fake()
  expect(await configBroken(missing.$)).toBe(false)
  expect(await readConfig(missing.$)).toEqual(DEFAULTS)
  const valid = fake({ files: { [CONFIG]: '{"pruneEnabled":false}' } })
  expect(await configBroken(valid.$)).toBe(false)
  expect(await readConfig(valid.$)).toEqual({ ...DEFAULTS, pruneEnabled: false })
})

fetchTest('invalid settings leave an above-threshold request unchanged', async f => {
  await send(f, [u('first'), call('big'), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'big', content: 'x'.repeat(30000) }] }, a('done'), u('next')])
  expect(sent).toEqual(given)
}, { files: { [CONFIG]: '{' } })

test('a file that is no JSON object keeps its text at a save; 2 saves at once keep both keys', async () => {
  const bad = '{"pruneEnabled": false,}'
  const t = fake({ files: { [CONFIG]: bad } })
  await expect(writeKey(t.$, 'showAdvanced', true)).rejects.toThrow('no JSON object')
  expect(t.files.get(CONFIG)).toBe(bad)
  expect(await configBroken(t.$)).toBe(true)
  const ok = fake({ files: { [CONFIG]: '{}' } })
  expect(await configBroken(ok.$)).toBe(false)
  await Promise.all([writeKey(ok.$, 'showAdvanced', true), writeKey(ok.$, 'cpcEnabled', false)])
  expect(JSON.parse(ok.files.get(CONFIG)!)).toEqual({ showAdvanced: true, cpcEnabled: false })
})

test('a save waits for the lock of another session, then keeps its key', async () => {
  const t = fake({ files: { [CONFIG]: '{}', [CONFIG + '.lock']: '' } })
  let waits = 0
  Object.assign(t.$.fs, { stat: async () => ({ mtimeMs: t.clock.ms, version: 1 }) })
  Object.assign(t.$.clock, { sleep: async () => {
    if (++waits < 3) return
    t.files.set(CONFIG, '{"pruneThreshold":7000}')
    t.files.delete(CONFIG + '.lock')
  } })
  await writeKey(t.$, 'cpcEnabled', false)
  expect(waits).toBe(3)
  expect(JSON.parse(t.files.get(CONFIG)!)).toEqual({ pruneThreshold: 7000, cpcEnabled: false })
  expect(t.files.has(CONFIG + '.lock')).toBe(false)
})

test('a save takes over an abandoned lock and gives up on a held one', async () => {
  for (const [ageMs, saved] of [[11_000, true], [0, false]] as const) {
    const t = fake({ files: { [CONFIG]: '{}', [CONFIG + '.lock']: '' } })
    const mtimeMs = t.clock.ms - ageMs
    Object.assign(t.$.fs, { stat: async () => ({ mtimeMs, version: 1 }) })
    Object.assign(t.$.clock, { sleep: async () => undefined })
    const save = writeKey(t.$, 'cpcEnabled', false)
    if (saved) await save
    else await expect(save).rejects.toThrow('another session is saving')
    expect(JSON.parse(t.files.get(CONFIG)!)).toEqual(saved ? { cpcEnabled: false } : {})
    expect(t.files.has(CONFIG + '.lock')).toBe(!saved)
  }
})

test('legacy compact levels convert only when no token setting is present', () => {
  const legacy = { cpcThresholdPct: 30, cpcRemindPts: 10, cpcUrgencyPts: 20, cpcWorkflowPts: 3, cpcTimeoutMin: 2 }
  const read = (change = {}) => parseConfig(JSON.stringify({ ...legacy, ...change }))
  expect(read()).toMatchObject({ cpcThresholdTokens: 300000, cpcWorkflowTokens: 15000, cpcTimeoutMin: 2 })
  expect(read({ cpcThresholdPct: 31 })).toMatchObject({ cpcThresholdTokens: 200000, cpcWorkflowTokens: 25000 })
  expect(read({ cpcRemindTokens: 8000 })).toMatchObject({ cpcThresholdTokens: 200000, cpcRemindTokens: 8000 })
})

test('configNotes: unknown keys, refused values and old keys that do not convert', () => {
  expect(parseConfig('{"enabled": false}').cpcEnabled).toBe(true)
  expect(configNotes('{"enabled": false}')).toEqual(['enabled'])
  expect(configNotes('{"cpcThresholdPct":40,"cpcThresholdTokens":"150000","cpcTimeoutMin":9999,"pruneEnabled":false,"constructor":1}')).toEqual(['cpcThresholdTokens', 'cpcTimeoutMin', 'constructor'])
  expect(configNotes('{"cpcThresholdPct":30,"cpcRemindPts":10,"cpcUrgencyPts":20,"cpcWorkflowPts":3}')).toEqual([])
  for (const text of [undefined, '', '[1]', 'null', '{bad']) expect(configNotes(text)).toEqual([])
})

test('levels keep the peer switches and coldGuardMinTokens', () => {
  for (const level of LEVELS) {
    for (const key of ['coldPeerOut', 'coldPeerIn', 'coldGuardMinTokens']) {
      expect(COMPACT_LEVELS[level]).not.toHaveProperty(key)
      expect(PRUNE_LEVELS[level]).not.toHaveProperty(key)
    }
  }
  expect(levelOf({ ...DEFAULTS, coldGuardMinTokens: 300000 }, COMPACT_LEVELS)).toBe('high')
})

test('high and max turn scratchpadAlias on; the lower Pruning levels turn it off', () => {
  for (const level of LEVELS) expect(PRUNE_LEVELS[level].scratchpadAlias).toBe(level === 'high' || level === 'max')
})

test('pruning levels preserve handoff settings', () => {
  for (const level of LEVELS) {
    const preset = PRUNE_LEVELS[level]
    for (const key of ['loopHandoffCalls', 'loopHandoffStop', 'loopHandoffWrites']) expect(key in preset).toBe(false)
    expect(levelOf({ ...DEFAULTS, ...preset, loopHandoffStop: 90, loopHandoffWrites: 'deploy' }, PRUNE_LEVELS)).toBe(level)
  }
})
