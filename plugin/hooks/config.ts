// contextmon's settings: one JSON file under the Claude config dir; a read is kept for 1 second.
import type { EngineInterface } from 'claude-code'

import { usePrices } from './saved'

export const CUT_KEYS = ['pruneImages', 'pruneAgentOutput', 'pruneSkills', 'pruneRepeats', 'pruneRestored', 'pruneRepeatParts'] as const

export const EXPERIMENTAL = ['pruneSubSilent', 'pruneRepeatParts', 'entrySkills', 'shareSubStart', 'scratchpadAlias'] as const satisfies readonly (keyof Config)[]

export const LEVELS = ['off', 'low', 'medium', 'high', 'max'] as const
export type Level = typeof LEVELS[number]

export type Config = Record<typeof CUT_KEYS[number], boolean> & {
  cpcEnabled: boolean; cpcThresholdTokens: number; cpcTimeoutMin: number; cpcOnTimeout: 'nothing' | 'compact'; cpcRemindTokens: number; cpcUrgencyTokens: number; cpcWorkflowTokens: number
  pruneEnabled: boolean; pruneThreshold: number; pruneKeepTurns: number; pruneIdle: boolean; pruneInsideTurn: boolean; pruneBreakEven: boolean; pruneSubagents: boolean; pruneSubSilent: boolean
  keepPictures: boolean; keepPictureTools: string
  entryRepeats: boolean; entrySkills: boolean; subBatchRule: boolean
  priceWeights: 'plan' | 'list'
  shareStartCache: boolean; shareStartParts: boolean; shareSubStart: boolean
  loopHandoff: boolean; loopHandoffCalls: number; loopHandoffStop: number; loopHandoffWrites: string
  coldGuard: boolean; coldPeerOut: boolean; coldPeerIn: boolean; coldGuardMinTokens: number
  scratchpadAlias: boolean
  // The pane's own state, kept between sessions: whether it shows the settings below the levels. No level sets it.
  showAdvanced: boolean
}

export const DEFAULTS: Config = {
  pruneImages: false, pruneAgentOutput: false, pruneSkills: false, pruneRepeats: false, pruneRestored: false, pruneRepeatParts: false,
  cpcEnabled: true, cpcThresholdTokens: 200000, cpcTimeoutMin: 5, cpcOnTimeout: 'compact', cpcRemindTokens: 50000, cpcUrgencyTokens: 100000, cpcWorkflowTokens: 25000,
  pruneEnabled: true, pruneThreshold: 5000, pruneKeepTurns: 0, pruneIdle: true, pruneInsideTurn: true, pruneBreakEven: true, pruneSubagents: false, pruneSubSilent: false,
  keepPictures: false, keepPictureTools: '',
  entryRepeats: false, entrySkills: false, subBatchRule: false,
  priceWeights: 'plan', shareStartCache: false, shareStartParts: false, shareSubStart: false,
  coldGuard: false, coldPeerOut: false, coldPeerIn: false, coldGuardMinTokens: 100000,
  loopHandoff: false, loopHandoffCalls: 8, loopHandoffStop: 20, loopHandoffWrites: '',
  scratchpadAlias: false,
  showAdvanced: false,
}

export type LevelTable = Record<Level, Partial<Config>>

const pruneOff = {
  loopHandoff: false,
  pruneEnabled: false, pruneIdle: false, pruneInsideTurn: false, pruneBreakEven: false, pruneSubagents: false, pruneSubSilent: false,
  pruneImages: false, pruneAgentOutput: false, pruneSkills: false, pruneRepeats: false,
  pruneRestored: false, pruneRepeatParts: false, entryRepeats: false, entrySkills: false,
  shareStartCache: false, shareStartParts: false, shareSubStart: false, subBatchRule: false,
  scratchpadAlias: false,
}
const pruneLow = { ...pruneOff, pruneEnabled: true, pruneThreshold: 20000, pruneKeepTurns: 2, pruneIdle: true, pruneBreakEven: true }
const pruneMedium = { ...pruneLow, pruneThreshold: 5000, pruneKeepTurns: 0, pruneInsideTurn: true }
// high holds each switch with a passed test, less pruneRepeats, plus shareSubStart and scratchpadAlias; pruneRepeats, entrySkills (7 of 8 cut skills loaded again) and pruneRepeatParts (no repeated section found) wait in max.
const pruneHigh = { ...pruneMedium, loopHandoff: true, pruneSubagents: true, subBatchRule: true, pruneImages: true, pruneAgentOutput: true, pruneSkills: true, pruneRestored: true, entryRepeats: true, shareStartCache: true, shareStartParts: true, shareSubStart: true, scratchpadAlias: true }
export const PRUNE_LEVELS: LevelTable = {
  off: pruneOff, low: pruneLow, medium: pruneMedium, high: pruneHigh,
  max: { ...pruneHigh, pruneThreshold: 2500, pruneRepeats: true, entrySkills: true, pruneRepeatParts: true },
}
export const COMPACT_LEVELS: LevelTable = {
  off: { cpcEnabled: false, cpcOnTimeout: 'nothing', cpcWorkflowTokens: 0, coldGuard: false },
  low: { cpcEnabled: true, cpcThresholdTokens: 300000, cpcTimeoutMin: 10, cpcOnTimeout: 'nothing', cpcRemindTokens: 50000, cpcUrgencyTokens: 100000, cpcWorkflowTokens: 15000, coldGuard: false },
  medium: { cpcEnabled: true, cpcThresholdTokens: 250000, cpcTimeoutMin: 5, cpcOnTimeout: 'compact', cpcRemindTokens: 50000, cpcUrgencyTokens: 100000, cpcWorkflowTokens: 15000, coldGuard: false },
  high: { cpcEnabled: true, cpcThresholdTokens: 200000, cpcTimeoutMin: 5, cpcOnTimeout: 'compact', cpcRemindTokens: 50000, cpcUrgencyTokens: 100000, cpcWorkflowTokens: 25000, coldGuard: false },
  max: { cpcEnabled: true, cpcThresholdTokens: 200000, cpcTimeoutMin: 2, cpcOnTimeout: 'compact', cpcRemindTokens: 25000, cpcUrgencyTokens: 50000, cpcWorkflowTokens: 50000, coldGuard: true },
}

export const PASSIVE: Config = { ...DEFAULTS, ...PRUNE_LEVELS.off, ...COMPACT_LEVELS.off }

export function levelOf(cfg: Config, table: Record<string, Partial<Config>>): string {
  return Object.keys(table).find(level => Object.entries(table[level]!).every(([key, value]) => cfg[key as keyof Config] === value)) ?? 'custom'
}

/** The whole-number keys' ranges, both ends in. */
export const RANGES = { loopHandoffCalls: [1, 100], loopHandoffStop: [1, 100], coldGuardMinTokens: [10000, 1000000], cpcThresholdTokens: [10000, 2000000], cpcTimeoutMin: [0, 50], cpcRemindTokens: [5000, 500000], cpcUrgencyTokens: [5000, 500000], cpcWorkflowTokens: [0, 200000], pruneThreshold: [1000, 500000], pruneKeepTurns: [0, 10] } as const

// cwd /: a command started in a removed session folder fails with ENOENT; 5 s: a hung disk must not hold a hook.
export const RUN = { cwd: '/', timeoutMs: 5000 }

/** `raw` as a valid value of `key`, a range key's number rounded to a whole one; undefined when it is not one. */
export function checked<K extends keyof Config>(key: K, raw: unknown): Config[K] | undefined {
  const value = ((): unknown => {
    if (typeof DEFAULTS[key] === 'boolean') return typeof raw === 'boolean' ? raw : undefined
    if (key === 'loopHandoffWrites' || key === 'keepPictureTools') return typeof raw === 'string' ? raw : undefined
    if (key === 'priceWeights') return raw === 'plan' || raw === 'list' ? raw : undefined
    if (key === 'cpcOnTimeout') return raw === 'nothing' || raw === 'compact' ? raw : undefined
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
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    return value as Record<string, unknown>
  } catch {
    return undefined
  }
}

const tokenKeys = ['cpcThresholdTokens', 'cpcRemindTokens', 'cpcUrgencyTokens', 'cpcWorkflowTokens'] as const
const oldKeys = ['cpcThresholdPct', 'cpcRemindPts', 'cpcUrgencyPts', 'cpcWorkflowPts'] as const
const oldLevels = { low: [30, 10, 20, 3], medium: [25, 10, 20, 3], high: [15, 10, 18, 5], max: [15, 5, 10, 10] } as const

/** The old level the file's old percent keys convert to: none while a token key is set. */
function oldLevel(raw: Record<string, unknown>): keyof typeof oldLevels | undefined {
  if (tokenKeys.some(key => key in raw)) return undefined
  return (Object.keys(oldLevels) as (keyof typeof oldLevels)[]).find(level => oldKeys.every((key, i) => raw[key] === oldLevels[level][i]))
}

/** Every key of the file's text, a missing or bad one as its default. */
export function parseConfig(text: string | undefined): Config {
  return settingsOf(objectOf(text) ?? {})
}

function settingsOf(raw: Record<string, unknown>): Config {
  const level = oldLevel(raw)
  if (level !== undefined) for (const key of tokenKeys) raw[key] = COMPACT_LEVELS[level][key]
  const config: Record<string, unknown> = {}
  for (const key of Object.keys(DEFAULTS) as (keyof Config)[]) config[key] = checked(key, raw[key]) ?? DEFAULTS[key]
  return config as Config
}

// A file from a version with tool output shortening can hold its keys: they read as no setting, with no note.
const retired = (key: string) => key.startsWith('shorten')

/** The file's keys that read as no setting: unknown keys, values `checked` refuses, and old keys that did not convert and have no token key in their place. */
export function configNotes(text: string | undefined): string[] {
  const raw = objectOf(text)
  if (raw === undefined) return []
  const converted = oldLevel(raw) !== undefined || tokenKeys.some(key => key in raw)
  return Object.keys(raw).filter(key => Object.hasOwn(DEFAULTS, key)
    ? checked(key as keyof Config, raw[key]) === undefined
    : !retired(key) && !(converted && (oldKeys as readonly string[]).includes(key)))
}

/** The file's keys plus `valid`; the first token key written carries the converted old level, else the conversion stops, and the old keys go. */
function merged(text: string | undefined, valid: Record<string, unknown>): string {
  const old = objectOf(text)
  const first = old !== undefined && oldKeys.some(key => key in old) && !tokenKeys.some(key => key in old) && tokenKeys.some(key => key in valid)
  const carried = first ? Object.fromEntries(tokenKeys.map(key => [key, parseConfig(text)[key]])) : {}
  const kept = first ? Object.fromEntries(Object.entries(old).filter(([key]) => !(oldKeys as readonly string[]).includes(key))) : old
  return JSON.stringify({ ...kept, ...carried, ...valid }, null, 2) + '\n'
}

function requiredValue(key: keyof Config, value: unknown) {
  const valid = checked(key, value)
  if (valid === undefined) throw new Error(`contextmon: ${key} is not valid`)
  return valid
}

// What this process read, kept so that the hooks of 1 tool call share 1 read.
let dirRead: string | undefined
let windowsRead: boolean | undefined
let configRead: { atMs: number; config: Promise<Config> } | undefined
/** A change to the file from outside this process reads after at most this time. */
const CONFIG_KEEP_MS = 1000

/** Forgets the config dir, the platform and the settings this process read. */
export function dropConfig(): void {
  dirRead = windowsRead = configRead = undefined
}

/** $CLAUDE_CONFIG_DIR resolved against an absolute $PWD when relative, else $HOME/.claude when unset. */
export async function claudeDir($: EngineInterface): Promise<string> {
  // The environment of a process is fixed: 1 good read serves every later use.
  return (dirRead ??= await envDir($))
}

async function envDir($: EngineInterface): Promise<string> {
  const [dir, home, pwd] = await Promise.all([$.env.get('CLAUDE_CONFIG_DIR'), $.env.get('HOME'), $.env.get('PWD')])
  if (dir?.startsWith('/')) return dir
  if (dir) {
    if (!pwd?.startsWith('/')) throw new Error('contextmon: relative CLAUDE_CONFIG_DIR requires an absolute PWD')
    return `${pwd.replace(/\/$/, '')}/${dir}`
  }
  if (!home) throw new Error('contextmon: HOME is not set')
  return `${home}/.claude`
}

export function configPath(claudeDir: string): string {
  return `${claudeDir}/contextmon/config.json`
}

/** A missing file has no settings; undefined means the file could not be read as an object. */
async function configObject($: EngineInterface): Promise<Record<string, unknown> | undefined> {
  let path: string | undefined
  try {
    path = configPath(await claudeDir($))
    return objectOf(await $.fs.read(path))
  } catch {
    if (path === undefined || !await $.fs.exists(path).catch(() => true)) return {}
    return undefined
  }
}

export const WINDOWS_TEXT = 'contextmon is off: Windows is not supported.'

/** Windows is not supported: the settings read as off there, like a broken file. A failed read is not kept. */
export async function onWindows($: EngineInterface): Promise<boolean> {
  if (windowsRead !== undefined) return windowsRead
  try {
    return (windowsRead = (await $.session.info()).platform === 'windows')
  } catch {
    return false
  }
}

/** Never rejects: missing settings use defaults; a broken file or Windows turns contextmon off. Each caller gets its own copy. `fresh`: read the file now. */
export async function readConfig($: EngineInterface, fresh = false): Promise<Config> {
  // With no clock, nothing is kept: an older read must not outlive the read of this call.
  const now = await (async () => $.clock.now())().catch(() => undefined)
  // now < atMs: a clock set back must not hold an old read.
  const held = fresh || now === undefined || configRead === undefined || now < configRead.atMs || now - configRead.atMs >= CONFIG_KEEP_MS ? undefined : configRead
  const read = held ?? { atMs: now ?? 0, config: fileConfig($) }
  configRead = now === undefined ? undefined : read
  const config = { ...await read.config }
  usePrices(config.priceWeights)
  return config
}

async function fileConfig($: EngineInterface): Promise<Config> {
  const raw = (await onWindows($)) ? undefined : await configObject($)
  return raw === undefined ? { ...PASSIVE } : settingsOf(raw)
}

/** Sets one key in the file, whole or not at all: a temp file in the same folder, then a rename over it. */
export async function writeKey($: EngineInterface, key: keyof Config, value: unknown): Promise<void> {
  return writeKeys($, { [key]: value })
}

let saving: Promise<void> = Promise.resolve()

/** One save at a time: 2 saves from the same old text would lose the first key. */
export function writeKeys($: EngineInterface, values: Partial<Config>): Promise<void> {
  // The next read sees the saved key at once; a refused save drops the kept read too, because it can show a broken file.
  return (saving = saving.catch(() => undefined).then(() => writeNow($, values)).finally(() => { configRead = undefined }))
}

/** Whether the settings file is broken rather than absent. */
export async function configBroken($: EngineInterface): Promise<boolean> {
  return (await configObject($)) === undefined
}

/** A save takes milliseconds: an older lock is from a process that died. */
const LOCK_OLD_MS = 10_000
const LOCK_TRIES = 40

/** Runs `work` while no other session holds the lock file of `path`. */
async function locked($: EngineInterface, path: string, work: () => Promise<void>): Promise<void> {
  const lock = path + '.lock'
  for (let i = 0; !(await $.fs.write(lock, '', { ifVersion: 0 })).isSet; i++) {
    if (i >= LOCK_TRIES) throw new Error('contextmon: another session is saving the settings; try again')
    const held = await $.fs.stat(lock).catch(() => undefined)
    // ifVersion: of 2 sessions that find the old lock, 1 removes it, and a new lock stays.
    if (held?.version !== undefined && await $.clock.now() - held.mtimeMs > LOCK_OLD_MS) await $.fs.remove(lock, { ifVersion: held.version }).catch(() => undefined)
    else await $.clock.sleep(50)
  }
  try {
    await work()
  } finally {
    await $.fs.remove(lock).catch(() => undefined)
  }
}

async function writeNow($: EngineInterface, values: Partial<Config>): Promise<void> {
  const valid = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, requiredValue(key as keyof Config, value)]))
  const path = configPath(await claudeDir($))
  await locked($, path, () => replaceConfig($, path, valid))
}

async function replaceConfig($: EngineInterface, path: string, valid: Record<string, unknown>): Promise<void> {
  // A file that exists but cannot be read rejects here: starting from {} would drop its other keys.
  const text = (await $.fs.exists(path)) ? await $.fs.read(path) : undefined
  // The same for a file that is no JSON object: a hand edit with a syntax error keeps its keys.
  if (text !== undefined && objectOf(text) === undefined) throw new Error('contextmon: config.json is no JSON object; fix or remove the file')
  const next = merged(text, valid)
  const temp = `${path.slice(0, path.lastIndexOf('/'))}/.config.json.${crypto.randomUUID()}.tmp`
  try {
    await $.fs.write(temp, next)
    await $.fs.rename(temp, path)
  } catch (err) {
    await $.fs.remove(temp).catch(() => undefined)
    throw err
  }
}
