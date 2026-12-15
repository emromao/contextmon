import type { PromptSubmitInput } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { coldGuard } from '../hooks/coldguard'
import { checked } from '../hooks/config'
import { fake, settle } from './fake'

const prompt = { text: 'hello', origin: { kind: 'composer' } } as PromptSubmitInput
const drop = { drop: 'Not sent: the cache is cold. Your text is back in the prompt.' }

async function submit(o: { last?: number; model?: string; now?: number; timestamp?: string; tokens?: number; on?: boolean; answer?: string; prompt?: Partial<PromptSubmitInput> } = {}) {
  const f = fake({ files: { '/h/.claude/contextmon/config.json': JSON.stringify({ coldGuard: o.on ?? true }) }, answer: argv => argv[2]?.includes('timestamp') ? { stdout: o.timestamp ?? '' } : undefined })
  if (o.now !== undefined) f.clock.ms = o.now
  const asks: unknown[][] = []
  Object.assign(f.$.session, { model: async () => o.model, usage: async () => ({ context: { tokens: o.tokens ?? 100000 } }) })
  Object.assign(f.$.ui, { ask: async (...args: unknown[]) => { asks.push(args); if (o.answer === 'reject') throw Error('closed'); return o.answer ?? 'Send' } })
  const result = await coldGuard(f.$, { ...prompt, ...o.prompt }, o.last)
  await settle()
  return { result, asks, events: f.rows.map(r => [r.event, r.tokens, r.reason, r.ttl]) }
}

test('cold guard passes without asking when warm, below threshold, off, not idle, or missing a timestamp', async () => {
  for (const opts of [{ last: 999999 }, { last: 700000 }, { last: 0, tokens: 99999 }, { last: 0, on: false }, {}, { timestamp: 'bad' }, ...[{ isMeta: true }, { turnId: 'one' }, { command: 'help' }].map(prompt => ({ last: 0, prompt: prompt as Partial<PromptSubmitInput> }))]) {
    expect(await submit(opts)).toEqual({ result: undefined, asks: [], events: [] })
  }
})

test('cold guard records send, cancel or ask error; resumed sessions use the transcript timestamp', async () => {
  const question = 'Cache cold (TTL 5m): this send re-caches ~100K tokens. Send it?'
  for (const [answer, reason] of [['Send', 'send'], ['Cancel', 'cancel'], ['reject', 'error']] as const) {
    const attachment = reason === 'cancel'
    expect(await submit({ answer, ...(attachment ? { last: 0, prompt: { attachments: [{}] as never } } : { timestamp: new Date(0).toISOString() }) })).toEqual({
      asks: [[question, ['Send', attachment ? 'Cancel (attachments are lost)' : 'Cancel']]], result: reason === 'cancel' ? drop : undefined, events: [['cold-ask', 100000, reason, '5m']],
    })
  }
})

test('cold guard asks only after the GPT cache expires', async () => {
  const session = { model: 'gpt-6.3-astra', last: 0 }
  expect((await submit({ ...session, now: 10 * 60_000 })).asks).toEqual([])
  expect((await submit({ ...session, now: 31 * 60_000 })).asks).toEqual([['Cache cold (TTL 30m): this send re-caches ~100K tokens. Send it?', ['Send', 'Cancel']]])
})

test('cold guard threshold uses the checked config range', () => {
  expect(checked('coldGuardMinTokens', 5000)).toBeUndefined()
  expect(checked('coldGuardMinTokens', 100000)).toBe(100000)
})
