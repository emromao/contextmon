export const RECOVERY_CALLS = 10

type Saved = { path: string; kind: string; left: number }

export class Recovery {
  private readonly pending = new Map<string, Saved[]>()

  cut(agent: string, path: string, kind: string): void {
    const saved = this.pending.get(agent) ?? []
    saved.push({ path, kind, left: RECOVERY_CALLS })
    this.pending.set(agent, saved)
  }

  result(agent: string): void {
    this.take(agent, item => --item.left === 0)
  }

  read(agent: string, text: string): string[] {
    return this.take(agent, item => text.includes(item.path))
  }

  private take(agent: string, match: (item: Saved) => boolean): string[] {
    const kinds: string[] = []
    const kept = this.pending.get(agent)?.filter(item => {
      if (!match(item)) return true
      kinds.push(item.kind)
      return false
    })
    if (kept?.length) this.pending.set(agent, kept)
    else this.pending.delete(agent)
    return kinds
  }
}
