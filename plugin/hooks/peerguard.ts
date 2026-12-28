import type { EngineInterface, On, PromptSubmitInput, PromptSubmitResult, SessionReceiveInput, SessionReceiveResult, SessionSendInput, SessionSendResult } from 'claude-code'

import { lastRequestMs, mainStep, transcriptTtl } from './cache'
import { ownColdFacts, REPLIES, SESSION_ID } from './coldguard'
import { claudeDir, readConfig, RUN } from './config'
import { logError, logEvent } from './events'
import { TTL_MS } from './rules'
import { isGpt } from './saved'

// The inbox files this process still owes a prompt: held under an earlier session id (a /clear, a resume), or a
// claimed file whose messages could not go back.
const owed = new Set<string>()
// The files claimed by a prompt of this process: no crash leftovers.
const claimed = new Set<string>()
// This process's inbox steps, one after another: a claim never lands inside an append.
let inboxQueue: Promise<unknown> = Promise.resolve()

function queued<T>(step: () => Promise<T>): Promise<T> {
  const run = inboxQueue.then(step)
  inboxQueue = run.catch(() => undefined)
  return run
}

/** This session's name in Claude Code's process registry: the newest updatedAt's for `id`, '' when none. */
export function sessionName(files: SessionFile[], id: string): string {
  let best = ''
  let bestAt = -1
  for (const file of files) {
    if (file.sessionId !== id) continue
    const at = typeof file.updatedAt === 'number' ? file.updatedAt : 0
    if (at > bestAt) {
      bestAt = at
      best = typeof file.name === 'string' ? file.name : ''
    }
  }
  return best
}

/** The in block's reply marker: a message carrying it is never replied to, so two cold sessions do not loop. */
const HOLD_MARKER = '[contextmon cold-hold]'

/** One entry of <claude dir>/sessions/<pid>.json, Claude Code's process registry, as far as contextmon reads it. */
type SessionFile = { name?: unknown; sessionId?: unknown; status?: unknown; messagingSocketPath?: unknown; updatedAt?: unknown }

/** Every readable object in <claude dir>/sessions/*.json; an unreadable or bad file is skipped. */
async function readSessions($: EngineInterface, claude: string): Promise<SessionFile[]> {
  const dir = `${claude}/sessions`
  const entries = await $.fs.list(dir)
  // Only the .json files: the folder also holds each process's .key file.
  const files = await Promise.all(
    entries
      .filter(entry => entry.kind === 'file' && entry.name.endsWith('.json'))
      .map(entry =>
        $.fs
          .read(`${dir}/${entry.name}`)
          .then(text => JSON.parse(text) as unknown)
          .catch(error => logError($, `contextmon: session registry: ${error}`)),
      ),
  )
  return files.filter((file): file is SessionFile => typeof file === 'object' && file !== null && !Array.isArray(file))
}

/** The one session `to` names (a name, with a trailing ` [ref]` stripped, or `uds:<socket>`); none for no match or several. */
function peerTarget(to: string, files: SessionFile[]): SessionFile & { sessionId: string } | undefined {
  const bare = to.replace(/ \[\w+\]$/, '')
  const hits = files.filter(
    file => typeof file.sessionId === 'string' && ((typeof file.name === 'string' && file.name === bare) || (typeof file.messagingSocketPath === 'string' && `uds:${file.messagingSocketPath}` === bare)),
  )
  return hits.length === 1 ? (hits[0] as SessionFile & { sessionId: string }) : undefined
}

// shortcut: a peer that compacted after its last reply counts its old context.
async function peerColdFacts($: EngineInterface, dir: string, id: string, minimum: number) {
  if (!SESSION_ID.test(id)) return
  const { stdout, exitCode } = await $.process.run(['sh', '-c', REPLIES + ' | tail -n 1', 'sh', dir, id], RUN)
  if (exitCode !== 0) throw new Error(`transcript read exited ${exitCode}`)
  if (!stdout.trim()) return
  const row = JSON.parse(stdout)
  const { model, usage } = row?.message ?? {}
  if (row?.isSidechain !== false || row.type !== 'assistant' || typeof model !== 'string' || !model || model === '<synthetic>' || typeof row.timestamp !== 'string' || !usage) return
  const last = Date.parse(row.timestamp)
  if (!Number.isFinite(last)) return
  const counts = [usage.input_tokens, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0, usage.output_tokens]
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) return
  const tokens = counts.reduce((sum, n) => sum + n, 0)
  if (tokens < minimum) return
  const ttl = isGpt(model) ? '30m' : await transcriptTtl($, id)
  if (await $.clock.now() - last <= TTL_MS[ttl]) return
  return { tokens, ttl }
}

export async function coldPeerOut($: EngineInterface, e: SessionSendInput): Promise<SessionSendResult | undefined> {
  if (e.origin.kind !== 'model') return
  try {
    const cfg = await readConfig($)
    if (!cfg.coldPeerOut) return
    const claude = await claudeDir($)
    const target = peerTarget(e.to, await readSessions($, claude))
    if (!target || target.status === 'busy') return
    const facts = await peerColdFacts($, claude, target.sessionId, cfg.coldGuardMinTokens)
    if (!facts) return
    await logEvent($, 'cold-peer-out', facts.tokens, undefined, undefined, { ttl: facts.ttl, target: target.sessionId })
    const name = typeof target.name === 'string' ? target.name : e.to
    return {
      isDelivered: false,
      reason: `Not sent: ${name}'s prompt cache is cold (TTL ${facts.ttl}, ~${Math.round(facts.tokens / 1000)}K tokens); this message would re-cache its whole context. Do not retry. Write the result to a file or an issue, or tell your user.`,
    }
  } catch (err) {
    logError($, `contextmon: the cold peer block out: ${err}`)
    return undefined
  }
}

async function appendLine($: EngineInterface, file: string, stdin: string): Promise<void> {
  const script = 'umask 077 && mkdir -p -- "${1%/*}" && cat >> "$1"'
  const result = await $.process.run(['sh', '-c', script, 'sh', file], { ...RUN, stdin })
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `append exited ${result.exitCode}`)
}

type HeldMessage = { time: string; text: string }
type Held = { inbox: string; files: string[]; messages: HeldMessage[] }

/** A held file's messages; its bad lines are skipped, said once per file. */
function parseHeld($: EngineInterface, file: string, text: string): HeldMessage[] {
  const messages: HeldMessage[] = []
  let bad = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let raw: Partial<Record<keyof HeldMessage, unknown>> | null = null
    try {
      raw = JSON.parse(line)
    } catch {
      // Counted below.
    }
    if (typeof raw?.time === 'string' && typeof raw.text === 'string') messages.push({ time: raw.time, text: raw.text })
    else bad += 1
  }
  if (bad > 0) logError($, `contextmon: the held peer messages: ${bad} bad line(s) skipped in ${file}`)
  return messages
}

/**
 * Claims this session's held files, each renamed first so no other prompt or process reads it too: the inbox file,
 * a crashed process's claimed file, and what this process owes. None without a file; a file that fails stays for the next prompt.
 */
async function claimHeld($: EngineInterface): Promise<Held | undefined> {
  const dir = `${await claudeDir($)}/contextmon/inbox`
  if (!(await $.fs.exists(dir))) return undefined
  const id = await $.session.id()
  if (!SESSION_ID.test(id)) throw new Error('invalid session id')
  const inbox = `${dir}/${id}.jsonl`
  // shortcut: with 1 session open in 2 processes, the other's claimed file passes for a crash leftover while its prompt goes out; put an owner in the name when that bites.
  const files = (await $.fs.list(dir))
    .filter(entry => entry.kind === 'file')
    .map(entry => `${dir}/${entry.name}`)
    .filter(file => !claimed.has(file) && (file === inbox || file.startsWith(`${dir}/${id}.claim-`) || owed.has(file)))
  const held: Held = { inbox, files: [], messages: [] }
  for (const file of files) {
    try {
      // .jsonl: the 30-day cleanup finds a claimed file too.
      const mine = `${dir}/${id}.claim-${crypto.randomUUID()}.jsonl`
      try {
        await $.fs.rename(file, mine)
      } catch (err) {
        if (await $.fs.exists(file)) throw err
        owed.delete(file)
        continue
      }
      owed.delete(file)
      owed.add(mine)
      held.messages.push(...parseHeld($, mine, await $.fs.read(mine)))
      owed.delete(mine)
      claimed.add(mine)
      held.files.push(mine)
    } catch (err) {
      logError($, `contextmon: the held peer messages: ${file}: ${err}`)
    }
  }
  held.messages.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
  return held.files.length === 0 ? undefined : held
}

/** Deletes the claimed files; one that stays is never delivered again by this process. */
async function dropClaimed($: EngineInterface, held: Held): Promise<void> {
  const rm = await $.process.run(['rm', '-f', '--', ...held.files], RUN)
  if (rm.exitCode !== 0) throw new Error(rm.stderr.trim() || `rm: exit code ${rm.exitCode}`)
  for (const file of held.files) claimed.delete(file)
}

/** Puts a refused prompt's messages back in the inbox file, after any held meanwhile; when that fails the claimed files stay for the next prompt. */
async function giveBack($: EngineInterface, held: Held): Promise<void> {
  try {
    await appendLine($, held.inbox, held.messages.map(one => `${JSON.stringify(one)}\n`).join(''))
  } catch (err) {
    for (const file of held.files) {
      claimed.delete(file)
      owed.add(file)
    }
    throw err
  }
  owed.add(held.inbox)
  await dropClaimed($, held)
}

/**
 * For every `prompt.submit` that goes out: `next`, with the held peer messages in the context of a prompt that starts
 * its own turn. They are deleted once the prompt entered, and go back when it was refused. A failure here is logged, and
 * the prompt goes out as it came.
 * shortcut: Esc before the first reply pulls the prompt back, and the messages are only in that 1 request; keep the claimed files until the first reply when that bites.
 */
export async function deliverHeld($: EngineInterface, e: PromptSubmitInput, next: (e: PromptSubmitInput) => Promise<PromptSubmitResult>): Promise<PromptSubmitResult> {
  // Queued behind the running turn: the user can still pull it back (Up), and its context is then lost.
  if (e.turnId !== undefined) return next(e)
  const failed = (err: unknown) => logError($, `contextmon: the held peer messages: ${err}`)
  const held = await queued(() => claimHeld($)).catch((err: unknown) => {
    failed(err)
    return undefined
  })
  if (held === undefined) return next(e)
  // Bad lines alone: nothing to deliver.
  if (held.messages.length === 0) {
    await queued(() => dropClaimed($, held)).catch(failed)
    return next(e)
  }
  const lead = `Held while this session's prompt cache was cold, from another Claude session, not from the user (${held.messages.length} messages, oldest first):`
  const note = [lead, ...held.messages.map(one => `[${one.time}]\n${one.text}`)].join('\n\n')
  let entered = false
  try {
    const result = await next({ ...e, context: [...(e.context ?? []), note] })
    entered = result.drop === undefined
    return result
  } finally {
    await queued(() => (entered ? dropClaimed($, held) : giveBack($, held))).catch(failed)
  }
}

/** Whom to answer a held message: the envelope's `from`, else its `from-name`; none without an envelope. */
function replyTo(text: string): string | undefined {
  const tag = /<cross-session-message\s[^>]*>/.exec(text)?.[0]
  if (tag === undefined) return undefined
  return /\sfrom="([^"]+)"/.exec(tag)?.[1] ?? /\sfrom-name="([^"]+)"/.exec(tag)?.[1]
}

/**
 * For `session.receive`: when the switch is On and a peer session's message reaches this main
 * conversation while its cache is cold over the bar, holds it in <claude dir>/contextmon/inbox and
 * tells the sender; otherwise, or when the inbox cannot take it, none (pass).
 */
export async function coldPeerIn($: EngineInterface, e: SessionReceiveInput): Promise<SessionReceiveResult | undefined> {
  // A cross-session message: `peer` (another session's model) or `peer-send-message`; a team mailbox `peer` carries `teammate`.
  const peer = e.origin.kind === 'peer-send-message' || (e.origin.kind === 'peer' && !('teammate' in e.origin))
  if (!peer || e.agentId !== undefined || mainStep().inFlight > 0) return
  const cfg = await readConfig($)
  if (!cfg.coldPeerIn) return
  const facts = await ownColdFacts($, cfg.coldGuardMinTokens, lastRequestMs())
  if (!facts) return
  const [claude, id] = await Promise.all([claudeDir($), $.session.id()])
  if (!SESSION_ID.test(id)) throw new Error('invalid session id')
  const file = `${claude}/contextmon/inbox/${id}.jsonl`
  try {
    await queued(() => appendLine($, file, `${JSON.stringify({ time: new Date().toISOString(), text: e.text })}\n`))
    owed.add(file)
  } catch (err) {
    logError($, `contextmon: could not hold a peer message: ${err}`)
    return
  }
  $.ui.toast('Peer message held: cache cold. It goes in with your next prompt.')
  await logEvent($, 'cold-peer-in', facts.tokens, undefined, undefined, { ttl: facts.ttl })
  const to = /\[[\w-]+ cold-hold\]/.test(e.text) ? undefined : replyTo(e.text)
  if (to === undefined) {
    $.ui.log('contextmon: the cold peer block in held a message with no sender to tell', { to: 'debug' })
  } else {
    // Not awaited: the reply must not hold up the delivery hook; its failure is only logged.
    void (async () => {
      const name = sessionName(await readSessions($, claude), id) || 'the receiver'
      const sent = await $.session.send({ to, text: `${HOLD_MARKER} ${name}'s cache is cold; your message is delivered with its next prompt. Do not resend.` })
      if (!sent.isDelivered) logError($, `contextmon: the cold peer block in's reply: ${sent.reason}`)
    })().catch((err: unknown) => logError($, `contextmon: the cold peer block in's reply: ${err}`))
  }
  return { consumed: `cold cache: held in ${file}` }
}

export function registerPeerGuard(on: On): void {
  on('session.send', async ($, e, next) => (await coldPeerOut($, e)) ?? next(e))
  on('session.receive', async ($, e, next) => {
    const held = await coldPeerIn($, e).catch(error => void logError($, `contextmon: cold peer in: ${error}`))
    return held ?? next(e)
  })
  on('prompt.submit', deliverHeld)
}
