// The /contextmon command: status, on, off, the 12 settings questions, prune [n], prune inside, and prune release.
// The engine shows a command's text and a transcript log line under the plugin's name, so these carry
// no name of their own; a toast and a debug line do.
import type { EngineInterface, On } from 'claude-code'

import { sessionTtl } from './cache'
import { type Config, CUT_KEYS, checked, DEFAULTS, readConfig, writeKey } from './config'
import { logError } from './events'
import { dropSettings, requestPrune, requestRelease, requestsSeen } from './fetchflow'
import { loadState, type Flag, type PruneState } from './prunestate'
import type { Ttl } from './rules'

export const HELP_TEXT = 'use /contextmon, /contextmon on, /contextmon off, /contextmon config, /contextmon prune [turns to keep], /contextmon prune inside or /contextmon prune release.'

export function parseArgs(args: string): 'status' | 'on' | 'off' | 'config' | 'help' | 'release' | { prune: Flag } {
  const arg = args.trim().toLowerCase()
  if (arg === '') return 'status'
  if (arg === 'prune') return { prune: { keep: 0 } }
  if (arg === 'prune release') return 'release'
  if (arg === 'prune inside') return { prune: { inside: true } }
  if (/^prune (?:\d|10)$/.test(arg)) return { prune: { keep: Number(arg.slice(6)) } }
  return arg === 'on' || arg === 'off' || arg === 'config' ? arg : 'help'
}

export function statusText(cfg: Config, pct: number, ttl: Ttl): string {
  const wait = cfg.workflowWaitPts === 0 ? 'off' : `${cfg.workflowWaitPts} points`
  return `${cfg.enabled ? 'on' : 'off'}. Threshold ${cfg.thresholdPct}%; dialog timeout ${cfg.answerTimeoutMin} min (0: until the cache deadline); on timeout: ${cfg.onTimeout}; remind every ${cfg.remindEveryPts} points; urgency step ${cfg.urgencyStepPts} points; Workflow wait ${wait}. Cuts: ${CUT_KEYS.map(k => k + ' ' + (cfg[k] ? 'on' : 'off')).join('; ')}. Context ${Math.round(pct)}%; cache lifetime ${ttl}. Prune ${cfg.pruneEnabled ? 'on' : 'off'}: jump at ${cfg.pruneThresholdTokens} tokens; ${cfg.pruneKeepTurns} newest turns whole; idle ${cfg.pruneIdle ? 'on' : 'off'}; inside turn ${cfg.pruneInsideTurn ? 'on' : 'off'}; subagents ${cfg.pruneSubagents ? 'on' : 'off'}. Entry: repeats ${cfg.entryRepeats ? 'on' : 'off'}; skills ${cfg.entrySkills ? 'on' : 'off'}.`
}

export const NO_REQUEST_TEXT = ' The hook saw no model request in this session yet: if the next prompt changes nothing, contextmon has no seat (README, "Seat").'

export function sessionText(seen: { all: number; checked: number; main: number }, state: PruneState): string {
  const off = state.off ?? state.stopped
  return ` This session: ${state.runs.length} runs replaced; ${seen.all} model requests seen; ${seen.main} main-loop bodies of ${seen.checked} checked${off === undefined ? '' : `; prune off: ${off}`}.`
}

export function pruneAnswer(text: string, seen: { all: number }): string {
  return text + (seen.all === 0 ? NO_REQUEST_TEXT : '')
}

export const QUESTIONS: readonly { key: keyof Config; question: string }[] = [
  { key: 'enabled', question: 'Compact suggestion: on or off?' },
  { key: 'thresholdPct', question: 'Start the reminders at what context percent (1-100)?' },
  { key: 'answerTimeoutMin', question: 'How many minutes does the Compact dialog wait (0-50, 0: until the cache deadline)?' },
  { key: 'onTimeout', question: 'With no answer in time: compact, or nothing?' },
  { key: 'remindEveryPts', question: 'Remind again after how many points of context growth (5-50)?' },
  { key: 'urgencyStepPts', question: 'Make the wording stronger every how many points past the threshold (5-50)?' },
  { key: 'workflowWaitPts', question: 'A new Workflow waits for the dialog from how many points under the threshold?' },
  { key: 'pruneEnabled', question: 'Prune: on or off?' },
  { key: 'pruneThresholdTokens', question: 'Prune: how many tokens of waiting tool output start a jump at a turn end?' },
  { key: 'pruneKeepTurns', question: 'Prune: how many of the newest finished turns stay whole?' },
  { key: 'pruneIdle', question: 'Prune after an idle gap past the cache lifetime: on or off?' },
  { key: 'pruneInsideTurn', question: 'Prune inside a long running turn: on or off?' },
  { key: 'pruneSubagents', question: 'Prune subagent requests too: on or off?' },
  { key: 'entryRepeats', question: 'Drop repeats of the output style reminder (copy 1 of 10 stays): on or off?' },
  { key: 'entrySkills', question: 'After a compaction, keep only each skill\'s name and path: on or off?' },
]

const ON_OFF = ['On', 'Off']
const PRESETS: Partial<Record<keyof Config, readonly string[]>> = {
  enabled: ON_OFF,
  thresholdPct: ['20', '30', '40'],
  answerTimeoutMin: ['5', '10', '20'],
  onTimeout: ['Nothing', 'Compact'],
  remindEveryPts: ['5', '10', '20'],
  urgencyStepPts: ['10', '20', '30'],
  workflowWaitPts: ['Off', '5', '10'],
  pruneEnabled: ON_OFF,
  pruneThresholdTokens: ['5000', '10000', '20000'],
  pruneKeepTurns: ['0', '1', '2'],
  pruneIdle: ON_OFF,
  pruneInsideTurn: ON_OFF,
  pruneSubagents: ON_OFF,
  entryRepeats: ON_OFF,
  entrySkills: ON_OFF,
}
const NOW = ' (now)'

export function optionsFor(key: keyof Config, cfg: Config): string[] {
  const value = cfg[key]
  let current = typeof value === 'boolean' ? (value ? 'On' : 'Off') : String(value)
  if (key === 'onTimeout') current = cfg.onTimeout === 'nothing' ? 'Nothing' : 'Compact'
  if (key === 'workflowWaitPts' && cfg.workflowWaitPts === 0) current = 'Off'
  return [current + NOW, ...(PRESETS[key] ?? []).filter(label => label !== current)]
}

export function valueFrom(key: keyof Config, answer: string): Config[keyof Config] | undefined {
  const label = answer.endsWith(NOW) ? answer.slice(0, -NOW.length) : answer
  if (typeof DEFAULTS[key] === 'boolean') return label === 'On' ? true : label === 'Off' ? false : undefined
  if (key === 'onTimeout') return label === 'Nothing' ? 'nothing' : label === 'Compact' ? 'compact' : undefined
  if (key === 'workflowWaitPts' && label === 'Off') return 0
  return /^\d+$/.test(label) ? checked(key, Number(label)) : undefined
}

const message = (err: unknown): string => err instanceof Error ? err.message : String(err)

async function status($: EngineInterface): Promise<string> {
  const id = await $.session.id()
  const [cfg, { context }, ttl, state] = await Promise.all([
    readConfig($), $.session.usage(), sessionTtl($, id), loadState($),
  ])
  const pct = context.percent ?? (context.window > 0 ? (100 * (context.tokens ?? 0)) / context.window : 0)
  return statusText(cfg, pct, ttl) + sessionText(requestsSeen(id), state)
}

async function configure($: EngineInterface): Promise<void> {
  for (const { key, question } of QUESTIONS) {
    const cfg = await readConfig($)
    let answer: string
    try {
      answer = await $.ui.ask(question, { options: optionsFor(key, cfg), header: 'contextmon' })
    } catch {
      break
    }
    const value = valueFrom(key, answer)
    if (value === undefined) {
      $.ui.toast(`contextmon: ${key} stays ${cfg[key]}: "${answer}" is not valid.`)
      continue
    }
    try {
      await writeKey($, key, value)
      dropSettings()
    } catch (err) {
      $.ui.toast(`contextmon: could not save ${key}: ${message(err)}`)
    }
  }
  $.ui.log(await status($))
}

export function registerCommand(on: On): void {
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({ name: 'contextmon', description: 'Compact suggestion (status, on, off, config) and prune', argumentHint: '[on|off|config|prune [n|inside|release]]' })
    } catch (err) {
      logError($, `contextmon: could not register the command: ${message(err)}`)
    }
    return next(e)
  })

  on('command.run', { command: 'contextmon' }, async ($, e) => {
    const action = parseArgs(e.args)
    if (action === 'status') return { text: await status($) }
    if (action === 'help') return { text: HELP_TEXT }
    if (typeof action === 'object') return { text: pruneAnswer(await requestPrune($, action.prune), requestsSeen(await $.session.id())) }
    if (action === 'config') {
      $.clock.after(0, () => {
        void configure($).catch(err => logError($, `contextmon: the config dialog failed: ${message(err)}`))
      })
      return { text: 'the config dialog opens.' }
    }
    if (action === 'release') return { text: await requestRelease($) }
    try {
      await writeKey($, 'enabled', action === 'on')
      dropSettings()
    } catch (err) {
      return { text: `could not save: ${message(err)}` }
    }
    if (action === 'on') {
      // The file is written: a failed state call must not turn the answer into an error.
      try {
        const ref = { plugin: 'contextmon', key: 'ask', id: await $.session.id() } as const
        const held = await $.state.get(ref)
        if (held.value === 'off') await $.state.set(ref, 'idle', { ifVersion: held.version })
      } catch (err) {
        logError($, `contextmon: could not clear this session's off choice: ${message(err)}`)
      }
    }
    return { text: `${action}.` }
  })
}
