import { expect } from 'claude-code/testing'

import type { EngineInterface, HookFor, On } from 'claude-code'

import { bodyTokens, PRICE, sawtooth } from '../hooks/saved'

import { countMarks, type BodyMessage } from '../hooks/body'
import { enterMainStep, noteSent, registerCache, resetCache } from '../hooks/cache'
import { callHash } from '../hooks/reads'
import { FETCH_TEXT, requestDry, requestPrune, resetFetch } from '../hooks/fetchflow'
import { dropMemory, loadState, setMemory, type StoredRun } from '../hooks/prunestate'
import { fake, settle, type Fake } from './fake'
import { u, a, call, res, sys, tcall, MARK, STATE, P1, ORIGIN, URL, sent, given, filed, answers, bodyOf, plainBodyOf, subBodyOf, eventOf, dispatch, send, out, strip, fetchTest } from './fetchhelp'

const pruneOff = { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneEnabled: false }) }
const T1 = [u('p1'), call('t1'), res('t1'), sys(), call('t2'), res('t2'), a('A1')]
const AFTER_ANSWER = [u('p0'), sys(), a('a0'), ...T1]
const T2 = [u('p2'), call('t3'), res('t3', 'also abc'), a('A2')]
const LONG = [u('p1'), call('t1'), res('t1'), call('t2'), res('t2'), call('t3'), res('t3'), call('t4'), res('t4')]

for (const mode of ['main', 'sub']) {
  fetchTest('a request counts what the prune left out of the engine body, with no compaction model: ' + mode, async f => {
    const result: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'big', content: 'x'.repeat(30000) }] }
    const messages = [u('first'), call('big'), result, a('done'), u('next')]
    let first
    if (mode === 'sub') await dispatch(f, eventOf(subBodyOf(messages)))
    else {
      await requestPrune(f.$, { keep: 0 })
      const leave = enterMainStep(messages.length)
      try { await dispatch(f, eventOf(bodyOf(messages))); first = leave().sent } finally { leave() }
    }
    await settle()
    const full = bodyTokens(given[0]!.init.body as string), left = bodyTokens(sent[0]!.init.body as string)
    // A body larger than any compaction threshold still counts all it left out.
    if (mode === 'main') expect(full - left).toBeGreaterThan(5000)
    if (mode !== 'sub') expect(first).toEqual({ left, removed: full - left, over: 0, ceiling: 0, readback: false })
    const day = JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-' + mode + '.json')!)
    expect(mode === 'sub' ? day.sub : day).toMatchObject({ sent: left, removed: Math.max(0, full - left), over: Math.max(0, left - full) })
  }, { id: mode, files: { '/h/.claude/contextmon/config.json': JSON.stringify({ pruneSubagents: true, cpcEnabled: true, cpcThresholdTokens: 10000 }) } })
}

fetchTest('a body past the ceiling prices removed against the sawtooth, the day file against the engine body', async f => {
  f.$.session.usage = async () => ({ context: { window: 100_000 } }) as Awaited<ReturnType<EngineInterface['session']['usage']>>
  const result: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'big', content: 'x'.repeat(300_000) }] }
  const messages = [u('first'), call('big'), result, a('done'), u('next')]
  await requestPrune(f.$, { keep: 0 })
  const leave = enterMainStep(messages.length)
  let first
  try { await dispatch(f, eventOf(bodyOf(messages))); first = leave().sent } finally { leave() }
  await settle()
  const full = bodyTokens(given[0]!.init.body as string), left = bodyTokens(sent[0]!.init.body as string), base = sawtooth(full, 100_000)
  expect(full).toBeGreaterThan(100_000)
  expect(base).toBeLessThan(full)
  expect(first).toMatchObject({ left, removed: base - left, over: 0 })
  expect(JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-ca-1.json')!)).toMatchObject({ sent: left, removed: full - left, over: 0, plainCut: full - left, plainOver: 0 })
})

fetchTest('the ceiling is compared with the body in real tokens: the stream ratio scales it', async f => {
  resetCache()
  f.$.session.usage = async () => ({ context: { window: 100_000 } }) as Awaited<ReturnType<EngineInterface['session']['usage']>>
  let hook!: HookFor<'turn.step'>
  registerCache(((_event: string, fn: never) => { hook = fn }) as On)
  // A priced request with k = 2: real tokens are twice the estimate.
  await hook(f.$, { turnId: 't', index: 0, model: 'm', messageCount: 1 }, (() => {
    noteSent(undefined, { left: 100, removed: 0, over: 0, ceiling: 0, readback: false })
    return (async function* () { return { usage: { cache_read_input_tokens: 200 } } })()
  }) as never).next()
  await settle()
  const result: BodyMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'big', content: 'x'.repeat(200_000) }] }
  const messages = [u('first'), call('big'), result, a('done'), u('next')]
  await requestPrune(f.$, { keep: 0 })
  const leave = enterMainStep(messages.length)
  let first
  try { await dispatch(f, eventOf(bodyOf(messages))); first = leave().sent } finally { leave() }
  await settle()
  const full = bodyTokens(given[0]!.init.body as string), left = bodyTokens(sent[0]!.init.body as string), base = sawtooth(full * 2, 100_000) / 2
  // Below the ceiling in estimated tokens, past it in real ones.
  expect(full).toBeLessThan(100_000)
  expect(full * 2).toBeGreaterThan(100_000)
  expect(first).toMatchObject({ left, removed: Math.max(0, base - left) })
  expect(base).toBeLessThan(full)
  resetCache()
})

fetchTest('a compaction is credited 1 time: a dip below the ceiling and back books no second credit', async f => {
  f.$.session.usage = async () => ({ context: { window: 100_000 } }) as Awaited<ReturnType<EngineInterface['session']['usage']>>
  const step = async (chars: number) => {
    const messages = [u('first'), call('big'), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'big', content: 'x'.repeat(chars) }] } as BodyMessage, a('done'), u('next')]
    await requestPrune(f.$, { keep: 0 })
    const leave = enterMainStep(messages.length)
    try { await dispatch(f, eventOf(bodyOf(messages))); return { full: bodyTokens(given.at(-1)!.init.body as string), ceiling: leave().sent!.ceiling } } finally { leave() }
  }
  // Under, past, under again, past again, a host compaction, past.
  const steps = []
  for (const chars of [250_000, 300_000, 250_000, 300_000, 20_000, 300_000]) steps.push(await step(chars))
  expect(steps.map(s => s.full > 100_000)).toEqual([false, true, false, true, false, true])
  expect(steps.map(s => s.ceiling)).toEqual([0, 100_000, 0, 0, 0, 100_000])
})

fetchTest('a small side request of the main stream between 2 requests past the ceiling books no second credit', async f => {
  f.$.session.usage = async () => ({ context: { window: 100_000 } }) as Awaited<ReturnType<EngineInterface['session']['usage']>>
  const messagesOf = (chars: number) => [u('first'), call('big'), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'big', content: 'x'.repeat(chars) }] } as BodyMessage, a('done'), u('next')]
  const step = async (chars: number) => {
    const messages = messagesOf(chars)
    await requestPrune(f.$, { keep: 0 })
    const leave = enterMainStep(messages.length)
    try { await dispatch(f, eventOf(bodyOf(messages))); return leave().sent!.ceiling } finally { leave() }
  }
  await step(250_000)
  const before = await step(300_000)
  await requestPrune(f.$, { keep: 0 })
  await dispatch(f, eventOf(plainBodyOf(messagesOf(20_000))))
  await settle()
  expect(sent.at(-1)!.init.body).not.toBe(given.at(-1)!.init.body)
  expect([before, await step(310_000)]).toEqual([100_000, 0])
})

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
  expect(Object.fromEntries(f.files)).toEqual(pruneOff)
}, { files: pruneOff })
fetchTest('dry_reports_once_without_pruning_when_automatic_pruning_is_off', async f => {
  const input = [...AFTER_ANSWER, ...T2, u('p3')]
  expect(await requestDry(f.$)).toBe(FETCH_TEXT.dry)
  await send(f, input)
  await send(f, input)
  await settle()
  expect(f.events).toEqual(['prune-dry'])
  expect(f.rows[0]).toMatchObject({ reason: '2 runs' })
  expect(f.rows[0]!.tokens as number).toBeGreaterThan(0)
  expect(sent[0]).toBe(given[0])
  expect(f.files.has(P1)).toBe(false)
  expect(f.files.has(STATE)).toBe(false)
  expect((await loadState(f.$)).flag).toBeUndefined()
}, { files: pruneOff })
fetchTest('dry_refuses_a_pending_manual_prune', async f => {
  await requestPrune(f.$, { keep: 0 })
  expect(await requestDry(f.$)).toBe('a prune is already requested; the dry run waits for none.')
  expect((await loadState(f.$)).flag).toEqual({ keep: 0 })
})
fetchTest('the_flag_makes_one_jump_at_a_turn_start', async f => {
  expect(await requestPrune(f.$, { keep: 0 })).toBe(FETCH_TEXT.flagged({ keep: 0 }))
  await send(f, [...AFTER_ANSWER, ...T2, u('p3')])
  await settle()
  const m = out().messages
  expect(m.map((x: BodyMessage) => x.role)).toEqual(['user', 'system', 'assistant', 'user', 'user', 'system', 'assistant', 'user', 'user', 'assistant', 'user'])
  expect(m[4].content[0].text).toContain('2 tool calls ran here, and the model read the output. The text left the context; read ' + P1 + ' to get it back.]')
  expect(m[5]).toEqual(T1[3])                 // the rider stays, after the note
  expect(m[6]).toEqual(T1[6])                 // the final answer, thinking included, untouched
  expect(m[8].content[0].text).toContain('\nr3 L')
  expect(m[8].content[1]).toEqual({ type: 'text', text: 'also abc' })   // a person's text stays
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
fetchTest('a later jump passes the growth since the last counted request', async f => {
  const first = [...T1, u('p2')], next = [...T1, ...T2, u('p3')]
  await requestPrune(f.$, { keep: 0 })
  await send(f, first)
  await settle()
  await requestPrune(f.$, { keep: 0 })
  const leave = enterMainStep(next.length)
  try {
    await dispatch(f, eventOf(bodyOf(next)))
    expect(leave()).toMatchObject({ jumped: true, grown: bodyTokens(bodyOf(next)) - bodyTokens(bodyOf(first)) })
  } finally { leave() }
})
fetchTest('keep_1_leaves_the_newest_finished_turn_whole', async f => {
  await requestPrune(f.$, { keep: 1 })
  await send(f, [...T1, ...T2, u('p3')])
  expect(out().messages.slice(5)).toEqual(JSON.parse(bodyOf([...T2, u('p3')])).messages)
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
  const first = JSON.stringify(out().messages.slice(0, 5).map(strip))
  dropMemory()                                 // a reload: the state and tag come from disk
  resetFetch()
  await send(f, [...T1, u('p2'), call('t3'), res('t3')])
  expect(JSON.stringify(out().messages.slice(0, 5).map(strip))).toBe(first)
  await settle()                               // the day file's write runs beside the request
  expect([...f.files.keys()].sort()).toEqual([P1, STATE, '/h/.claude/contextmon/saved-1970-01-01-ca-1.json', '/h/.claude/contextmon/tags/ca-1.-'])
})
fetchTest('the_mark_sits_before_the_first_waiting_run', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])              // the jump: the first waiting run started at index 1, so the mark is on p1
  expect(out().messages[0].content.at(-1).cache_control).toEqual(MARK)
  await send(f, [...T1, u('p2'), call('t3'), res('t3')])
  const m = out().messages                     // p1, call t1, kept result, rider, A1, p2, call t3, res t3
  expect(m[5].content.at(-1).cache_control).toEqual(MARK)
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
  expect(m.map((x: BodyMessage) => x.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user'])
  expect(m[1]).toEqual(LONG[1])
  expect(m[2].content[0].content).toContain('2 tool calls ran here, and the model read the output.')
  expect(strip(m[3])).toEqual(LONG[5])
  expect(JSON.parse(f.files.get(STATE)!).runs).toEqual([expect.objectContaining({ first: 't1', last: 't2', kept: true })])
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
  const m = out().messages                     // p1, tcall t1, kept result, tcall t3, res t3, call t4, res t4, call t5, res t5
  expect(m.length).toBe(9)
  expect(m[3].content[0].type).toBe('thinking')
})
fetchTest('the_inside_jump_waits_when_no_thinking_start_is_in_reach', async f => {
  await requestPrune(f.$, { inside: true })
  await send(f, [u('p1'), tcall('t1'), res('t1'), call('t2'), res('t2'), call('t3'), res('t3'), call('t4'), res('t4')])
  expect(f.files.has(P1)).toBe(false)
  expect((await loadState(f.$)).flag).toEqual({ inside: true })
})
fetchTest('a_stopped_prune_still_replaces_stored_runs', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...AFTER_ANSWER, u('p2')])
  await setMemory(f.$, { ...(await loadState(f.$)), fails: 2, stopped: 'write' })
  await send(f, [...AFTER_ANSWER, u('p2'), call('t3'), res('t3')])
  expect(out().messages[4].content[0].text).toContain('2 tool calls ran here, and the model read the output.')
  expect(await requestPrune(f.$, { keep: 0 })).toBe(FETCH_TEXT.off('write'))
})
fetchTest('a_turn_with_no_final_answer_does_not_hold_the_mark', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])              // t1..t2 stored
  await send(f, [...T1, u('p2'), call('t5'), res('t5'), u('p3'), call('t3'), res('t3')])
  const m = out().messages                     // p1, call t1, kept result, rider, A1, p2, call t5, res t5, p3, call t3, res t3
  expect(m[8].content.at(-1).cache_control).toEqual(MARK)
  expect(m[5].content.at(-1).cache_control).toBeUndefined()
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
  await send(f, [...AFTER_ANSWER, u('p2')])              // the jump; the API answers 529
  await send(f, [...AFTER_ANSWER, u('p2')])              // the engine sends again: no run waits, the mark stays before the note
  expect(out().messages[4].content[0].text).toContain('2 tool calls ran here, and the model read the output.')
  expect(out().messages[3].content.at(-1).cache_control).toEqual(MARK)
  await send(f, [...AFTER_ANSWER, u('p2')])              // after the 200: the body's own end mark is enough
  expect(out().messages[3].content.at(-1).cache_control).toBeUndefined()
  expect(sent.length).toBe(3)                  // the hook sends a 529 once
})
fetchTest('a_second_jump_leaves_the_mark_before_the_first_unanswered_one', async f => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(529, 529)
  await send(f, [...AFTER_ANSWER, u('p2')])              // jump A (t1..t2), no answer
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...AFTER_ANSWER, ...T2, u('p3')])       // jump B (t3), no answer
  await send(f, [...AFTER_ANSWER, ...T2, u('p3')])       // after p0, p1, note A, rider, A1, p2, note B, A2, p3
  expect(out().messages.length).toBe(11)
  expect(out().messages[3].content.at(-1).cache_control).toEqual(MARK)
  expect(out().messages[7].content.at(-1).cache_control).toBeUndefined()
})
fetchTest('stored_runs_are_replaced_outside_a_main_step', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...AFTER_ANSWER, u('p2')])
  await send(f, [...AFTER_ANSWER, u('p2'), call('t3'), res('t3')], { main: false })
  expect(out().messages[4].content[0].text).toContain('2 tool calls ran here, and the model read the output.')
})
fetchTest('a_stored_run_that_overlaps_another_is_skipped', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])
  const state = await loadState(f.$)
  await setMemory(f.$, { ...state, runs: [...state.runs, { first: 't2', last: 't2', note: 'X' }] })
  for (let i = 0; i < 2; i++) {
    await send(f, [...T1, u('p2')])
    expect(sent.at(-1)!.init.body).toContain('2 tool calls ran here')
  }
  await settle()
  expect(f.rows.filter(r => r.event === 'prune-skip')).toEqual([expect.objectContaining({ reason: 'run' })])
})
fetchTest('a_late_hook_sends_nothing', async f => {
  await requestPrune(f.$, { keep: 0 })
  let thrown = false
  try { await send(f, [...T1, u('p2')], { main: true, aborted: true }) } catch { thrown = true }
  expect(thrown).toBe(true)
  expect(sent.length).toBe(0)
  expect(f.files.has(P1)).toBe(false)          // and stores no archive
  dropMemory()                                 // without state or a tag a late hook still sends nothing
  resetFetch()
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
  expect('deny' in res ? undefined : res.value.status).toBe(400)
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
}, { files: pruneOff })
fetchTest('a_run_the_body_no_longer_holds_is_left_alone', async f => {
  await setMemory(f.$, { runs: [{ first: 'x1', last: 'x2', note: 'N' }], fails: 0 })
  await send(f, [...T1, u('p2')])
  expect(sent[0]).toBe(given[0])
}, { files: pruneOff })
fetchTest('the_first_request_after_a_compaction_keeps_a_run_with_a_lost_last_call', async f => {
  const runs = [{ first: 't1', last: 'gone', ids: ['t1', 'gone'], note: 'N' }]
  await setMemory(f.$, { runs, fails: 0 })
  await send(f, [u('This session is being continued from a previous conversation: x'), call('t1'), res('t1'), a('done'), u('p2')])
  expect(await loadState(f.$)).toMatchObject({ runs, restored: expect.any(String) })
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
  f.$.fs.write = ((path, text, opts) => { written.push(path); return writeFile(path, text, opts) }) as typeof writeFile
  const messages = [...T1, u('p2')]
  await send(f, messages)
  expect(written).toContain(P1)
  expect(f.runs).toContainEqual(['rm', '-f', '--', P1])
  expect(f.files.has(P1)).toBe(false)
  expect(out().messages.map(strip)).toEqual(messages)
}, { fails: ['rename'] })
fetchTest('a_refused_later_jump_resends_only_acknowledged_notes', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [...T1, u('p2')])
  const before = (await loadState(f.$)).runs
  await requestPrune(f.$, { keep: 0 })
  answers.push(400)
  const messages = [...T1, ...T2, u('next')]
  expect(await send(f, messages)).toEqual({ value: { status: 200 } })
  expect(sent).toHaveLength(3)
  expect(sent[1]!.init.body).toContain('p2.md')
  expect(sent[2]!.init.body).toContain('p1.md')
  expect(sent[2]!.init.body).not.toContain('p2.md')
  await settle()
  expect(JSON.parse(f.files.get(STATE)!)).toMatchObject({ runs: before, stopped: 'status 400' })
  expect(f.events.filter(event => event !== 'prune-rerun')).toEqual(['prune', 'prune', 'prune-status', 'prune-off'])
  expect(await requestPrune(f.$, { keep: 0 })).toBe(FETCH_TEXT.off('status 400'))
  await send(f, messages)
  expect(sent.at(-1)!.init.body).not.toContain('p2.md')
})
fetchTest('a_413_leaves_the_new_jump_in_place', async f => {
  await requestPrune(f.$, { keep: 0 })
  answers.push(413)
  expect(await send(f, [...T1, u('p2')])).toEqual({ value: { status: 413 } })
  expect(sent).toHaveLength(1)
  expect((await loadState(f.$)).runs).toHaveLength(1)
  expect((await loadState(f.$)).stopped).toBeUndefined()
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
  const quiet = fake({ files: pruneOff })
  await send(quiet, [u('p')])
  expect(quiet.logs).toEqual([])
}, { files: pruneOff, env: { CONTEXTMON_PRUNE_SHAPE: '1' } })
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
}, { files: pruneOff, env: { CONTEXTMON_PRUNE_SHAPE: '1' } })

fetchTest('later requests exclude copies removed by a second manual jump', async f => {
  const result = (id: string): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'line'.repeat(400) }] })
  const messages = [u('p1'), call('one'), result('one'), a('done'), u('p2')]
  const removed = () => JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-ca-1.json')!).removed
  await requestPrune(f.$, { keep: 0 })
  await send(f, messages)
  messages.push(call('two'), result('two'), a('done'), u('p3'))
  await requestPrune(f.$, { keep: 0 })
  await send(f, messages)
  await settle()
  const copies = JSON.parse(f.files.get(STATE)!).runs[1].copies
  expect(copies).toBeGreaterThan(0)
  const before = removed()
  messages.push(call('three'), res('three'))
  await send(f, messages)
  await settle()
  expect(removed() - before).toBe(bodyTokens(bodyOf(messages)) - bodyTokens(sent.at(-1)!.init.body as string) - copies)
})

const READ = { file_path: '/h/.claude/contextmon/prune/ca-1/p1.md' }
const readCall = (id: string, ...more: unknown[]): BodyMessage => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: READ }, ...more] } as BodyMessage)
const readRes = (id: string): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'text ' + id }] })
const savedFile = (f: Fake, id = 'ca-1') => JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-' + id + '.json') ?? '{}')
for (const status of [200, 400]) {
  fetchTest('an unchanged main read-back request notes its step as read back after status ' + status, async f => {
    const leave = enterMainStep(3)
    answers.push(status)
    // No cache mark: the hook leaves the body as it is.
    await dispatch(f, eventOf(JSON.stringify({ model: 'm', system: [{ type: 'text', text: 'x; cc_turn_origin=human;' }], messages: [u('p'), readCall('m1'), readRes('m1')] })))
    expect(sent[0]).toBe(given[0])
    expect(leave().sent).toEqual(status === 200 ? { left: 0, removed: 0, over: 0, ceiling: 0, readback: true } : undefined)
  }, { id: 'rb-main-' + status })
  for (const below of [false, true]) fetchTest('an unchanged subagent read-back request ' + (below ? 'below' : 'over') + ' the floor books its whole cost as fetched again after status ' + status, async f => {
    f.files.set('/h/.claude/contextmon/config.json', JSON.stringify({ pruneEnabled: true, pruneSubagents: true }))
    // No engine mark: the hook cannot mark, so a turn over the floor goes out unchanged; a turn below the floor returns before that.
    const messages: BodyMessage[] = below ? [u('p'), readCall('s1r'), readRes('s1r')] : [u('p'), ...Array.from({ length: 20 }, (_, i) => [call('s' + i), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's' + i, content: 'x'.repeat(i === 1 ? 240_000 : 10) }] } as BodyMessage]).flat(), readCall('s1r'), readRes('s1r')]
    const e = eventOf(JSON.stringify({ model: 'm', system: [{ type: 'text', text: 'x; cc_is_subagent=true;' }], messages }))
    Object.assign(e.init.headers, { 'x-claude-code-agent-id': 'w1' })
    let hook!: HookFor<'turn.step'>
    registerCache(((_event: string, fn: never) => { hook = fn }) as On)
    answers.push(status)
    await hook(f.$, { turnId: 't', index: 0, model: 'm', messageCount: messages.length, agentId: 'w1' }, (async function* () {
      await dispatch(f, e)
      return { usage: { input_tokens: 100 } }
    }) as never).next()
    await settle()
    expect(sent[0]).toBe(e)
    expect(savedFile(f, 'rb-sub-' + status + below).sub).toMatchObject({ steps: 1, cost: 100 * PRICE.in, rerun: status === 200 ? 100 * PRICE.in : 0, gain: 0, loss: 0, rewrite: 0 })
  }, { id: 'rb-sub-' + status + below })
}
for (const extra of [false, true]) {
  fetchTest(extra ? 'a removed call beside a prune read books its rerun before the send' : 'a read-back request books no rerun before the send', async f => {
    const bash = { type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'ls' } }
    await setMemory(f.$, { runs: [], fails: 0, calls: { [callHash('Read', READ)]: 50, [callHash('Bash', { command: 'ls' })]: 70 } })
    const leave = enterMainStep(3)
    try {
      await dispatch(f, eventOf(bodyOf([u('p'), extra ? readCall('r2', bash) : readCall('r2'), readRes('r2')])))
    } finally { leave() }
    await settle()
    expect(savedFile(f, 'rb-rerun-' + extra).rerun ?? 0).toBe(extra ? PRICE.write1h * 120 : 0)
  }, { id: 'rb-rerun-' + extra })
}
