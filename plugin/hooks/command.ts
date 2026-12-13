// The /contextmon command: the pane (the status text where no pane can be drawn), on, off, prune [n], prune inside, prune dry, and prune release.
// The engine shows a command's text and a transcript log line under the plugin's name, so these carry
// no name of their own; a toast and a debug line do.
import type { EngineInterface, On } from 'claude-code'

import { sessionTtl } from './cache'
import { type Config, CUT_KEYS, COMPACT_LEVELS, PRUNE_LEVELS, SHORTEN_LEVELS, claudeDir, configBroken, configNotes, configPath, levelOf, onWindows, readConfig, writeKey, WINDOWS_TEXT } from './config'
import { logError } from './events'
import { dropSettings, hookTime, requestDry, requestPrune, requestRelease, requestsSeen } from './fetchflow'
import { thresholdOf } from './flow'
import { notInEffect } from './noeffect'
import { clearOff, openPanel } from './panel'
import { loadState, type Flag, type PruneState } from './prunestate'
import { tokenK, type Ttl } from './rules'

export const HELP_TEXT = 'use /contextmon, /contextmon on, /contextmon off, /contextmon prune [turns to keep], /contextmon prune inside, /contextmon prune dry or /contextmon prune release.'

export function parseArgs(args: string): 'panel' | 'on' | 'off' | 'help' | 'dry' | 'release' | { prune: Flag } {
  const arg = args.trim().toLowerCase().replace(/\s+/g, ' ')
  if (arg === '') return 'panel'
  if (arg === 'prune') return { prune: { keep: 0 } }
  if (arg === 'prune dry') return 'dry'
  if (arg === 'prune release') return 'release'
  if (arg === 'prune inside') return { prune: { inside: true } }
  if (/^prune (?:\d|10)$/.test(arg)) return { prune: { keep: Number(arg.slice(6)) } }
  return arg === 'on' || arg === 'off' ? arg : 'help'
}

export function statusText(cfg: Config, tokens: number, ttl: Ttl, window = 0): string {
  const threshold = thresholdOf(cfg, window)
  const clamp = cfg.cpcEnabled && threshold < cfg.cpcThresholdTokens ? ` (${tokenK(threshold)} on this ${tokenK(window)} window)` : ''
  const wait = cfg.cpcWorkflowTokens === 0 ? 'off' : `${tokenK(cfg.cpcWorkflowTokens)} tokens`
  return `${cfg.cpcEnabled ? 'on' : 'off'}. Threshold ${tokenK(cfg.cpcThresholdTokens)} tokens${clamp}; dialog timeout ${cfg.cpcTimeoutMin} min (0: until the cache deadline); on timeout: ${cfg.cpcOnTimeout}; remind every ${tokenK(cfg.cpcRemindTokens)} tokens; urgency step ${tokenK(cfg.cpcUrgencyTokens)} tokens; Workflow wait ${wait}. Cuts: ${CUT_KEYS.map(k => k + ' ' + (cfg[k] ? 'on' : 'off')).join('; ')}. Context ${tokenK(tokens)}; cache lifetime ${ttl}. Prune ${cfg.pruneEnabled ? 'on' : 'off'}: jump at ${cfg.pruneThreshold} tokens; ${cfg.pruneKeepTurns} newest turns whole; idle ${cfg.pruneIdle ? 'on' : 'off'}; inside turn ${cfg.pruneInsideTurn ? 'on' : 'off'}; subagents ${cfg.pruneSubagents ? 'on' : 'off'}. Entry: repeats ${cfg.entryRepeats ? 'on' : 'off'}; skills ${cfg.entrySkills ? 'on' : 'off'}. Cache: weights: ${cfg.priceWeights}; shared start ${cfg.shareStartCache ? 'on' : 'off'}; start sections ${cfg.shareStartParts ? 'on' : 'off'}; subagent start ${cfg.shareSubStart ? 'on' : 'off'}. Levels: pruning ${levelOf(cfg, PRUNE_LEVELS)}; compact suggestion ${levelOf(cfg, COMPACT_LEVELS)}; shorten tool output ${levelOf(cfg, SHORTEN_LEVELS)}.`
}

export const NO_REQUEST_TEXT = ' The hook saw no model request in this session yet: if the next prompt changes nothing, contextmon has no seat (see “Seat” in the repository README).'

export function sessionText(seen: { all: number; checked: number; main: number }, state: PruneState, time = hookTime()): string {
  const off = state.off ?? state.stopped
  return ` This session: ${state.runs.length} runs replaced; ${seen.all} model requests seen; ${seen.main} main-loop bodies of ${seen.checked} checked${off === undefined ? '' : `; prune off: ${off}`}${seen.all && time.count ? `; hook time p95 ${time.p95Ms} ms` : ''}.`
}

export function pruneAnswer(text: string, seen: { all: number }): string {
  return text + (seen.all === 0 ? NO_REQUEST_TEXT : '')
}

const message = (err: unknown): string => err instanceof Error ? err.message : String(err)

async function status($: EngineInterface): Promise<string> {
  const id = await $.session.id()
  const [cfg, { context }, ttl, state] = await Promise.all([
    readConfig($), $.session.usage(), sessionTtl($, id), loadState($),
  ])
  return statusText(cfg, context.tokens ?? 0, ttl, context.window) + sessionText(requestsSeen(id), state)
}

export function registerCommand(on: On): void {
  // shortcut: session.start does not tell a new process from a reload, so a killed process keeps its pending mark; clear it at startup when the engine gives the start reason.
  on('session.start', async ($, e, next) => {
    if (await onWindows($)) {
      // No command there: a manual prune would act with the settings off.
      try {
        await $.ui.toast(WINDOWS_TEXT)
      } catch (err) {
        logError($, `contextmon: could not show the platform toast: ${message(err)}`)
      }
      return next(e)
    }
    try {
      await $.command.register({ name: 'contextmon', description: 'Settings for compact suggestions, pruning and shortening tool output; on, off, prune', argumentHint: '[on|off|prune [n|inside|dry|release]]' })
    } catch (err) {
      logError($, `contextmon: could not register the command: ${message(err)}`)
    }
    try {
      const platform = (await $.session.info().catch(() => undefined))?.platform
      if (platform && !['linux', 'macos', 'wsl'].includes(platform)) await $.ui.toast('contextmon supports Linux and macOS only.')
      if (await configBroken($)) await $.ui.toast('contextmon: config.json cannot be read as a JSON object, so contextmon is off in this session: no prune, no compact suggestion, no shortening. Fix or remove the file.')
      const ignored = configNotes(await $.fs.read(configPath(await claudeDir($))).catch(() => undefined))
      if (ignored.length) await $.ui.toast(`contextmon: config.json has keys this version ignores: ${ignored.join(', ')}. Their settings keep the defaults.`)
      const lines = await notInEffect($, await readConfig($))
      if (lines.length) await $.ui.toast('contextmon: not in effect: ' + lines.join('; '))
    } catch (err) {
      logError($, `contextmon: could not check settings: ${message(err)}`)
    }
    return next(e)
  })

  on('command.run', { command: 'contextmon' }, async ($, e) => {
    const action = parseArgs(e.args)
    if (action === 'panel') {
      const opened = await openPanel($)
      // No surface can draw it (a headless run): the same values as text.
      return { text: opened.isPlaced ? 'the settings pane opens.' : await status($) }
    }
    if (action === 'help') return { text: HELP_TEXT }
    if (typeof action === 'object') return { text: pruneAnswer(await requestPrune($, action.prune), requestsSeen(await $.session.id())) }
    if (action === 'dry') return { text: await requestDry($) }
    if (action === 'release') return { text: await requestRelease($) }
    try {
      await writeKey($, 'cpcEnabled', action === 'on')
      dropSettings()
    } catch (err) {
      return { text: `could not save: ${message(err)}` }
    }
    if (action === 'on') await clearOff($)
    return { text: `${action}.` }
  })
}
