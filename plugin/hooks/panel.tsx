// The /contextmon pane: every setting with its current value, changed in place and saved at once,
// under a status line and the saving tables. The config file stays the single source.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { PanelView, SavedSpan } from '../types'
import { type Config, PRUNE_LEVELS, COMPACT_LEVELS, SHORTEN_LEVELS, levelOf, writeKeys, EXPERIMENTAL, CUT_KEYS, SHORTEN_SWITCHES, checked, DEFAULTS, RANGES, readConfig, writeKey } from './config'
import { logError } from './events'
import { dropSettings, hookTime, requestsSeen } from './fetchflow'
import { ineffectiveHints } from './noeffect'
import { baseCost, pruneSaved, PRICE, readSaved, savedTable } from './saved'

export const PANE = 'contextmon'
const OPEN = { id: PANE, title: 'contextmon', closeOnEscape: true } as const
// The control colors: controls white on black, an on toggle on green, an off toggle and Close on red.
const CONTROL_BG = '#000000'
const ON_BG = '#1f7a1f'
const OFF_BG = '#b3261e'
// A group header bar: lighter than the pane, so each group starts at a glance.
const HEADING_BG = '#3a3a3a'
const HEADING_FG = '#ffffff'
const CHANGED_FG = 'yellow'
// A read-only value: dark text on light grey, as a form field that takes no input; its shares in darker colors that read on grey.
const FIELD_BG = '#3a3a3a'
const FIELD_FG = '#e0e0e0'
const FIELD_GOOD = '#5fd75f'
const FIELD_BAD = '#ff6b5f'
// The title row of a saving table: bold cyan, so each table starts apart from its rows.
const TABLE_HEAD_FG = 'cyan'
// A changed setting: a mark before its name. The name column is as wide as the longest setting name, so every control starts 1 space after it.
const NAME_WIDTH = Math.max(...Object.keys(DEFAULTS).map(key => key.length))
const CONTROL_WIDTH = 14
// A pick pads its value to this, so "[ 5      ▾ ]" is as wide as "[ On | Off ]"; a longer value widens its pick.
const VALUE_WIDTH = 6
// The level names pad to the longest of them and the setting names, so every level row starts its buttons in 1 column.
const LEVEL_NAME_WIDTH = Math.max(NAME_WIDTH + 2, ...['Pruning', 'Compact suggestion', 'Shorten tool output', 'Show advanced'].map(n => n.length))

// showAdvanced is the pane's state: it has its own row under the levels and belongs to no group.
type SettingKey = Exclude<keyof Config, 'showAdvanced'>

// The tag of an experimental setting, at the end of its row: 3 letters, so the description keeps its 1 line.
export const EXPERIMENTAL_TAG = 'exp'
/** The columns a setting row takes before its description: the mark, the name and the control, each with its gap. */
export const ROW_LEAD = 1 + 1 + NAME_WIDTH + 1 + CONTROL_WIDTH + 1
/** What each setting does, in 1 line beside its control: the whole row fits the 82 columns of the Saved table (the tests check each row). */
export const ROW_MAX = 82
export const ABOUT: Record<SettingKey, string> = {
  cpcEnabled: 'Enable the compact suggestion monitor',
  cpcThresholdTokens: 'Context tokens where the reminders start',
  cpcTimeoutMin: 'Minutes the dialog waits; 0: to cache deadline',
  cpcOnTimeout: 'What an unanswered dialog does',
  cpcRemindTokens: 'Tokens of growth before the next reminder',
  cpcUrgencyTokens: 'Tokens of growth before the wording steps up',
  cpcWorkflowTokens: 'Tokens below threshold where a Workflow waits',
  pruneEnabled: 'Enable the prune mechanism',
  pruneThreshold: 'Accumulated tokens that trigger a prune',
  pruneKeepTurns: 'Keep the last N finished turns untouched',
  pruneIdle: 'Prune at turn start on an expired cache',
  pruneInsideTurn: 'Prune also inside a running turn',
  pruneBreakEven: 'Skip a prune that saves too little',
  pruneSubagents: 'Prune also subagent requests',
  pruneSubSilent: 'Subagent jump with no checkpoint',
  pruneImages: 'Old images become files with notes',
  pruneAgentOutput: 'File old subagent results',
  pruneSkills: 'File old skill bodies',
  pruneRepeats: 'Remove older copies of reminders',
  pruneRestored: 'A note replaces restored file text',
  pruneRepeatParts: 'Send repeated system sections once',
  subBatchRule: 'Subagents batch read-only calls',
  entryRepeats: 'Keep 1 in 10 output style reminders',
  entrySkills: 'Trim skills after a compaction',
  loopHandoff: 'Loop handoff',
  loopHandoffCalls: 'Handoff target (requests)',
  loopHandoffStop: 'Hard stop at requests',
  loopHandoffWrites: 'Always a write (command names)',
  coldGuard: 'Ask before a send re-caches a cold cache',
  coldGuardMinTokens: 'Smallest context to ask about (tokens)',
  priceWeights: 'Weights for metrics and prune break-even',
  shareStartCache: 'Cache instructions across sessions',
  shareStartParts: 'Cache style, agent and skill lists',
  shareSubStart: 'Cache subagent instructions',
  scratchpadAlias: 'A short link to the scratchpad path',
  shortenJson: 'Minify JSON without losing values',
  shortenJsonTable: 'Similar JSON objects as a table',
  shortenMinChars: 'Smallest output to shorten (characters)',
  shortenMinLines: 'Smallest output to shorten (lines)',
  shortenMinGain: 'Smallest gain to shorten (percent)',
}

const EXPERIMENTAL_FG = '#c678dd'

export const GROUPS: readonly { title: string; keys: readonly SettingKey[] }[] = [
  { title: 'Compact suggestion', keys: ['cpcEnabled', 'cpcThresholdTokens', 'cpcTimeoutMin', 'cpcOnTimeout', 'cpcRemindTokens', 'cpcUrgencyTokens', 'cpcWorkflowTokens'] },
  { title: 'Prune', keys: ['pruneEnabled', 'pruneThreshold', 'pruneKeepTurns', 'pruneIdle', 'pruneInsideTurn', 'pruneBreakEven', 'pruneSubagents', 'pruneSubSilent'] },
  { title: 'Cuts (need pruneEnabled)', keys: CUT_KEYS },
  { title: 'Entry', keys: ['entryRepeats', 'entrySkills'] },
  { title: 'Subagent', keys: ['subBatchRule'] },
  { title: 'Cache', keys: ['priceWeights', 'shareStartCache', 'shareStartParts', 'shareSubStart'] },
  { title: 'Cold cache', keys: ['coldGuard', 'coldGuardMinTokens'] },
  { title: 'Loop handoff', keys: ['loopHandoff', 'loopHandoffCalls', 'loopHandoffStop', 'loopHandoffWrites'] },
  { title: 'Scratchpad', keys: ['scratchpadAlias'] },
  { title: 'Shorten tool output (full text kept in a file)', keys: [...SHORTEN_SWITCHES, 'shortenMinChars', 'shortenMinLines', 'shortenMinGain'] },
]

const PRESETS: Record<keyof typeof RANGES, readonly number[]> = {
  loopHandoffCalls: [8], loopHandoffStop: [20],
  coldGuardMinTokens: [100000],
  cpcThresholdTokens: [100000, 150000, 200000, 300000, 400000],
  cpcTimeoutMin: [0, 5, 10, 20],
  cpcRemindTokens: [25000, 50000, 100000],
  cpcUrgencyTokens: [50000, 100000, 200000],
  cpcWorkflowTokens: [0, 25000, 50000],
  pruneThreshold: [5000, 10000, 20000],
  pruneKeepTurns: [0, 1, 2],
  shortenMinChars: [2000, 4000, 6000, 10000, 20000],
  shortenMinLines: [40, 80, 120, 200, 500],
  shortenMinGain: [0, 10, 20, 30, 50],
}
// A whole-number key whose 0 turns its feature off shows a word for 0.
const ZERO_LABEL: Partial<Record<keyof typeof RANGES, string>> = { cpcWorkflowTokens: 'disabled' }
const CHOICES: Partial<Record<keyof Config, readonly { value: string; label: string }[]>> = {
  priceWeights: [{ value: 'plan', label: 'plan' }, { value: 'list', label: 'list' }],
  cpcOnTimeout: [{ value: 'nothing', label: 'nothing' }, { value: 'compact', label: 'compact' }],
}

/** The buttons of a whole-number key: its presets and the current value, ascending. */
export function numberOptions(key: keyof typeof RANGES, current: number): { value: string; label: string }[] {
  return [...new Set([...PRESETS[key], current])].sort((a, b) => a - b).map(n => ({ value: String(n), label: n === 0 ? ZERO_LABEL[key] ?? '0' : String(n) }))
}

/** The value typed for `key`, or undefined when it is no whole number in range. */
export function typedValue(key: keyof typeof RANGES, text: string): number | undefined {
  return /^\s*\d+\s*$/.test(text) ? checked(key, Number(text)) : undefined
}

const SHORTEN_KIND = {
  shortenJson: 'json-min', shortenJsonTable: 'json-table',
} as const

export function switchShares(cfg: PanelView['cfg'], week?: SavedSpan): Partial<Record<keyof Config | 'shortenTotal', string>> {
  const kinds = Object.entries(week?.shorten ?? {})
  const base = week ? baseCost(week.total) : 0
  const share = (on: boolean, tokens: number, prefix = '') => {
    if (!week?.days || !on) return '—'
    // The field holds 4 characters, so a share with a prefix stops at 99.
    const pct = Math.min(prefix ? 99 : 100, base ? 100 * tokens / base : 0)
    return prefix + (pct > 0 && pct < 0.5 ? '<1%' : pct < 0 && pct >= -0.5 ? '-<1%' : Math.round(pct) + '%')
  }
  const shares: Partial<Record<keyof Config | 'shortenTotal', string>> = {}
  const net = (t?: SavedSpan['total']) => t ? Math.max(0, pruneSaved(t)) : 0
  shares.pruneEnabled = share(cfg.pruneEnabled === true, net(week?.total))
  shares.pruneSubagents = share(cfg.pruneSubagents === true, net(week?.sub))
  const by = week?.by ?? {}
  const total = week?.total
  shares.pruneBreakEven = share(cfg.pruneBreakEven === true, total?.held ?? 0, '~')
  shares.scratchpadAlias = share(cfg.scratchpadAlias === true, (total?.alias ?? 0) - (total?.aliasLine ?? 0))
  const startKeys = ['shareStartCache', 'shareStartParts', 'shareSubStart'] as const
  const start = startKeys.reduce((s, key) => s + (by[key] ?? 0), 0)
  for (const key of startKeys) shares[key] = share(cfg[key] === true, start ? (total?.shared ?? 0) * (by[key] ?? 0) / start : 0, '~')
  const weighted = ['pruneIdle', 'pruneInsideTurn', 'pruneImages', 'pruneAgentOutput', 'pruneSkills', 'pruneRepeats', 'pruneRestored'] as const
  const sum = weighted.reduce((s, key) => s + (by[key] ?? 0), by.pruneEnabled ?? 0)
  for (const key of weighted) shares[key] = share(cfg[key] === true, sum ? net(week?.main) * (by[key] ?? 0) / sum : 0, '~')
  // shortcut: a token cut before it is sent counts 1 cache write; its later reads stay out, so the share is a lower bound.
  for (const key of ['entrySkills', 'entryRepeats'] as const) shares[key] = share(cfg[key] === true, (by[key] ?? 0) * PRICE.write1h)
  for (const key of SHORTEN_SWITCHES) {
    const tokens = week?.shorten?.[SHORTEN_KIND[key]]?.tokens ?? 0
    shares[key] = share(cfg[key] === true, tokens * PRICE.write1h)
  }
  shares.shortenTotal = share(SHORTEN_SWITCHES.some(key => cfg[key] === true), kinds.reduce((sum, [, t]) => sum + t.tokens, 0) * PRICE.write1h)
  return shares
}

// Whether the pane's focus ring is on an "other" field, where Escape must keep the pane open.
let inField = false
const view = atom({ plugin: 'contextmon', key: 'panel' } as const, null, { shape: 'panel-6' })
const message = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** Rereads the file and the session's state into the pane's value, which redraws it; `keepOpen` keeps the open option list. */
export async function refresh($: EngineInterface, keepOpen = true): Promise<void> {
  const [cfg, saved] = await Promise.all([readConfig($), readSaved($)])
  const next: PanelView = { cfg, hints: await ineffectiveHints($, cfg), seen: requestsSeen(await $.session.id()).all, time: hookTime(), ...(saved === undefined ? {} : { saved }) }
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
    if (key === 'cpcEnabled' && value === true) await clearOff($)
  } catch (err) {
    $.ui.toast(`contextmon: could not save ${key}: ${message(err)}`)
  }
  await refresh($)
}

const levelGroups = {
  prune: { name: 'Pruning', table: PRUNE_LEVELS },
  compact: { name: 'Compact suggestion', table: COMPACT_LEVELS },
  shorten: { name: 'Shorten tool output', table: SHORTEN_LEVELS },
}

export async function saveLevel($: EngineInterface, which: keyof typeof levelGroups, level: string): Promise<void> {
  const { name, table } = levelGroups[which]
  try {
    const preset = (table as Record<string, Partial<Config>>)[level]
    if (!preset) throw new Error('unknown level')
    await writeKeys($, preset)
    dropSettings()
    if (which === 'compact' && preset.cpcEnabled) await clearOff($)
  } catch (err) {
    $.ui.toast(`contextmon: could not save the ${name} level: ${message(err)}`)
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


export function registerPanel(on: On): void {
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    // The main turn end refreshes the pane: a subagent's would reread the files for nothing.
    if (e.agentId !== undefined) return result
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
    const shares = switchShares(v.cfg, v.saved?.find(span => span.span === 7))
    const field = (text: string) => <Text color={FIELD_FG} backgroundColor={FIELD_BG}>{` ${text.padStart(4)} `}</Text>
    const cell = (text: string, bg: string) => <Text color="white" backgroundColor={bg}>{text}</Text>
    // A control draws its own brackets around a plain Button: the engine's "[ label ]" leaves the cell beside each bracket unpainted.
    const framed = (button: ReturnType<typeof cell>) => <Box flexDirection="row"><Text>[</Text>{button}<Text>]</Text></Box>
    // The choice row: the whole value is the button; a press opens its options under the row.
    const pickButton = (key: keyof Config, shown: string) => {
      const label = ` ${shown.padEnd(VALUE_WIDTH)} ▾ `
      return framed(<Button key={`set-${key}`} plain label={label} onPress={() => fire(toggleList($, key))}>{cell(label, CONTROL_BG)}</Button>)
    }
    const choicesOf = (key: keyof Config): readonly { value: string; label: string }[] => {
      const value = v.cfg[key]
      const listed = CHOICES[key]
      if (listed === undefined) return numberOptions(key as keyof typeof RANGES, value as number)
      // A value set in the file outside the list still shows as the current pick.
      return listed.some(c => c.value === String(value)) ? listed : [...listed, { value: String(value), label: String(value) }]
    }
    const labelOf = (key: keyof Config, value: unknown): string =>
      typeof value === 'boolean' ? (value ? 'On' : 'Off') : CHOICES[key]?.find(c => c.value === String(value))?.label ?? (value === 0 ? ZERO_LABEL[key as keyof typeof RANGES] : undefined) ?? String(value)
    const changed = (key: keyof Config) => v.cfg[key] !== DEFAULTS[key]
    const control = (key: keyof Config) => {
      const value = v.cfg[key]
      if (key === 'loopHandoffWrites') return <Input key={key + '-other'} value={String(value)} placeholder="command names" submitLabel="save" onSubmit={text => fire(save($, key, text))} />
      if (typeof value === 'boolean') {
        return framed(
          <Button key={key} plain label="On | Off" onPress={() => fire(save($, key, !value))}>
            {cell(' On ', value ? ON_BG : CONTROL_BG)}
            {cell('|', CONTROL_BG)}
            {cell(' Off ', value ? CONTROL_BG : OFF_BG)}
          </Button>,
        )
      }
      return pickButton(key, labelOf(key, value))
    }
    // The open list: 1 row per option under its row, ● on the current one, the default named; a whole-number key adds its "other" field.
    const optionRows = (key: keyof Config) => {
      if (v.open !== key) return []
      const current = String(v.cfg[key])
      const toValue = (picked: string): unknown => typeof v.cfg[key] === 'string' ? picked : Number(picked)
      const rows = choicesOf(key).map(o => (
        <Box flexDirection="row" gap={1} marginLeft={NAME_WIDTH + 3}>
          <Button key={`pick-${key}:${o.value}`} label={`${o.value === current ? '●' : ' '} ${o.label}`}
            onPress={() => fire(toggleList($, key).then(() => save($, key, toValue(o.value))))}>
            {cell(`${o.value === current ? '●' : ' '} ${o.label.padEnd(VALUE_WIDTH)}`, o.value === current ? ON_BG : CONTROL_BG)}
          </Button>
          {o.value === String(DEFAULTS[key]) ? <Text dimColor>default</Text> : null}
        </Box>
      ))
      if (!(key in RANGES)) return rows
      const range = key as keyof typeof RANGES
      const [min, max] = RANGES[range]
      return [...rows, (
        <Box flexDirection="row" marginLeft={NAME_WIDTH + 3}>
          <Input key={key + '-other'} placeholder={`other, ${min}-${max}`} submitLabel="save" onSubmit={text => {
            const typed = typedValue(range, text)
            if (typed === undefined) $.ui.toast(`contextmon: ${key} stays ${current}: "${text}" is no whole number in ${min}-${max}.`)
            else fire(toggleList($, key).then(() => save($, key, typed)))
          }} />
        </Box>
      )]
    }
    const levelRow = (which: keyof typeof levelGroups) => {
      const { name, table } = levelGroups[which]
      const current = levelOf(v.cfg as Config, table)
      return (
        <Box flexDirection="row" gap={1}>
          <Text>{name.padEnd(LEVEL_NAME_WIDTH)}</Text>
          {[...Object.keys(table), 'custom' as const].map(level => (level === 'custom' ? [<Text key={`gap-${which}`}> </Text>] : []).concat(framed(
            // custom is no preset: a press shows the settings, to change them by hand.
            <Button key={`level-${which}:${level}`} plain label={level} onPress={() => fire(level === 'custom' ? save($, 'showAdvanced', true) : saveLevel($, which, level))}>
              {cell(` ${level} `, current === level ? ON_BG : CONTROL_BG)}
            </Button>,
          )))}
          {which === 'shorten' ? <Box flexDirection="row" gap={1}><Text dimColor>saved 7d</Text>{field(shares.shortenTotal ?? '—')}</Box> : null}
        </Box>
      )
    }
    // The Close button: large and red, as the engine's close mark on the frame is 1 small cell.
    const close = (key: string) => (
      <Button key={key} role="dismiss" label="Close" onPress={() => fire($.ui.close({ id: PANE }).then(() => undefined))}>
        <Text bold color="white" backgroundColor={OFF_BG}>{'  ✕  Close  '}</Text>
      </Button>
    )
    return (
      <Box flexDirection="column">
        <Box width="100%" backgroundColor={HEADING_BG}>
          <Text bold color={HEADING_FG}>Metrics · cost: {v.cfg.priceWeights} weights at $4 per 1M input tokens</Text>
        </Box>
        <Box flexDirection="column" marginY={1}>
          {savedTable(v.saved).map((line, i, all) => {
            const inShort = all.slice(0, i + 1).some(l => l.startsWith('Shortened'))
            const head = i === 0 || all[i - 1] === ' '
            // Each share in brackets: red for a cost or a loss, green for a saving.
            const bad = line.startsWith('  Fetched again')
            // The Tokens after row shows the change from its Before row: there a minus is the saving.
            const less = line.startsWith('Tokens after')
            if (head || line === ' ') return <Text key={`saved-${i}`} bold={head} color={head ? TABLE_HEAD_FG : undefined}>{line}</Text>
            // Each value cell is a read-only field; a row with a blank label names the columns, so it stays dim.
            const [label, ...cells] = line.split('│ ')
            if (label === undefined || label.trim() === '') return <Text key={`saved-${i}`} dimColor>{line}</Text>
            return (
              <Text key={`saved-${i}`}>
                {label}
                {cells.map((c, k) => {
                  // Each cell keeps its 18 columns, so 3 spans fit an 82-column pane: value field 7, a space, share field 8, 2 spaces; Shortened: fields 6, 4, 5 and a space.
                  const [value = '', share = ''] = c.trim().split(/\s+(?=\()/)
                  const field = (key: string, text: string, color: string) => <Text key={key} color={color} backgroundColor={FIELD_BG}>{text}</Text>
                  return [
                    <Text key={`b${k}`}>{'│ '}</Text>,
                    ...(inShort ? c.trim().split(/\s+/).flatMap((n, j) => [j ? <Text key={`g${k}${j}`}> </Text> : null, field(`v${k}${j}`, n.padStart([6, 4, 5][j] ?? 0), FIELD_FG)]) : [field(`v${k}`, value.padStart(7), FIELD_FG)]),
                    <Text key={`g${k}`}> </Text>,
                    inShort ? null : share ? field(`p${k}`, share.padStart(8), bad || share.includes('−') !== less ? FIELD_BAD : FIELD_GOOD) : <Text key={`p${k}`}>{' '.repeat(8)}</Text>,
                    inShort ? null : <Text key={`s${k}`}>{'  '}</Text>,
                  ]
                })}
              </Text>
            )
          })}
        </Box>
        <Box flexDirection="row" gap={1}>
          <Box flexGrow={1} />
          {close('close-top')}
        </Box>
        <Box width="100%" backgroundColor={HEADING_BG} marginTop={1}>
          <Text bold color={HEADING_FG}>Levels</Text>
        </Box>
        {levelRow('prune')}
        {levelRow('compact')}
        {levelRow('shorten')}
        <Box flexDirection="row" gap={1} marginTop={1}>
          <Text>{'Show advanced'.padEnd(LEVEL_NAME_WIDTH)}</Text>
          {control('showAdvanced')}
        </Box>
        {(v.cfg.showAdvanced === true ? GROUPS : []).map(group => (
          <Box flexDirection="column" marginTop={1}>
            <Box width="100%" backgroundColor={HEADING_BG}>
              <Text bold color={HEADING_FG}>{group.title}</Text>
            </Box>
            {group.keys.map(key => (
              <Box flexDirection="column">
                <Box flexDirection="row" gap={1}>
                  {/* No shrink: a hint too long for the row wraps in its own column and leaves the columns before it whole. */}
                  <Box flexShrink={0}><Text color={CHANGED_FG}>{changed(key) ? '●' : ' '}</Text></Box>
                  <Box flexShrink={0}><Text>{key.padEnd(NAME_WIDTH)}</Text></Box>
                  <Box width={CONTROL_WIDTH} flexShrink={0}>{control(key)}</Box>
                  {shares[key] !== undefined ? field(shares[key]) : null}
                  <Box flexGrow={1}><Text dimColor>{v.hints[key] ? 'not in effect: ' + v.hints[key] : ABOUT[key]}</Text></Box>
                  {(EXPERIMENTAL as readonly string[]).includes(key) ? <Box flexShrink={0}><Text color={EXPERIMENTAL_FG}>{EXPERIMENTAL_TAG}</Text></Box> : null}
                </Box>
                {optionRows(key)}
              </Box>
            ))}
          </Box>
        ))}
        <Box flexDirection="row" marginTop={1}>
          {close('close-bottom')}
        </Box>
        {v.seen === 0 ? (
          <Box marginTop={1}>
            <Text color={CHANGED_FG}>Prune inactive: no model request seen in this session (see “Seat” in the repository README).</Text>
          </Box>
        ) : v.time.count > 0 ? (
          <Text>Hook time: p95 {v.time.p95Ms} ms over the last {v.time.count} requests</Text>
        ) : null}
      </Box>
    )
  })
}
