/** armed: the context tokens at the last reminder line; ended: a main turn ended since that line. */
export type AskState = 'idle' | 'off' | { armed: number; ended?: true }

/** ids: the run's last tool calls, in order, for a body that lost `last`; absent in a run stored before 0.6.75. */
export type StoredRun = { first: string; last: string; ids?: string[]; note: string; copies?: number; kept?: true; drop?: number[] }
export type Flag = { keep: number } | { inside: true }
export type StoredCut = { key: string; nth: number; kind: 'image' | 'agent' | 'skill' | 'repeat' | 'file'; note?: string; run?: string; sum?: string }
/** sent, removed, over and agent count tokens; cost, gain, loss, rewrite, rerun, shared and avoided count weighted tokens; steps counts priced requests. */
export type Saved = { held: number; alias: number; aliasLine: number; aliasTokens: number; shared: number; sent: number; removed: number; over: number; agent: number; rewrite: number; rerun: number; avoided: number; cost: number; gain: number; loss: number; steps: number; plain: number; plainCut: number; plainOver: number; handoff: number; handoffBack: number }
export type SavedFile = Saved & { v?: 4; sub?: Saved; by?: Record<string, number> }
// main and sub sum only the files with the split; split counts their days.
export type SavedSpan = { span: number; days: number; plainDays: number; total: Saved; split: number; main: Saved; sub: Saved; by: Record<string, number> }
/** The settings pane's values: the config file and the session's status, as last read. stops: the sessions whose prune stopped by itself in the last 7 days. */
export type PanelView = { hints: Record<string, string>; cfg: Record<string, boolean | number | string>; seen: number; off?: string; stops?: { sessions: number; reason: string }; time: { count: number; p95Ms: number }; open?: string; saved?: SavedSpan[] }
/** stopped: no new jump (replacements go on). off: no replacement at all. */
export type PruneState = { cuts?: StoredCut[]; runs: StoredRun[]; fails: number; flag?: Flag; stopped?: string; off?: string; restored?: string; calls?: Record<string, number> }

declare module 'claude-code' {
  interface PluginState {
    // ask, pending, gate and asked have one member per session id each; they outlive a reload of the module.
    // ask: the compact suggestion's state; pending: a compaction waiting for the turn end; gate: the context size a Compact dialog was allowed at, 'compacted' after a compaction until the new size is marked; asked: the context size at the last Compact dialog, 'compacted' as for gate, null under the threshold.
    // prune: the session's prune state, kept with the conversation as the second source when the state file is lost.
    // panel: what the settings pane draws, reread on open, on each change and at each turn end; open: the setting whose option list is open.
    contextmon: { ask: StateFamily<AskState>; pending: StateFamily<{ instructions?: string; tokens: number } | null>; gate: StateFamily<number | 'compacted' | null>; asked: StateFamily<number | 'compacted' | null>; prune: { id: string; state: PruneState }; panel: Shaped<PanelView | null> }
  }
}
