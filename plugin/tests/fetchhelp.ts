import type { HookFor, On } from 'claude-code'
import { test } from 'claude-code/testing'

import type { Block, BodyMessage } from '../hooks/body'
import { enterMainStep } from '../hooks/cache'
import { handleFetch, resetFetch } from '../hooks/fetchflow'
import { registerPictures } from '../hooks/pictures'
import { dropMemory } from '../hooks/prunestate'
import { fake, settle, type Fake } from './fake'

export const u = (text: string): BodyMessage => ({ role: 'user', content: [{ type: 'text', text }] })
export const a = (text: string): BodyMessage => ({ role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text }] })
export const call = (id: string, say = ''): BodyMessage => ({ role: 'assistant', content: [...(say ? [{ type: 'text', text: say }] : []), { type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] })
export const res = (id: string, own = ''): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'out ' + id }] }, ...(own ? [{ type: 'text', text: own }] : [])] })
export const sys = (text = 'note'): BodyMessage => ({ role: 'system', content: text })
export const tcall = (id: string): BodyMessage => ({ role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, ...call(id).content] as Block[] })
export const picture = (n: number) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD'.repeat(50) + String(1000 + n) } })
export const shot = (id: string, n: number): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [picture(n)] }] })
export const MARK = { type: 'ephemeral', ttl: '1h' }
export const DIR = '/h/.claude/contextmon/prune/ca-1'
export const STATE = DIR + '/state.json'
export const P1 = DIR + '/p1.md'
export const ORIGIN = { plugin: 'engine' }
export const URL = 'https://api.example/v1/messages?beta=true'

export type FetchEvent = { url: string; init: { method: string; headers: { a: string }; body: string | { base64: string } } }
export const sent: FetchEvent[] = []
export const given: FetchEvent[] = []
export const filed: { file: boolean; state: string | undefined }[] = []
export const answers: number[] = []

function markedBody(messages: BodyMessage[], text: string, mark: { type: string; ttl?: string } = MARK): string {
  const last = messages.at(-1)!
  const blocks = last.content as Block[]
  const marked = { ...last, content: [...blocks.slice(0, -1), { ...blocks.at(-1)!, cache_control: mark }] }
  return JSON.stringify({ model: 'm', system: [{ type: 'text', text, cache_control: mark }], messages: [...messages.slice(0, -1), marked] })
}

export const bodyOf = (messages: BodyMessage[], mark: { type: string; ttl?: string } = MARK): string => markedBody(messages, 'x; cc_turn_origin=human;', mark)
export const subBodyOf = (messages: BodyMessage[]): string => markedBody(messages, 'x; cc_is_subagent=true;')
export const plainBodyOf = (messages: BodyMessage[]): string => markedBody(messages, 's')

export function eventOf(body: FetchEvent['init']['body']): FetchEvent {
  return { url: URL, init: { method: 'POST', headers: { a: 'b' }, body } }
}

export function dispatch(f: Fake, event: FetchEvent, origin = ORIGIN, aborted = false) {
  given.push(event)
  const next = async (e: FetchEvent) => {
    sent.push(e)
    filed.push({ file: f.files.has(P1), state: f.files.get(STATE) })
    return { value: { status: answers.shift() ?? 200 } }
  }
  return handleFetch(f.$, event, origin, Object.assign(next, aborted ? { signal: { aborted: true } } : {}))
}

export async function send(f: Fake, messages: BodyMessage[], o: { main: boolean; step?: number; aborted?: boolean } = { main: true }) {
  const leave = o.main ? enterMainStep(o.step ?? messages.length) : undefined
  try {
    return await dispatch(f, eventOf(bodyOf(messages)), ORIGIN, o.aborted)
  } finally {
    leave?.()
  }
}

/** Raises the picture hook for a call of `tool` that answers `result`. */
export async function toolCall(f: Fake, result: unknown, tool = 'mcp__shots__take'): Promise<unknown> {
  let hook!: HookFor<'tool.call'>
  registerPictures(((_event: string, _match: unknown, fn: never) => { hook = fn }) as unknown as On)
  return hook(f.$, { tool, tool_use_id: 't' } as never, (async () => result) as never)
}

export const out = () => JSON.parse(sent.at(-1)!.init.body as string)
export function strip(message: BodyMessage): BodyMessage {
  return Array.isArray(message.content)
    ? { ...message, content: message.content.map(({ cache_control: _, ...block }) => block) }
    : message
}

export function fetchTest(name: string, run: (f: Fake) => Promise<void>, options?: Parameters<typeof fake>[0]) {
  test(name, async () => {
    dropMemory()
    resetFetch()
    sent.length = given.length = filed.length = answers.length = 0
    await run(fake(options))
    await settle()
  })
}
