import { expect, test } from 'claude-code/testing'

import { countMarks, type Block, type BodyMessage } from '../hooks/body'
import { enterMainStep } from '../hooks/cache'
import { FETCH_TEXT, handleFetch, requestPrune, resetFetch } from '../hooks/fetchflow'
import { dropMemory, loadState, setMemory, type StoredRun } from '../hooks/prunestate'
import { fake, settle, type Fake } from './fake'

const u = (text: string): BodyMessage => ({ role: 'user', content: [{ type: 'text', text }] })
const a = (text: string): BodyMessage => ({ role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text }] })
const call = (id: string, say = ''): BodyMessage => ({ role: 'assistant', content: [...(say ? [{ type: 'text', text: say }] : []), { type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] })
const res = (id: string, own = ''): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'out ' + id }] }, ...(own ? [{ type: 'text', text: own }] : [])] })
const sys = (text = 'note'): BodyMessage => ({ role: 'system', content: text })
const tcall = (id: string): BodyMessage => ({ role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, ...call(id).content] as Block[] })
const MARK = { type: 'ephemeral', ttl: '1h' }
const DIR = '/h/.claude/contextmon/prune/ca-1'
const STATE = DIR + '/state.json'
const P1 = DIR + '/p1.md'
const ORIGIN = { plugin: 'engine' }
const URL = 'https://api.example/v1/messages?beta=true'

type FetchEvent = { url: string; init: { method: string; headers: { a: string }; body: string | { base64: string } } }
const sent: FetchEvent[] = []
const given: FetchEvent[] = []
const filed: { file: boolean; state: string | undefined }[] = []
const answers: number[] = []

function bodyOf(messages: BodyMessage[]): string {
  const last = messages.at(-1)!
  const blocks = last.content as Block[]
  const marked = { ...last, content: [...blocks.slice(0, -1), { ...blocks.at(-1)!, cache_control: MARK }] }
  return JSON.stringify({ model: 'm', system: [{ type: 'text', text: 's', cache_control: MARK }], messages: [...messages.slice(0, -1), marked] })
}

function eventOf(body: FetchEvent['init']['body']): FetchEvent {
  return { url: URL, init: { method: 'POST', headers: { a: 'b' }, body } }
}

function dispatch(f: Fake, event: FetchEvent, origin = ORIGIN, aborted = false) {
  given.push(event)
  const next = async (e: FetchEvent) => {
    sent.push(e)
    filed.push({ file: f.files.has(P1), state: f.files.get(STATE) })
    return { value: { status: answers.shift() ?? 200 } }
  }
  return handleFetch(f.$, event, origin, Object.assign(next, aborted ? { signal: { aborted: true } } : {}))
}

async function send(f: Fake, messages: BodyMessage[], o: { main: boolean; step?: number; aborted?: boolean } = { main: true }) {
  const leave = o.main ? enterMainStep(o.step ?? messages.length) : undefined
  try {
    return await dispatch(f, eventOf(bodyOf(messages)), ORIGIN, o.aborted)
  } finally {
    leave?.()
  }
}

const out = () => JSON.parse(sent.at(-1)!.init.body as string)
function strip(message: BodyMessage): BodyMessage {
  return Array.isArray(message.content)
    ? { ...message, content: message.content.map(({ cache_control: _, ...block }) => block) }
    : message
}

function fetchTest(name: string, run: (f: Fake) => Promise<void>, options?: Parameters<typeof fake>[0]) {
  test(name, async () => {
    dropMemory()
    resetFetch()
    sent.length = given.length = filed.length = answers.length = 0
    await run(fake(options))
    await settle()
  })
}

const T1 = [u('p1'), call('t1'), res('t1'), sys(), call('t2'), res('t2'), a('A1')]
const T2 = [u('p2'), call('t3'), res('t3', 'also abc'), a('A2')]
const LONG = [u('p1'), call('t1'), res('t1'), call('t2'), res('t2'), call('t3'), res('t3'), call('t4'), res('t4')]

fetchTest('other_requests_pass_as_the_same_object', async f => {
  await requestPrune(f.$, { keep: 0 })
  const before = f.files.get(STATE)
  const event = eventOf(bodyOf([...T1, u('p2')]))
  for (const [e, origin] of [
    [event, { plugin: 'x' }],
    [{ ...event, init: { ...event.init, method: 'GET' } }, ORIGIN],
    [{ ...event, url: URL.split('?')[0] + '/count_tokens' }, ORIGIN],
    [eventOf({ base64: 'eA==' }), ORIGIN],
  ] as const) {
    await dispatch(f, e, origin)
    expect(sent.at(-1)).toBe(e)
  }
  expect([...f.files]).toEqual([[STATE, before]])
})
fetchTest('with_no_run_and_no_flag_the_body_is_not_parsed', async f => {
  await send(f, [...T1, u('p2')])
  expect(sent[0]).toBe(given[0])              // the same object, so byte for byte
  expect(f.files.size).toBe(0)
})
fetchTest('the_flag_makes_one_jump_at_a_turn_start', async f => {
  expect(await requestPrune(f.$, { keep: 0 })).toBe(FETCH_TEXT.flagged({ keep: 0 }))
  await send(f, [...T1, ...T2, u('p3')])
  await settle()
  const m = out().messages
  expect(m.map((x: BodyMessage) => x.role)).toEqual(['user', 'user', 'system', 'assistant', 'user', 'user', 'assistant', 'user'])
  expect(m[1].content[0].text).toContain('2 tool calls removed here. Full text: ' + P1 + ']')
  expect(m[2]).toEqual(T1[3])                 // the rider stays, after the note
  expect(m[3]).toEqual(T1[6])                 // the final answer, thinking included, untouched
  expect(m[5].content[0].text).toContain('\nr3 L')
  expect(m[5].content[1]).toEqual({ type: 'text', text: 'also abc' })   // a person's text stays
  expect(f.files.has(P1)).toBe(true)
  const state = JSON.parse(f.files.get(STATE)!)
  expect(state.runs.map((r: StoredRun) => r.first)).toEqual(['t1', 't3'])
  expect(state.flag).toBeUndefined()
  expect(f.events).toEqual(['prune'])
  expect(f.rows[0]).toMatchObject({ event: 'prune', reason: 'manual' })
  expect(f.rows[0]!.tokens as number).toBeGreaterThan(0)
  expect(filed[0]!.file).toBe(true)           // the file and the state are on disk before the body leaves
  expect(JSON.parse(filed[0]!.state!).runs.length).toBe(2)
  expect(out().model).toBe('m')
  expect(sent[0]!.init.headers).toEqual({ a: 'b' })
})
fetchTest('keep_1_leaves_the_newest_finished_turn_whole', async f => {
  await requestPrune(f.$, { keep: 1 })
  await send(f, [...T1, ...T2, u('p3')])
  expect(out().messages.slice(4)).toEqual(JSON.parse(bodyOf([...T2, u('p3')])).messages)
})
fetchTest('the_flag_waits_while_a_turn_runs_and_the_mark_is_set', async f => {
  await requestPrune(f.$, { keep: 0 })
  const input = [...T1, u('p2'), call('t3'), res('t3')]
  await send(f, input)
  expect(out().messages.map(strip)).toEqual(JSON.parse(bodyOf(input)).messages.map(strip))
  expect(out().messages[0].content.at(-1).cache_control).toEqual(MARK)
  expect(f.files.has(P1)).toBe(false)
  expect((await loadState(f.$)).flag).toEqual({ keep: 0 })
})
fetchTest('later_requests_get_the_same_bytes_for_a_stored_run', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])
  const first = JSON.stringify(out().messages.slice(0, 4).map(strip))
  dropMemory()                                 // a reload: the state comes from the file
  await send(f, [...T1, u('p2'), call('t3'), res('t3')])
  expect(JSON.stringify(out().messages.slice(0, 4).map(strip))).toBe(first)
  expect([...f.files.keys()].sort()).toEqual([P1, STATE])
})
fetchTest('the_mark_sits_before_the_first_waiting_run', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])              // the jump: the first waiting run started at index 1, so the mark is on p1
  expect(out().messages[0].content.at(-1).cache_control).toEqual(MARK)
  await send(f, [...T1, u('p2'), call('t3'), res('t3')])
  const m = out().messages                     // p1, note, rider, A1, p2, call t3, res t3
  expect(m[4].content.at(-1).cache_control).toEqual(MARK)
  expect(m[0].content.at(-1).cache_control).toBeUndefined()
})
fetchTest('four_marks_mean_no_jump_and_no_mark', async f => {
  await requestPrune(f.$, { keep: 0 })
  const body = JSON.parse(bodyOf([...T1, u('p2')]))
  body.system.push(...body.system, ...body.system)
  const leave = enterMainStep(body.messages.length)
  try {
    await dispatch(f, eventOf(JSON.stringify(body)))
  } finally {
    leave()
  }
  expect(sent[0]).toBe(given[0])
  await settle()
  expect(f.events).toEqual(['prune-skip'])
  expect((await loadState(f.$)).flag).toEqual({ keep: 0 })
})
fetchTest('a_request_outside_a_main_step_keeps_the_flag', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, ...T2, u('p3')], { main: false })
  await settle()
  expect(f.files.has(P1)).toBe(false)
  expect(f.events).toEqual([])
  expect((await loadState(f.$)).flag).toEqual({ keep: 0 })
})
fetchTest('a_single_prompt_body_keeps_the_flag_and_two_turns_without_tools_clear_it', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [u('title?')])
  expect(sent[0]).toBe(given[0])
  expect((await loadState(f.$)).flag).toEqual({ keep: 0 })
  await send(f, [u('p1'), a('A1'), u('p2')])
  await settle()
  expect((await loadState(f.$)).flag).toBeUndefined()
  expect(f.events).toEqual(['prune-skip'])
})
fetchTest('a_turn_without_a_final_answer_is_not_pruned_at_a_turn_end', async f => {
  await requestPrune(f.$, { keep: 0 })
  const input = [u('p1'), call('t1'), res('t1'), u('p2')]
  await send(f, input)
  await settle()
  expect(out().messages.map(strip)).toEqual(JSON.parse(bodyOf(input)).messages.map(strip))
  expect(f.files.has(P1)).toBe(false)
  expect(f.events).toEqual(['prune-skip'])
})
fetchTest('the_inside_flag_prunes_a_running_turn_and_keeps_4_tool_messages', async f => {
  expect(await requestPrune(f.$, { inside: true })).toBe(FETCH_TEXT.flagged({ inside: true }))
  await send(f, LONG)
  await settle()
  const m = out().messages
  expect(m.map((x: BodyMessage) => x.role)).toEqual(['user', 'user', 'assistant', 'user', 'assistant', 'user'])
  expect(m[1].content[0].text).toContain('2 tool calls removed here')
  expect(strip(m[2])).toEqual(LONG[5])
  expect(JSON.parse(f.files.get(STATE)!).runs).toEqual([expect.objectContaining({ first: 't1', last: 't2' })])
  expect(f.events).toEqual(['prune'])
})
fetchTest('the_inside_flag_waits_for_6_tool_messages_and_for_a_turn_that_runs', async f => {
  await requestPrune(f.$, { inside: true })
  await send(f, LONG.slice(0, 5))             // 4 tool messages
  await send(f, [...T1, u('p2')])             // a fresh turn
  expect(f.files.has(P1)).toBe(false)
  expect((await loadState(f.$)).flag).toEqual({ inside: true })
})
fetchTest('the_inside_jump_keeps_a_part_that_starts_with_thinking', async f => {
  await requestPrune(f.$, { inside: true })
  await send(f, [u('p1'), tcall('t1'), res('t1'), call('t2'), res('t2'), tcall('t3'), res('t3'), call('t4'), res('t4'), call('t5'), res('t5')])
  const m = out().messages                     // p1, note, tcall t3, res t3, call t4, res t4, call t5, res t5
  expect(m.length).toBe(8)
  expect(m[2].content[0].type).toBe('thinking')
})
fetchTest('the_inside_jump_waits_when_no_thinking_start_is_in_reach', async f => {
  await requestPrune(f.$, { inside: true })
  await send(f, [u('p1'), tcall('t1'), res('t1'), call('t2'), res('t2'), call('t3'), res('t3'), call('t4'), res('t4')])
  expect(f.files.has(P1)).toBe(false)
  expect((await loadState(f.$)).flag).toEqual({ inside: true })
})
fetchTest('a_stopped_prune_still_replaces_stored_runs', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])
  await setMemory(f.$, { ...(await loadState(f.$)), fails: 2, stopped: 'write' })
  await send(f, [...T1, u('p2'), call('t3'), res('t3')])
  expect(out().messages[1].content[0].text).toContain('2 tool calls removed here')
  expect(await requestPrune(f.$, { keep: 0 })).toBe(FETCH_TEXT.off('write'))
})
fetchTest('a_turn_with_no_final_answer_does_not_hold_the_mark', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])              // t1..t2 stored
  await send(f, [...T1, u('p2'), call('t5'), res('t5'), u('p3'), call('t3'), res('t3')])
  const m = out().messages                     // p1, note, rider, A1, p2, call t5, res t5, p3, call t3, res t3
  expect(m[7].content.at(-1).cache_control).toEqual(MARK)
  expect(m[4].content.at(-1).cache_control).toBeUndefined()
})
fetchTest('two_requests_at_once_make_one_jump', async f => {
  await requestPrune(f.$, { keep: 0 })
  await Promise.all([send(f, [...T1, u('p2')]), send(f, [...T1, u('p2')])])
  await settle()
  expect(f.events.filter(e => e === 'prune').length).toBe(1)
  const sentMessages = (i: number) => JSON.stringify(JSON.parse(sent[i]!.init.body as string).messages.map(strip))
  expect(sentMessages(0)).toBe(sentMessages(1))     // the marks are stripped: the mark of the second body depends on when the first answer lands
})
fetchTest('a_jump_with_no_answer_keeps_its_mark_until_an_answer_under_400', async f => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(529, 200)
  await send(f, [...T1, u('p2')])              // the jump; the API answers 529
  await send(f, [...T1, u('p2')])              // the engine sends again: no run waits, the mark stays before the note
  expect(out().messages[1].content[0].text).toContain('2 tool calls removed here')
  expect(out().messages[0].content.at(-1).cache_control).toEqual(MARK)
  await send(f, [...T1, u('p2')])              // after the 200: the body's own end mark is enough
  expect(out().messages[0].content.at(-1).cache_control).toBeUndefined()
  expect(sent.length).toBe(3)                  // the hook sends a 529 once
})
fetchTest('a_second_jump_leaves_the_mark_before_the_first_unanswered_one', async f => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(529, 529)
  await send(f, [...T1, u('p2')])              // jump A (t1..t2), no answer
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, ...T2, u('p3')])       // jump B (t3), no answer
  await send(f, [...T1, ...T2, u('p3')])       // p1, note A, rider, A1, p2, note B, A2, p3
  expect(out().messages.length).toBe(8)
  expect(out().messages[0].content.at(-1).cache_control).toEqual(MARK)
  expect(out().messages[4].content.at(-1).cache_control).toBeUndefined()
})
fetchTest('stored_runs_are_replaced_outside_a_main_step', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])
  await send(f, [...T1, u('p2'), call('t3'), res('t3')], { main: false })
  expect(out().messages[1].content[0].text).toContain('2 tool calls removed here')
})
fetchTest('a_stored_run_that_overlaps_another_is_replaced_once', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])
  const state = await loadState(f.$)
  await setMemory(f.$, { ...state, runs: [...state.runs, { first: 't2', last: 't2', note: 'X' }] })
  await send(f, [...T1, u('p2')])
  expect(out().messages.length).toBe(5)        // p1, note, rider, A1, p2
  expect(JSON.stringify(out().messages)).not.toContain('"X"')
})
fetchTest('a_late_hook_sends_nothing', async f => {
  await requestPrune(f.$, { keep: 0 })
  let thrown = false
  try { await send(f, [...T1, u('p2')], { main: true, aborted: true }) } catch { thrown = true }
  expect(thrown).toBe(true)
  expect(sent.length).toBe(0)
  dropMemory()                                 // with no state the body would pass through: a late hook sends nothing there too
  f.files.clear()
  thrown = false
  try { await send(f, [u('p')], { main: true, aborted: true }) } catch { thrown = true }
  expect(thrown).toBe(true)
  expect(sent.length).toBe(0)
})
fetchTest('the_fault_switch_adds_marks_up_to_5_and_no_resend_returns_the_400', async f => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(400)
  const res = await send(f, [...T1, u('p2')])
  expect(countMarks(out())).toBe(5)
  expect(res.value.status).toBe(400)
  expect(sent.length).toBe(1)
  expect(f.logs.filter(line => line === 'contextmon: prune status: 400 again=-')).toHaveLength(1)
  expect((await loadState(f.$)).off).toBeUndefined()
}, { env: { CONTEXTMON_PRUNE_FAULT: '1', CONTEXTMON_PRUNE_NORESEND: '1' } })
fetchTest('the_fetch_line_names_the_jump_and_why_a_flag_stayed', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2'), call('t3'), res('t3')])
  expect(f.logs).toHaveLength(1)
  expect(f.logs[0]!.startsWith('contextmon: prune fetch: messages=10 stored=0/0 jump=0 waiting=2 mark=0 ')).toBe(true)
  expect(f.logs[0]!).toContain(' step=10 why=turn ')
  await send(f, [...T1, u('p2')])
  expect(f.logs).toHaveLength(2)
  expect(f.logs[1]!).toContain(' jump=2 ')
  expect(f.logs[1]!).toContain(' why=- ')
})
fetchTest('a_run_the_body_no_longer_holds_is_left_alone', async f => {
  await setMemory(f.$, { runs: [{ first: 'x1', last: 'x2', note: 'N' }], fails: 0 })
  await send(f, [...T1, u('p2')])
  expect(sent[0]).toBe(given[0])
})
fetchTest('a_failed_write_gives_no_jump_and_two_failures_stop_the_jumps', async f => {
  await setMemory(f.$, { runs: [], fails: 0, flag: { keep: 0 } })
  const messages = [...T1, u('p2')]
  for (let i = 0; i < 2; i++) {
    await send(f, messages)
    expect(out().messages.map(strip)).toEqual(messages)
  }
  await settle()
  expect(f.events).toEqual(['prune-skip', 'prune-skip', 'prune-off'])
  expect(f.toasts.length).toBe(1)
  expect((await loadState(f.$)).stopped).toBe('write')
  expect(await requestPrune(f.$, { keep: 0 })).toBe(FETCH_TEXT.off('write'))
}, { writeFails: true })
fetchTest('a_failed_state_move_removes_the_prune_file_and_sends_no_note', async f => {
  await setMemory(f.$, { runs: [], fails: 0, flag: { keep: 0 } })
  const writeFile = f.$.fs.write, written: string[] = []
  f.$.fs.write = (path, text) => { written.push(path); return writeFile(path, text) }
  const messages = [...T1, u('p2')]
  await send(f, messages)
  expect(written).toContain(P1)
  expect(f.runs).toContainEqual(['rm', '-f', '--', P1])
  expect(f.files.has(P1)).toBe(false)
  expect(out().messages.map(strip)).toEqual(messages)
}, { fails: ['mv'] })
fetchTest('a_400_sends_the_engines_body_once_and_turns_the_prune_off', async f => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(400, 200)
  const res = await send(f, [...T1, u('p2')])
  expect(res.value!.status).toBe(200)
  expect(sent.length).toBe(2)
  expect(sent[1]).toBe(given[0])
  expect((await loadState(f.$)).off).toBe('status 400')
  expect(f.toasts.length).toBe(1)
  await send(f, [...T1, u('p2')])
  expect(sent[2]).toBe(given[1])              // off: nothing is replaced
})
fetchTest('a_400_for_both_bodies_keeps_the_prune_on', async f => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(400, 400)
  expect((await send(f, [...T1, u('p2')])).value!.status).toBe(400)
  expect((await loadState(f.$)).off).toBeUndefined()
})
fetchTest('bad_json_is_a_shape_failure_and_the_request_goes_on', async f => {
  await requestPrune(f.$, { keep: 0 })
  const event = eventOf('not json')
  await dispatch(f, event)
  expect(sent[0]).toBe(event)
  await settle()
  expect(f.events).toEqual(['prune-skip'])
})
fetchTest('the_shape_switch_logs_one_line_for_every_model_request', async f => {
  await send(f, [u('p')])
  expect(sent[0]).toBe(given[0])
  expect(f.logs).toHaveLength(1)
  expect(f.logs[0]!.startsWith('contextmon: prune shape: keys=messages,model,system roles=u ')).toBe(true)
  resetFetch()
  const quiet = fake()
  await send(quiet, [u('p')])
  expect(quiet.logs).toEqual([])
}, { env: { CONTEXTMON_PRUNE_SHAPE: '1' } })
fetchTest('a_failed_switch_read_uses_no_switches_and_is_retried', async f => {
  const get = f.$.env.get
  let reads = 0
  f.$.env.get = name => {
    if (name === 'CONTEXTMON_PRUNE_NORESEND' && ++reads === 1) throw new Error('env read failed')
    return get(name)
  }
  await send(f, [u('p')])
  expect(sent[0]).toBe(given[0])
  expect(f.logs).toHaveLength(0)
  await send(f, [u('p')])
  expect(f.logs).toHaveLength(1)
}, { env: { CONTEXTMON_PRUNE_SHAPE: '1' } })
