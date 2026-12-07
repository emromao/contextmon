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
