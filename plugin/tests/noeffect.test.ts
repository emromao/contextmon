import { expect, test } from 'claude-code/testing'

import { DEFAULTS } from '../hooks/config'
import { notInEffect } from '../hooks/noeffect'
import { fake } from './fake'

test('only enabled cache settings warn, and only when caching is off', async () => {
  const cfg = { ...DEFAULTS, shareStartCache: true }
  for (const value of [undefined, '', '0', 'false']) {
    const { $ } = fake({ env: value === undefined ? {} : { DISABLE_PROMPT_CACHING: value } })
    expect(await notInEffect($, cfg)).toEqual([])
  }
  const { $ } = fake({ env: { DISABLE_PROMPT_CACHING: '1' } })
  expect(await notInEffect($, DEFAULTS)).toEqual([])
  expect(await notInEffect($, cfg)).toEqual(['shareStartCache: DISABLE_PROMPT_CACHING set in user settings or shell'])
  $.settings = { read: async (options?: { source?: string }) => {
    if (options?.source !== 'project') throw new Error('no layer')
    return { env: { DISABLE_PROMPT_CACHING: '1' } }
  } } as typeof $.settings
  expect(await notInEffect($, { ...cfg, shareStartParts: true })).toEqual([
    'shareStartCache: DISABLE_PROMPT_CACHING set in project', 'shareStartParts: DISABLE_PROMPT_CACHING set in project',
  ])
})

test('keepPictures with no listed tool warns while the prune is on', async () => {
  const { $ } = fake()
  const cfg = { ...DEFAULTS, keepPictures: true, keepPictureTools: ' ' }
  expect(await notInEffect($, cfg)).toEqual(['keepPictures: no tools listed'])
  expect(await notInEffect($, { ...cfg, keepPictureTools: 'mcp__a__*' })).toEqual([])
  expect(await notInEffect($, { ...cfg, pruneEnabled: false })).toEqual([])
})

test('warns only when enabled and the effective threshold reaches auto-compact', async () => {
  const { $ } = fake()
  const breakdown = { isAutoCompactEnabled: true, autoCompactThreshold: 90000 }
  $.session.usage = async opts => {
    expect(opts).toEqual({ breakdown: 'summary' })
    return { context: { window: 200000, breakdown } } as Awaited<ReturnType<typeof $.session.usage>>
  }
  expect(await notInEffect($, DEFAULTS)).toEqual(['cpcThresholdTokens: 100k tokens reaches the Claude Code auto-compact point 90k tokens, so no Compact dialog opens: raise the Claude Code auto-compact window (autoCompactWindow or /autocompact), or lower the threshold in /contextmon'])
  expect(await notInEffect($, { ...DEFAULTS, cpcEnabled: false })).toEqual([])
  breakdown.isAutoCompactEnabled = false
  expect(await notInEffect($, DEFAULTS)).toEqual([])
  breakdown.isAutoCompactEnabled = true
  breakdown.autoCompactThreshold = 110000
  expect(await notInEffect($, DEFAULTS)).toEqual([])
  $.session.usage = async () => { throw new Error('unbound') }
  expect(await notInEffect($, DEFAULTS)).toEqual([])
})
