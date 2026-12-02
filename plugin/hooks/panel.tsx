// The /contextmon pane: every setting with its current value, changed in place and saved at once,
// under a status line with the 2 prune actions. The config file stays the single source.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { PanelView } from '../types'
import { sessionTtl } from './cache'
import { type Config, CUT_KEYS, checked, RANGES, readConfig, writeKey } from './config'
import { logError } from './events'
import { dropSettings, requestPrune, requestRelease } from './fetchflow'
import { loadState } from './prunestate'
import { readSaved, savedText } from './saved'

export const PANE = 'contextmon'
const OPEN = { id: PANE, title: 'contextmon', closeOnEscape: true } as const
// The colors of the deck style: controls white on black, an on toggle on green, an off toggle and Close on red.
const CONTROL_BG = '#000000'
const ON_BG = '#1f7a1f'
const OFF_BG = '#b3261e'
// A group header bar: lighter than the pane, so each group starts at a glance.
const HEADING_BG = '#3a3a3a'
const HEADING_FG = '#ffffff'
// The name column and the control column, so every control and every recommendation starts in one column.
const NAME_WIDTH = 22
const CONTROL_WIDTH = 14
// A pick shows its value cut or padded to this, then the ▾: "[ 10000   ▾ ]" fits CONTROL_WIDTH.
const VALUE_WIDTH = 7

export const GROUPS: readonly { title: string; keys: readonly (keyof Config)[] }[] = [
  { title: 'Compact suggestion', keys: ['enabled', 'thresholdPct', 'answerTimeoutMin', 'onTimeout', 'remindEveryPts', 'urgencyStepPts', 'workflowWaitPts'] },
  { title: 'Prune', keys: ['pruneEnabled', 'pruneThresholdTokens', 'pruneKeepTurns', 'pruneIdle', 'pruneInsideTurn', 'pruneSubagents'] },
  { title: 'Cuts (need pruneEnabled)', keys: CUT_KEYS },
  { title: 'Entry', keys: ['entryRepeats', 'entrySkills'] },
]

const PRESETS: Record<keyof typeof RANGES, readonly number[]> = {
  thresholdPct: [20, 30, 40],
  answerTimeoutMin: [0, 5, 10, 20],
  remindEveryPts: [5, 10, 20],
  urgencyStepPts: [10, 20, 30],
  pruneThresholdTokens: [5000, 10000, 20000],
  pruneKeepTurns: [0, 1, 2],
}
const CHOICES: Partial<Record<keyof Config, readonly { value: string; label: string }[]>> = {
  onTimeout: [{ value: 'nothing', label: 'nothing' }, { value: 'compact', label: 'compact' }],
  workflowWaitPts: [{ value: '0', label: 'off' }, { value: '5', label: '5' }, { value: '10', label: '10' }],
}

/** The recommended value of each setting and its reason, shown dim at the right of its row. */
export const ADVICE: Record<keyof Config, string> = {
  enabled: 'on · asks to compact at a task end',
  thresholdPct: '20 · the default',
  answerTimeoutMin: '10 · the default',
  onTimeout: 'nothing · you decide each compact',
  remindEveryPts: '10 · the default',
  urgencyStepPts: '20 · the default',
  workflowWaitPts: '5 · the default',
  pruneEnabled: 'on · frees context; the cuts need it',
  pruneThresholdTokens: '10000 · the default',
  pruneKeepTurns: '1 · the last turn stays whole',
  pruneIdle: 'on · the default',
  pruneInsideTurn: 'on · the default',
  pruneSubagents: 'off · a new process resends it whole',
  pruneImages: 'on · the image stays as a file',
  pruneAgentResults: 'on · the result stays in the prune file',
  pruneSkills: 'on · the body stays in the prune file',
  pruneRepeats: 'off · measured on 1 short reminder only',
  pruneRestoredFiles: 'on · the path stays, a Read gets it back',
  pruneRepeatSections: 'off · no repeat found in 12 sessions',
  entryRepeats: 'off · not measured yet',
  entrySkills: 'off · not measured yet',
}

/** The buttons of a whole-number key: its presets and the current value, ascending. */
export function numberOptions(key: keyof typeof RANGES, current: number): { value: string; label: string }[] {
  return [...new Set([...PRESETS[key], current])].sort((a, b) => a - b).map(n => ({ value: String(n), label: String(n) }))
}

/** The value typed for `key`, or undefined when it is no whole number in range. */
export function typedValue(key: keyof typeof RANGES, text: string): number | undefined {
  return /^\s*\d+\s*$/.test(text) ? checked(key, Number(text)) : undefined
}

// Whether the pane's focus ring is on an "other" field, where Escape must keep the pane open.
let inField = false

const view = atom({ plugin: 'contextmon', key: 'panel' } as const, null, { shape: 'panel-1' })
const message = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** Rereads the file and the session's state into the pane's value, which redraws it; `keepOpen` keeps the open option list. */
export async function refresh($: EngineInterface, keepOpen = true): Promise<void> {
  const id = await $.session.id()
  const [cfg, { context }, ttl, state, saved] = await Promise.all([readConfig($), $.session.usage(), sessionTtl($, id), loadState($), readSaved($)])
  const pct = context.percent ?? (context.window > 0 ? (100 * (context.tokens ?? 0)) / context.window : 0)
  const off = state.off ?? state.stopped
  const next: PanelView = { cfg, pct: Math.round(pct), ttl, runs: state.runs.length, ...(saved === undefined ? {} : { saved }), ...(off === undefined ? {} : { off }) }
  await update($, view, prev => keepOpen && prev?.open !== undefined ? { ...next, open: prev.open } : next)
}

/** Opens the option list of `key` under its row, or shuts it when it is open: 1 open list at a time. */
async function toggleList($: EngineInterface, key: keyof Config): Promise<void> {
  await update($, view, prev => {
    if (prev === null) return prev
    const { open, ...rest } = prev
    return open === key ? rest : { ...rest, open: key }
  })
}

/** Saves 1 key through writeKey and its range check; a refusal or a failed write is a toast, the file unchanged. */
export async function save($: EngineInterface, key: keyof Config, value: unknown): Promise<void> {
  try {
    await writeKey($, key, value)
    dropSettings()
    // The same as /contextmon on: turning suggestions on clears this session's "Not this session" choice.
    if (key === 'enabled' && value === true) await clearOff($)
  } catch (err) {
    $.ui.toast(`contextmon: could not save ${key}: ${message(err)}`)
  }
  await refresh($)
}

export async function clearOff($: EngineInterface): Promise<void> {
  // The file is written: a failed state call must not turn the answer into an error.
  try {
    const ref = { plugin: 'contextmon', key: 'ask', id: await $.session.id() } as const
    const held = await $.state.get(ref)
    if (held.value === 'off') await $.state.set(ref, 'idle', { ifVersion: held.version })
  } catch (err) {
    logError($, `contextmon: could not clear this session's off choice: ${message(err)}`)
  }
}

/** Opens the pane with fresh values; resolves whether the surface draws it. */
export async function openPanel($: EngineInterface): Promise<{ isPlaced: boolean }> {
  inField = false
  const opened = await $.ui.open(OPEN)
  if (opened.isPlaced) await refresh($, false)
  return opened
}

async function act($: EngineInterface, run: () => Promise<string>): Promise<void> {
  try {
    $.ui.toast(`contextmon: ${await run()}`)
  } catch (err) {
    $.ui.toast(`contextmon: ${message(err)}`)
  }
  await refresh($)
}

export function registerPanel(on: On): void {
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    // An open pane shows the context and the runs of the turn that just ended.
    void $.ui.panes().then(panes => panes.some(pane => pane.id === PANE) ? refresh($) : undefined)
      .catch(err => logError($, `contextmon: the pane could not refresh: ${message(err)}`))
    return result
  })

  on('ui.focus', { component: 'Pane', requestId: PANE }, ($, e, next) => {
    inField = e.element?.endsWith('-other') === true
    return next(e)
  })
  // Escape in an "other" field stays in the pane: Tab leaves the field, then Escape closes the pane.
  on('ui.key', { component: 'Pane', requestId: PANE, key: 'escape' }, ($, e, next) => inField ? {} : next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const v = await read($, view)
    const fire = (work: Promise<void>) => { void work.catch(err => logError($, `contextmon: the pane failed: ${message(err)}`)) }
    // A pane placed after its open, or after a reload, reads its values on the first draw.
    if (v === null) {
      fire(refresh($))
      return <Text dimColor>Loading.</Text>
    }
    const cell = (text: string, bg: string) => <Text color="white" backgroundColor={bg}>{text}</Text>
    // The deck choice row: the whole value is the button; a press opens its options under the row.
    const pickButton = (key: keyof Config, shown: string) => (
      <Button key={`set-${key}`} label={`${shown.padEnd(VALUE_WIDTH).slice(0, VALUE_WIDTH)} ▾`} onPress={() => fire(toggleList($, key))}>
        {cell(`${shown.padEnd(VALUE_WIDTH).slice(0, VALUE_WIDTH)} ▾`, CONTROL_BG)}
      </Button>
    )
    const choicesOf = (key: keyof Config): readonly { value: string; label: string }[] => {
      const value = v.cfg[key]
      const listed = CHOICES[key]
      if (listed === undefined) return numberOptions(key as keyof typeof RANGES, value as number)
      // A value set in the file outside the list still shows as the current pick.
      return listed.some(c => c.value === String(value)) ? listed : [...listed, { value: String(value), label: String(value) }]
    }
    const control = (key: keyof Config) => {
      const value = v.cfg[key]
      if (typeof value === 'boolean') {
        return (
          <Button key={key} label="On | Off" onPress={() => fire(save($, key, !value))}>
            {cell('On', value ? ON_BG : CONTROL_BG)}
            {cell(' | ', CONTROL_BG)}
            {cell('Off', value ? CONTROL_BG : OFF_BG)}
          </Button>
        )
      }
      return pickButton(key, choicesOf(key).find(c => c.value === String(value))?.label ?? String(value))
    }
    // The open list: 1 row per option under its row, ● on the current one; a whole-number key adds its "other" field.
    const optionRows = (key: keyof Config) => {
      if (v.open !== key) return []
      const current = String(v.cfg[key])
      const toValue = (picked: string): unknown => key === 'onTimeout' ? picked : Number(picked)
      const rows = choicesOf(key).map(o => (
        <Box flexDirection="row" marginLeft={NAME_WIDTH + 1}>
          <Button key={`pick-${key}:${o.value}`} label={`${o.value === current ? '●' : ' '} ${o.label}`}
            onPress={() => fire(toggleList($, key).then(() => save($, key, toValue(o.value))))}>
            {cell(`${o.value === current ? '●' : ' '} ${o.label.padEnd(VALUE_WIDTH)}`, o.value === current ? ON_BG : CONTROL_BG)}
          </Button>
        </Box>
      ))
      if (!(key in RANGES)) return rows
      const range = key as keyof typeof RANGES
      const [min, max] = RANGES[range]
      return [...rows, (
        <Box flexDirection="row" marginLeft={NAME_WIDTH + 1}>
          <Input key={key + '-other'} placeholder={`other, ${min}-${max}`} submitLabel="save" onSubmit={text => {
            const typed = typedValue(range, text)
            if (typed === undefined) $.ui.toast(`contextmon: ${key} stays ${current}: "${text}" is no whole number in ${min}-${max}.`)
            else fire(toggleList($, key).then(() => save($, key, typed)))
          }} />
        </Box>
      )]
    }
    // The deck Close: large and red, as the engine's close mark on the frame is 1 small cell.
    const close = (key: string) => (
      <Button key={key} role="dismiss" label="Close" onPress={() => fire($.ui.close({ id: PANE }).then(() => undefined))}>
        <Text bold color="white" backgroundColor={OFF_BG}>{'  ✕  Close  '}</Text>
      </Button>
    )
    return (
      <Box flexDirection="column">
        <Text>Context {v.pct}% · cache {v.ttl} · {v.runs} runs replaced{v.off === undefined ? '' : ` · prune off: ${v.off}`}</Text>
        <Text>{savedText(v.saved)}</Text>
        <Box flexDirection="row" gap={1}>
          <Button key="prune-now" label="Prune now" onPress={() => fire(act($, () => requestPrune($, { keep: 0 })))}>
            {cell('Prune now', CONTROL_BG)}
          </Button>
          <Button key="release" label="Release" onPress={() => fire(act($, () => requestRelease($)))}>
            {cell('Release', CONTROL_BG)}
          </Button>
          <Box flexGrow={1} />
          {close('close-top')}
        </Box>
        {GROUPS.map(group => (
          <Box flexDirection="column" marginTop={1}>
            <Box width="100%" backgroundColor={HEADING_BG}>
              <Text bold color={HEADING_FG}>{group.title}</Text>
            </Box>
            {group.keys.map(key => (
              <Box flexDirection="column">
                <Box flexDirection="row" gap={1}>
                  <Text>{key.padEnd(NAME_WIDTH)}</Text>
                  <Box width={CONTROL_WIDTH}>{control(key)}</Box>
                  <Text dimColor>{ADVICE[key]}</Text>
                </Box>
                {optionRows(key)}
              </Box>
            ))}
          </Box>
        ))}
        <Box flexDirection="row" marginTop={1}>
          {close('close-bottom')}
        </Box>
      </Box>
    )
  })
}
