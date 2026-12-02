// contextmon's settings: one JSON file under the Claude config dir, read on every use.
import type { EngineInterface } from 'claude-code'

export const CUT_KEYS = ['pruneImages', 'pruneAgentResults', 'pruneSkills', 'pruneRepeats', 'pruneRestoredFiles', 'pruneRepeatSections'] as const

export type Config = Record<typeof CUT_KEYS[number], boolean> & {
  enabled: boolean; thresholdPct: number; answerTimeoutMin: number; onTimeout: 'nothing' | 'compact'; remindEveryPts: number; urgencyStepPts: number; workflowWaitPts: 0 | 5 | 10
  pruneEnabled: boolean; pruneThresholdTokens: number; pruneKeepTurns: number; pruneIdle: boolean; pruneInsideTurn: boolean; pruneSubagents: boolean
  entryRepeats: boolean; entrySkills: boolean
}

export const DEFAULTS: Config = {
  pruneImages: false, pruneAgentResults: false, pruneSkills: false, pruneRepeats: false, pruneRestoredFiles: false, pruneRepeatSections: false,
  enabled: true, thresholdPct: 20, answerTimeoutMin: 10, onTimeout: 'nothing', remindEveryPts: 10, urgencyStepPts: 20, workflowWaitPts: 5,
  pruneEnabled: false, pruneThresholdTokens: 10000, pruneKeepTurns: 1, pruneIdle: true, pruneInsideTurn: true, pruneSubagents: false,
  entryRepeats: false, entrySkills: false,
}

/** The whole-number keys' ranges, both ends in. */
export const RANGES = { thresholdPct: [1, 100], answerTimeoutMin: [0, 50], remindEveryPts: [5, 50], urgencyStepPts: [5, 50], pruneThresholdTokens: [1000, 500000], pruneKeepTurns: [0, 10] } as const

// cwd /: a command started in a removed session folder fails with ENOENT; 5 s: a hung disk must not hold a hook.
export const RUN = { cwd: '/', timeoutMs: 5000 }

/** `raw` as a valid value of `key`, a range key's number rounded to a whole one; undefined when it is not one. */
export function checked<K extends keyof Config>(key: K, raw: unknown): Config[K] | undefined {
  const value = ((): unknown => {
    if (typeof DEFAULTS[key] === 'boolean') return typeof raw === 'boolean' ? raw : undefined
    if (key === 'onTimeout') return raw === 'nothing' || raw === 'compact' ? raw : undefined
    if (key === 'workflowWaitPts') return raw === 0 || raw === 5 || raw === 10 ? raw : undefined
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
  return config as Config
}

/** The file's text with `key` set to `value`, every other key kept; throws for a value `checked` refuses. */
export function withKey(text: string | undefined, key: keyof Config, value: unknown): string {
  const valid = checked(key, value)
  if (valid === undefined) throw new Error(`contextmon: ${key} is not valid`)
  return `${JSON.stringify({ ...objectOf(text), [key]: valid }, null, 2)}\n`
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
  const path = configPath(await claudeDir($))
  // A file that exists but cannot be read rejects here: starting from {} would drop its other keys.
  const text = (await $.fs.exists(path)) ? await $.fs.read(path) : undefined
  const next = withKey(text, key, value)
  const temp = `${path.slice(0, path.lastIndexOf('/'))}/.config.json.${crypto.randomUUID()}.tmp`
  try {
    await $.fs.write(temp, next)
    const moved = await $.process.run(['mv', '-f', '--', temp, path], RUN)
    if (moved.exitCode !== 0) throw new Error(moved.stderr.trim() || `contextmon: could not write ${path}`)
  } catch (err) {
    await $.process.run(['rm', '-f', '--', temp], RUN).catch(() => undefined)
    throw err
  }
}
