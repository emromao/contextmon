import { expect, test } from 'claude-code/testing'
import type { PromptSubmitInput, PromptSubmitResult, SessionReceiveInput, SessionSendInput } from 'claude-code'

import { coldPeerIn, coldPeerOut, deliverHeld, sessionName } from '../hooks/peerguard'
import { enterMainStep } from '../hooks/cache'
import { fake, settle as settled } from './fake'

const SESSIONS = '/h/.claude/sessions'
const PEER = { name: 'peer-a', sessionId: 'p-1', status: 'idle', messagingSocketPath: '/run/u/1.sock' }
const COLD_SEED = { [SESSIONS + '/1.json']: JSON.stringify(PEER) }
const OWN_SEED = { [SESSIONS + '/0.json']: JSON.stringify({ name: 'me', sessionId: 's-1' }) }
const COLD = new Date(0).toISOString()
const WARM = new Date(7200000).toISOString()
const reply = (timestamp = COLD, model = 'claude') => JSON.stringify({ timestamp, isSidechain: false, type: 'assistant', message: { model, usage: { input_tokens: 400, cache_read_input_tokens: 170000, cache_creation_input_tokens: 10000, output_tokens: 2000 } } })

function peerEngine(seed: Record<string, string>, config = {}, row = reply(), timestamp = COLD) {
  const sends: { to: string; text: string }[] = []
  const f = fake({ id: 's-1', files: { ...seed, '/h/.claude/contextmon/config.json': JSON.stringify({ coldPeerOut: true, coldPeerIn: true, ...config }) }, answer: argv => {
    const script = argv[2] ?? ''
    if (script.includes('timestamp')) return { stdout: timestamp }
    if (script.includes('isSidechain')) return { stdout: script.includes('cache_creation') ? '{"ephemeral_1h_input_tokens":1}' : row }
    return undefined
  } })
  f.clock.ms = 7200000
  Object.assign(f.$.session, { model: async () => 'claude', usage: async () => ({ context: { tokens: 182000 } }), send: async (input: typeof sends[number]) => {
    sends.push(input)
    return { isDelivered: true }
  } })
  const run = f.$.process.run
  Object.assign(f.$.process, { run: async (argv: string[], init?: { stdin?: string }) => {
    if (init?.stdin !== undefined) f.files.set(argv[4]!, (f.files.get(argv[4]!) ?? '') + init.stdin)
    return run(argv)
  } })
  return { ...f, sends, errors: f.logs, session: f.s }
}

function send(to: string, origin: SessionSendInput['origin'] = { kind: 'model' }): SessionSendInput {
  return { to, text: 'hi', origin }
}

test('cold_peer_out_block: a send to an idle peer with a cold cache is refused with the reason and logged', async () => {
  const { $, rows } = peerEngine(COLD_SEED)
  expect(await coldPeerOut($, send('peer-a'))).toEqual({
    isDelivered: false,
    reason: "Not sent: peer-a's prompt cache is cold (TTL 1h, ~182K tokens); this message would re-cache its whole context. Do not retry. Write the result to a file or an issue, or tell your user.",
  })
  expect(rows[0]).toMatchObject({ event: 'cold-peer-out', tokens: 182_400, ttl: '1h', target: 'p-1' })
})

test('cold_peer_out_address: a uds: address and a name with a trailing ref both match the peer', async () => {
  const { $ } = peerEngine(COLD_SEED)
  expect((await coldPeerOut($, send('uds:/run/u/1.sock')))?.isDelivered).toBe(false)
  expect((await coldPeerOut($, send('peer-a [a1b2c3]')))?.isDelivered).toBe(false)
})

test('cold_peer_out_pass: warm, busy, unknown, ambiguous, plugin-origin, small, missing or bad reply, bad registry or switched Off pass', async () => {
  const pass = async (seed: Record<string, string>, e: SessionSendInput, values = {}, row = reply()) => coldPeerOut(peerEngine(seed, values, row).$, e)
  for (const row of [reply(WARM), '', '{bad', '{}', reply('bad')]) expect(await pass(COLD_SEED, send('peer-a'), {}, row)).toBe(undefined)
  expect(await pass({ [SESSIONS + '/1.json']: JSON.stringify({ ...PEER, sessionId: '../bad' }) }, send('peer-a'))).toBe(undefined)
  expect(await pass({ ...COLD_SEED, [`${SESSIONS}/1.json`]: JSON.stringify({ ...PEER, status: 'busy' }) }, send('peer-a'))).toBe(undefined)
  expect(await pass(COLD_SEED, send('worker-7'))).toBe(undefined)
  expect(await pass({ ...COLD_SEED, [`${SESSIONS}/2.json`]: JSON.stringify({ ...PEER, sessionId: 'p-2' }) }, send('peer-a'))).toBe(undefined)
  expect(await pass(COLD_SEED, send('peer-a', { kind: 'plugin', name: 'contextmon' }))).toBe(undefined)
  expect(await pass(COLD_SEED, send('peer-a'), { coldGuardMinTokens: 500_000 })).toBe(undefined)
  expect(await pass({}, send('peer-a'))).toBe(undefined)
  expect(await pass(COLD_SEED, send('peer-a'), { coldPeerOut: false })).toBe(undefined)
  // A bad registry file beside the good one is skipped.
  expect((await pass({ ...COLD_SEED, [`${SESSIONS}/3.json`]: '{bad', [`${SESSIONS}/4.json`]: '[1]' }, send('peer-a')))?.isDelivered).toBe(false)
})

test('the peer model, not this session, decides the GPT lifetime', async () => {
  const { $, rows, clock } = peerEngine(COLD_SEED, {}, reply(COLD, 'gpt-test'))
  clock.ms = 2000000
  expect((await coldPeerOut($, send('peer-a')))?.isDelivered).toBe(false)
  expect(rows[0]?.ttl).toBe('30m')
})

test('cold_peer_out_error: a broken gate logs and passes', async () => {
  const { $, errors } = peerEngine(COLD_SEED)
  Object.assign($.fs, { list: async () => { throw new Error('list down') } })
  expect(await coldPeerOut($, send('peer-a'))).toBe(undefined)
  expect(errors.some(line => line.includes('list down'))).toBe(true)
})

const INBOX = '/h/.claude/contextmon/inbox/s-1.jsonl'
const ENVELOPE = '<cross-session-message from="uds:/run/u/9.sock" from-name="sender" from-mode="bypass">\nplease look\n</cross-session-message>'
const REPLY = "[contextmon cold-hold] me's cache is cold; your message is delivered with its next prompt. Do not resend."

function receive(text: string, extra: Partial<SessionReceiveInput> = {}): SessionReceiveInput {
  return { origin: { kind: 'peer-send-message' }, text, ...extra }
}

test('cold_peer_in_hold: a cold cache holds the message in the inbox, toasts, logs and replies to from', async () => {
  const { $, files, sends, toasts, rows } = peerEngine(OWN_SEED)
  expect(await coldPeerIn($, receive(ENVELOPE))).toEqual({ consumed: `cold cache: held in ${INBOX}` })
  await settled()
  const held = JSON.parse(files.get(INBOX)!.trim()) as { time: string; text: string }
  expect(held.text).toBe(ENVELOPE)
  expect(Number.isNaN(Date.parse(held.time))).toBe(false)
  expect(toasts).toEqual(['Peer message held: cache cold. It goes in with your next prompt.'])
  expect(sends).toEqual([{ to: 'uds:/run/u/9.sock', text: REPLY }])
  expect(rows[0]).toMatchObject({ event: 'cold-peer-in', tokens: 182_000, ttl: '1h' })
})

test('cold_peer_in_reply_to: from-name when no from; no envelope or the marker: held, no reply; no own name: the receiver', async () => {
  const named = peerEngine(OWN_SEED)
  await coldPeerIn(named.$, receive('<cross-session-message from-name="sender">hi</cross-session-message>'))
  await settled()
  expect(named.sends.map(one => one.to)).toEqual(['sender'])
  for (const text of ['plain words', ENVELOPE + '[other-1 cold-hold]', `<cross-session-message from="uds:/x.sock">[contextmon cold-hold] x's cache is cold</cross-session-message>`]) {
    const quiet = peerEngine(OWN_SEED)
    expect(await coldPeerIn(quiet.$, receive(text))).toEqual({ consumed: `cold cache: held in ${INBOX}` })
    await settled()
    expect(quiet.sends).toEqual([])
    expect(JSON.parse(quiet.files.get(INBOX)!.trim()).text).toBe(text)
  }
  const nameless = peerEngine({})
  await coldPeerIn(nameless.$, receive(ENVELOPE))
  await settled()
  expect(nameless.sends.map(one => one.text)).toEqual([REPLY.replace("me's", "the receiver's")])
})

test('cold_peer_in_append_fails: a message the inbox could not take passes on, with no reply', async () => {
  const { $, sends, errors } = peerEngine(OWN_SEED)
  const run = $.process.run
  Object.assign($.process, { run: async (argv: string[], init?: { stdin?: string }) => init?.stdin ? { exitCode: 1, stderr: 'disk full' } : run(argv) })
  expect(await coldPeerIn($, receive(ENVELOPE))).toBe(undefined)
  await settled()
  expect(sends).toEqual([])
  expect(errors.some(line => line.includes('disk full'))).toBe(true)
})

test('cold_peer_in_pass: warm, an agent loop, another origin or switched Off pass', async () => {
  const pass = async (seed: Record<string, string>, e: SessionReceiveInput, values = {}, timestamp = COLD) => {
    const { $, files } = peerEngine(seed, values, reply(), timestamp)
    const result = await coldPeerIn($, e)
    expect(files.has(INBOX)).toBe(false)
    return result
  }
  expect(await pass(OWN_SEED, receive(ENVELOPE), {}, WARM)).toBe(undefined)
  expect(await pass(OWN_SEED, receive(ENVELOPE), { coldGuardMinTokens: 500000 })).toBe(undefined)
  const leave = enterMainStep(1)
  try { expect(await pass(OWN_SEED, receive(ENVELOPE))).toBe(undefined) } finally { leave() }
  expect(await pass(OWN_SEED, receive(ENVELOPE, { agentId: 'a-1' }))).toBe(undefined)
  expect(await pass(OWN_SEED, receive(ENVELOPE, { origin: { kind: 'peer', teammate: 'researcher', isVerified: true } as never }))).toBe(undefined)
  expect(await pass(OWN_SEED, receive(ENVELOPE, { origin: { kind: 'coordinator' } }))).toBe(undefined)
  expect(await pass(OWN_SEED, receive(ENVELOPE), { coldPeerIn: false })).toBe(undefined)
})

const DIR = '/h/.claude/contextmon/inbox'
const PROMPT = { text: 'go', wait: false, origin: { kind: 'task-notification' } } as PromptSubmitInput
const T1 = '2026-01-01T10:00:00.000Z'
const T2 = '2026-01-01T11:00:00.000Z'
const T3 = '2026-01-01T12:00:00.000Z'
const line = (time: string, text: string) => `${JSON.stringify({ time, text })}\n`
const note = (...held: [time: string, text: string][]) =>
  [`Held while this session's prompt cache was cold, from another Claude session, not from the user (${held.length} messages, oldest first):`, ...held.map(([time, text]) => `[${time}]\n${text}`)].join('\n\n')

/** The prompt.submit beneath contextmon: each prompt that reached it, answered by `answer`. */
function beneath(answer: (e: PromptSubmitInput) => Promise<PromptSubmitResult> = async e => ({ text: e.text })) {
  const got: PromptSubmitInput[] = []
  const next = (e: PromptSubmitInput) => {
    got.push(e)
    return answer(e)
  }
  return { got, next }
}
const inboxFiles = (files: Map<string, string>) => [...files.keys()].filter(path => path.startsWith(`${DIR}/`))

test('held_deliver: 2 held messages go in with the next prompt, oldest first, once; the file goes after the prompt went out', async () => {
  const { $, files, runs } = peerEngine({ [INBOX]: line(T1, ENVELOPE) + line(T2, 'second') })
  const claimed: string[][] = []
  const { got, next } = beneath(async e => {
    claimed.push(inboxFiles(files))
    return { text: e.text }
  })
  const e = { ...PROMPT, context: ['before'] }
  expect(await deliverHeld($, e, next)).toEqual({ text: 'go' })
  expect(got).toEqual([{ ...e, context: ['before', note([T1, ENVELOPE], [T2, 'second'])] }])
  // Claimed under another name while the prompt goes out, never deleted before.
  expect(claimed[0]!.length).toBe(1)
  expect(claimed[0]![0] === INBOX).toBe(false)
  expect(inboxFiles(files)).toEqual([])
  runs.length = 0
  await deliverHeld($, PROMPT, next)
  expect(got[1]).toEqual(PROMPT)
  expect(runs).toEqual([])
})

test('held_race: of 2 prompts at once only one carries the messages', async () => {
  const { $, files } = peerEngine({ [INBOX]: line(T1, 'one') })
  const { got, next } = beneath()
  await Promise.all([deliverHeld($, PROMPT, next), deliverHeld($, PROMPT, next)])
  expect(got.flatMap(e => e.context ?? [])).toEqual([note([T1, 'one'])])
  expect(inboxFiles(files)).toEqual([])
  // A prompt that comes while the first is still on its way does not take its claimed file for a crash leftover.
  files.set(INBOX, line(T2, 'two'))
  let release = () => {}
  const slow = beneath(e => new Promise(resolve => (release = () => resolve({ text: e.text }))))
  const first = deliverHeld($, PROMPT, slow.next)
  while (slow.got.length === 0) await settled()
  await deliverHeld($, PROMPT, next)
  expect(got[2]).toEqual(PROMPT)
  release()
  await first
  expect(slow.got[0]!.context).toEqual([note([T2, 'two'])])
})

test('held_refused: a dropped or a failed prompt gives the messages back, beside one held meanwhile', async () => {
  const { $, files } = peerEngine({ [INBOX]: line(T1, 'one') + line(T2, 'two') })
  const drop = beneath(async () => {
    files.set(INBOX, line(T3, 'three'))
    return { drop: 'no' }
  })
  expect(await deliverHeld($, PROMPT, drop.next)).toEqual({ drop: 'no' })
  expect(inboxFiles(files)).toEqual([INBOX])
  const fail = beneath(async () => {
    throw new Error('beneath')
  })
  const failed = await deliverHeld($, PROMPT, fail.next).then(() => '', (err: unknown) => String(err))
  expect(failed).toBe('Error: beneath')
  const { got, next } = beneath()
  await deliverHeld($, PROMPT, next)
  expect(got[0]!.context).toEqual([note([T1, 'one'], [T2, 'two'], [T3, 'three'])])
  expect(inboxFiles(files)).toEqual([])
})

test('held_mid_turn: a prompt typed over a running turn leaves the inbox alone; the next idle prompt delivers', async () => {
  const { $, files, runs } = peerEngine({ [INBOX]: line(T1, 'one') })
  const { got, next } = beneath()
  const e = { ...PROMPT, turnId: 't-1' }
  await deliverHeld($, e, next)
  expect(got).toEqual([e])
  expect(runs).toEqual([])
  expect(inboxFiles(files)).toEqual([INBOX])
  await deliverHeld($, PROMPT, next)
  expect(got[1]!.context).toEqual([note([T1, 'one'])])
  expect(inboxFiles(files)).toEqual([])
})

test('held_give_back_fails: the claimed file stays and the next prompt delivers it', async () => {
  const { $, files, errors } = peerEngine({ [INBOX]: line(T1, 'one') })
  const process = ($ as unknown as { process: { run: (argv: string[], init?: unknown) => Promise<unknown> } }).process
  const run = process.run
  process.run = async (argv, init) => (argv[0] === 'sh' ? { exitCode: 1, stdout: '', stderr: 'disk full' } : run(argv, init))
  await deliverHeld($, PROMPT, beneath(async () => ({ drop: 'no' })).next)
  expect(inboxFiles(files).length).toBe(1)
  expect(errors.some(text => text.includes('disk full'))).toBe(true)
  const { got, next } = beneath()
  await deliverHeld($, PROMPT, next)
  expect(got[0]!.context).toEqual([note([T1, 'one'])])
  expect(inboxFiles(files)).toEqual([])
})

test('held_leftover: a claimed file of a crashed process goes in with the next prompt; another session\'s files stay', async () => {
  const other = [`${DIR}/s-2.jsonl`, `${DIR}/s-10.claim-x.jsonl`]
  const { $, files } = peerEngine({ [INBOX]: line(T2, 'new'), [`${DIR}/s-1.claim-dead.jsonl`]: line(T1, 'old'), [other[0]!]: line(T1, 'x'), [other[1]!]: line(T1, 'y') })
  const { got, next } = beneath()
  await deliverHeld($, PROMPT, next)
  expect(got[0]!.context).toEqual([note([T1, 'old'], [T2, 'new'])])
  expect(inboxFiles(files)).toEqual(other)
})

test('held_new_id: a message held before a /clear goes in with the next session\'s prompt', async () => {
  const { $, files, session } = peerEngine(OWN_SEED)
  await coldPeerIn($, receive(ENVELOPE))
  session.id = 's-9'
  const { got, next } = beneath()
  await deliverHeld($, PROMPT, next)
  expect(got[0]!.context?.[0]).toContain(ENVELOPE)
  expect(inboxFiles(files)).toEqual([])
})

test('held_bad: a bad line is skipped and logged once; a broken file system lets the prompt out as it came', async () => {
  const bad = (errors: string[]) => errors.filter(text => text.includes('bad line')).length
  const { $, files, errors } = peerEngine({ [INBOX]: `{bad\n[1]\n${line(T1, 'one')}` })
  await deliverHeld($, PROMPT, beneath(async () => ({ drop: 'no' })).next)
  const { got, next } = beneath()
  await deliverHeld($, PROMPT, next)
  expect(got[0]!.context).toEqual([note([T1, 'one'])])
  expect(bad(errors)).toBe(1)
  files.set(INBOX, 'null\n')
  await deliverHeld($, PROMPT, next)
  expect(got[1]).toEqual(PROMPT)
  expect(inboxFiles(files)).toEqual([])
  files.set(INBOX, line(T1, 'one'))
  ;($ as unknown as { fs: { list: () => Promise<never> } }).fs.list = async () => {
    throw new Error('list down')
  }
  await deliverHeld($, PROMPT, next)
  expect(got[2]).toEqual(PROMPT)
  expect(errors.some(text => text.includes('list down'))).toBe(true)
  expect(files.has(INBOX)).toBe(true)
})

test('held_wired: contextmon\'s own prompt.submit hook delivers', async ($, on) => {
  const { $: fake, files } = peerEngine({ [INBOX]: line(T1, 'one') }, { coldPeerIn: false, coldPeerOut: false })
  const contexts: unknown[] = []
  const value = async (got: Promise<unknown>) => ({ value: await got }) as never
  on('env.get', (_, e) => value(fake.env.get(e.name)))
  on('session.id', () => value(fake.session.id()))
  on('fs.exists', (_, e) => value(fake.fs.exists(e.path)))
  on('fs.read', (_, e) => value(fake.fs.read(e.path) as Promise<unknown>))
  on('fs.rename', (_, e) => value(fake.fs.rename(e.from, e.to)))
  on('fs.list', (_, e) => value(fake.fs.list(e.path)))
  on('process.run', (_, e) => value(fake.process.run(e.argv, e.init)))
  on('ui.log', () => ({ value: undefined }) as never)
  on('prompt.submit', (_, e) => {
    contexts.push(e.context)
    return { text: e.text }
  })
  await $.prompt.submit({ ...PROMPT })
  expect(contexts).toEqual([[note([T1, 'one'])]])
  expect(inboxFiles(files)).toEqual([])
})

test("the agent name is the newest updatedAt's for the session id, '' when none", () => {
  const files = [
    { sessionId: 's1', name: 'old', updatedAt: 5 },
    { sessionId: 's1', name: 'new', updatedAt: 9 },
    { sessionId: 's2', name: 'other', updatedAt: 99 },
    { name: 'no id', updatedAt: 100 },
  ]
  expect(sessionName(files, 's1')).toBe('new')
  expect(sessionName([], 's1')).toBe('')
  expect(sessionName(files, 's3')).toBe('')
})
