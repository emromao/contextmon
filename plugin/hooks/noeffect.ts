import type { EngineInterface } from 'claude-code'

import type { Config } from './config'

const keys = ['shareStartCache', 'shareStartParts'] as const
const name = 'DISABLE_PROMPT_CACHING'

export async function ineffectiveHints($: EngineInterface, config: Config): Promise<Record<string, string>> {
  const enabled = keys.filter(key => config[key])
  if (!enabled.length) return {}
  // shortcut: only the base DISABLE_PROMPT_CACHING name; the per-model names (DISABLE_PROMPT_CACHING_OPUS and others) also turn caching off, add them when a user sets one.
  const value = await $.env.get('DISABLE_PROMPT_CACHING').catch(() => undefined)
  if (!value || value === '0' || value === 'false') return {}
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
  return Object.fromEntries(enabled.map(key => [key, name + ' set in ' + scope]))
}

export async function notInEffect($: EngineInterface, config: Config): Promise<string[]> {
  return Object.entries(await ineffectiveHints($, config)).map(([key, hint]) => key + ': ' + hint)
}
