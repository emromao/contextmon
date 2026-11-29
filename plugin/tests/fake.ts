import type { EngineInterface } from 'claude-code'

export type Fake = { $: EngineInterface; files: Map<string, string>; runs: string[][]; events: string[]; rows: Record<string, unknown>[]; toasts: string[]; logs: string[]; clock: { ms: number }; s: { id: string } }

export function fake(o?: { files?: Record<string, string>; id?: string; writeFails?: boolean; fails?: ('read' | 'list' | 'mv')[]; listed?: string[]; env?: Record<string, string> }): Fake {
  const files = new Map(Object.entries(o?.files ?? {}))
  const runs: string[][] = []
  const events: string[] = []
  const rows: Record<string, unknown>[] = []
  const toasts: string[] = []
  const logs: string[] = []
  const clock = { ms: 1_000_000 }
  const s = { id: o?.id ?? 'ca-1' }
  const $ = {
    env: { get: async (name: string) => name === 'HOME' ? '/h' : o?.env?.[name] },
    session: { id: async () => s.id },
    clock: { now: async () => clock.ms },
    fs: {
      exists: async (path: string) => files.has(path),
      read: async (path: string) => {
        const text = files.get(path)
        if (o?.fails?.includes('read') || text === undefined) throw new Error('read failed')
        return text
      },
      write: async (path: string, text: string) => {
        if (o?.writeFails) throw new Error('write failed')
        files.set(path, text)
      },
      list: async (dir: string) => {
        if (o?.fails?.includes('list')) throw new Error('list failed')
        const prefix = dir.replace(/\/$/, '') + '/'
        const names = o?.listed ?? [...files.keys()].filter(path => path.startsWith(prefix))
          .map(path => path.slice(prefix.length)).filter(name => name && !name.includes('/'))
        return names.map(name => ({ name, kind: 'file', size: 1 }))
      },
    },
    process: {
      run: async (argv: readonly string[]) => {
        runs.push([...argv])
        if (argv[0] === 'mv') {
          if (o?.fails?.includes('mv')) return { exitCode: 1, stdout: '', stderr: 'mv failed' }
          const text = files.get(argv[3]!)
          if (text !== undefined) files.set(argv[4]!, text)
          files.delete(argv[3]!)
        }
        if (argv[0] === 'rm') files.delete(argv[3]!)
        try {
          const row = JSON.parse(argv.at(-1)!) as Record<string, unknown> | null
          if (typeof row?.event === 'string') {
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
  return { $, files, runs, events, rows, toasts, logs, clock, s }
}

/** Lets the unawaited event writes finish. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 200; i++) await Promise.resolve()
}
