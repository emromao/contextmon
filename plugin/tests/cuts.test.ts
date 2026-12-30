import { readSaved } from '../hooks/saved'
import { expect, test } from 'claude-code/testing'
import { agentCutChars, applyCuts, candidates, cutEvents, dedupeSections, imageWriter, planCuts } from '../hooks/cuts'
import { a, answers, call, dispatch, eventOf, fetchTest, out, P1, plainBodyOf, res, send, STATE, sys, strip, u } from './fetchhelp'
import { settle } from './fake'
import { dropSettings, requestPrune, requestSwitch } from '../hooks/fetchflow'
import { configPath, DEFAULTS } from '../hooks/config'
import { blocksOf, type BodyMessage } from '../hooks/body'
import { dropMemory } from '../hooks/prunestate'
import { hashText } from '../hooks/reads'

const config = configPath(STATE.split('/contextmon/')[0]!)
const reminder = '<system-reminder> old'
const skill = 'Base directory for this skill: /skill\nrules'
const agent = '<task-notification><summary>done</summary><result>' + 'r'.repeat(1000) + '</result></task-notification>'
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } }
const restored = '<system-reminder>\nResult of calling the Read tool:\nfile contents'
const section = '## heading\n' + 't'.repeat(200) + '\n'
fetchTest('cut counts use the setting key and count images by number', async f => {
  cutEvents(f.$, new Map([['skill', { count: 1, chars: 26 }], ['image', { count: 2, chars: 0 }]]))
  await settle()
  expect((await readSaved(f.$))?.[0]?.by).toEqual({ pruneSkills: 10, pruneImages: 3200 })
}, { id: 'cut-share' })
const examples = [ ['image', 'pruneImages', image], ['agent', 'pruneAgentOutput', agent], ['skill', 'pruneSkills', skill], ['repeat', 'pruneRepeats', reminder], ['file', 'pruneRestored', restored] ] as const
for (const [kind, key, value] of examples) {
  const block = typeof value === 'string' ? { type: 'text', text: value } : value
  test(kind + ': numbered candidates, marks and later copies', () => {
    const messages = [0, 1].map(() => ({ role: 'user', content: [{ ...block, cache_control: {} }] }))
    const [first, second] = candidates(messages)
    expect([first?.kind, first?.nth, second?.nth]).toEqual([kind, 0, 1])
    const cuts = [{ key: first!.key, kind, nth: 0, ...(kind === 'repeat' ? {} : { note: 'cut' }) }]
    expect(agentCutChars(messages, cuts)).toBe(kind === 'agent' ? 997 : 0)
    const changed = applyCuts(messages, cuts, messages)
    expect(changed[1]).toEqual(messages[1])
    if (kind === 'repeat') expect(changed).toEqual(messages)
    else expect(changed[0]?.content).toEqual([{ type: 'text', text: kind === 'agent' ? agent.replace('r'.repeat(1000), 'cut') : 'cut', cache_control: {} }])
  })
  fetchTest(key + ': cuts only in range, persists and replays', async f => {
    const prompt = { role: 'user', content: [{ type: 'text', text: 'prompt' }, { ...image, cache_control: {} }, { type: 'text', text: '[Image: source: /pic]' }] }
    const notification = { type: 'text', text: '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n' + agent }
    const messages: BodyMessage[] = kind === 'file' ? [
      { role: 'user', content: 'This session is being continued from a previous conversation' }, sys(''), u('<system-reminder> called Read'),
      { role: 'user', content: [restored, '<command-name>/compact</command-name>', 'next prompt'].map(text => ({ type: 'text', text })) },
      { role: 'system', content: [{ type: 'text', text: 'tools' }] },
    ] : [...(kind === 'image' ? [u('This session is being continued from a previous conversation'), a('hi'), prompt] : [u('before')]), call('a'), kind === 'image' ? res('a') :
      { ...res('a'), content: [...blocksOf(res('a')), kind === 'agent' ? notification : block] }, a('done'),
      { ...u('open'), content: [{ type: 'text', text: 'open' }, block] }]
    f.files.set(config, JSON.stringify({ pruneEnabled: true, [key]: true }))
    if (kind !== 'file') await requestPrune(f.$, { keep: 0 })
    await send(f, messages)
    if (kind === 'image') {
      expect(blocksOf(out().messages[2])[1]).toEqual({ type: 'text', text: JSON.parse(f.files.get(STATE)!).cuts[0].note, cache_control: {} })
    }
    if (kind === 'agent') {
      await settle()
      expect(JSON.parse(f.files.get('/h/.claude/contextmon/saved-1970-01-01-ca-1.json')!).agent > 0).toBe(true)
    }
    const cuts = JSON.parse(f.files.get(STATE)!).cuts
    expect(cuts.map((c: { kind: string }) => c.kind)).toEqual([kind])
    if (kind === 'image') expect(f.files.get(P1.replace('p1.md', 'i1-1.png'))).toEqual({ base64: image.source.data })
    if (kind === 'skill' || kind === 'agent') expect(f.files.get(P1)?.includes('## b1 ' + kind)).toBe(true)
    if (kind === 'skill') expect(f.files.get(P1)?.split('## b1 skill').at(-1)?.split('\n')).toContain('| rules')
    // Acknowledging the jump retires its temporary cache mark; compare steady replays.
    await send(f, messages)
    const first = JSON.stringify(out().messages)
    await send(f, messages)
    expect(JSON.stringify(out().messages)).toBe(first)
    if (kind === 'repeat') expect(first.split(reminder).length).toBe(2)
    else expect(first.includes(JSON.stringify(cuts[0].note).slice(1, -1))).toBe(true)
    if (kind === 'file') {
      // A later request of the same summary never cuts, also when it looks like the one after a compact command.
      const later = { role: 'user', content: [restored + ' 2', '<command-name>/compact</command-name>'].map(text => ({ type: 'text', text })) }
      await send(f, [...messages, a('reply'), later])
      expect(blocksOf(out().messages.at(-1))[0]?.text).toBe(restored + ' 2')
    }
    f.files.set(config, JSON.stringify({ pruneEnabled: true }))
    dropSettings()
    await send(f, messages)
    // A switch turned off keeps the stored cuts: the old messages stay as they were sent.
    expect(JSON.stringify(out().messages)).toBe(first)
  })
}
fetchTest('system hook segments: remove exact older copies and replay only with a later message', async f => {
  const style = 'hook success: ' + 'x'.repeat(40)
  const hook = (text: string) => ({ role: 'system', content: [{ type: 'text', text }] })
  const messages = [u('prompt'), hook(style + '\n\nunique'), call('a'), res('a'), a('done'), hook(style), u('open'), hook(style + '\n\nnew')]
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneRepeats: true }))
  await requestPrune(f.$, { keep: 0 })
  await send(f, messages)
  expect(out().messages[1]).toEqual(hook('unique'))
  expect(out().messages).not.toContainEqual(hook(style))
  const cuts = JSON.parse(f.files.get(STATE)!).cuts
  expect(applyCuts(messages.slice(0, 5), cuts, messages.slice(0, 5))).toEqual(messages.slice(0, 5))
  // A stored segment cut survives a reload of the state file.
  dropMemory()
  await send(f, messages)
  expect(out().messages[1]).toEqual(hook('unique'))
  const protectedMessages = messages.map((m, i) => i === 5 ? { ...m, extra: true } : m)
  expect(applyCuts(protectedMessages, cuts, protectedMessages)[5]).toEqual(protectedMessages[5])
})

test('system hook segments: copies are numbered on the engine body, a row the engine did not send stays', () => {
  const style = 'hook success: ' + 'x'.repeat(40)
  const hook = (text: string) => ({ role: 'system', content: [{ type: 'text', text }] })
  const origin = [u('prompt'), hook(style), a('one'), hook(style), u('next'), hook(style)]
  const key = 'repeat:row:' + style.length + ':' + hashText(style)
  // A jump dropped copy 0: copy 1 keeps its number, so its cut still names it.
  const jumped = [origin[0]!, origin[2]!, origin[3]!, origin[4]!, origin[5]!]
  expect(applyCuts(jumped, [{ key, nth: 1, kind: 'repeat' }], origin)).toEqual([origin[0], origin[2], origin[4], origin[5]])
  // The newest copy stays, and so does a copy in a row the engine did not send.
  expect(applyCuts(jumped, [{ key, nth: 2, kind: 'repeat' }], origin)).toEqual(jumped)
  expect(applyCuts([...jumped.slice(0, 2), hook(style), ...jumped.slice(3)], [{ key, nth: 1, kind: 'repeat' }], origin)[2]).toEqual(hook(style))
})

test('system hook segments: 2 tables that differ in 1 number both stay', async () => {
  const table = (n: number) => '| Item | Count |\n|---|---|\n| jobs that passed today | ' + n + ' |'
  const row = (n: number) => ({ role: 'system', content: [{ type: 'text', text: 'note\n\n' + table(n) }] })
  const plan = async (...rows: number[]) => {
    const messages = [u('prompt'), ...rows.map(row), a('done'), u('open')]
    const { cuts } = await planCuts(messages, { ...DEFAULTS, pruneRepeats: true }, [], { start: 0, end: messages.length }, { file: '/d/p1.md', fileText: '', image: async () => undefined, origin: messages })
    return cuts.length
  }
  expect(await plan(41, 42)).toBe(0)
  expect(await plan(42, 42)).toBe(1)
})

const summary = u('This session is being continued from a previous conversation')
fetchTest('a new summary drops stale image and skill cuts', async f => {
  const fresh = { role: 'user', content: [image, { type: 'text', text: skill }] }
  const cuts = candidates([fresh]).map(({ key, nth, kind }) => ({ key, nth, kind, note: 'old cut' }))
  f.files.set(STATE, JSON.stringify({ runs: [], fails: 0, cuts }))
  f.files.set(config, JSON.stringify({ pruneEnabled: true }))
  await send(f, [summary, a('ok'), fresh, a('done'), u('open')])
  expect(out().messages[2]).toEqual(fresh)
  expect(JSON.parse(f.files.get(STATE)!).cuts).toBeUndefined()
})
fetchTest('a new summary cuts restored files only before the first assistant', async f => {
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneRestored: true }))
  await send(f, [summary, u(restored), a('done'), u(restored)])
  expect(blocksOf(out().messages[1])[0]!.text).toContain('file text left the context')
  expect(blocksOf(out().messages[3])[0]!.text).toBe(restored)
})
fetchTest('with the prune off for the session a new summary cuts no restored file', async f => {
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneRestored: true }))
  await requestSwitch(f.$, false)
  await send(f, [summary, u(restored), a('done'), u('next')])
  expect(blocksOf(out().messages[1])[0]!.text).toBe(restored)
})
fetchTest('a new summary trims missing runs before writing the transcript copy', async f => {
  const runs = ['old1', 'old2', 'live'].map(id => ({ first: id, last: id, note: id === 'live' ? 'live note' : 'x'.repeat(50_000) }))
  f.files.set(STATE, JSON.stringify({ runs, fails: 0 }))
  f.files.set(config, JSON.stringify({ pruneEnabled: true }))
  await send(f, [summary, call('live'), res('live'), a('done'), u('next')])
  expect(JSON.parse(f.files.get(STATE)!).runs).toEqual(runs.slice(2))
  expect((await f.$.state.get({ plugin: 'contextmon', key: 'prune' })).value).toMatchObject({ state: { runs: runs.slice(2) } })
})

fetchTest('a new summary that retires the last run keeps pruning enabled', async f => {
  const tag = STATE.replace('prune/ca-1/state.json', 'tags/ca-1.-')
  f.files.set(tag, 'tag')
  f.files.set(STATE, JSON.stringify({ runs: [{ first: 'old', last: 'old', note: 'old note' }], fails: 0 }))
  f.files.set(config, JSON.stringify({ pruneEnabled: true }))
  const messages = [summary, a('done'), u('next')]
  await send(f, messages)
  expect(JSON.parse(f.files.get(STATE)!).runs).toEqual([])
  await send(f, [...messages, a('reply'), u('again')])
  await settle()
  expect(f.rows.filter(row => row.event === 'prune-release')).toEqual([])
  expect(JSON.parse(f.files.get(STATE)!).off).toBeUndefined()
  expect(f.files.has(tag)).toBe(false)
  expect(f.toasts.filter(t => t.includes('stored prune'))).toEqual([])
})

test('sections: exact duplicates only, within a system message', () => {
  const block = { type: 'text', text: section }
  const marked = { ...block, cache_control: {} }
  expect(dedupeSections([{ role: 'system', content: [block, marked] }])[0]?.content).toEqual([block, { ...marked, text: '' }])
  expect(dedupeSections([sys(section + section), u(section + section)])).toEqual([sys(section), u(section + section)])
})
fetchTest('a refused section-only rewrite retries whole without releasing', async f => {
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneRepeatParts: true }))
  answers.push(400, 200)
  const messages = [sys(section + section), u('open')]
  expect((await send(f, messages)).value.status).toBe(200)
  expect(out().messages[0]).toEqual(messages[0])
  await send(f, messages)
  expect(out().messages[0]).toEqual(sys(section))
})
fetchTest('pruneRepeatParts: a system message changes without a jump', async f => {
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneRepeatParts: true }))
  await send(f, [sys(section + section), u('open')])
  expect(out().messages[0]).toEqual(sys(section))
  f.files.set(config, JSON.stringify({ pruneEnabled: true }))
  dropSettings()
  await send(f, [sys(section + section), u('open')])
  expect(out().messages[0]).toEqual(sys(section + section))
})

fetchTest('images in removed results go to disk without a stored cut', async f => {
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneImages: true }))
  await requestPrune(f.$, { keep: 0 })
  await send(f, [u('before'), call('a'), { role: 'user', content: [{ ...blocksOf(res('a'))[0]!, content: [image] }] }, a('done'), u('open')])
  const path = P1.replace('p1.md', 'i1-1.png')
  expect(f.files.get(path)).toEqual({ base64: image.source.data })
  expect(f.files.get(P1)).toContain('[image: ' + path + ']')
  expect(JSON.parse(f.files.get(STATE)!).cuts).toBeUndefined()
  expect(f.rows.find(row => row.event === 'prune-cut' && row.reason === 'image 1')?.tokens).toBe(1600)
})

fetchTest('an image write failure keeps the run', async f => {
  f.files.set(config, JSON.stringify({ pruneEnabled: true }))
  await requestPrune(f.$, { keep: 0 })
  await send(f, [u('before'), call('a'), { role: 'user', content: [{ ...blocksOf(res('a'))[0]!, content: [image] }] }, a('done'), u('open')])
  expect(JSON.parse(f.files.get(STATE)!).runs).toEqual([])
  expect(f.files.has(P1)).toBe(false)
}, { writeFails: P1.replace('p1.md', 'i1-1.png') })

test('a sole reminder stays and near misses are not candidates', () => {
  const messages = [u(reminder)], [c] = candidates(messages)
  expect(applyCuts(messages, [{ key: c!.key, nth: 0, kind: 'repeat' }], messages)).toEqual(messages)
  expect(candidates([u(agent + agent)])).toEqual([])
  expect(candidates([u(agent.replace('r'.repeat(10), '')), u('<system-reminder>\n[contextmon prune: saved]'), a(skill)])).toEqual([])
})

test('a repeat cut whose later copy is gone leaves the block', () => {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'text', text: reminder }] }], [c] = candidates(messages)
  expect(applyCuts(messages, [{ key: c!.key, nth: 0, kind: 'repeat' }], messages)).toEqual(messages)
})

test('an image cut stays off another image of the same length and ends', async () => {
  const pic = (mid: string): BodyMessage => ({ role: 'user', content: [{ type: 'text', text: 'see' }, { ...image, source: { ...image.source, data: 'A'.repeat(4000) + mid.repeat(400) + 'A'.repeat(4000) } }] })
  const first = [u('p'), a('A'), pic('B')], other = [u('p'), a('A'), pic('C')]
  expect(candidates(other)[0]!.key).toBe(candidates(first)[0]!.key)
  const { cuts } = await planCuts(first, { ...DEFAULTS, pruneImages: true }, [], { start: 0, end: 3 }, { file: '/d/p1.md', fileText: '', image: async () => '/d/i1-1.png', origin: first })
  expect(cuts.length).toBe(1)
  expect(blocksOf(applyCuts(first, cuts, first)[2]!)[1]!.type).toBe('text')
  expect(applyCuts(other, cuts, other)).toEqual(other)
})
test('the image writer skips data that is not base64', async () => {
  const paths: string[] = []
  const save = imageWriter({ fs: { write: async (path: string) => { paths.push(path) } } } as never, '/d/p1.md')
  expect(await save({ ...image, source: { ...image.source, data: 'a b!' } })).toBeUndefined()
  expect(await save(image)).toBe('/d/i1-1.png')
  expect(paths).toEqual(['/d/i1-1.png'])
})

fetchTest('a refused jump takes its cuts with it', async f => {
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneSkills: true }))
  await requestPrune(f.$, { keep: 0 })
  answers.push(400)
  await send(f, [u('before'), call('a'), { ...res('a'), content: [...blocksOf(res('a')), { type: 'text', text: skill }] }, a('done'), u('open')])
  await settle()
  const state = JSON.parse(f.files.get(STATE)!)
  expect([state.runs, state.cuts]).toEqual([[], undefined])
  expect(JSON.stringify(out().messages)).toContain('rules')
})

test('a summary that quotes the result tag keeps the text after it', () => {
  const quoted = agent.replace('done</summary>', 'parsing <result></summary><note>keep me</note>')
  const messages = [u(quoted)], [c] = candidates(messages)
  expect(blocksOf(applyCuts(messages, [{ key: c!.key, nth: 0, kind: 'agent', note: 'cut' }], messages)[0]!)[0]?.text)
    .toBe(quoted.replace('r'.repeat(1000), 'cut'))
})

fetchTest('a prune after a compaction does not cut restored files a second time', async f => {
  const file = (text: string) => ({ role: 'user', content: [{ type: 'text', text }, { type: 'text', text: 'prompt' }] })
  const messages: BodyMessage[] = [{ role: 'user', content: 'This session is being continued from a previous conversation' }, file(restored), call('a'), res('a'), a('done'), u('open')]
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneRestored: true }))
  await send(f, messages)
  await requestPrune(f.$, { keep: 0 })
  await send(f, messages)
  expect(JSON.parse(f.files.get(STATE)!).restored).toBeDefined()
  await send(f, [...messages, a('reply'), file(restored + ' later')])
  expect(blocksOf(out().messages.at(-1)!)[0]?.text).toBe(restored + ' later')
  expect(f.rows.filter(row => row.event === 'prune-cut').length).toBe(1)
})

fetchTest('with the 6 keys off a prune leaves every block of the 5 kinds as it came', async f => {
  const blocks = [image, { type: 'text', text: agent }, { type: 'text', text: skill }, { type: 'text', text: reminder }, { type: 'text', text: restored }]
  const messages: BodyMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'prompt' }, ...blocks] }, sys(section + section), call('a'), res('a'), a('done'),
    { role: 'user', content: [{ type: 'text', text: 'open' }, ...blocks] }]
  f.files.set(config, JSON.stringify({ pruneEnabled: true }))
  await requestPrune(f.$, { keep: 0 })
  await send(f, messages)
  // The prune adds its cache marks, so compare each block without them.
  const plain = (m: BodyMessage) => blocksOf(m).map(({ cache_control: _, ...b }) => b)
  expect(plain(out().messages[0]!)).toEqual(plain(messages[0]!))
  expect(plain(out().messages[1]!).map(b => b.text).join('')).toBe(section + section)
  expect(plain(out().messages.at(-1)!)).toEqual(plain(messages.at(-1)!))
  expect(JSON.parse(f.files.get(STATE)!).cuts).toBeUndefined()
})

fetchTest('an image in the first prompt stays', async f => {
  const prompt = { role: 'user', content: [{ type: 'text', text: 'prompt' }, image] }
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneImages: true }))
  await requestPrune(f.$, { keep: 0 })
  await send(f, [prompt, call('a'), res('a'), a('done'), u('open')])
  expect(blocksOf(out().messages[0])[1]?.source).toEqual(image.source)
  expect(JSON.parse(f.files.get(STATE)!).cuts ?? []).toEqual([])
})

test('agent: the cut runs from the result to the end of the notification', () => {
  const tail = '<diagnostics>' + 'd'.repeat(1000) + '</diagnostics><usage>1</usage>'
  const text = '<system-reminder>\n' + agent.replace('r'.repeat(1000), 'short').replace('</result>', '</result>' + tail) + '\n</system-reminder>'
  const messages = [{ role: 'user', content: [{ type: 'text', text }] }]
  const [c] = candidates(messages)
  expect([c?.kind, c?.text.slice(c.start, c.end)]).toEqual(['agent', 'short</result>' + tail])
  expect(applyCuts(messages, [{ key: c!.key, nth: 0, kind: 'agent', note: 'cut' }], messages)[0]?.content)
    .toEqual([{ type: 'text', text: '<system-reminder>\n<task-notification><summary>done</summary><result>cut</result></task-notification>\n</system-reminder>' }])
})

test('agent: a result in a system message is cut there, and the text around the notification stays', () => {
  const hook = 'hook says </summary><result> ' + 'h'.repeat(40)
  const row = (content: string): BodyMessage => ({ role: 'system', content })
  const messages = [row(hook + '\n\n' + agent + '\n\nafter'), a('x'), row(hook)]
  const [c, ...others] = candidates(messages)
  expect([c?.kind, c?.label, others.length]).toEqual(['agent', 'done', 0])
  // The key holds the notification alone: a line that the engine adds to the row later keeps the cut.
  expect(candidates([row('new line\n\n' + agent)])[0]?.key).toBe(c!.key)
  const repeat = { key: 'repeat:row:' + hook.length + ':' + hashText(hook), nth: 0, kind: 'repeat' as const }
  // The row with a moved result keeps its repeated parts.
  expect(applyCuts(messages, [{ key: c!.key, nth: 0, kind: 'agent', note: 'cut' }, repeat], messages))
    .toEqual([row(hook + '\n\n' + agent.replace('r'.repeat(1000), 'cut') + '\n\nafter'), messages[1], messages[2]])
  expect(applyCuts(messages, [repeat], messages)[0]).toEqual(row(agent + '\n\nafter'))
  // Other text in a system message is no block cut.
  expect(candidates([row(skill), row(reminder), row(restored), row(agent + '\n\n' + agent)])).toEqual([])
})

test('agent: a jump plans the result of a system row and no repeat cut in that row', async () => {
  const hook = 'hook success: ' + 'x'.repeat(40)
  const messages: BodyMessage[] = [u('p'), { role: 'system', content: hook + '\n\n' + agent }, a('x'), { role: 'system', content: hook }]
  const jump = () => ({ file: '/d/p1.md', fileText: '', image: async () => undefined, origin: messages })
  const on = { ...DEFAULTS, pruneRepeats: true, pruneAgentOutput: true }
  expect((await planCuts(messages, on, [], { start: 0, end: 4 }, jump())).cuts.map(c => c.kind)).toEqual(['agent'])
  expect((await planCuts(messages, { ...on, pruneAgentOutput: false }, [], { start: 0, end: 4 }, jump())).cuts.map(c => c.kind)).toEqual(['repeat'])
})

// A new cut lands at or after the cache mark of its request, or anywhere on an expired cache.
const notified: BodyMessage = { role: 'user', content: [{ type: 'text', text: '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n' + agent }] }
const big = (id: string): BodyMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(3200) }] })
const ranTurn = (head: BodyMessage[]): BodyMessage[] => [...head, call('t1'), big('t1'), call('t2'), big('t2'), a('done')]
const markLogged = (f: { logs: string[] }) => / mark=(\d+) /.exec(f.logs.filter(l => l.includes('prune fetch')).at(-1)!)?.[1]
const turnEndKeys = { pruneEnabled: true, pruneThreshold: 1000, pruneKeepTurns: 0, pruneInsideTurn: false, pruneAgentOutput: true }

fetchTest('a turn-end jump leaves an agent result 3 messages before the mark', async f => {
  f.files.set(config, JSON.stringify(turnEndKeys))
  const turn = ranTurn([u('p'), a('one'), notified, a('two'), sys('s'), a('three')])
  await send(f, turn)
  const before = markLogged(f)
  await send(f, [...turn, u('next')])
  expect(f.rows.some(row => row.event === 'prune')).toBe(true)
  expect(out().messages[2]).toEqual(notified)
  expect(JSON.parse(f.files.get(STATE)!).cuts).toBeUndefined()
  expect([before, markLogged(f)]).toEqual(['5', '5'])
})

fetchTest('a turn-end jump cuts an agent result in the marked message and moves the mark 1 message back', async f => {
  f.files.set(config, JSON.stringify(turnEndKeys))
  const turn = ranTurn([u('p'), a('one'), a('two'), a('three'), a('four'), notified])
  await send(f, turn)
  const before = markLogged(f)
  await send(f, [...turn, u('next')])
  expect(JSON.parse(f.files.get(STATE)!).cuts.map((c: { kind: string }) => c.kind)).toEqual(['agent'])
  expect(out().messages[5]).not.toEqual(notified)
  expect([before, markLogged(f)]).toEqual(['5', '4'])
})

fetchTest('an idle jump on an expired cache cuts below the mark', async f => {
  f.files.set(config, JSON.stringify(turnEndKeys))
  const turn = ranTurn([u('p'), a('one'), notified, a('two'), sys('s'), a('three')])
  await send(f, turn)
  f.clock.ms += 3_600_000 + 61_000
  await send(f, [...turn, u('next')])
  await settle()
  expect(f.rows.some(row => row.event === 'prune' && row.reason === 'idle')).toBe(true)
  expect(JSON.parse(f.files.get(STATE)!).cuts.map((c: { kind: string }) => c.kind)).toEqual(['agent'])
  expect(out().messages[2]).not.toEqual(notified)
})

fetchTest('pruneRestored turned on at request 3 of a summary cuts nothing', async f => {
  const file = (text: string) => ({ role: 'user', content: [{ type: 'text', text }, { type: 'text', text: 'prompt' }] })
  const messages: BodyMessage[] = [{ role: 'user', content: 'This session is being continued from a previous conversation' }, file(restored), call('a'), res('a'), a('done'), u('open')]
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneThreshold: 500000 }))
  await send(f, messages)
  expect(JSON.parse(f.files.get(STATE)!).restored).toBeDefined()
  await send(f, messages)
  const second = JSON.stringify(out().messages)
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneThreshold: 500000, pruneRestored: true }))
  dropSettings()
  await send(f, messages)
  expect(JSON.stringify(out().messages)).toBe(second)
  expect(f.rows.filter(row => row.event === 'prune-cut')).toEqual([])
})

fetchTest('a compaction request carries the stored cuts and section cuts of the main request before it', async f => {
  const messages: BodyMessage[] = [u('start'), sys(section + section), a('hi'), u('before'), call('a'), { ...res('a'), content: [...blocksOf(res('a')), notified.content[0] as never, { type: 'text', text: skill }] }, a('done'), u('open')]
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneAgentOutput: true, pruneSkills: true, pruneRepeatParts: true }))
  await requestPrune(f.$, { keep: 0 })
  await send(f, messages)
  expect(JSON.parse(f.files.get(STATE)!).cuts.map((c: { kind: string }) => c.kind).sort()).toEqual(['agent', 'skill'])
  await send(f, messages)
  const main = out().messages.map(strip)
  await dispatch(f, eventOf(plainBodyOf([...messages, u('Write a summary.')])))
  const compaction = out().messages.map(strip)
  expect(compaction.slice(0, main.length)).toEqual(main)
  expect(compaction.length).toBe(main.length + 1)
})

fetchTest('pruneAgentOutput turned off after a stored cut keeps the cut', async f => {
  const messages = [u('before'), call('a'), { ...res('a'), content: [...blocksOf(res('a')), notified.content[0] as never] }, a('done'), u('open')]
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneAgentOutput: true }))
  await requestPrune(f.$, { keep: 0 })
  await send(f, messages)
  expect(JSON.parse(f.files.get(STATE)!).cuts.map((c: { kind: string }) => c.kind)).toEqual(['agent'])
  await send(f, messages)
  const cut = JSON.stringify(out().messages)
  f.files.set(config, JSON.stringify({ pruneEnabled: true }))
  dropSettings()
  await send(f, messages)
  expect(JSON.stringify(out().messages)).toBe(cut)
})

fetchTest('a restored-file cut with no stored run still replays with pruneEnabled off', async f => {
  const file = (text: string) => ({ role: 'user', content: [{ type: 'text', text }, { type: 'text', text: 'prompt' }] })
  const messages: BodyMessage[] = [{ role: 'user', content: 'This session is being continued from a previous conversation' }, file(restored), call('a'), res('a'), a('done'), u('open')]
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneThreshold: 500000, pruneRestored: true }))
  await send(f, messages)
  await send(f, messages)
  const state = JSON.parse(f.files.get(STATE)!)
  expect([state.runs, state.cuts.map((c: { kind: string }) => c.kind)]).toEqual([[], ['file']])
  // With pruneEnabled off the prune sets no cache mark of its own, so compare the blocks without marks.
  const cut = JSON.stringify(strip(out().messages[1]))
  expect(cut).not.toContain('file contents')
  f.files.set(config, JSON.stringify({ pruneEnabled: false }))
  dropSettings()
  await send(f, messages)
  expect(JSON.stringify(strip(out().messages[1]))).toBe(cut)
})

fetchTest('a compaction drops previous repeat and file cuts', async f => {
  const messages: BodyMessage[] = [{ role: 'user', content: 'This session is being continued from a previous conversation' }, call('a'), res('a'), a('done'), u('open')]
  f.files.set(config, JSON.stringify({ pruneEnabled: true, pruneThreshold: 500000 }))
  f.files.set(STATE, JSON.stringify({ runs: [], fails: 0, cuts: [{ kind: 'repeat', key: 'repeat:row:50:abcd', nth: 3 }, { kind: 'file', key: 'file:x', nth: 0, note: 'cut' }] }))
  await send(f, messages)
  expect(JSON.parse(f.files.get(STATE)!).cuts).toBeUndefined()
})
