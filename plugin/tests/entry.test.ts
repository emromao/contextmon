// The entry rules: the output style reminder's repeats and the skills block after a compaction.
import { readSaved } from '../hooks/saved'
import { expect, mock, test } from 'claude-code/testing'
import type { HookFor, On } from 'claude-code'

import { estimateChars } from '../hooks/body'
import type { Config } from '../hooks/config'
import { KEPT, NOTE, registerEntry, skillStubs } from '../hooks/entry'
import { registerFlow } from '../hooks/flow'
import { engine, turnEnd } from './engine'
import { fake, settle } from './fake'

const STYLE = 'Plain Mill output style is active. Keep it short.'
const style = (text = STYLE, agentId?: string) => ({ type: 'output_style', text, origin: { kind: 'engine' as const }, ...(agentId === undefined ? {} : { agentId }) }) as never
const skills = (text: string) => ({ type: 'invoked_skills', text, origin: { kind: 'engine' as const } }) as never
const HEADER = 'The following skills were invoked EARLIER in this session. Follow them.'
const SEP = '\n\n---\n\n'
const stub = (name: string, path: string) => `### Skill: ${name}\nPath: ${path}\n\n${NOTE}`
const THREE = [
  HEADER,
  '### Skill: alpha-tool\nPath: /p/alpha/SKILL.md\n\nAlpha body.\n\n---\n\nStill alpha.\n\n### Skill: fake-one\nno path here',
  '### Skill: beta-tool\nPath: /p/beta/SKILL.md\n\n' + 'Beta body. '.repeat(100),
  '### Skill: gamma-tool\nPath: /p/gamma/SKILL.md\n\nGamma body.',
].join(SEP)

/** The engine beneath plus a bottom prompt.attachment hook that hands the text back. */
function setup(on: On, config: Partial<Config> = {}) {
  const b = engine(on, { config })
  on('prompt.attachment', (_, e) => ({ text: e.text }))
  on('classic.SessionStart', (_, e) => e as never)
  on('clock.now', () => ({ value: 0 }) as never)
  return b
}

async function ask($: { prompt: { attachment: (e: never) => Promise<{ text: string | null }> } }, e: never, times: number) {
  const out: (string | null)[] = []
  for (let i = 0; i < times; i++) out.push((await $.prompt.attachment(e)).text)
  return out
}

test('entry: at the defaults every row passes', async ($, on) => {
  const b = setup(on)
  expect(await ask($, style(), 12)).toEqual(Array(12).fill(STYLE))
  expect((await $.prompt.attachment(skills(THREE))).text).toBe(THREE)
  expect(b.events).toEqual([])
})

test('on Windows the settings read as off: an entry rule that is on does nothing', async ($, on) => {
  const b = setup(on, { entryRepeats: true })
  on('session.info', () => ({ value: { platform: 'windows' } }) as never)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.classic.SessionStart({ source: 'startup', session_id: 'ca-1' })
  expect(await ask($, style(), 12)).toEqual(Array(12).fill(STYLE))
  expect(b.toasts).toEqual(['contextmon is off: Windows is not supported.'])
  expect(b.events).toEqual([])
})

test('entryRepeats: copy 1 and 11 pass, 2 to 10 drop, 1 log row per turn', async ($, on) => {
  const b = setup(on, { entryRepeats: true })
  await $.classic.SessionStart({ source: 'startup', session_id: 'ca-1' })
  const out = await ask($, style(), 12)
  expect(out.map((t, i) => (t === null ? i + 1 : 0)).filter(Boolean)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 12])
  expect(out[0]).toBe(STYLE + KEPT)
  expect(out[10]).toBe(STYLE + KEPT)
  await settle()
  expect(b.events).toEqual([])
  await $.turn.complete(turnEnd())
  await settle()
  const cuts = b.rows.filter(r => r.event === 'entry-cut')
  expect(cuts.map(r => [r.tokens, r.reason])).toEqual([[estimateChars(10 * STYLE.length), `style ${10 * STYLE.length}`]])
  await $.turn.complete(turnEnd())
  await settle()
  expect(b.events.filter(n => n === 'entry-cut').length).toBe(1)
})

test('entryRepeats: a kept copy asked again from its stored row stays unchanged and does not count', async ($, on) => {
  setup(on, { entryRepeats: true })
  await $.classic.SessionStart({ source: 'startup', session_id: 'ca-1' })
  const kept = (await ask($, style(), 11)).filter(t => t !== null)
  expect(kept).toEqual([STYLE + KEPT, STYLE + KEPT])
  for (const text of kept) expect(await ask($, style(text!), 2)).toEqual([text, text])
  expect(await ask($, style(), 10)).toEqual([...Array(9).fill(null), STYLE + KEPT])
})

test('entryRepeats: overlapping asks still pass only 1 copy', async ($, on) => {
  setup(on, { entryRepeats: true })
  await $.classic.SessionStart({ source: 'startup', session_id: 'ca-1' })
  const out = await Promise.all(Array.from({ length: 10 }, () => $.prompt.attachment(style())))
  expect(out.filter(r => r.text !== null).length).toBe(1)
})

test('entryRepeats: a new text, another type or a subagent count apart', async ($, on) => {
  setup(on, { entryRepeats: true })
  await $.classic.SessionStart({ source: 'startup', session_id: 'ca-1' })
  await ask($, style(), 2)
  expect((await $.prompt.attachment(style('Other Mill output style is active.'))).text).toBe('Other Mill output style is active.' + KEPT)
  expect((await $.prompt.attachment(style(STYLE, 'a1'))).text).toBe(STYLE + KEPT)
  expect((await $.prompt.attachment(style(STYLE, 'a1'))).text).toBeNull()
  const other = { type: 'todo_reminder', text: STYLE, origin: { kind: 'engine' } } as never
  expect(await ask($, other, 3)).toEqual([STYLE, STYLE, STYLE])
  const hook = { type: 'output_style', text: STYLE, origin: { kind: 'hook', event: 'SessionStart' } } as never
  expect(await ask($, hook, 3)).toEqual([STYLE, STYLE, STYLE])
})

test('entryRepeats: a compaction resets the counters', async ($, on) => {
  setup(on, { entryRepeats: true })
  await $.classic.SessionStart({ source: 'startup', session_id: 'ca-1' })
  await ask($, style(), 3)
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user' as const, text: 'before', toolUses: [] }] })
  expect(await ask($, style(), 2)).toEqual([STYLE + KEPT, null])
})

test("entryRepeats: the plugin's own compaction resets the counters", async ($, on) => {
  const clock = mock.clock(on)
  const b = engine(on, { config: { entryRepeats: true }, marks: new Map<string, unknown>([['ca-1', { armed: 30 }], ['pending:ca-1', { instructions: 'keep the plan', tokens: 5 }]]) })
  on('prompt.attachment', (_, e) => ({ text: e.text }))
  on('classic.SessionStart', (_, e) => e as never)
  await $.classic.SessionStart({ source: 'startup', session_id: 'ca-1' })
  await ask($, style(), 3)
  // The engine leaves this plugin's session.compact hooks out of the compaction it starts at the turn end.
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.compacts.length).toBe(1)
  expect(await ask($, style(), 2)).toEqual([STYLE + KEPT, null])
})

test('entryRepeats: a resumed session passes every row until its first turn ends', async ($, on) => {
  setup(on, { entryRepeats: true })
  await $.classic.SessionStart({ source: 'resume', session_id: 'ca-1' })
  expect(await ask($, style(), 4)).toEqual([STYLE, STYLE, STYLE, STYLE])
  await $.turn.complete(turnEnd())
  expect(await ask($, style(), 2)).toEqual([STYLE + KEPT, null])
})

test('entryRepeats: an instance that saw no SessionStart passes every row until a main turn that asked one ends', async ($, on) => {
  setup(on, { entryRepeats: true })
  expect(await ask($, style(), 12)).toEqual(Array(12).fill(STYLE))
  await $.turn.complete(turnEnd())
  expect(await ask($, style(), 10)).toEqual([STYLE + KEPT, ...Array(9).fill(null)])
})

test('entryRepeats: a subagent ask before a main turn end starts no count', async ($, on) => {
  setup(on, { entryRepeats: true })
  expect((await $.prompt.attachment(style(STYLE, 'a1'))).text).toBe(STYLE)
  await $.turn.complete(turnEnd())
  expect(await ask($, style(), 2)).toEqual([STYLE, STYLE])
})

test('entryRepeats: a turn end with no ask before it starts no count', async ($, on) => {
  setup(on, { entryRepeats: true })
  await $.turn.complete(turnEnd())
  expect(await ask($, style(), 3)).toEqual([STYLE, STYLE, STYLE])
})

test('entrySkills: 3 sections become stubs, the header stays, bodies go', async ($, on) => {
  const b = setup(on, { entrySkills: true })
  const want = [HEADER, stub('alpha-tool', '/p/alpha/SKILL.md'), stub('beta-tool', '/p/beta/SKILL.md'), stub('gamma-tool', '/p/gamma/SKILL.md')].join(SEP)
  expect(skillStubs(THREE)).toBe(want)
  expect((await $.prompt.attachment(skills(THREE))).text).toBe(want)
  await settle()
  expect(b.events).toEqual(['entry-cut'])
})

test('skillStubs: the trailing note goes, 0 sections or no gain keep the text', () => {
  const noted = THREE + SEP + 'Some skill text was left out to save space.'
  expect(skillStubs(noted)).toBe(skillStubs(THREE))
  expect(skillStubs(HEADER)).toBe(HEADER)
  const tiny = HEADER + SEP + '### Skill: t\nPath: /t\n\nx'
  expect(skillStubs(tiny)).toBe(tiny)
})

test('skillStubs: the engine joins its header and the first section with a blank line', () => {
  const lead = HEADER + '\n\nIMPORTANT: do not run them again.\n\n'
  const one = lead + '### Skill: alpha-tool\nPath: /p/alpha/SKILL.md\n\n' + 'Alpha body. '.repeat(100) + '\n\n### Skill: inner\nPath: /p/inner\n\nquoted in the body'
  expect(skillStubs(one)).toBe(lead + stub('alpha-tool', '/p/alpha/SKILL.md'))
  const two = one + SEP + '### Skill: beta-tool\nPath: /p/beta/SKILL.md\n\nBeta body.'
  expect(skillStubs(two)).toBe(lead + [stub('alpha-tool', '/p/alpha/SKILL.md'), stub('beta-tool', '/p/beta/SKILL.md')].join(SEP))
})

test('entry: a failing dependency passes the row', async ($, on) => {
  // The settings say on, and the session id throws.
  on('env.get', () => ({ value: '/h' }) as never)
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({ value: JSON.stringify({ entryRepeats: true }) }) as never)
  on('session.id', () => { throw new Error('no id') })
  on('ui.log', () => ({ value: undefined }) as never)
  on('prompt.attachment', (_, e) => ({ text: e.text }))
  expect(await ask($, style(), 3)).toEqual([STYLE, STYLE, STYLE])
})

// Direct calls on this module copy: a test's bottom hook cannot answer a landed session.load.
test('entryRepeats: a landed swap lets the next copy pass, a skipped swap keeps the count', async () => {
  const f = fake({ files: { '/h/.claude/contextmon/config.json': '{"entryRepeats":true}' } })
  let attach!: HookFor<'prompt.attachment'>, load!: HookFor<'session.load'>, start!: HookFor<'classic.SessionStart'>
  registerEntry(((event: string, ...rest: unknown[]) => {
    if (event === 'prompt.attachment') attach = rest.at(-1) as never
    if (event === 'classic.SessionStart') start = rest.at(-1) as never
  }) as On)
  registerFlow(((event: string, ...rest: unknown[]) => { if (event === 'session.load') load = rest.at(-1) as never }) as On)
  const copy = async () => (await attach(f.$, style('Swap Mill output style is active.'), (async (e: { text: string }) => ({ text: e.text })) as never) as { text: string | null }).text
  const swap = (result: object) => load(f.$, { messages: [] } as never, (async () => result) as never)
  await start(f.$, { source: 'startup', session_id: 'ca-1' } as never, (async (e: unknown) => e) as never)
  expect([await copy(), await copy()]).toEqual(['Swap Mill output style is active.' + KEPT, null])
  expect((await readSaved(f.$))?.[0]?.by.entryRepeats).toBe(estimateChars('Swap Mill output style is active.'.length))
  await swap({ skip: 'veto' })
  expect(await copy()).toBe(null)
  await swap({ id: 'ca-2' })
  expect(await copy()).toBe('Swap Mill output style is active.' + KEPT)
})
