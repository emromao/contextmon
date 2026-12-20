import type { EngineInterface } from 'claude-code'

import { dropConfig } from '../hooks/config'

export type Fake = { $: EngineInterface; kept: unknown[][]; files: Map<string, string>; runs: string[][]; events: string[]; rows: Record<string, unknown>[]; diag: Record<string, unknown>[]; toasts: string[]; logs: string[]; clock: { ms: number }; s: { id: string } }

export function fake(o?: { files?: Record<string, string>; id?: string; writeFails?: boolean | string; listFails?: string; fails?: ('read' | 'list' | 'rename')[]; listed?: string[]; env?: Record<string, string>; info?: Record<string, unknown>; answer?: (argv: readonly string[]) => { exitCode?: number; stdout?: string } | undefined }): Fake {
  // Each fake is its own machine: what the hooks read from the fake before is gone.
  dropConfig()
  const files = new Map(Object.entries(o?.files ?? {}))
  const runs: string[][] = []
  const events: string[] = []
  const rows: Record<string, unknown>[] = []
  // The diagnostic prune-gate rows, kept apart so that rows holds the decisions.
  const diag: Record<string, unknown>[] = []
  const toasts: string[] = []
  const logs: string[] = []
  const clock = { ms: 1_000_000 }
  const s = { id: o?.id ?? 'ca-1' }
  const kept: unknown[][] = []
  const $ = {
    state: {
      // Each value under its own ref: the settings pane keeps its view beside the prune state.
      get: async (ref: unknown) => ({ value: kept.findLast(args => JSON.stringify(args[0]) === JSON.stringify(ref))?.[1] }),
      set: async (...args: unknown[]) => { kept.push(args); return { isSet: true, version: kept.length } },
    },
    env: { get: async (name: string) => name === 'HOME' ? '/h' : o?.env?.[name] },
    session: { id: async () => s.id, info: async () => o?.info ?? {}, messages: async () => [] },
    clock: { now: async () => clock.ms },
    fs: {
      exists: async (path: string) => files.has(path) || [...files.keys()].some(file => file.startsWith(path + '/')),
      read: async (path: string) => {
        const text = files.get(path)
        if (o?.fails?.includes('read') || text === undefined) throw new Error('read failed')
        return text
      },
      write: async (path: string, text: string, opts?: { ifVersion?: number }) => {
        if (o?.writeFails === true || o?.writeFails === path) throw new Error('write failed')
        // An exclusive create: an existing file keeps its content.
        if (opts?.ifVersion === 0 && files.has(path)) return { isSet: false, version: 1 }
        files.set(path, text)
        return opts ? { isSet: true, version: 1 } : undefined
      },
      rename: async (from: string, to: string) => {
        runs.push(['rename', from, to])
        const text = files.get(from)
        if (text === undefined || o?.fails?.includes('rename')) throw new Error('rename failed')
        files.delete(from)
        files.set(to, text)
      },
      remove: async (path: string) => {
        if (!files.delete(path)) throw new Error('remove failed')
      },
      list: async (dir: string) => {
        if (o?.listFails === dir || o?.fails?.includes('list')) throw new Error('list failed')
        const prefix = dir.replace(/\/$/, '') + '/'
        const names = o?.listed ?? [...files.keys()].filter(path => path.startsWith(prefix))
          .map(path => path.slice(prefix.length)).filter(name => name && !name.includes('/'))
        return names.map(name => ({ name, kind: 'file', size: 1 }))
      },
    },
    process: {
      run: async (argv: readonly string[]) => {
        runs.push([...argv])
        const answer = o?.answer?.(argv)
        if (answer) return { exitCode: answer.exitCode ?? 0, stdout: answer.stdout ?? '', stderr: answer.exitCode ? 'failed' : '' }
        if (argv[0] === 'rm') for (const path of argv.slice(3)) files.delete(path)
        try {
          const row = JSON.parse(argv.at(-1)!) as Record<string, unknown> | null
          if (row?.event === 'prune-gate') diag.push(row)
          else if (typeof row?.event === 'string') {
            events.push(row.event)
            rows.push(row)
          }
        } catch {
          // Most commands do not carry events.
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    },
    ui: {
      toast: (text: string) => { toasts.push(text) },
      log: (text: string, opts?: { to?: string }) => { if (opts?.to === 'debug') logs.push(text) },
    },
  } as unknown as EngineInterface
  return { $, kept, files, runs, events, rows, diag, toasts, logs, clock, s }
}

/** Lets the unawaited event writes finish. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 200; i++) await Promise.resolve()
}
