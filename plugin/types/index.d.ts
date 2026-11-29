export type AskState = 'idle' | 'off' | { armed: number }

declare module 'claude-code' {
  interface PluginState {
    // One member per session id each; they outlive a reload of the module.
    // ask: the compact suggestion's state; pending: a compaction waiting for the turn end; gate: the context size a Compact dialog was allowed at.
    contextmon: { ask: StateFamily<AskState>; pending: StateFamily<{ instructions?: string; tokens: number } | null>; gate: StateFamily<number | null> }
  }
}
