// contextmon's settings: one JSON file under the Claude config dir, read on every use.
import type { EngineInterface } from 'claude-code'

export const CUT_KEYS = ['pruneImages', 'pruneAgentOutput', 'pruneSkills', 'pruneRepeats', 'pruneRestored', 'pruneRepeatParts'] as const

export const SHORTEN_SWITCHES = ['shortenJson', 'shortenJsonTable', 'shortenPaths', 'shortenLogs', 'shortenDiffs', 'shortenGrep', 'shortenOutline', 'shortenGeneric', 'shortenCommands'] as const
const SHORTEN_BARS = ['shortenMinChars', 'shortenMinLines', 'shortenMinGain'] as const

export const EXPERIMENTAL = ['pruneSubagents', 'pruneSubSilent', 'pruneSubClear', 'pruneSubNotes', 'pruneBreakEven', ...CUT_KEYS, 'entryRepeats', 'entrySkills', 'subBatchRule', 'shareStartCache', 'shareStartParts', 'scratchpadAlias', ...SHORTEN_SWITCHES] as const satisfies readonly (keyof Config)[]

export const LEVELS = ['off', 'low', 'medium', 'high', 'max'] as const
export type Level = typeof LEVELS[number]

export type Config = Record<typeof CUT_KEYS[number] | typeof SHORTEN_SWITCHES[number], boolean> & {
  cpcEnabled: boolean; cpcThresholdPct: number; cpcTimeoutMin: number; cpcOnTimeout: 'nothing' | 'compact'; cpcRemindPts: number; cpcUrgencyPts: number; cpcWorkflowPts: number
  pruneEnabled: boolean; pruneThreshold: number; pruneKeepTurns: number; pruneIdle: boolean; pruneInsideTurn: boolean; pruneBreakEven: boolean; pruneSubagents: boolean; pruneSubSilent: boolean; pruneSubClear: boolean; pruneSubNotes: boolean
  entryRepeats: boolean; entrySkills: boolean; subBatchRule: boolean
  shareStartCache: boolean; shareStartParts: boolean
  scratchpadAlias: boolean
  shortenMinChars: number; shortenMinLines: number; shortenMinGain: number
  // The base level: fills the shorten keys the file lacks.
  shortenLevel: Level
  // The pane's own state, kept between sessions: whether it shows the settings below the levels. No level sets it.
  showAdvanced: boolean
}

export const DEFAULTS: Config = {
  pruneImages: false, pruneAgentOutput: false, pruneSkills: false, pruneRepeats: false, pruneRestored: false, pruneRepeatParts: false,
  cpcEnabled: true, cpcThresholdPct: 15, cpcTimeoutMin: 5, cpcOnTimeout: 'compact', cpcRemindPts: 10, cpcUrgencyPts: 18, cpcWorkflowPts: 5,
  pruneEnabled: true, pruneThreshold: 5000, pruneKeepTurns: 0, pruneIdle: true, pruneInsideTurn: true, pruneBreakEven: false, pruneSubagents: false, pruneSubSilent: false, pruneSubClear: false, pruneSubNotes: false,
  entryRepeats: false, entrySkills: false, subBatchRule: false,
  shareStartCache: false, shareStartParts: false,
  scratchpadAlias: false,
  shortenJson: false, shortenJsonTable: false, shortenPaths: false, shortenLogs: false, shortenDiffs: false, shortenGrep: false, shortenOutline: false, shortenGeneric: false, shortenCommands: false,
  shortenMinChars: 6000, shortenMinLines: 120, shortenMinGain: 10, shortenLevel: 'off',
  showAdvanced: false,
}

export type LevelTable = Record<Level, Partial<Config>>

const pruneOff = {
  pruneEnabled: false, pruneIdle: false, pruneInsideTurn: false, pruneBreakEven: false, pruneSubagents: false, pruneSubSilent: false, pruneSubClear: false, pruneSubNotes: false,
  pruneImages: false, pruneAgentOutput: false, pruneSkills: false, pruneRepeats: false,
  pruneRestored: false, pruneRepeatParts: false, entryRepeats: false, entrySkills: false,
  shareStartCache: false, shareStartParts: false, subBatchRule: false, scratchpadAlias: false,
}
const pruneLow = { ...pruneOff, pruneEnabled: true, pruneThreshold: 20000, pruneKeepTurns: 2, pruneIdle: true }
const pruneMedium = { ...pruneLow, pruneThreshold: 5000, pruneKeepTurns: 0, pruneInsideTurn: true }
// high holds each switch with a passed test; entrySkills (7 of 8 cut skills loaded again) and pruneRepeatParts (no repeated section found) wait in max; scratchpadAlias waits for a bench, so no level sets it on.
const pruneHigh = { ...pruneMedium, pruneBreakEven: true, pruneSubagents: true, subBatchRule: true, pruneImages: true, pruneAgentOutput: true, pruneSkills: true, pruneRepeats: true, pruneRestored: true, entryRepeats: true, shareStartCache: true, shareStartParts: true }
export const PRUNE_LEVELS: LevelTable = {
  off: pruneOff, low: pruneLow, medium: pruneMedium, high: pruneHigh,
  max: { ...pruneHigh, pruneThreshold: 2500, entrySkills: true, pruneRepeatParts: true },
}
export const COMPACT_LEVELS: LevelTable = {
  off: { cpcEnabled: false, cpcOnTimeout: 'nothing', cpcWorkflowPts: 0 },
  low: { cpcEnabled: true, cpcThresholdPct: 30, cpcTimeoutMin: 10, cpcOnTimeout: 'nothing', cpcRemindPts: 10, cpcUrgencyPts: 20, cpcWorkflowPts: 3 },
  medium: { cpcEnabled: true, cpcThresholdPct: 25, cpcTimeoutMin: 5, cpcOnTimeout: 'compact', cpcRemindPts: 10, cpcUrgencyPts: 20, cpcWorkflowPts: 3 },
  high: { cpcEnabled: true, cpcThresholdPct: 15, cpcTimeoutMin: 5, cpcOnTimeout: 'compact', cpcRemindPts: 10, cpcUrgencyPts: 18, cpcWorkflowPts: 5 },
  max: { cpcEnabled: true, cpcThresholdPct: 15, cpcTimeoutMin: 2, cpcOnTimeout: 'compact', cpcRemindPts: 5, cpcUrgencyPts: 10, cpcWorkflowPts: 10 },
}

const shortenOff = {
  shortenJson: false, shortenJsonTable: false, shortenPaths: false, shortenLogs: false, shortenDiffs: false,
  shortenGrep: false, shortenOutline: false, shortenGeneric: false, shortenCommands: false,
}
// low holds the cuts that keep every value; the paths cut drops names over the bars, so it starts at medium.
const shortenLow = { ...shortenOff, shortenJson: true, shortenJsonTable: true, shortenMinChars: 6000, shortenMinLines: 120, shortenMinGain: 10 }
const shortenMedium = { ...shortenLow, shortenPaths: true, shortenLogs: true, shortenDiffs: true, shortenGrep: true, shortenOutline: true }
const shortenHigh = { ...shortenMedium, shortenGeneric: true, shortenCommands: true }
export const SHORTEN_LEVELS: LevelTable = {
  off: shortenOff, low: shortenLow, medium: shortenMedium, high: shortenHigh,
  max: { ...shortenHigh, shortenMinChars: 4000, shortenMinLines: 80 },
}

export function levelOf(cfg: Config, table: LevelTable): Level | 'custom' {
  return LEVELS.find(level => Object.entries(table[level]).every(([key, value]) => cfg[key as keyof Config] === value)) ?? 'custom'
}

/** The whole-number keys' ranges, both ends in. */
export const RANGES = { cpcThresholdPct: [1, 100], cpcTimeoutMin: [0, 50], cpcRemindPts: [5, 50], cpcUrgencyPts: [5, 50], cpcWorkflowPts: [0, 10], pruneThreshold: [1000, 500000], pruneKeepTurns: [0, 10], shortenMinChars: [2000, 100000], shortenMinLines: [40, 2000], shortenMinGain: [0, 90] } as const

// cwd /: a command started in a removed session folder fails with ENOENT; 5 s: a hung disk must not hold a hook.
export const RUN = { cwd: '/', timeoutMs: 5000 }

/** `raw` as a valid value of `key`, a range key's number rounded to a whole one; undefined when it is not one. */
export function checked<K extends keyof Config>(key: K, raw: unknown): Config[K] | undefined {
  const value = ((): unknown => {
    if (typeof DEFAULTS[key] === 'boolean') return typeof raw === 'boolean' ? raw : undefined
    if (key === 'cpcOnTimeout') return raw === 'nothing' || raw === 'compact' ? raw : undefined
    if (key === 'shortenLevel') return LEVELS.find(level => level === raw)
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
    const [min, max] = RANGES[key as keyof typeof RANGES]
    const n = Math.round(raw) || 0 // || 0: no -0
    return n >= min && n <= max ? n : undefined
  })()
  return value as Config[K] | undefined
}

export const RENAMED = {
  enabled: 'cpcEnabled',
  thresholdPct: 'cpcThresholdPct',
  answerTimeoutMin: 'cpcTimeoutMin',
  onTimeout: 'cpcOnTimeout',
  remindEveryPts: 'cpcRemindPts',
  urgencyStepPts: 'cpcUrgencyPts',
  workflowWaitPts: 'cpcWorkflowPts',
  pruneAgentResults: 'pruneAgentOutput',
  pruneThresholdTokens: 'pruneThreshold',
  pruneRepeatSections: 'pruneRepeatParts',
  pruneRestoredFiles: 'pruneRestored',
  shareStartSections: 'shareStartParts',
  shortenMinGainPercent: 'shortenMinGain',
} as const satisfies Record<string, keyof Config>

/** The text's JSON object with legacy names migrated; undefined for no text, bad JSON or a non-object. */
function objectOf(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const raw = value as Record<string, unknown>
    for (const [old, key] of Object.entries(RENAMED)) {
      if (!Object.hasOwn(raw, old)) continue
      if (!Object.hasOwn(raw, key)) raw[key] = raw[old]
      delete raw[old]
    }
    return raw
  } catch {
    return undefined
  }
}

/** Every key of the file's text, a missing or bad one as its default. */
export function parseConfig(text: string | undefined): Config {
  const raw = objectOf(text) ?? {}
  const config: Record<string, unknown> = {}
  for (const key of Object.keys(DEFAULTS) as (keyof Config)[]) config[key] = checked(key, raw[key]) ?? DEFAULTS[key]
  const base = SHORTEN_LEVELS[config.shortenLevel as Level]
  for (const key of [...SHORTEN_SWITCHES, ...SHORTEN_BARS]) if (checked(key, raw[key]) === undefined) config[key] = base[key] ?? DEFAULTS[key]
  return config as Config
}

/** The file's text with `key` set to `value`, every other key kept; throws for a value `checked` refuses. */
export function withKey(text: string | undefined, key: keyof Config, value: unknown): string {
  return JSON.stringify({ ...objectOf(text), [key]: requiredValue(key, value) }, null, 2) + '\n'
}

function requiredValue(key: keyof Config, value: unknown) {
  const valid = checked(key, value)
  if (valid === undefined) throw new Error(`contextmon: ${key} is not valid`)
  return valid
}

/** $CLAUDE_CONFIG_DIR resolved against an absolute $PWD when relative, else $HOME/.claude when unset. */
export async function claudeDir($: EngineInterface): Promise<string> {
  const [dir, home, pwd] = await Promise.all([$.env.get('CLAUDE_CONFIG_DIR'), $.env.get('HOME'), $.env.get('PWD')])
  if (dir) return !dir.startsWith('/') && pwd?.startsWith('/') ? `${pwd.replace(/\/$/, '')}/${dir}` : dir
  if (!home) throw new Error('contextmon: HOME is not set')
  return `${home}/.claude`
}

export function configPath(claudeDir: string): string {
  return `${claudeDir}/contextmon/config.json`
}

/** The settings now; never rejects: a missing or unreadable file reads as the defaults. */
export async function readConfig($: EngineInterface): Promise<Config> {
  try {
    return parseConfig(await $.fs.read(configPath(await claudeDir($))))
  } catch {
    return parseConfig(undefined)
  }
}

/** Sets one key in the file, whole or not at all: a temp file in the same folder, then a rename over it. */
export async function writeKey($: EngineInterface, key: keyof Config, value: unknown): Promise<void> {
  return writeKeys($, { [key]: value })
}

export async function writeKeys($: EngineInterface, values: Partial<Config>): Promise<void> {
  const valid = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, requiredValue(key as keyof Config, value)]))
  const path = configPath(await claudeDir($))
  // A file that exists but cannot be read rejects here: starting from {} would drop its other keys.
  const text = (await $.fs.exists(path)) ? await $.fs.read(path) : undefined
  const next = JSON.stringify({ ...objectOf(text), ...valid }, null, 2) + '\n'
  const temp = `${path.slice(0, path.lastIndexOf('/'))}/.config.json.${crypto.randomUUID()}.tmp`
  try {
    await $.fs.write(temp, next)
    await $.fs.rename(temp, path)
  } catch (err) {
    await $.fs.remove(temp).catch(() => undefined)
    throw err
  }
}
