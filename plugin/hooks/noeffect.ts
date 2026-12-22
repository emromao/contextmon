import type { EngineInterface } from 'claude-code'

import type { Config } from './config'
import { thresholdOf } from './flow'
import { toolNames } from './pictures'
import { tokenK } from './rules'

const keys = ['shareStartCache', 'shareStartParts', 'shareSubStart'] as const
const name = 'DISABLE_PROMPT_CACHING'

export async function ineffectiveHints($: EngineInterface, config: Config): Promise<Record<string, string>> {
  const hints: Record<string, string> = {}
  if (config.cpcEnabled) {
    try {
      const { context } = await $.session.usage({ breakdown: 'summary' })
      const point = context.breakdown?.autoCompactThreshold
      const threshold = thresholdOf(config, context.window)
      if (context.breakdown?.isAutoCompactEnabled && typeof point === 'number' && threshold >= point) {
        hints.cpcThresholdTokens = `${tokenK(threshold)} tokens reaches the Claude Code auto-compact point ${tokenK(point)} tokens, so no Compact dialog opens: raise the Claude Code auto-compact window (autoCompactWindow or /autocompact), or lower the threshold in /contextmon`
      }
    } catch { /* No usage summary, no auto-compact hint. */ }
  }
  if (config.pruneEnabled && config.keepPictures && !toolNames(config.keepPictureTools).length) hints.keepPictures = 'no tools listed'
  const enabled = keys.filter(key => config[key])
  if (!enabled.length) return hints
  // shortcut: only the base DISABLE_PROMPT_CACHING name; the per-model names (DISABLE_PROMPT_CACHING_OPUS and others) also turn caching off, add them when a user sets one.
  const value = await $.env.get('DISABLE_PROMPT_CACHING').catch(() => undefined)
  if (!value || value === '0' || value === 'false') return hints
  let scope = 'user settings or shell'
  for (const source of ['flag', 'local', 'project'] as const) {
    try {
      const layer = await $.settings.read({ source })
      const env = layer?.env
      if (env && typeof env === 'object' && name in env && env[name]) {
        scope = source === 'flag' ? '--settings' : source
        break
      }
    } catch { /* An unreadable layer gives no scope. */ }
  }
  for (const key of enabled) hints[key] = name + ' set in ' + scope
  return hints
}

export async function notInEffect($: EngineInterface, config: Config): Promise<string[]> {
  return Object.entries(await ineffectiveHints($, config)).map(([key, hint]) => key + ': ' + hint)
}
