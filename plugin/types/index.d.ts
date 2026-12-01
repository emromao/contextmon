export type AskState = 'idle' | 'off' | { armed: number }

export type StoredRun = { first: string; last: string; note: string; kept?: true; drop?: number[] }
export type Flag = { keep: number } | { inside: true }
/** stopped: no new jump (replacements go on). off: no replacement at all. */
export type StoredCut = { key: string; nth: number; kind: 'image' | 'agent' | 'skill' | 'repeat' | 'file'; note?: string; run?: string }
export type PruneState = { cuts?: StoredCut[]; runs: StoredRun[]; fails: number; flag?: Flag; stopped?: string; off?: string; restored?: string; calls?: Record<string, number> }

declare module 'claude-code' {
  interface PluginState {
    // ask, pending and gate have one member per session id each; they outlive a reload of the module.
    // ask: the compact suggestion's state; pending: a compaction waiting for the turn end; gate: the context size a Compact dialog was allowed at.
    // prune: the session's prune state, kept with the conversation as the second source when the state file is lost.
    contextmon: { ask: StateFamily<AskState>; pending: StateFamily<{ instructions?: string; tokens: number } | null>; gate: StateFamily<number | null>; prune: { id: string; state: PruneState } }
  }
}
