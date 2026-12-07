import type { Config } from '../config'

export type ShortenOptions = {
  minGain: number
  structured: boolean; jsonMinify: boolean; jsonTable: boolean
  wrappers: readonly string[]
}

export function optionsOf(cfg: Config): ShortenOptions {
  return {
    minGain: cfg.shortenMinGain,
    jsonMinify: cfg.shortenJson, jsonTable: cfg.shortenJsonTable,
    structured: cfg.shortenJson || cfg.shortenJsonTable,
    wrappers: [],
  }
}
