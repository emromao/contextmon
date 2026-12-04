// contextmon's settings: one JSON file under the Claude config dir, read on every use.
import type { EngineInterface } from 'claude-code'

export const CUT_KEYS = ['pruneImages', 'pruneAgentResults', 'pruneSkills', 'pruneRepeats', 'pruneRestoredFiles', 'pruneRepeatSections'] as const

export const SHORTEN_SWITCHES = ['shortenJson', 'shortenJsonTable', 'shortenPaths', 'shortenLogs', 'shortenDiffs', 'shortenGrep', 'shortenOutline', 'shortenGeneric', 'shortenCommands'] as const
const SHORTEN_BARS = ['shortenMinChars', 'shortenMinLines', 'shortenMinGainPercent'] as const

export const LEVELS = ['off', 'low', 'medium', 'high', 'max'] as const
export type Level = typeof LEVELS[number]

export type Config = Record<typeof CUT_KEYS[number] | typeof SHORTEN_SWITCHES[number], boolean> & {
  enabled: boolean; thresholdPct: number; answerTimeoutMin: number; onTimeout: 'nothing' | 'compact'; remindEveryPts: number; urgencyStepPts: number; workflowWaitPts: number
  pruneEnabled: boolean; pruneThresholdTokens: number; pruneKeepTurns: number; pruneIdle: boolean; pruneInsideTurn: boolean; pruneSubagents: boolean
  entryRepeats: boolean; entrySkills: boolean
  shareStartCache: boolean; shareStartSections: boolean
  shortenMinChars: number; shortenMinLines: number; shortenMinGainPercent: number
  // The base level: fills the shorten keys the file lacks.
  shortenLevel: Level
  // The pane's own state, kept between sessions: whether it shows the settings below the levels. No level sets it.
  showAdvanced: boolean
}

export const DEFAULTS: Config = {
  pruneImages: false, pruneAgentResults: false, pruneSkills: false, pruneRepeats: false, pruneRestoredFiles: false, pruneRepeatSections: false,
  enabled: true, thresholdPct: 20, answerTimeoutMin: 5, onTimeout: 'compact', remindEveryPts: 10, urgencyStepPts: 18, workflowWaitPts: 5,
  pruneEnabled: true, pruneThresholdTokens: 5000, pruneKeepTurns: 0, pruneIdle: true, pruneInsideTurn: true, pruneSubagents: true,
  entryRepeats: false, entrySkills: false,
  shareStartCache: false, shareStartSections: false,
  shortenJson: false, shortenJsonTable: false, shortenPaths: false, shortenLogs: false, shortenDiffs: false, shortenGrep: false, shortenOutline: false, shortenGeneric: false, shortenCommands: false,
  shortenMinChars: 6000, shortenMinLines: 120, shortenMinGainPercent: 10, shortenLevel: 'off',
  showAdvanced: false,
}

export type LevelTable = Record<Level, Partial<Config>>

const pruneOff = {
  pruneEnabled: false, pruneIdle: false, pruneInsideTurn: false, pruneSubagents: false,
  pruneImages: false, pruneAgentResults: false, pruneSkills: false, pruneRepeats: false,
  pruneRestoredFiles: false, pruneRepeatSections: false, entryRepeats: false, entrySkills: false,
  shareStartCache: false, shareStartSections: false,
}
const pruneLow = { ...pruneOff, pruneEnabled: true, pruneThresholdTokens: 20000, pruneKeepTurns: 2, pruneIdle: true }
const pruneMedium = { ...pruneLow, pruneThresholdTokens: 5000, pruneKeepTurns: 0, pruneInsideTurn: true, pruneSubagents: true }
const pruneHigh = { ...pruneMedium, pruneImages: true, pruneAgentResults: true, pruneSkills: true, pruneRestoredFiles: true, entryRepeats: true, entrySkills: true, shareStartCache: true, shareStartSections: true }
export const PRUNE_LEVELS: LevelTable = {
  off: pruneOff, low: pruneLow, medium: pruneMedium, high: pruneHigh,
  max: { ...pruneHigh, pruneThresholdTokens: 2500, pruneRepeats: true, pruneRepeatSections: true },
}
export const COMPACT_LEVELS: LevelTable = {
  off: { enabled: false, onTimeout: 'nothing', workflowWaitPts: 0 },
  low: { enabled: true, thresholdPct: 30, answerTimeoutMin: 10, onTimeout: 'nothing', remindEveryPts: 10, urgencyStepPts: 20, workflowWaitPts: 3 },
  medium: { enabled: true, thresholdPct: 25, answerTimeoutMin: 5, onTimeout: 'compact', remindEveryPts: 10, urgencyStepPts: 20, workflowWaitPts: 3 },
  high: { enabled: true, thresholdPct: 20, answerTimeoutMin: 5, onTimeout: 'compact', remindEveryPts: 10, urgencyStepPts: 18, workflowWaitPts: 5 },
  max: { enabled: true, thresholdPct: 15, answerTimeoutMin: 2, onTimeout: 'compact', remindEveryPts: 5, urgencyStepPts: 10, workflowWaitPts: 10 },
}

const shortenOff = {
  shortenJson: false, shortenJsonTable: false, shortenPaths: false, shortenLogs: false, shortenDiffs: false,
  shortenGrep: false, shortenOutline: false, shortenGeneric: false, shortenCommands: false,
}
const shortenLow = { ...shortenOff, shortenJson: true, shortenJsonTable: true, shortenPaths: true, shortenMinChars: 6000, shortenMinLines: 120, shortenMinGainPercent: 10 }
const shortenMedium = { ...shortenLow, shortenLogs: true, shortenDiffs: true, shortenGrep: true, shortenOutline: true }
const shortenHigh = { ...shortenMedium, shortenGeneric: true, shortenCommands: true }
export const SHORTEN_LEVELS: LevelTable = {
  off: shortenOff, low: shortenLow, medium: shortenMedium, high: shortenHigh,
  max: { ...shortenHigh, shortenMinChars: 4000, shortenMinLines: 80 },
}

export function levelOf(cfg: Config, table: LevelTable): Level | 'custom' {
  return LEVELS.find(level => Object.entries(table[level]).every(([key, value]) => cfg[key as keyof Config] === value)) ?? 'custom'
}

/** The whole-number keys' ranges, both ends in. */
export const RANGES = { thresholdPct: [1, 100], answerTimeoutMin: [0, 50], remindEveryPts: [5, 50], urgencyStepPts: [5, 50], workflowWaitPts: [0, 10], pruneThresholdTokens: [1000, 500000], pruneKeepTurns: [0, 10], shortenMinChars: [2000, 100000], shortenMinLines: [40, 2000], shortenMinGainPercent: [0, 90] } as const

// cwd /: a command started in a removed session folder fails with ENOENT; 5 s: a hung disk must not hold a hook.
export const RUN = { cwd: '/', timeoutMs: 5000 }

/** `raw` as a valid value of `key`, a range key's number rounded to a whole one; undefined when it is not one. */
export function checked<K extends keyof Config>(key: K, raw: unknown): Config[K] | undefined {
  const value = ((): unknown => {
    if (typeof DEFAULTS[key] === 'boolean') return typeof raw === 'boolean' ? raw : undefined
    if (key === 'onTimeout') return raw === 'nothing' || raw === 'compact' ? raw : undefined
    if (key === 'shortenLevel') return LEVELS.find(level => level === raw)
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
    const [min, max] = RANGES[key as keyof typeof RANGES]
    const n = Math.round(raw) || 0 // || 0: no -0
    return n >= min && n <= max ? n : undefined
  })()
  return value as Config[K] | undefined
}

/** The text's JSON object; undefined for no text, bad JSON or a non-object. */
function objectOf(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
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
