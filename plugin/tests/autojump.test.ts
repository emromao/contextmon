import { PRICE, readSaved } from '../hooks/saved'
import { expect } from 'claude-code/testing'

import { blocksOf, countMarks, type BodyMessage } from '../hooks/body'
import { enterMainStep } from '../hooks/cache'
import { configPath } from '../hooks/config'
import * as flow from '../hooks/fetchflow'
import { unwrapNote } from '../hooks/notes'
import { dropMemory } from '../hooks/prunestate'
import { callHash } from '../hooks/reads'
import { settle, type Fake } from './fake'
import { a, answers, bodyOf, dispatch, eventOf, fetchTest, filed, MARK, ORIGIN, out, P1, plainBodyOf, res, sent, STATE, strip, subBodyOf, sys, u } from './fetchhelp'

const CONFIG = configPath(STATE.split('/contextmon/')[0]!)
const on = { pruneEnabled: true, pruneThreshold: 1000, pruneKeepTurns: 0 }
const config = (f: Fake, keys = {}) => f.files.set(CONFIG, JSON.stringify({ ...on, ...keys }))
const tool = (id: string, command = id) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] })
const big = (id: string): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(3200) }] })
const first = [u('p'), tool('t1'), big('t1'), tool('t2'), big('t2'), a('done'), u('next')]
const fresh = [first[0]!, a('before the run'), ...first.slice(1)]

function settingsReads(f: Fake): () => number {
  const read = f.$.fs.read
  let reads = 0
  f.$.fs.read = new Proxy(read, {
    apply(target, receiver, args) {
      if (args[0] === CONFIG) reads++
      return Reflect.apply(target, receiver, args)
    },
  })
  return () => reads
}

async function send(f: Fake, text = bodyOf(fresh), origin?: { plugin: string }) {
  const event = eventOf(text)
  const leave = enterMainStep(1)
  try {
    await dispatch(f, event, origin)
  } finally {
    leave()
  }
  await settle()
  return event
}

fetchTest('pruneEnabled off, no run, no flag: the event goes on unchanged', async f => {
  config(f, { pruneEnabled: false })
  const before = [...f.files]
  const event = await send(f)
  expect(sent[0]).toBe(event)
  expect([...f.files]).toEqual(before)
  expect(f.runs).toEqual([])
})

fetchTest('a missing settings file enables automatic pruning', async f => {
  await send(f)
  expect(out().messages[1].content.at(-1).cache_control).toEqual(MARK)
})

fetchTest('prune off stops the automatic jump until prune on, also in a new process', async f => {
  config(f)
  expect(await flow.requestSwitch(f.$, false)).toBe(flow.FETCH_TEXT.switchedOff)
  dropMemory()
  await send(f)
  expect(f.files.has(P1)).toBe(false)
  expect(await flow.requestSwitch(f.$, false)).toBe(flow.FETCH_TEXT.off('by command'))
  expect(f.rows.filter(row => row.event === 'prune-off')).toEqual([])
  expect(await flow.requestSwitch(f.$, true)).toBe(flow.FETCH_TEXT.switchedOn)
  await send(f)
  expect(f.files.has(P1)).toBe(true)
})

fetchTest('prune off in a pruned session keeps its runs and adds none, and prune on leaves another stop', async f => {
  config(f)
  await send(f)
  const runs = () => JSON.parse(f.files.get(STATE)!).runs.length
  const pruned = runs()
  const grown = bodyOf([...fresh, tool('t3'), big('t3'), tool('t4'), big('t4'), a('done'), u('more')])
  await flow.requestSwitch(f.$, false)
  await send(f, grown)
  expect(JSON.stringify(out())).toContain('[contextmon prune:')
  expect(runs()).toBe(pruned)
  await flow.requestSwitch(f.$, true)
  await send(f, grown)
  expect(runs()).toBeGreaterThan(pruned)
  f.files.set(STATE, JSON.stringify({ runs: [], fails: 2, stopped: 'write' }))
  dropMemory()
  expect(await flow.requestSwitch(f.$, true)).toBe(flow.FETCH_TEXT.off('write'))
})

fetchTest('J1 jumps at a turn end', async f => {
  config(f)
  await send(f)
  expect(filed[0]!.file).toBe(true)
  const state = JSON.parse(filed[0]!.state!)
  expect(Object.keys(state.calls).sort()).toEqual(['t1', 't2'].map(command => callHash('Bash', { command })).sort())
  expect(out().messages[2].content[0].text).toBe(state.runs[0].note)
  expect(f.rows).toEqual([expect.objectContaining({ event: 'prune', reason: 'turn-end' })])
  expect(f.logs[0]).toContain(' rule=turn-end ')
})

fetchTest('under the threshold nothing changes but the mark', async f => {
  config(f, { pruneThreshold: 500000 })
  const text = bodyOf(fresh)
  await send(f, text)
  const want = JSON.parse(text)
  want.messages[1].content.at(-1).cache_control = MARK
  expect(out()).toEqual(want)
  expect(f.files.has(P1)).toBe(false)
})

fetchTest('with pruneSubagents off, a subagent body and a body with no turn line never jump by themselves', async f => {
  config(f, { pruneSubagents: false })
  for (const body of [subBodyOf, plainBodyOf]) {
    const event = await send(f, body(fresh))
    expect(sent.at(-1)).toBe(event)
  }
})

for (const [gap, mark, jumps] of [
  [3_660_001, MARK, true],
  [3_659_000, MARK, false],
  [360_001, { type: 'ephemeral' }, true],
] as const) {
  fetchTest('J2 uses the mark lifetime at gap ' + gap, async f => {
    config(f, { pruneThreshold: 500000 })
    await send(f, bodyOf([u('start')], mark))
    f.clock.ms += gap
    await send(f, bodyOf(fresh, mark))
    expect(f.files.has(P1)).toBe(jumps)
    expect(f.rows.map(row => row.reason)).toEqual(jumps ? ['idle'] : [])
  })
}

fetchTest('J3 jumps inside a turn', async f => {
  config(f)
  const messages = [u('p'), tool('t1'), big('t1'), tool('t2'), big('t2'), tool('t3'), res('t3'), tool('t4'), res('t4')]
  const text = bodyOf(messages)
  await send(f, text)
  expect(f.rows.map(row => row.reason)).toEqual(['inside'])
  expect((await readSaved(f.$))?.[0]?.by.pruneInsideTurn).toBe(f.rows[0]!.tokens)
  expect(out().messages.slice(-4)).toEqual(JSON.parse(text).messages.slice(-4))
}, { id: 'inside-share' })

fetchTest('an inside jump keeps the end mark when only system riders follow the jump mark', async f => {
  config(f)
  const start: BodyMessage = { role: 'user', content: [{ type: 'text', text: 'p', cache_control: MARK }] }
  const before: BodyMessage = { role: 'assistant', content: 'before the run' }
  const riders = Array.from({ length: 21 }, () => sys())
  const messages = [start, before, sys(), tool('t1'), big('t1'), tool('t2'), big('t2'), ...riders, tool('t3'), res('t3'), tool('t4'), res('t4')]
  await send(f, bodyOf(messages))
  expect(f.rows.map(row => row.reason)).toEqual(['inside'])
  expect(out().messages[1].content[0].cache_control).toEqual(MARK)
  expect(out().messages.at(-1).content.at(-1).cache_control).toEqual(MARK)
})

fetchTest('the first run keeps its call and the mark stands before it', async f => {
  config(f)
  answers.push(500) // The jump is still unacknowledged on the next request.
  await send(f, bodyOf(first))
  const run = JSON.parse(filed[0]!.state!).runs[0]
  expect(run.kept).toBe(true)
  expect(out().messages[1]).toEqual(first[1])
  expect(out().messages[2].content[0]).toMatchObject({ type: 'tool_result', content: unwrapNote(run.note) })
  expect(out().messages[0].content[0].cache_control).toEqual(MARK)
  await send(f, bodyOf([...first, a('second answer'), u('third turn')]))
  expect(out().messages[1]).toEqual(first[1])
  expect(out().messages[0].content[0].cache_control).toEqual(MARK)
  expect(f.events).toEqual(['prune'])
})

fetchTest('an automatic jump keeps a waiting flag', async f => {
  config(f)
  await flow.requestPrune(f.$, { inside: true })
  await send(f)
  const state = JSON.parse(filed[0]!.state!)
  expect(state.flag).toEqual({ inside: true })
  expect(f.rows.map(row => row.reason)).toEqual(['turn-end'])
})

fetchTest('a raised threshold in the file stops the next jump at once', async f => {
  config(f)
  await send(f, bodyOf([u('start')]))
  config(f, { pruneThreshold: 500000 })
  f.clock.ms += 1
  await send(f)
  expect(f.files.has(P1)).toBe(false)
  expect(f.rows).toEqual([])
})

fetchTest('a body with 4 marks skips the jump and does not read the settings again', async f => {
  config(f)
  const reads = settingsReads(f)
  await send(f, bodyOf([u('start')]))
  const body = JSON.parse(bodyOf(fresh))
  body.messages[0].content[0].cache_control = MARK
  body.messages[1].content.at(-1).cache_control = MARK
  await send(f, JSON.stringify(body))
  expect(f.rows).toEqual([expect.objectContaining({ event: 'prune-skip', reason: 'marks' })])
  expect(reads()).toBe(1)
  expect(f.files.has(P1)).toBe(false)
})

fetchTest('a retry of a kept jump sends the same body and mark', async f => {
  config(f)
  answers.push(529)
  const text = bodyOf([...first, sys('hook'), tool('t3'), big('t3'), a('done'), u('next')])
  await send(f, text)
  const jumped = out()
  await send(f, text) // The engine sends the same full body again.
  expect(out()).toEqual(jumped)
  const hook = (jumped.messages as BodyMessage[]).findIndex(m => m.content === 'hook')
  expect(jumped.messages[hook - 1]).toMatchObject({ role: 'user', content: [{ type: 'text', text: expect.stringContaining('contextmon prune:') }] })
  expect(out().messages[1]).toEqual(first[1])
  expect(out().messages[0].content[0].cache_control).toEqual(MARK)
  expect(f.events).toEqual(['prune'])
})

fetchTest('a changed keep rule is used when the settings copy picks a jump', async f => {
  config(f)
  await send(f, bodyOf([u('start')]))
  config(f, { pruneKeepTurns: 3 })
  await send(f)
  expect(f.files.has(P1)).toBe(false)
  expect(f.logs.at(-1)).toContain(' why=norun ')
})

fetchTest('off in the file stops the next jump at once', async f => {
  config(f)
  await send(f, bodyOf([u('start')]))
  config(f, { pruneEnabled: false })
  f.clock.ms += 1
  const event = await send(f)
  expect(sent.at(-1)).toBe(event)
  expect(f.files.has(P1)).toBe(false)
  expect(f.logs.at(-1)).toContain(' why=off ')
})

fetchTest('dropSettings reads the file again', async f => {
  config(f, { pruneThreshold: 500000 })
  const reads = settingsReads(f)
  await send(f)
  f.clock.ms += 1000
  await send(f)
  expect(reads()).toBe(1)
  flow.dropSettings()
  await send(f)
  expect(reads()).toBe(2)
  f.clock.ms += 30_001
  await send(f)
  expect(reads()).toBe(3)
})

fetchTest('a read and a rerun log 1 event each', async f => {
  config(f)
  const read: BodyMessage = { role: 'assistant', content: [{ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: P1 } }] }
  const text = bodyOf([u('p'), read, res('read')])
  await send(f, text)
  await send(f, text)
  const size = Math.ceil(JSON.stringify([{ type: 'text', text: 'out read' }]).length / 2.6)
  expect(f.rows).toEqual([expect.objectContaining({ event: 'prune-read', reason: 'Read', tokens: size })])
  await send(f)
  const tokens = JSON.parse(f.files.get(STATE)!).calls[callHash('Bash', blocksOf(tool('t1'))[0]!.input)]
  expect(tokens).toBeGreaterThan(0)
  await send(f, bodyOf([...fresh, tool('rerun', 't1')]))
  expect((await readSaved(f.$))?.[0]?.total.rerun).toBe(tokens * PRICE.write1h)
  expect(f.events).toEqual(['prune-read', 'prune', 'prune-rerun'])
  expect(f.rows.at(-1)).toMatchObject({ event: 'prune-rerun', reason: 'Bash', tokens })
})

fetchTest('hook time uses the nearest-rank p95 in milliseconds', async () => {
  expect(flow.p95Ms([])).toBe(0)
  expect(flow.p95Ms(Array.from({ length: 20 }, (_, i) => 20 - i))).toBe(19)
})

fetchTest("requestsSeen counts the session's requests", async f => {
  const zero = { all: 0, checked: 0, main: 0 }
  const counts = () => flow.requestsSeen(f.s.id)
  expect(counts()).toEqual(zero)
  config(f, { pruneThreshold: 500000 })
  await send(f)
  await send(f, subBodyOf(fresh))
  expect(counts()).toEqual({ all: 2, checked: 2, main: 1 })
  expect(flow.hookTime().count).toBe(2)
  await send(f, bodyOf(fresh), { plugin: 'other' })
  expect(counts()).toEqual({ all: 2, checked: 2, main: 1 })
  expect(flow.requestsSeen('another')).toEqual(zero)
  const previous = f.s.id
  f.s.id = 'another'
  await send(f)
  expect(counts()).toEqual({ all: 1, checked: 1, main: 1 })
  expect(flow.hookTime().count).toBe(1)
  expect(flow.requestsSeen(previous)).toEqual(zero)
  flow.resetFetch()
  expect(counts()).toEqual(zero)
  config(f, { pruneEnabled: false })
  await send(f)
  await send(f)
  expect(counts()).toEqual({ all: 2, checked: 0, main: 0 })
})

const turn = (i: number) => [u('p' + i), tool('t' + i), big('t' + i), a('done ' + i)]
for (const [turns, extra, ahead] of [
  [9, 'system', true],
  [9, 'start', true],
  [9, 'none', true],
  [2, 'system', false],
] as const) {
  fetchTest(`a jump that keeps 1 of ${turns} turns, extra engine mark: ${extra}, marks the place the next jump reads up to`, async f => {
    config(f, { pruneKeepTurns: 1 })
    const body = JSON.parse(bodyOf([...Array.from({ length: turns }, (_, i) => turn(i + 1)).flat(), u('next')]))
    if (extra === 'start') body.messages[0].content[0].cache_control = MARK
    if (extra === 'system') body.system.push({ type: 'text', text: 'more', cache_control: MARK })
    await send(f, JSON.stringify(body))
    const messages: BodyMessage[] = out().messages
    const marked = messages.flatMap((m, i) => blocksOf(m).some(b => 'cache_control' in b) ? [i] : [])
    const stays = messages.findIndex(m => blocksOf(m).some(b => b.type === 'tool_use' && b.id === 't' + turns))
    expect(countMarks(out()) <= 4).toBe(true)
    expect(out().system[0].cache_control).toEqual(ahead && extra !== 'none' ? undefined : MARK)
    if (extra === 'system') expect(out().system[1].cache_control).toEqual(MARK)
    expect(marked).toEqual([0, ...(ahead ? [stays - 1] : []), messages.length - 1])
  })
}

fetchTest('the mark stands off a system message, except before the first call of the session', async f => {
  config(f, { pruneThreshold: 500000 })
  const marked = () => (out().messages as BodyMessage[]).flatMap((m, i) => blocksOf(m).some(b => 'cache_control' in b) ? [i] : [])
  const run = [sys(), tool('t1'), big('t1'), a('done'), u('next')]
  await send(f, bodyOf([u('p'), ...run]))
  expect(marked()).toEqual([1, 5])
  await send(f, bodyOf([u('p'), a('answer'), u('p2'), ...run]))
  expect(marked()).toEqual([2, 7])
})

fetchTest('a 2nd jump inside 1 turn reads the cache up to the note of the 1st jump', async f => {
  config(f)
  const marked = () => (out().messages as BodyMessage[]).flatMap((m, i) => blocksOf(m).some(b => 'cache_control' in b) ? [i] : [])
  const isNote = (m: BodyMessage) => JSON.stringify(m).includes('contextmon prune')
  const one = [u('p0'), a('answer'), u('p'), sys('rider'), tool('t1'), big('t1'), tool('t2'), big('t2'), tool('t3'), big('t3'), tool('t4'), res('t4'), tool('t5'), res('t5')]
  await send(f, bodyOf(one))
  const two = [...one, tool('t6'), big('t6'), tool('t7'), big('t7'), tool('t8'), big('t8'), tool('t9'), res('t9'), tool('t10'), res('t10')]
  await send(f, bodyOf(two))
  expect(f.rows.map(row => row.reason)).toEqual(['inside', 'inside'])
  const first = (out().messages as BodyMessage[]).findIndex(isNote)
  expect(marked()[0]).toBeGreaterThanOrEqual(first)
})

fetchTest('a large system message after a compaction stays in place at every jump inside the turn', async f => {
  config(f)
  const restored = sys('restored skill text '.repeat(1000))
  const head = [u('summary'), a('answer'), u('prompt'), restored, sys('rider')]
  const messages = (): BodyMessage[] => out().messages
  await send(f, bodyOf([...head, ...stage(0, false)]))
  const one = messages()
  // The cache mark stands on the last message before the kept call, so the restored text is read from the cache.
  expect(blocksOf(one[4]!).some(b => 'cache_control' in b)).toBe(true)
  await send(f, bodyOf([...head, ...stage(0, false), ...stage(1, false)]))
  const two = messages()
  expect(f.rows.map(row => row.reason)).toEqual(['inside', 'inside'])
  for (const body of [one, two]) {
    expect(body.slice(0, 5).map(normalized)).toEqual(head.map(normalized))
    expect(blocksOf(body[5]!)[0]).toMatchObject({ type: 'tool_use', id: 't1' })
    expect(JSON.stringify(body[6])).toContain('contextmon prune')
  }
  expect(two.slice(0, 7).map(normalized)).toEqual(one.slice(0, 7).map(normalized))
})

const stage = (k: number, riders: boolean): BodyMessage[] => [
  tool('t' + (5 * k + 1)), big('t' + (5 * k + 1)), ...(riders ? [sys('rider ' + k)] : []),
  tool('t' + (5 * k + 2)), big('t' + (5 * k + 2)), tool('t' + (5 * k + 3)), big('t' + (5 * k + 3)),
  tool('t' + (5 * k + 4)), res('t' + (5 * k + 4)), tool('t' + (5 * k + 5)), res('t' + (5 * k + 5)),
]

/** The places where OpenAI can end a saved copy, counted apart from the hook. */
const endings = (messages: BodyMessage[]) => messages.filter(m => m.role === 'user').reduce((n, m) => n + blocksOf(m).filter((b, i, all) => i === 0 || (b.type === 'tool_result') !== (all[i - 1]!.type === 'tool_result')).length, 0)

for (const [model, reached] of [['gw/gpt-6.2-astra@account', true], ['claude-opus-5-5', false]] as const) {
  fetchTest('a long turn on ' + model + (reached ? ' keeps a saved copy within 20 message endings at every jump' : ' prunes every run, whatever its number of endings'), async f => {
    config(f)
    const body = [u('p0'), a('answer'), u('prompt')], copies: string[][] = []
    let far = 0, whole = 0
    const request = async () => {
      await send(f, JSON.stringify({ ...JSON.parse(bodyOf(body)), model }))
      const messages: BodyMessage[] = out().messages, now = messages.map(m => JSON.stringify(normalized(m)))
      const copy = copies.filter(c => c.every((m, i) => m === now[i])).reduce((n, c) => Math.max(n, c.length), 0)
      far = Math.max(far, endings(messages.slice(copy)))
      whole = messages.filter(m => m.role === 'user' && JSON.stringify(m).includes('xxxxxxxx')).length
      copies.push(now)
    }
    await request()
    for (let k = 0; k < 40; k++) for (let i = 0, step = stage(k, false); i < step.length; i += 2) {
      body.push(step[i]!, step[i + 1]!)
      await request()
    }
    const jumps = f.rows.filter(row => row.event === 'prune').length
    expect(jumps).toBeGreaterThan(30)
    if (reached) {
      expect(far).toBeLessThanOrEqual(20)
      // Some jumps leave the results before a copy in place, not most of them.
      expect(whole).toBeLessThan(jumps / 2)
    } else {
      expect(far).toBeGreaterThan(20)
      expect(whole).toBeLessThanOrEqual(3)
    }
  })
}

// A mark turns string content into one text block; the API reads both forms as the same text.
const normalized = (m: BodyMessage) => strip({ ...m, content: blocksOf(m) })

fetchTest('a split result on the first call takes a user note before the system messages, and the mark stays on the unchanged part', async f => {
  config(f)
  const pair = { role: 'assistant', content: [...tool('t1').content, ...tool('t2').content] }
  const body = [u('p0'), u('p1'), sys('one'), sys('two'), pair, big('t1'), big('t2'), tool('t3'), big('t3'), a('done'), u('next')]
  const request = JSON.parse(bodyOf(body))
  delete request.messages.at(-1).content[0].cache_control
  request.messages[0].content[0].cache_control = MARK
  await send(f, JSON.stringify(request))
  const messages: BodyMessage[] = out().messages
  expect(messages.map(m => m.role)).toEqual(['user', 'user', 'user', 'system', 'system', 'assistant', 'user'])
  expect(JSON.stringify(messages[2])).toContain('contextmon prune: 3 tool calls')
  const marks = messages.flatMap((m, i) => blocksOf(m).some(b => 'cache_control' in b) ? [i] : [])
  expect(marks).toEqual([0, 1])
  for (const i of marks) expect(messages.slice(0, i + 1).map(normalized)).toEqual(body.slice(0, i + 1).map(normalized))
})

for (const [name, head, riders] of [
  ['A no hook message, a system message inside each run', [u('p0'), a('answer'), u('p')], true],
  ['H hook message after the prompt, no system message inside the runs', [u('p0'), a('answer'), u('p'), sys('hook')], false],
  ['K first turn of the body (kept form), a system message inside each run', [u('p'), sys('hook')], true],
  ['K0 first turn of the body (kept form), no system message inside the runs', [u('p'), sys('hook')], false],
] as const) {
  fetchTest(name + ': four inside jumps mark the previous note', async f => {
    config(f)
    const body: BodyMessage[] = [...head]
    let previous: BodyMessage[] = []
    let note = -1
    for (let k = 0; k < 4; k++) {
      body.push(...stage(k, riders))
      await send(f, bodyOf(body))
      const messages: BodyMessage[] = out().messages
      const marks = messages.flatMap((m, i) => blocksOf(m).some(b => 'cache_control' in b) ? [i] : [])
      if (k > 0) {
        expect(marks[0]).toBe(note)
        expect(JSON.stringify(messages.slice(0, note + 1).map(normalized))).toBe(JSON.stringify(previous.slice(0, note + 1).map(normalized)))
        expect(messages.some((m, i) => m.role === 'system' && messages[i + 1]?.role === 'user')).toBe(false)
        expect(marks.some(i => messages[i]!.role === 'system')).toBe(false)
      }
      const notes = messages.flatMap((m, i) => JSON.stringify(m).includes('contextmon prune:') ? [i] : [])
      expect(notes.length).toBe(k + 1)
      note = notes[k]!
      previous = messages
    }
    expect(f.rows.map(row => row.reason)).toEqual(['inside', 'inside', 'inside', 'inside'])
  })
}

const prose = a('y'.repeat(30000))
const large = (id: string): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(8000) }] })
// The run of t1 sits before 30,000 characters of prose that a jump writes again; the 2 runs hold about 3,200 tokens.
const costly = [u('p'), tool('t1'), res('t1'), prose, u('q'), tool('t2'), large('t2')]
const costlyEnd = [...costly, a('done'), u('next')]

for (const set of [true, false, undefined]) {
  // With no key in the file the gate is on: the default.
  const gate = set !== false
  fetchTest(`B1 pruneBreakEven ${set === undefined ? 'by default refuses' : gate ? 'on refuses' : 'off runs'} a turn-end jump that writes more than the removed text again`, async f => {
    config(f, set === undefined ? {} : { pruneBreakEven: set })
    await send(f, bodyOf(costly))
    expect(f.rows).toEqual([])
    await send(f, bodyOf(costlyEnd))
    expect(f.files.has(P1)).toBe(!gate)
    expect(f.rows.map(row => [row.event, row.reason])).toEqual([gate ? ['prune-skip', 'break-even'] : ['prune', 'turn-end']])
  })
}

fetchTest('B2 pruneBreakEven lets a jump run that pays back', async f => {
  config(f, { pruneBreakEven: true })
  await send(f, bodyOf(fresh.slice(0, -2)))
  await send(f)
  expect(f.rows.map(row => row.reason)).toEqual(['turn-end'])
})

fetchTest('B3 pruneBreakEven passes a jump with no measured request when it pays back its whole kept tail', async f => {
  config(f, { pruneBreakEven: true })
  await send(f)
  expect(f.rows.map(row => row.reason)).toEqual(['turn-end'])
})

fetchTest('B4 pruneBreakEven: the idle jump takes the runs that the gate refused', async f => {
  config(f, { pruneBreakEven: true })
  await send(f, bodyOf(costly))
  f.clock.ms += 3_660_001
  await send(f, bodyOf(costlyEnd))
  expect(f.rows.map(row => row.reason)).toEqual(['idle'])
})

fetchTest('B5 pruneBreakEven logs 1 skip while the same first run waits', async f => {
  config(f, { pruneBreakEven: true })
  await send(f, bodyOf(costly))
  await send(f, bodyOf(costlyEnd))
  await settle()
  const held = (await readSaved(f.$))![0]!.total.held
  expect(held > 0).toBe(true)
  await send(f, bodyOf([...costlyEnd, tool('t3'), res('t3'), tool('t4'), res('t4')]))
  await settle()
  expect((await readSaved(f.$))![0]!.total.held).toBe(held)
  expect(f.rows.map(row => row.reason)).toEqual(['break-even'])
  expect(f.files.has(P1)).toBe(false)
})

fetchTest('B6 pruneBreakEven logs a skip again when another call stands where the refused first run stood', async f => {
  config(f, { pruneBreakEven: true })
  await send(f, bodyOf(costly))
  await send(f, bodyOf(costlyEnd))
  await send(f, bodyOf(costlyEnd.map(m => m === costly[1] ? tool('t9') : m === costly[2] ? res('t9') : m)))
  expect(f.rows.map(row => row.reason)).toEqual(['break-even', 'break-even'])
})

fetchTest('B7 pruneBreakEven counts the text that a run keeps as written again', async f => {
  config(f, { pruneBreakEven: true, pruneInsideTurn: false })
  const keeps = [u('p'), a('before the run'), tool('t1'), res('t1', 'z'.repeat(40000))]
  await send(f, bodyOf(keeps))
  expect(f.rows).toEqual([])
  await send(f, bodyOf([...keeps, a('done'), u('next')]))
  expect(f.rows.map(row => row.reason)).toEqual(['break-even'])
  expect(f.files.has(P1)).toBe(false)
})

fetchTest('B8 pruneBreakEven counts the first call that the note keeps in place as written again', async f => {
  config(f, { pruneBreakEven: true, pruneInsideTurn: false })
  // The run starts at the first assistant message, so its call stays: about 23,000 tokens written again for about 6,000 removed.
  const result: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'z'.repeat(16000) }] }
  const stays = [u('p'), tool('t1', 'c'.repeat(60000)), result]
  await send(f, bodyOf(stays))
  expect(f.rows).toEqual([])
  await send(f, bodyOf([...stays, a('done'), u('next')]))
  expect(f.rows.map(row => row.reason)).toEqual(['break-even'])
  expect(f.files.has(P1)).toBe(false)
})

fetchTest('G1 the gate logs its numbers for a refusal and for a pass', async f => {
  config(f, { pruneBreakEven: true })
  await send(f, bodyOf(costly))
  await send(f, bodyOf(costlyEnd))
  await send(f, bodyOf([...costlyEnd, tool('t3'), res('t3')]))
  const refused = f.diag.filter(row => row.event === 'prune-gate')
  expect(refused.length).toBe(1)
  expect(String(refused[0]!.reason)).toMatch(/^turn-end kept \d+ grown \d+ head \d+ from \d+\/9 refuse$/)
  expect(refused[0]!.tokens).toBe(f.rows.find(row => row.reason === 'break-even')!.tokens)
})

fetchTest('G2 a gate pass logs 1 prune-gate that ends in pass', async f => {
  config(f, { pruneBreakEven: true })
  await send(f, bodyOf(fresh.slice(0, -2)))
  await send(f)
  const gates = f.diag.filter(row => row.event === 'prune-gate')
  expect(gates.length).toBe(1)
  expect(String(gates[0]!.reason)).toMatch(/^turn-end kept \d+ grown \d+ head \d+ from \d+\/8 pass$/)
})

fetchTest('G3 a jump with no measured request is gated with the whole kept tail written again', async f => {
  config(f, { pruneBreakEven: true })
  await send(f, bodyOf(costlyEnd))
  const gates = f.diag.filter(row => row.event === 'prune-gate')
  expect(gates.length).toBe(1)
  expect(String(gates[0]!.reason)).toMatch(/^turn-end kept \d+ grown 0 head \d+ from \d+\/9 unmeasured refuse$/)
  expect(f.rows.map(row => row.reason)).toEqual(['break-even'])
  expect(f.files.has(P1)).toBe(false)
})

fetchTest('G4 a jump with the gate off logs why it was not gated', async f => {
  config(f, { pruneBreakEven: false })
  await send(f, bodyOf(costlyEnd))
  expect(f.diag.filter(row => row.event === 'prune-gate').map(row => [row.tokens, row.reason])).toEqual([[0, 'turn-end off']])
})

const report = (id: string) => u('<system-reminder>\nA background task ended.\n<task-notification>\n<summary>Agent ' + id + ' completed</summary>\n<result>' + ('report ' + id + ' ').repeat(300) + '</result>\n</task-notification>\n</system-reminder>')
const pairs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => [tool('c' + (from + i)), big('c' + (from + i))]).flat()

fetchTest('a jump inside a turn moves an old subagent result to the prune file, and a later request keeps the cut', async f => {
  config(f, { pruneAgentOutput: true, pruneBreakEven: false, pruneInsideTurn: true })
  const run = [u('p'), ...pairs(1, 10), report('one'), ...pairs(11, 20), report('two'), ...pairs(21, 21)]
  await send(f, bodyOf(run))
  const one: BodyMessage[] = out().messages
  expect(f.rows.map(row => row.reason)).toContain('inside')
  expect(JSON.stringify(one)).not.toContain('report one report one')
  expect(JSON.stringify(one)).toContain('the result left the context; read ')
  // The newest result stands behind the replaced part.
  expect(JSON.stringify(one)).toContain('report two report two')
  expect(f.files.get(P1)).toContain('report one report one')
  await send(f, bodyOf([...run, ...pairs(22, 22)]))
  expect((out().messages as BodyMessage[]).slice(1, 3).map(strip)).toEqual(one.slice(1, 3).map(strip))
})

fetchTest('a jump inside a turn moves a subagent result that came in a system message', async f => {
  config(f, { pruneAgentOutput: true, pruneBreakEven: false, pruneInsideTurn: true })
  const row = (id: string): BodyMessage => ({ role: 'system', content: [{ type: 'text', text: 'hook before\n\n' + String(blocksOf(report(id))[0]!.text).split('\n').slice(1, -1).join('\n') + '\n\nhook after' }] })
  const run = [u('p'), ...pairs(1, 10), row('one'), ...pairs(11, 20), row('two'), ...pairs(21, 21)]
  await send(f, bodyOf(run))
  const one: BodyMessage[] = out().messages
  expect(JSON.stringify(one)).not.toContain('report one report one')
  const moved = one.find(m => m.role === 'system' && JSON.stringify(m).includes('Agent one completed'))
  expect(String(blocksOf(moved!)[0]!.text)).toMatch(/^hook before\n\n[\s\S]*the result left the context; read [\s\S]*<\/task-notification>\n\nhook after$/)
  expect(JSON.stringify(one)).toContain('report two report two')
  expect(f.files.get(P1)).toContain('report one report one')
  await send(f, bodyOf([...run, ...pairs(22, 22)]))
  expect(strip((out().messages as BodyMessage[]).find(m => m.role === 'system')!)).toEqual(strip(moved!))
})

fetchTest('a jump inside a turn leaves a subagent result whole with pruneAgentOutput off', async f => {
  config(f, { pruneAgentOutput: false, pruneBreakEven: false, pruneInsideTurn: true })
  await send(f, bodyOf([u('p'), ...pairs(1, 10), report('one'), ...pairs(11, 21)]))
  expect(f.events).toContain('prune')
  expect(JSON.stringify(out().messages)).toContain('report one report one')
})

fetchTest('a stored run that ends at a prompt after a rewind leaves no system message before that prompt', async f => {
  config(f, { pruneBreakEven: false, pruneInsideTurn: true })
  const head = [u('p'), ...pairs(1, 1), sys('hook'), ...pairs(2, 18)]
  await send(f, bodyOf([...head, ...pairs(19, 20)]))
  expect(f.events).toContain('prune')
  await send(f, bodyOf([...head, u('again')]))
  const messages: BodyMessage[] = out().messages
  expect(JSON.stringify(messages)).toContain('contextmon prune:')
  expect(messages.filter((m, i) => m.role === 'system' && messages[i + 1]?.role === 'user')).toEqual([])
  expect(messages.at(-1)).toMatchObject({ role: 'system' })
})

fetchTest('Esc after the state save and before the reply keeps the prune, and the next request sends it', async f => {
  config(f, { pruneBreakEven: false })
  const leave = enterMainStep(1)
  let failure: unknown
  try {
    await flow.handleFetch(f.$, eventOf(bodyOf(fresh)), ORIGIN, async () => { throw new Error('aborted by the user') })
  } catch (err) { failure = err } finally { leave() }
  await settle()
  expect(String(failure)).toContain('aborted by the user')
  await send(f, bodyOf([...fresh, u('again')]))
  expect(JSON.stringify(out().messages)).toContain('contextmon prune:')
  expect(JSON.parse(f.files.get(STATE)!)).toMatchObject({ fails: 0 })
  expect(JSON.parse(f.files.get(STATE)!).off).toBeUndefined()
})

fetchTest('a body over 4 MiB, more than 1M tokens, is pruned within the 10 s hook budget', async f => {
  config(f)
  const text = bodyOf([u('p'), ...pairs(1, 1400), a('done'), u('next')])
  expect(text.length).toBeGreaterThan(4 * 2 ** 20)
  const started = Date.now()
  await send(f, text)
  expect(Date.now() - started).toBeLessThan(10_000)
  expect(f.events).toContain('prune')
  expect((sent.at(-1)!.init.body as string).length).toBeLessThan(200_000)
})
