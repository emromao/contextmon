import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { type Config, LEVELS, COMPACT_LEVELS, PRUNE_LEVELS, levelOf, writeKeys, checked, claudeDir, DEFAULTS, parseConfig, readConfig, withKey, writeKey } from '../hooks/config'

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
  const all = { enabled: false, thresholdPct: 35, answerTimeoutMin: 0, onTimeout: 'compact', remindEveryPts: 5, urgencyStepPts: 50, workflowWaitPts: 0, ...PRUNE_DEFAULTS }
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

/** A fake engine over a map of files with HOME=/h: `mv` moves the bytes unless `mvFails`; writes and commands are recorded. */
function fileEngine(files: Record<string, string>, opts: { readFails?: boolean; mvFails?: boolean } = {}) {
  const writes: string[] = []
  const runs: { argv: readonly string[]; timeoutMs?: number }[] = []
  const $ = {
    env: { get: async (name: string) => (name === 'HOME' ? '/h' : undefined) },
    fs: {
      exists: async (path: string) => path in files,
      read: async (path: string) => {
        if (opts.readFails) throw new Error('EACCES: permission denied')
        if (!(path in files)) throw new Error('ENOENT')
        return files[path]!
      },
      write: async (path: string, text: string) => {
        writes.push(path)
        files[path] = text
      },
    },
    process: {
      run: async (argv: readonly string[], init?: { timeoutMs?: number }) => {
        runs.push({ argv, timeoutMs: init?.timeoutMs })
        if (argv[0] === 'mv') {
          if (opts.mvFails) return { exitCode: 1, stdout: '', stderr: 'mv: cannot move' }
          files[argv[4]!] = files[argv[3]!]!
          delete files[argv[3]!]
        }
        if (argv[0] === 'rm') delete files[argv[3]!]
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    },
  } as unknown as EngineInterface
  return { $, files, writes, runs }
}

test('readConfig: an unreadable file gives the defaults', async () => {
  expect(await readConfig(fileEngine({ [CONFIG]: '{"thresholdPct":40}' }, { readFails: true }).$)).toEqual(DEFAULTS)
  expect(await readConfig(fileEngine({}).$)).toEqual(DEFAULTS)
  expect((await readConfig(fileEngine({ [CONFIG]: '{"thresholdPct":40}' }).$)).thresholdPct).toBe(40)
})

test('writeKey: writes a temp file, then renames it over the config file', async () => {
  const t = fileEngine({ [CONFIG]: '{"other":1}' })
  await writeKey(t.$, 'thresholdPct', 30)
  expect(t.writes).toHaveLength(1)
  const temp = t.writes[0]!
  expect(temp).toMatch(/^\/h\/\.claude\/contextmon\/\.config\.json\.[0-9a-f-]{36}\.tmp$/)
  expect(t.runs).toEqual([{ argv: ['mv', '-f', '--', temp, CONFIG], timeoutMs: 5000 }])
  expect(JSON.parse(t.files[CONFIG]!)).toEqual({ other: 1, thresholdPct: 30 })
  expect(temp in t.files).toBe(false)
})

test('writeKey: a failed mv removes the temp file and rejects', async () => {
  const t = fileEngine({ [CONFIG]: '{"other":1}' }, { mvFails: true })
  await expect(writeKey(t.$, 'enabled', false)).rejects.toThrow('mv: cannot move')
  const temp = t.writes[0]!
  expect(t.runs.map(r => r.argv)).toEqual([['mv', '-f', '--', temp, CONFIG], ['rm', '-f', '--', temp]])
  expect(t.runs.every(r => r.timeoutMs === 5000)).toBe(true)
  expect(t.files).toEqual({ [CONFIG]: '{"other":1}' })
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
  const t = fileEngine({ [CONFIG]: '{"future":2}' })
  await expect(writeKeys(t.$, { enabled: false, thresholdPct: 0 })).rejects.toThrow('contextmon: thresholdPct is not valid')
  expect(t.writes).toHaveLength(0)
  await writeKeys(t.$, { enabled: false, thresholdPct: 30 })
  expect(t.writes).toHaveLength(1)
  expect(JSON.parse(t.files[CONFIG]!)).toEqual({ future: 2, enabled: false, thresholdPct: 30 })
})
