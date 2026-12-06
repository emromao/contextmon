import { expect } from 'claude-code/testing'

import { bodyTokens, PRICE } from '../hooks/saved'

import { blocksOf, type BodyMessage } from '../hooks/body'
import { configPath } from '../hooks/config'
import { FETCH_TEXT, requestRelease } from '../hooks/fetchflow'
import { settle, type Fake } from './fake'
import { answers, call, dispatch, eventOf, fetchTest, out, P1, res, sent, STATE, strip, subBodyOf, u } from './fetchhelp'

const CONFIG = configPath(STATE.split('/contextmon/')[0]!)
const config = (f: Fake, keys = {}) => f.files.set(CONFIG, JSON.stringify({ pruneEnabled: true, pruneSubagents: true, ...keys }))
const tool = (id: string, command = id): BodyMessage => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] })
const big = (id: string, chars = 3200): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(chars) }] })
const run = (p: string, count = 20, chars = 240_000): BodyMessage[] => [u('prompt ' + p), ...Array.from({ length: count }, (_, i) => {
  const id = p + (i + 1)
  return [tool(id), i === 0 ? big(id) : i === 1 ? big(id, chars) : res(id)]
}).flat()]
const checkpoint = 'state'.repeat(40)
const checked = (p: string) => [call(p + 'check', checkpoint), res(p + 'check')]
// The tail rider takes the moving engine mark, not the warned result.
const event = (messages: BodyMessage[], agent = 'a') => {
  const e = eventOf(subBodyOf([...messages, { ...u('tail'), role: 'system' }]))
  Object.assign(e.init.headers, { 'x-claude-code-agent-id': agent })
  return e
}
const send = async (f: Fake, messages: BodyMessage[], agent = 'a') => {
  await dispatch(f, event(messages, agent))
  await settle()
}
const jumped = async (f: Fake, p = 'a', prefix: BodyMessage[] = []) => {
  const messages = [...prefix, ...run(p)]
  await send(f, messages, p)
  messages.push(...checked(p))
  await send(f, messages, p)
  return messages
}
const reasons = (f: Fake) => f.rows.map(row => [row.event, row.reason])
const warn = ['prune-warn', 'sub-check'], jump = ['prune', 'sub-inside'], limit = ['prune-skip', 'sub-limit'], silent = ['prune', 'sub-silent'], notes = ['prune', 'sub-notes']
const warning = { type: 'text', text: '<system-reminder>\n[contextmon: this conversation is long, and old tool output leaves the context soon. In your next message, in the same message as your next tool call, write a checkpoint as plain text: the state of the task, the facts, decisions and file paths with line numbers that you still need, and what is left to do. The checkpoint stays in the context; the old output moves to a file. Do not stop for it: go on with the task in that same message.]\n</system-reminder>' }

fetchTest('both the assistant count and the context floor must be met', async f => {
  config(f)
  for (const messages of [run('a', 19), run('b', 20, 3200)]) {
    const e = event(messages)
    await dispatch(f, e)
    expect(sent.at(-1) === e).toBe(true)
  }
  expect(reasons(f)).toEqual([])
})

fetchTest('the floor counts the last turn only, so the turns of a parent leave it out', async f => {
  config(f)
  // The first body is short of messages in its last turn, the second of tokens.
  for (const turn of [run('b', 6), run('c', 20, 3200)]) {
    const e = event([...run('a'), { role: 'assistant', content: 'done' }, ...turn])
    await dispatch(f, e)
    expect(sent.at(-1) === e).toBe(true)
  }
  expect(reasons(f)).toEqual([])
  await send(f, [...run('a', 20, 3200), { role: 'assistant', content: 'done' }, ...run('d')])
  expect(reasons(f)).toEqual([warn])
})

fetchTest('an image counts toward the floor as its tokens', async f => {
  config(f)
  const messages = run('a', 20, 3200)
  messages[4] = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a2', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(240_000) } }] }] }
  const e = event(messages)
  await dispatch(f, e)
  expect(sent.at(-1) === e).toBe(true)
  expect(reasons(f)).toEqual([])
})

fetchTest('a copy of removed text that a subagent holds in context leaves the removed count', async f => {
  config(f)
  const messages = await jumped(f)
  const removed = () => JSON.parse(f.files.get(CONFIG.replace('config.json', 'saved-1970-01-01-ca-1.json'))!).sub.removed
  const gross = () => bodyTokens(event(messages).init.body as string) - bodyTokens(sent.at(-1)!.init.body as string)
  messages.push(tool('new'), res('new'))
  let before = removed()
  await send(f, messages)
  expect(removed() - before).toBe(gross())
  messages.push(tool('again', 'cat it'), big('again'))
  before = removed()
  await send(f, messages)
  expect(removed() - before).toBe(gross() - Math.ceil(3200 / 2.6))
})

fetchTest('the warning is stable across the checkpoint jump and later limited requests', async f => {
  config(f)
  const messages = run('a')
  await send(f, messages)
  const warned = out().messages.at(-2)
  expect(warned.content.at(-1)).toEqual(warning)
  expect(reasons(f)).toEqual([warn])
  expect(f.files.has(P1)).toBe(false)
  messages.push(...checked('a'))
  await send(f, messages)
  expect(reasons(f)).toEqual([warn, jump])
  expect(f.files.has(P1)).toBe(true)
  expect(f.files.has(STATE)).toBe(false)
  expect(JSON.stringify(out())).not.toContain('x'.repeat(3200))
  expect(out().messages.at(-4)).toEqual(warned)
  expect(out().messages.slice(-3, -1)).toEqual(checked('a'))
  const noted = out().messages.slice(0, -1).map(strip)
  expect(JSON.stringify(noted)).toContain(P1)
  messages.push(tool('more'), big('more'), tool('again'), big('again'))
  await send(f, messages)
  expect(out().messages.slice(0, noted.length).map(strip)).toEqual(noted)
  expect(out().messages.slice(-5, -1)).toEqual(messages.slice(-4))
  expect(f.logs.some(line => line.includes('why=limit'))).toBe(true)
  await send(f, [...messages, tool('last'), res('last')])
  const other = [u('prompt b'), tool('b1'), res('b1')]
  await send(f, other, 'b')
  expect(out().messages.slice(0, -1).map(strip)).toEqual(other)
  expect(reasons(f)).toEqual([warn, jump, limit])
})

fetchTest('three short replies end the wait without another warning or a later jump', async f => {
  config(f)
  const messages = run('a')
  await send(f, messages)
  const warned = out().messages.at(-2)
  expect(warned.content.at(-1)).toEqual(warning)
  for (let i = 1; i <= 4; i++) {
    const id = 'wait' + i
    messages.push(call(id, i === 4 ? checkpoint : checkpoint.slice(1)), res(id))
    await send(f, messages)
    expect(out().messages[40]).toEqual(warned)
    expect(reasons(f)).toEqual(i < 3 ? [warn] : [warn, ['prune-skip', 'sub-nocheck']])
  }
  expect(f.files.has(P1)).toBe(false)
})

fetchTest('with pruneSubSilent on, three short replies end the wait with a jump that keeps the warned pair', async f => {
  config(f, { pruneSubSilent: true })
  const messages = run('a')
  await send(f, messages)
  const warned = out().messages.at(-2)
  for (let i = 1; i <= 3; i++) {
    expect(reasons(f)).toEqual([warn])
    messages.push(call('wait' + i, checkpoint.slice(1)), res('wait' + i))
    await send(f, messages)
  }
  expect(reasons(f)).toEqual([warn, silent])
  expect(f.files.has(P1)).toBe(true)
  expect(JSON.stringify(out())).not.toContain('x'.repeat(3200))
  expect(out().messages.slice(-8, -1)).toEqual([warned, ...messages.slice(-6)])
  messages.push(tool('more'), big('more'), tool('again'), big('again'))
  await send(f, messages)
  expect(reasons(f)).toEqual([warn, silent, limit])
})

fetchTest('turning pruneSubSilent off after the warning leaves the turn whole', async f => {
  config(f, { pruneSubSilent: true })
  const messages = run('a')
  await send(f, messages)
  for (let i = 1; i <= 2; i++) messages.push(call('wait' + i, 'short'), res('wait' + i))
  await send(f, messages)
  config(f)
  messages.push(call('wait3', 'short'), res('wait3'))
  await send(f, messages)
  expect(reasons(f)).toEqual([warn, ['prune-skip', 'sub-nocheck']])
  await send(f, [...messages, tool('next'), res('next')])
  expect(reasons(f)).toEqual([warn, ['prune-skip', 'sub-nocheck']])
  expect(f.files.has(P1)).toBe(false)
})

const thinkingEdit = { type: 'clear_thinking_20251015', keep: 'all' }
const clearEdit = { type: 'clear_tool_uses_20250919', trigger: { type: 'input_tokens', value: 92_000 }, keep: { type: 'tool_uses', value: 6 }, clear_at_least: { type: 'input_tokens', value: 30_000 } }
const editing = (e: ReturnType<typeof event>, edits: unknown[] = [thinkingEdit]) => {
  e.init.body = JSON.stringify({ ...JSON.parse(e.init.body as string), context_management: { edits } })
  return e
}

fetchTest('with pruneSubClear on, a subagent request asks the API to clear old tool results and gets no jump', async f => {
  config(f, { pruneSubClear: true })
  const e = editing(event(run('a')))
  await dispatch(f, e)
  await settle()
  expect(out().context_management).toEqual({ edits: [thinkingEdit, clearEdit] })
  expect(out().messages).toEqual(JSON.parse(e.init.body as string).messages)
  expect(reasons(f)).toEqual([])
  expect(f.files.has(CONFIG.replace('config.json', 'saved-1970-01-01-ca-1.json'))).toBe(false)
  // No field from the engine, or an edit of that type already there: the body goes as the engine wrote it.
  for (const plain of [event(run('b')), editing(event(run('c')), [thinkingEdit, { ...clearEdit, keep: { type: 'tool_uses', value: 3 } }])]) {
    await dispatch(f, plain)
    expect(sent.at(-1) === plain).toBe(true)
  }
})

fetchTest('release stops the clearing in a session that only cleared', async f => {
  config(f, { pruneSubClear: true })
  await dispatch(f, editing(event(run('a'))))
  expect(await requestRelease(f.$)).toBe(FETCH_TEXT.released)
  const next = editing(event(run('a')))
  await dispatch(f, next)
  expect(sent.at(-1) === next).toBe(true)
})

fetchTest('a rejected clearing request retries the engine body and stops the clearing', async f => {
  config(f, { pruneSubClear: true })
  answers.push(400)
  const e = editing(event(run('a')))
  expect(await dispatch(f, e)).toEqual({ value: { status: 200 } })
  expect(sent.length).toBe(2)
  expect(sent[1] === e).toBe(true)
  await settle()
  expect(reasons(f)).toEqual([['prune-off', 'sub status 400']])
  const next = editing(event(run('a')))
  await dispatch(f, next)
  expect(sent.at(-1) === next).toBe(true)
})

fetchTest('with pruneSubNotes on, the first prompt carries the rule and each note starts a jump', async f => {
  config(f, { pruneSubNotes: true })
  const messages = run('a')
  await send(f, messages)
  const first = out().messages[0]
  expect(first.content.at(-1).text).toContain('write a note as plain text')
  expect(JSON.stringify(out())).not.toContain('write a checkpoint')
  expect(reasons(f)).toEqual([])
  messages.push(call('short', checkpoint.slice(60)), res('short'))
  await send(f, messages)
  expect(reasons(f)).toEqual([])
  messages.push(call('n1', checkpoint), res('n1'))
  await send(f, messages)
  expect(reasons(f)).toEqual([notes])
  expect(f.files.has(P1)).toBe(true)
  expect(out().messages[0]).toEqual(first)
  expect(JSON.stringify(out())).not.toContain('x'.repeat(3200))
  expect(out().messages.slice(-3, -1)).toEqual(messages.slice(-2))
  // A later note with enough new output behind it starts the next jump: no limit of 1 a turn.
  // A note with too little behind it starts no jump.
  messages.push(tool('small'), big('small', 9_000), call('n0', checkpoint), res('n0'))
  await send(f, messages)
  expect(reasons(f)).toEqual([notes])
  messages.push(tool('more'), big('more', 90_000), tool('again'), res('again'))
  await send(f, messages)
  expect(reasons(f)).toEqual([notes])
  messages.push(call('n2', checkpoint), res('n2'))
  await send(f, messages)
  expect(reasons(f)).toEqual([notes, notes])
  expect(JSON.stringify(out())).not.toContain('x'.repeat(3200))
  // The first note left with its run; the jump's note keeps its text.
  const before = JSON.stringify(out().messages.slice(0, -5))
  expect(before).toContain('Notes the model wrote in the removed part')
  expect(before).toContain(checkpoint)
})

const set = async (f: Fake, keys: object) => {
  f.files.set(CONFIG, JSON.stringify(keys))
  f.clock.ms += 31_000
  // The request after the 30 s starts the settings read; the next request sees it.
  await send(f, [u('other')], 'batch-other')
}

fetchTest('a refused request with the batch rule goes again without it, and the subagent goes on without the rule', async f => {
  await set(f, {})
  await set(f, { subBatchRule: true })
  const messages = [u('prompt refused')]
  await send(f, messages, 'batch-refused')
  expect(JSON.stringify(out())).toContain('as tool calls in 1 message')
  messages.push(call('r1'), res('r1'))
  answers.push(413)
  const e = event(messages, 'batch-refused')
  await dispatch(f, e)
  await settle()
  expect(sent.at(-2)!.init.body).toContain('as tool calls in 1 message')
  expect(sent.at(-1) === e).toBe(true)
  messages.push(call('r2'), res('r2'))
  await send(f, messages, 'batch-refused')
  expect(JSON.stringify(out())).not.toContain('as tool calls in 1 message')
})

fetchTest('with subBatchRule on, a subagent that starts carries the batch rule in its first prompt until it ends', async f => {
  // A subagent that started with the switch off stays whole after the switch goes on.
  await set(f, {})
  const old = [u('prompt old')]
  await send(f, old, 'batch-old')
  expect(JSON.stringify(out())).not.toContain('as tool calls in 1 message')
  await set(f, { subBatchRule: true })
  old.push(call('o1'), res('o1'))
  await send(f, old, 'batch-old')
  expect(JSON.stringify(out())).not.toContain('as tool calls in 1 message')
  // A subagent that starts now gets the rule, with the prune off.
  const messages = [u('prompt new')]
  await send(f, messages, 'batch-new')
  const first = out().messages[0]
  expect(first.content.length).toBe(2)
  expect(first.content[1].text).toContain('as tool calls in 1 message')
  messages.push(call('n1'), res('n1'))
  await send(f, messages, 'batch-new')
  expect(out().messages[0]).toEqual(first)
  expect(out().messages.slice(1, 3)).toEqual(messages.slice(1))
  // The rule stays after the switch goes off, and a new subagent gets none.
  await set(f, {})
  messages.push(call('n2'), res('n2'))
  await send(f, messages, 'batch-new')
  expect(out().messages[0]).toEqual(first)
  await send(f, [u('prompt late')], 'batch-late')
  expect(JSON.stringify(out())).not.toContain('as tool calls in 1 message')
  expect(reasons(f)).toEqual([])
})

fetchTest('turning pruneSubNotes off before the jump leaves the turn whole', async f => {
  config(f, { pruneSubNotes: true })
  const messages = run('a')
  await send(f, messages)
  config(f, { pruneSubagents: true })
  messages.push(call('n1', checkpoint), res('n1'))
  await send(f, messages)
  expect(reasons(f).filter(r => r[0] === 'prune')).toEqual([])
  expect(f.files.has(P1)).toBe(false)
})

fetchTest('a delayed checkpoint keeps its warned pair and starts at a thinking-led call', async f => {
  config(f)
  const messages = run('a')
  const thinking = { type: 'thinking', thinking: 'checking' }
  const earlier = messages[33]!
  earlier.content = [thinking, ...blocksOf(earlier)]
  // A large kept result rules out the main loop's 8x ratio.
  messages[messages.length - 1] = big('a20', 48_000)
  await send(f, messages)
  expect(reasons(f)).toEqual([warn])
  const warned = out().messages.at(-2)
  messages[4] = big('a2', 3200) // Below the floor now; do not restart the check.
  messages.push(tool('wait'), res('wait'))
  await send(f, messages)
  expect(f.logs.some(line => line.includes('why=check'))).toBe(true)
  messages.push(...checked('a'))
  await send(f, messages)
  expect(reasons(f)).toEqual([warn, jump])
  expect(out().messages.slice(3, -1).map(strip)).toEqual([...messages.slice(33, 40), warned, ...messages.slice(41)])
})

fetchTest('only the subagent that lost a call counts its tokens again', async f => {
  config(f)
  const messages = await jumped(f)
  const rerun = () => JSON.parse(f.files.get(CONFIG.replace('config.json', 'saved-1970-01-01-ca-1.json'))!).sub.rerun
  await send(f, [u('prompt b'), tool('b1', 'a1'), res('b1')], 'b')
  expect(rerun()).toBe(0)
  expect(reasons(f)).toEqual([warn, jump])
  await send(f, [...messages, tool('again', 'a1'), res('again')])
  const tokens = Math.ceil((JSON.stringify({ command: 'a1' }).length + 3202) / 2.6)
  expect(rerun()).toBe(tokens * PRICE.write5m)
  await send(f, [...messages, tool('read', P1), res('read')])
  expect(f.rows.slice(2).map(r => [r.event, r.reason, r.tokens, r.agent])).toEqual([
    ['prune-rerun', 'Bash', tokens, 'a'], ['prune-skip', 'sub-limit', 0, 'a'], ['prune-read', 'Bash', Math.ceil(JSON.stringify([{ type: 'text', text: 'out read' }]).length / 2.6), 'a'],
  ])
})

fetchTest('with pruneSubagents at its default a subagent body gets no jump of its own', async f => {
  config(f, { pruneSubagents: undefined })
  await dispatch(f, eventOf(subBodyOf(run('a'))))
  expect(f.rows.filter(row => String(row.reason).startsWith('sub-'))).toEqual([])
  expect(f.files.has(P1)).toBe(false)
})

fetchTest('a rejected subagent jump retries the engine body and stops subagent pruning', async f => {
  config(f)
  const messages = run('a')
  await send(f, messages)
  messages.push(...checked('a'))
  answers.push(400)
  const e = event(messages)
  expect(await dispatch(f, e)).toEqual({ value: { status: 200 } })
  expect(sent.length).toBe(3)
  expect(sent[2] === e).toBe(true)
  await settle()
  expect(reasons(f)).toEqual([warn, jump, ['prune-off', 'sub status 400']])
  expect(f.toasts.length).toBe(1)
  const next = event([...messages, tool('next'), res('next')])
  await dispatch(f, next)
  expect(sent.at(-1) === next).toBe(true)
})

fetchTest('release covers a session where only subagent requests were pruned', async f => {
  config(f)
  const messages = await jumped(f)
  expect(await requestRelease(f.$)).toBe(FETCH_TEXT.released)
  const next = event([...messages, tool('next'), res('next')])
  await dispatch(f, next)
  expect(sent.at(-1) === next).toBe(true)
})

fetchTest('a fresh settings read can stop the warning', async f => {
  config(f)
  await send(f, [u('prompt b'), tool('b1'), res('b1')], 'b')
  config(f, { pruneSubagents: false })
  const e = event(run('a'))
  await dispatch(f, e)
  expect(sent.at(-1) === e).toBe(true)
  expect(reasons(f)).toEqual([])
})

fetchTest('turning subagents off after the warning stops the checkpoint jump', async f => {
  config(f)
  const messages = run('a')
  await send(f, messages)
  config(f, { pruneSubagents: false })
  const next = event([...messages, ...checked('a')])
  await dispatch(f, next)
  expect(sent.at(-1) === next).toBe(true)
  expect(reasons(f)).toEqual([warn])
})

fetchTest('a new turn of the same subagent can jump inside again', async f => {
  config(f)
  const messages = await jumped(f)
  messages.push({ role: 'assistant', content: 'done' }, ...run('b'))
  await send(f, messages)
  const removed = () => JSON.parse(f.files.get(CONFIG.replace('config.json', 'saved-1970-01-01-ca-1.json'))!).sub.removed
  const before = removed()
  messages.push(...checked('b'))
  await send(f, messages)
  const gross = bodyTokens(event(messages).init.body as string) - bodyTokens(sent.at(-1)!.init.body as string)
  expect(removed() - before).toBe(gross - Math.ceil((3200 + 240_000) / 2.6))
  expect(reasons(f)).toEqual([warn, jump, warn, jump])
})
