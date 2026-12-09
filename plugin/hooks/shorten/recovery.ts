export const RECOVERY_CALLS = 10

type Saved = { path: string; kind: string; tokens: number; left: number }

export class Recovery {
  private readonly pending = new Map<string, Saved[]>()

  /** tokens: the full text's. */
  cut(agent: string, path: string, kind: string, tokens: number): void {
    const saved = this.pending.get(agent) ?? []
    saved.push({ path, kind, tokens, left: RECOVERY_CALLS })
    this.pending.set(agent, saved)
  }

  result(agent: string): void {
    this.take(agent, item => --item.left === 0)
  }

  read(agent: string, text: string): { kind: string; tokens: number }[] {
    return this.take(agent, item => text.includes(item.path))
  }

  private take(agent: string, match: (item: Saved) => boolean): { kind: string; tokens: number }[] {
    const kinds: { kind: string; tokens: number }[] = []
    const kept = this.pending.get(agent)?.filter(item => {
      if (!match(item)) return true
      kinds.push({ kind: item.kind, tokens: item.tokens })
      return false
    })
    if (kept?.length) this.pending.set(agent, kept)
    else this.pending.delete(agent)
    return kinds
  }
}
