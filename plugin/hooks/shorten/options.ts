import type { Config } from '../config'

export const COMMAND_FAMILIES: readonly string[] = ['git-log', 'git-diff', 'git-net', 'pytest', 'ansible', 'logs', 'install']

export type ShortenOptions = {
  minGain: number; skipFailed: boolean; skipFileViews: boolean; keepErrors: boolean; lineClip: number
  outline: boolean; generic: boolean; grep: boolean; structured: boolean; jsonMinify: boolean; jsonTable: boolean
  logs: boolean; logLines: number; logGzip: boolean; logFileViews: boolean
  diffs: boolean; diffContext: number; paths: boolean
  commands: boolean; commandFamilies: readonly string[]; wrappers: readonly string[]
}

export function optionsOf(cfg: Config): ShortenOptions {
  return {
    minGain: cfg.shortenMinGainPercent, skipFailed: true, skipFileViews: true, keepErrors: true, lineClip: 400,
    jsonMinify: cfg.shortenJson, jsonTable: cfg.shortenJsonTable, outline: cfg.shortenOutline,
    structured: cfg.shortenJson || cfg.shortenJsonTable || cfg.shortenOutline,
    paths: cfg.shortenPaths, logs: cfg.shortenLogs, diffs: cfg.shortenDiffs, grep: cfg.shortenGrep, generic: cfg.shortenGeneric,
    logLines: 100, logGzip: true, logFileViews: true, diffContext: 2,
    commands: cfg.shortenCommands, commandFamilies: COMMAND_FAMILIES, wrappers: [],
  }
}
