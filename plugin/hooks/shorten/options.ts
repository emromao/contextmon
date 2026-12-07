import type { Config } from '../config'

export const COMMAND_FAMILIES: readonly string[] = ['git-log', 'git-diff', 'git-net', 'pytest', 'ansible', 'logs', 'install']

export type ShortenOptions = {
  minGain: number; skipFailed: boolean; skipFileViews: boolean; lineClip: number
  structured: boolean; jsonMinify: boolean; jsonTable: boolean
  logs: boolean; logLines: number; logGzip: boolean; logFileViews: boolean
  diffContext: number; paths: boolean
  commands: boolean; commandFamilies: readonly string[]; wrappers: readonly string[]
}

export function optionsOf(cfg: Config): ShortenOptions {
  return {
    minGain: cfg.shortenMinGain, skipFailed: true, skipFileViews: true, lineClip: 400,
    jsonMinify: cfg.shortenJson, jsonTable: cfg.shortenJsonTable,
    structured: cfg.shortenJson || cfg.shortenJsonTable,
    paths: cfg.shortenPaths, logs: cfg.shortenLogs,
    logLines: 100, logGzip: true, logFileViews: true, diffContext: 2,
    commands: cfg.shortenCommands, commandFamilies: COMMAND_FAMILIES, wrappers: [],
  }
}
