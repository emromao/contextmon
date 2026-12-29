// The core beneath contextmon for the compact suggestion's flow tests (flow.test.ts, timeout.test.ts, settings.test.ts).
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { mock } from 'claude-code/testing'

import { dropConfig, type Config } from '../hooks/config'

// `aborted`: contextmon settled the dialog above it (its deadline).
export type Dialog = { header: string; aborted: boolean; answer: (label: string, more?: Record<string, unknown>) => void; other: (text: string) => void; fail: () => void }
type Prompt = { text: string; context?: readonly string[]; origin?: { kind?: string } }

export const BASH_OK = { stdout: 'ran', stderr: '', interrupted: false }
export const WORKFLOW_OK = { taskId: 'w1' }
const KEYS = new Set(['ask', 'pending', 'gate', 'asked'])
const markOf = (r: { key: string; id?: string }) => (r.key === 'ask' ? r.id! : `${r.key}:${r.id!}`)
const OPTS = [{ label: 'Yes, compact', description: 'keep the spec path; drop the discussion' }, { label: 'Next boundary' }, { label: 'Not this session' }]
const QUESTION = { question: 'Design done. Compact now?', header: 'Compact', options: OPTS, multiSelect: false }

/** The model's Compact dialog call; `q` changes its 1 question, `more` the input. */
export const compactCall = (q: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
  ({ tool: 'AskUserQuestion', questions: [{ ...QUESTION, ...q }], ...more }) as never
export const workflow = (more: Record<string, unknown> = {}) => ({ tool: 'Workflow', scriptPath: '/w/run.js', ...more }) as never
export const bash = (command: string, agentId?: string) => ({ tool: 'Bash', command, ...(agentId === undefined ? {} : { agentId }) }) as never
export const typed = (text = 'go') => ({ text, wait: false, origin: { kind: 'composer' } }) as never
export const turnEnd = (reason = 'answer') => ({ answer: 'Done.', durationMs: 1000, isAborted: reason === 'aborted', reason }) as never

/**
 * Core beneath contextmon at `tokens` of context: records dialogs, compactions, prompts and the events log's
 * event names. `dirs`: directories that exist. `s.idFails`: session.id rejects. `marks` stands for contextmon's $.state, which a reload keeps. `config` is the config file's
 * content, a read kept for 1 second: a test that changes it later moves the clock 1 s on; `configText` wins over it.
 */
export function engine(
  on: On,
  o: {
    window?: number
    tokens?: number
    agents?: unknown[]
    marks?: Map<string, unknown>
    env?: Record<string, string>
    config?: Partial<Config>
    configText?: string
    cacheLines?: string
    stopRows?: string
    compactFails?: boolean
    compactSkips?: boolean
    compactUsage?: unknown
    noReading?: boolean
    dirs?: string[]
  } = {},
) {
  dropConfig()
  const s = { tokens: o.tokens ?? 275000, id: 'ca-1', seen: undefined as number | undefined, idFails: false, draft: '' }
  const open: Dialog[] = []
  const compacts: { instructions?: string }[] = []
  const prompts: Prompt[] = []
  const events: string[] = []
  const rows: Record<string, unknown>[] = []
  const writes: string[] = []
  const toasts: string[] = []
  const logs: string[] = []
  const files = new Map<string, string>()
  const runs: string[][] = []
  const commands: string[] = []
  const fills: string[] = []
  let saved: string | undefined
  const marks = o.marks ?? new Map<string, unknown>()
  const versions = new Map<string, number>()
  const versionOf = (mark: string) => versions.get(mark) ?? (marks.has(mark) ? 1 : 0)
  const reminders = () => prompts.filter(p => (p.context ?? []).some(c => c.includes('past your compact threshold'))).length
  const continues = () => prompts.filter(p => p.origin?.kind === 'plugin').map(p => p.text)
  const api = { s, open, compacts, prompts, events, rows, marks, versions, writes, toasts, logs, files, runs, commands, fills, reminders, continues, panesAsked: 0, registered: 0, onSet: undefined as ((mark: string) => void) | undefined }
  // Transcript lines only: a debug line is not what the user reads.
  on('ui.log', (_, e) => {
    if ((e as { to?: string }).to !== 'debug') logs.push((e as { text: string }).text)
    return { value: undefined } as never
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  // No surface in a test: the command answers with the status text.
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'no surface in a test' } }) as never)
  on('ui.panes', () => (api.panesAsked++, { value: [] }) as never)
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/h' : o.env?.[e.name] }) as never)
  on('session.id', () => {
    if (s.idFails) throw new Error('session id failed')
    return { value: s.id } as never
  })
  const window = o.window ?? 400000
  on('session.usage', () => ({ value: { context: o.noReading ? { window } : { tokens: s.tokens, window, percent: 100 * s.tokens / window }, cost: { usd: 0 } } }) as never)
  on('session.model', () => ({ value: 'm' }) as never)
  on('session.version', () => ({ value: { version: '2.1.337' } }) as never)
  on('session.messages', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: (e as { cwd?: string }).cwd }) as never)
  on('settings.read', () => ({ value: {} }) as never)
  on('command.register', (_, e) => (api.registered++, { value: { command: (e as { name?: string }).name } }) as never)
  on('agent.list', () => ({ value: o.agents ?? [] }) as never)
  on('fs.exists', (_, e) => ({ value: o.dirs?.includes(e.path) || (e.path.endsWith('/contextmon/config.json') ? saved !== undefined || o.configText !== undefined || o.config !== undefined : files.has(e.path)) }))
  on('fs.read', (_, e) => ({ value: e.path.endsWith('/contextmon/config.json') ? (saved ?? o.configText ?? JSON.stringify(o.config ?? {})) : files.get(e.path) ?? '' }) as never)
  on('fs.list', () => ({ value: [] }) as never)
  on('fs.write', (_, e) => {
    // An exclusive create: an existing file keeps its content.
    const isSet = e.ifVersion !== 0 || !files.has(e.path)
    if (isSet) files.set(e.path, e.text)
    return { value: e.ifVersion === undefined ? undefined : { isSet, version: 1 } } as never
  })
  on('fs.rename', (_, e) => {
    const text = files.get(e.from)
    if (text === undefined) throw new Error('rename failed')
    files.delete(e.from)
    files.set(e.to, text)
    if (e.to.endsWith('/contextmon/config.json')) {
      saved = text
      writes.push(text)
    }
    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    if (!files.delete(e.path)) throw new Error('remove failed')
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    const argv = (e as { argv: string[] }).argv
    runs.push(argv)
    const last = argv.at(-1) ?? ''
    if (last.includes('"event":"')) {
      const row = JSON.parse(last) as Record<string, unknown>
      rows.push(row)
      events.push(String(row.event))
    }
    const stdout = argv.some(a => a.includes('cache_creation')) ? (o.cacheLines ?? '') : argv.some(a => a.startsWith('grep -hE')) ? (o.stopRows ?? '') : ''
    return { value: { stdout, stderr: '', exitCode: 0, isStdoutTruncated: false, isStderrTruncated: false, interrupted: false } } as never
  })
  on('state.get', (_, e, next) => {
    const r = e as { key: string; id?: string }
    // The other keys sit in the same map under `<key>:<id>`, such as `pending:<id>`.
    if (!KEYS.has(r.key)) return next(e)
    const mark = markOf(r)
    return { value: { value: marks.get(mark), version: versionOf(mark) } } as never
  })
  on('state.set', (_, e, next) => {
    if (s.seen !== undefined && e.key === 'panel' && e.value?.value)
      return next({ ...e, value: { ...e.value, value: { ...e.value.value, seen: s.seen } } })
    const r = e as { key: string; id?: string; value: unknown; ifVersion?: number }
    if (!KEYS.has(r.key)) return next(e)
    const mark = markOf(r)
    api.onSet?.(mark)
    const version = versionOf(mark)
    if (r.ifVersion !== undefined && r.ifVersion !== version) return { value: { isSet: false, version } } as never
    marks.set(mark, r.value)
    versions.set(mark, version + 1)
    return { value: { isSet: true, version: version + 1 } } as never
  })
  // The kit fills no messages for a plugin compaction: the compaction is faked here, its instructions kept.
  on('session.compact', (_, e) => {
    compacts.push(e as never)
    if (o.compactFails) throw new Error('compaction failed')
    if (o.compactSkips) return { skip: 'veto' } as never
    return { messages: [{ role: 'user', text: 'summary', toolUses: [] }], ...(o.compactUsage ? { usage: o.compactUsage } : {}) } as never
  })
  on('command.run', { command: 'compact' }, (_, e) => {
    commands.push((e as { args: string }).args)
    return { text: '' } as never
  })
  on('prompt.submit', (_, e) => (prompts.push(e as never), { text: '', context: e.context }) as never)
  on('turn.complete', () => ({ text: '' }) as never)
  on('turn.start', (_, e) => ({ turnId: (e as { turnId?: string }).turnId ?? 't' }) as never)
  on('tool.call', { tool: 'Bash' }, () => ({ result: BASH_OK }) as never)
  on('tool.call', { tool: 'Workflow' }, () => ({ result: WORKFLOW_OK }) as never)
  on('prompt.read', () => ({ value: { text: s.draft, cursor: 0 } }) as never)
  on('prompt.fill', (_, e) => (fills.push((e as { text: string }).text), { isFilled: true }) as never)
  const show = (input: unknown, signal: AbortSignal) => {
    const q = (input as { questions: { question: string; header: string }[] }).questions
    return new Promise(resolve => {
      const d: Dialog = {
        header: q[0]!.header,
        aborted: false,
        answer: (label, more = {}) => resolve({ result: { questions: q, answers: { [q[0]!.question]: label }, ...more } } as never),
        // ui.ask reads the question's answer; the model's Compact hook reads response instead.
        other: text => resolve({ result: { questions: q, answers: q[0]!.header === 'contextmon' ? { [q[0]!.question]: text } : {}, response: text } } as never),
        fail: () => resolve({ isError: true, result: undefined, text: 'interrupted' } as never),
      }
      signal.addEventListener('abort', () => (d.aborted = true, resolve({ deny: 'cut' })))
      open.push(d)
    })
  }
  on('tool.call', { tool: 'AskUserQuestion' }, async (_$, e, next) => show(e, next.signal) as never)
  // contextmon's own dialog at a turn end.
  on('agent.call', async (_$, e, next) => ({ value: await show((e as { input: unknown }).input, next.signal) }) as never)
  return api
}

/**
 * `mock.clock` with the polls (an `every`, an `after` of 1 s or less) asked at 1 min: unslowed, a 5 min
 * advance runs past the 10 s real budget of the dialog hook beneath.
 */
export function slowPollClock(on: On) {
  const slowed = ((event: string, hook: (...a: unknown[]) => unknown) =>
    (on as unknown as (event: string, hook: unknown) => unknown)(event, ($: unknown, e: { ms: number }, next: unknown) =>
      hook($, event === 'clock.every' || (event === 'clock.after' && e.ms <= 1_000) ? { ...e, ms: Math.max(e.ms, 60_000) } : e, next),
    )) as unknown as On
  return mock.clock(slowed)
}

/** Starts an interactive session and sends 1 typed prompt. */
export async function start($: Engine, clock: { settle: () => Promise<void> }) {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.prompt.submit(typed())
  await clock.settle()
}
