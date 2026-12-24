import { expect, test } from 'claude-code/testing'

import type { BodyMessage } from '../hooks/body'
import { requestPrune } from '../hooks/fetchflow'
import { bodyTokens } from '../hooks/saved'
import { markSubStart, moveStartMark, startSizes } from '../hooks/startmark'
import { settle } from './fake'
import { a, answers, bodyOf, call, dispatch, eventOf, fetchTest, given, MARK, out, plainBodyOf, res, send, sent, subBodyOf, sys, u } from './fetchhelp'

const block = (text: string) => ({ type: 'text', text })
const RULES = '<system-reminder>rules'
const SYSTEM = [block('x; cc_turn_origin=human;'), { ...block('shared'), cache_control: { ...MARK, scope: 'global' } }, { ...block('early'), cache_control: MARK }, { ...block('last'), cache_control: MARK }]
function request(o: { system?: unknown; first?: Record<string, unknown>; extra?: Record<string, unknown>; note?: string } = {}): string {
  const note = o.note === undefined ? [] : [{ role: 'system', content: o.note }]
  return JSON.stringify({ model: 'm', system: o.system ?? SYSTEM, messages: [{ role: 'user', content: [o.first ?? block(RULES), block('p1')] }, ...note], ...o.extra })
}
const SECTIONS = '# Output Style: s\nrule\n\n# Language\nen\n\nAvailable agent types for the Agent tool:\n- x: y'
const SKILLS = 'The following skills are available:\n\n- one\n- two'
const NOTE = 'hooks\n\n' + SECTIONS + '\n\n# MCP Server Instructions\n\nm1\n\n' + SKILLS + '\n\ndate'
const NOTE_LEFT = 'hooks\n\n# MCP Server Instructions\n\nm1\n\ndate'
const TOOLS = 'The following deferred tools are now available via ToolSearch.\nt1\n\nThe following MCP servers are still connecting:\nc7\n\nIf the request fits one of these servers, call ToolSearch.'

test('startSizes measures the original prefix, added block and moved sections', () => {
  const tools = [{ name: 'sample' }], original = request({ note: NOTE, extra: { tools } })
  const size = (v: unknown) => bodyTokens(JSON.stringify(v))
  for (const sections of [true, false]) {
    const moved = moveStartMark(original, sections)!, b = JSON.parse(moved)
    const base = size(tools) + size(SYSTEM)
    expect(startSizes(original, moved)).toEqual({ base, block: size(tools) + size(b.system) + size(b.messages[0].content[0]) - base, sections: sections ? size(b.system.at(-1)) : 0, fresh: true })
  }
})

test('moveStartMark: the last unscoped system mark moves to the instruction block, the rest stays', () => {
  expect(JSON.parse(moveStartMark(request())!)).toEqual({
    model: 'm',
    system: [SYSTEM[0], SYSTEM[1], SYSTEM[2], block('last')],
    messages: [{ role: 'user', content: [{ ...block(RULES), cache_control: MARK }, block('p1')] }],
  })
})
test('moveStartMark: a request that does not fit stays as it is', () => {
  for (const text of [
    'bad json',
    request({ system: [block('x; cc_is_subagent=true;'), ...SYSTEM.slice(1)] }),
    request({ extra: { fallbacks: [] } }),
    request({ system: [block('s'), ...SYSTEM.slice(1)] }),
    request({ system: 'x; cc_turn_origin=human;' }),
    request({ first: { ...block(RULES), cache_control: MARK } }),
    request({ first: block('p0') }),
    request({ system: [SYSTEM[0], SYSTEM[1]] }),
  ]) expect(moveStartMark(text)).toBeUndefined()
})
test('moveStartMark with sections: the style, agent and skill sections become the last system block, the MCP section stays', () => {
  const body = JSON.parse(moveStartMark(request({ note: NOTE }), true)!)
  expect(body.system).toEqual([SYSTEM[0], SYSTEM[1], SYSTEM[2], block('last'), block(SECTIONS + '\n\n' + SKILLS)])
  expect(body.messages[0].content[0]).toEqual({ ...block(RULES), cache_control: MARK })
  expect(body.messages[1]).toEqual({ role: 'system', content: NOTE_LEFT })
})
test('moveStartMark with sections: a style with its own level-1 heading stays whole', () => {
  const note = NOTE.replace('rule\n\n# Language', 'rule\n\n# Rules\nr1\n\n# Language')
  const body = JSON.parse(moveStartMark(request({ note }), true)!)
  expect(body.messages[0].content[0]).toEqual({ ...block(RULES), cache_control: MARK })
  expect(body.system).toEqual([SYSTEM[0], SYSTEM[1], SYSTEM[2], block('last')])
  expect(body.messages[1]).toEqual({ role: 'system', content: note })
})
test('moveStartMark with sections: a level-1 heading after a level-2 heading of the style keeps the style whole', () => {
  const note = NOTE.replace('rule\n\n# Language', 'rule\n\n## Sub\ns1\n\n# Rules\nr1\n\n# Language')
  const body = JSON.parse(moveStartMark(request({ note }), true)!)
  expect(body.system).toEqual([SYSTEM[0], SYSTEM[1], SYSTEM[2], block('last')])
  expect(body.messages[1]).toEqual({ role: 'system', content: note })
})
test('moveStartMark with sections: a level-1 heading inside a paragraph of the style moves with the style', () => {
  const note = NOTE.replace('rule\n\n# Language', 'rule\n# Rules\nr1\n\n# Language')
  const body = JSON.parse(moveStartMark(request({ note }), true)!)
  expect(body.messages[1]).toEqual({ role: 'system', content: NOTE_LEFT })
  expect(body.system.at(-1).text).toContain('rule\n# Rules\nr1\n\n# Language')
})
test('moveStartMark with sections: a style heading that starts with a known heading keeps the style whole', () => {
  const note = NOTE.replace('rule\n\n# Language', 'rule\n\n# Language Rules\nr1\n\n# Other\no1\n\n# Language')
  const body = JSON.parse(moveStartMark(request({ note }), true)!)
  expect(body.system).toEqual([SYSTEM[0], SYSTEM[1], SYSTEM[2], block('last')])
  expect(body.messages[1]).toEqual({ role: 'system', content: note })
})
test('moveStartMark with sections: the tool lists between the sections stay in the message', () => {
  const note = 'hooks\n\n# Output Style: s\nrule\n\n# Language\nen\n\n' + TOOLS + '\n\nAvailable agent types for the Agent tool:\n- x: y\n\n# MCP Server Instructions\n\nm1\n\n' + SKILLS + '\n\ndate'
  const body = JSON.parse(moveStartMark(request({ note }), true)!)
  expect(body.system.at(-1)).toEqual(block(SECTIONS + '\n\n' + SKILLS))
  expect(body.messages[1]).toEqual({ role: 'system', content: 'hooks\n\n' + TOOLS + '\n\n# MCP Server Instructions\n\nm1\n\ndate' })
})
test('moveStartMark with sections: with no system message, no skill list or nothing else in the message, only the mark moves', () => {
  for (const note of [undefined, 'hooks\n\n# Language\nen', SECTIONS + '\n\n' + SKILLS]) expect(moveStartMark(request({ note }), true)).toBe(moveStartMark(request({ note })))
})
test('moveStartMark with sections: a style paragraph that reads like a section start, or stands in a code fence, moves with the style', () => {
  const style = '# Output Style: s\nrule\n\nThe following examples show the shape.\n\n```sh\nrun\n\n# a comment\n```\n\nlast rule'
  const body = JSON.parse(moveStartMark(request({ note: 'hooks\n\n' + style + '\n\n# MCP Server Instructions\n\nm1\n\n' + SKILLS + '\n\ndate' }), true)!)
  expect(body.system.at(-1)).toEqual(block(style + '\n\n' + SKILLS))
  expect(body.messages[1]).toEqual({ role: 'system', content: 'hooks\n\n# MCP Server Instructions\n\nm1\n\ndate' })
})

test('moveStartMark with sections: a style paragraph that reads like a section start, in a tilde code fence moves with the style', () => {
  const style = '# Output Style: s\nrule\n\nThe following examples show the shape.\n\n~~~sh\nrun\n\n# a comment\n~~~\n\nlast rule'
  const body = JSON.parse(moveStartMark(request({ note: 'hooks\n\n' + style + '\n\n# MCP Server Instructions\n\nm1\n\n' + SKILLS + '\n\ndate' }), true)!)
  expect(body.system.at(-1)).toEqual(block(style + '\n\n' + SKILLS))
  expect(body.messages[1]).toEqual({ role: 'system', content: 'hooks\n\n# MCP Server Instructions\n\nm1\n\ndate' })
})

test('moveStartMark with sections: a backtick marker inside a line of a tilde fence leaves the fence open', () => {
  const style = '# Output Style: s\nrule\n\n~~~sh\necho \'```\'\n\n# a comment\n~~~\n\nlast rule'
  const body = JSON.parse(moveStartMark(request({ note: 'hooks\n\n' + style + '\n\n# MCP Server Instructions\n\nm1\n\n' + SKILLS + '\n\ndate' }), true)!)
  expect(body.system.at(-1)).toEqual(block(style + '\n\n' + SKILLS))
})
test('moveStartMark with sections: a block that holds only the sections stays, with its cache mark', () => {
  const messages = [{ role: 'user', content: [block(RULES), block('p1')] }, { role: 'system', content: [{ ...block(SECTIONS + '\n\n' + SKILLS), cache_control: MARK }, block(' ')] }]
  expect(moveStartMark(request({ extra: { messages } }), true)).toBe(moveStartMark(request({ extra: { messages } })))
})

test('sections stay in a system message at index three', () => {
  const body = JSON.parse(request({ note: NOTE }))
  body.messages.splice(1, 0, a('done'), u('next'))
  const text = JSON.stringify(body)
  expect(moveStartMark(text, true)).toBe(moveStartMark(text))
})

const START = [u(RULES), u('p1')]
const on = { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false, shareStartCache: true }) } }
const sentBody = (i: number) => JSON.parse(sent[i]!.init.body as string)

fetchTest('shareStartCache on: a main request leaves with the mark on the instruction block', async f => {
  await send(f, START)
  expect(sentBody(0)).toEqual({
    model: 'm',
    system: [block('x; cc_turn_origin=human;')],
    messages: [{ role: 'user', content: [{ ...block(RULES), cache_control: MARK }] }, { role: 'user', content: [{ ...block('p1'), cache_control: MARK }] }],
  })
  expect(sent[0]!.init.headers).toEqual({ a: 'b' })
  expect(sent.length).toBe(1)
}, on)
fetchTest('shareStartParts on with shareStartCache: a main request leaves with the sections in the system array', async f => {
  await send(f, [u(RULES), sys(NOTE), u('p1')])
  const body = sentBody(0)
  expect(body.system).toEqual([block('x; cc_turn_origin=human;'), block(SECTIONS + '\n\n' + SKILLS)])
  expect(body.messages[0].content[0]).toEqual({ ...block(RULES), cache_control: MARK })
  expect(body.messages[1]).toEqual({ role: 'system', content: NOTE_LEFT })
  expect(sent.length).toBe(1)
}, { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false, shareStartCache: true, shareStartParts: true }) } })
fetchTest('shareStartParts on without shareStartCache: the request leaves as the same object', async f => {
  await send(f, [u(RULES), sys(NOTE), u('p1')])
  expect(sent.length).toBe(1)
  expect(sent[0]).toBe(given[0])
}, { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false, shareStartParts: true }) } })
fetchTest('shareStartCache on: a request with an agent header leaves as the same object', async f => {
  const event = eventOf(bodyOf(START))
  Object.assign(event.init.headers, { 'x-claude-code-agent-id': 'worker' })
  await dispatch(f, event)
  expect(sent.length).toBe(1)
  expect(sent[0]).toBe(given[0])
}, on)
fetchTest('shareStartCache off: the request leaves as the same object', async f => {
  await send(f, START)
  expect(sent.length).toBe(1)
  expect(sent[0]).toBe(given[0])
}, { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false }) } })
fetchTest('shareStartCache on: a refused request goes again with the mark in its old place', async f => {
  answers.push(400, 200)
  const result = await send(f, START)
  expect(sent.length).toBe(2)
  expect(sentBody(0).messages[0].content[0].cache_control).toEqual(MARK)
  expect(sent[1]).toBe(given[0])
  expect(result.value.status).toBe(200)
  await send(f, START)
  await send(f, START)
  expect(sent).toHaveLength(4)
  expect(sent.slice(2)).toEqual(given.slice(1))
}, on)
fetchTest('shareStartCache on: a request refused with 403 goes again with the mark in its old place, and the next one keeps it there', async f => {
  answers.push(403, 200)
  const result = await send(f, START)
  expect(sent.length).toBe(2)
  expect(sentBody(0).messages[0].content[0].cache_control).toEqual(MARK)
  expect(sent[1]).toBe(given[0])
  expect(result.value.status).toBe(200)
  await send(f, START)
  expect(sent[2]).toEqual(given[1])
}, on)
fetchTest('shareStartCache on: a moved mark refused twice with 403 returns the 403, and the next request moves the mark again', async f => {
  answers.push(403, 403)
  const result = await send(f, START)
  expect(sent.length).toBe(2)
  expect(sent[1]).toBe(given[0])
  expect(result.value.status).toBe(403)
  await send(f, START)
  expect(sentBody(2).messages[0].content[0].cache_control).toEqual(MARK)
}, on)
fetchTest('shareStartCache on: a rewritten request leaves without its Content-Length header', async f => {
  const event = eventOf(bodyOf(START))
  Object.assign(event.init.headers, { 'Content-Length': '443' })
  await dispatch(f, event)
  expect(sent[0]).not.toBe(given[0])
  expect(sent[0]!.init.headers).toEqual({ a: 'b' })
}, on)
fetchTest('shareStartCache on: a rewritten request drops Content-Length from a record of another realm', async f => {
  const event = eventOf(bodyOf(START))
  // A record whose prototype is another null-prototype object stands in for a record built in another realm.
  event.init.headers = Object.assign(Object.create(Object.create(null)), { 'Content-Length': '443', a: 'b' })
  await dispatch(f, event)
  expect(sent[0]!.init.headers).toEqual({ a: 'b' })
}, on)
fetchTest('shareStartCache on: a rewritten request forwards headers that are no plain record as the same object', async f => {
  class Headers { a = 'b'; 'Content-Length' = '443' }
  const event = eventOf(bodyOf(START))
  const headers = new Headers()
  event.init.headers = headers
  await dispatch(f, event)
  expect(sent[0]).not.toBe(given[0])
  expect(sent[0]!.init.headers).toBe(headers)
}, on)
fetchTest('shareStartCache off: a request that leaves unchanged keeps its Content-Length header', async f => {
  const event = eventOf(bodyOf(START))
  Object.assign(event.init.headers, { 'Content-Length': '443' })
  const headers = event.init.headers
  await dispatch(f, event)
  expect(sent[0]!.init.headers).toBe(headers)
  expect(headers).toEqual({ a: 'b', 'Content-Length': '443' })
}, { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false }) } })
fetchTest('shareStartCache on: a pruned request also leaves with the moved mark', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [u(RULES), sys(), a('a0'), u('p1'), call('t1'), res('t1'), sys(), call('t2'), res('t2'), a('A1'), u('p2')])
  await settle()
  const body = out()
  expect(body.system).toEqual([block('x; cc_turn_origin=human;')])
  expect(body.messages[0].content[0]).toEqual({ ...block(RULES), cache_control: MARK })
  expect(body.messages.map((m: BodyMessage) => JSON.stringify(m)).join('')).toContain('tool calls ran here')
}, { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ shareStartCache: true }) } })

const compactionOf = (messages: BodyMessage[]) => plainBodyOf([...messages, u('Write a summary.')])
const shareParts = { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false, shareStartCache: true, shareStartParts: true }) } }
fetchTest('shareStartParts on: a compaction request leaves with the same start as the main request before it', async f => {
  const start = [u(RULES), sys(NOTE), u('p1')]
  await send(f, start)
  await dispatch(f, eventOf(compactionOf(start)))
  expect(sent.length).toBe(2)
  expect(sentBody(1).system.slice(1)).toEqual(sentBody(0).system.slice(1))
  expect(sentBody(1).system.at(-1)).toEqual(block(SECTIONS + '\n\n' + SKILLS))
  expect(sentBody(1).messages[1]).toEqual({ role: 'system', content: NOTE_LEFT })
}, shareParts)
fetchTest('shareStartParts on: with no moved main request a compaction request leaves as the same object', async f => {
  await dispatch(f, eventOf(compactionOf([u(RULES), sys(NOTE), u('p1')])))
  expect(sent[0]).toBe(given[0])
}, shareParts)
fetchTest('shareStartParts on: a refused compaction request goes again as it came, and main requests keep the moved start', async f => {
  const start = [u(RULES), sys(NOTE), u('p1')]
  await send(f, start)
  answers.push(400, 200)
  const result = await dispatch(f, eventOf(compactionOf(start)))
  expect(sent.length).toBe(3)
  expect(sent[2]).toBe(given[1])
  expect(result.value.status).toBe(200)
  await send(f, start)
  expect(sentBody(3).system).toEqual(sentBody(0).system)
}, shareParts)

const SUB = [block('x; cc_is_subagent=true;'), { ...block('role'), cache_control: MARK }]
const HOOKS = { role: 'system', content: [{ ...block('hooks'), cache_control: MARK }] }
const subRequest = (content: unknown[], system: unknown = SUB) => JSON.stringify({ model: 'm', system, messages: [{ role: 'user', content }, HOOKS] })
const MORE = '<system-reminder>more'

test('markSubStart: the last instruction block of a subagent request takes 1 more mark, the rest stays', () => {
  const b = JSON.parse(markSubStart(subRequest([block(RULES), block(MORE), block('task'), block('<system-reminder>late')]))!)
  expect(b.system).toEqual(SUB)
  expect(b.messages).toEqual([{ role: 'user', content: [block(RULES), { ...block(MORE), cache_control: MARK }, block('task'), block('<system-reminder>late')] }, HOOKS])
  // A mark quoted inside a text is no mark.
  expect(markSubStart(subRequest([block(RULES), block('"cache_control": "cache_control": "cache_control":')]))).toBeDefined()
  const original = subRequest([block(RULES), block(MORE), block('task')]), size = (v: unknown) => bodyTokens(JSON.stringify(v))
  expect(startSizes(original, markSubStart(original)!)).toEqual({ base: size(SUB), block: size(block(RULES)) + size({ ...block(MORE), cache_control: MARK }), sections: 0, fresh: true })
})

test('markSubStart: a main request, a request with no instruction block or no task after it, and a request with 4 marks stay', () => {
  expect(markSubStart(request())).toBeUndefined()
  expect(markSubStart(subRequest([block('task')]))).toBeUndefined()
  expect(markSubStart(subRequest([block(RULES)]))).toBeUndefined()
  expect(markSubStart(subRequest([{ ...block(RULES), cache_control: MARK }, block('task')]))).toBeUndefined()
  expect(markSubStart(subRequest([block(RULES), block('task')], [...SUB, { ...block('a'), cache_control: MARK }, { ...block('b'), cache_control: MARK }]))).toBeUndefined()
  expect(markSubStart(subRequest([block(RULES), block('task')], [...SUB, { ...block('a'), cache_control: MARK }]))).toBeDefined()
})

const subOn = { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false, shareSubStart: true }) } }
const SUB_START = [{ role: 'user', content: [block(RULES), block('task')] }, { role: 'system', content: [block('hooks')] }]
fetchTest('shareSubStart on: a subagent request leaves with 1 more mark, and a refused one goes again without it for the session', async f => {
  const body = subBodyOf(SUB_START)
  await dispatch(f, eventOf(body))
  expect(sentBody(0).messages[0].content[0].cache_control).toEqual(MARK)
  expect(sentBody(0).system).toEqual(JSON.parse(body).system)
  answers.push(400, 200)
  const result = await dispatch(f, eventOf(body))
  expect(sent).toHaveLength(3)
  expect(sent[2]).toBe(given[1])
  expect(result.value.status).toBe(200)
  await dispatch(f, eventOf(body))
  expect(sent[3]).toBe(given[2])
}, subOn)
fetchTest('shareSubStart on: a main request leaves unchanged', async f => {
  await send(f, START)
  expect(sent[0]).toBe(given[0])
}, subOn)
fetchTest('shareSubStart off: a subagent request leaves unchanged', async f => {
  await dispatch(f, eventOf(subBodyOf(SUB_START)))
  expect(sent[0]).toBe(given[0])
}, { files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false }) } })
