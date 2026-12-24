// The scratchpad alias: a short link to the session's scratchpad, named in 1 context line.
import type { HookFor, On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { estimateChars } from '../hooks/body'
import { addSaved, PRICE, readSaved } from '../hooks/saved'
import { replaceStored } from '../hooks/replace'
import { call, res } from './fetchhelp'
import { aliasLine, shownPrunePath, registerAlias } from '../hooks/alias'
import { fake, settle } from './fake'

type Node = { type: 'd' | 'l'; perms: string; uid: string; linkTo?: string }
const UID = '1000'
const SID = '0a1b2c3d-1111-4222-8333-444455556666'
const SAME_START = '0a1b9e8f-1111-4222-8333-444455556666'
const TARGET = `/tmp/claude-1000/-p/${SID}/scratchpad`
const CONFIG = '/h/.claude/contextmon/config.json'
const SETTINGS = '/h/.claude/settings.json'
const BYPASS = { permissions: { defaultMode: 'bypassPermissions' } }
const SESSION_TEXT = "Scratchpad alias: /tmp/s1000/0a1b is a short symlink to this session's scratchpad directory. In every tool call, and in every brief for a subagent, write /tmp/s1000/0a1b/<file> in place of the long scratchpad path: the long path costs output tokens on each use. Both paths name the same files, and the alias is a complete absolute path: name a scratchpad file to the user by it too. If a write through the alias is denied, use the long path."
const SUBAGENT_TEXT = "Scratchpad alias: /tmp/s1000/0a1b is a short symlink to this session's scratchpad directory. In every tool call write /tmp/s1000/0a1b/<file> in place of the long scratchpad path: the long path costs output tokens on each use. Both paths name the same files, and the alias is a complete absolute path: name a scratchpad file to the user by it too. If a write through the alias is denied, use the long path."

const dir = (perms = 'rwx------', uid = UID): Node => ({ type: 'd', perms, uid })
const link = (linkTo: string, uid = UID): Node => ({ type: 'l', perms: 'rwxrwxrwx', uid, linkTo })

/** The file system: / and a sticky /tmp of root's, plus `more`. */
function world(more: Record<string, Node> = {}): Map<string, Node> {
  return new Map(Object.entries({ '/': dir('rwxr-xr-x', '0'), '/tmp': dir('rwxrwxrwt', '0'), ...more }))
}

/** id, mkdir, ls and ln answered from `w`, as GNU coreutils does; `lines`: ls lines that win over the model; `lsFails`: paths where ls fails though the entry is there. */
function answer(w: Map<string, Node>, uid = UID, lines: Record<string, string> = {}, idExit = 0, lsFails: string[] = []) {
  return (argv: readonly string[]) => {
    const [cmd, ...args] = argv
    const path = args.at(-1)!
    if (cmd === 'id') return { exitCode: idExit, stdout: uid + '\n' }
    // GNU readlink: the immediate target of a link; exit 1 for anything else.
    if (cmd === 'readlink') return w.get(path)?.type === 'l' ? { stdout: w.get(path)!.linkTo + '\n' } : { exitCode: 1 }
    if (cmd === 'ls') {
      if (lsFails.includes(path)) return { exitCode: 2 }
      if (lines[path]) return { stdout: lines[path] + '\n' }
      const n = w.get(path)
      if (!n) return { exitCode: 2 }
      return { stdout: `${n.type}${n.perms} 2 ${n.uid} ${n.uid} 4096 Dec  7 13:38 ${path}${n.linkTo ? ' -> ' + n.linkTo : ''}\n` }
    }
    if (cmd === 'mkdir' || cmd === 'ln') {
      // GNU ln without -T puts the link inside a folder at the path.
      if (cmd === 'ln' && !args[0]!.includes('T') && w.get(path)?.type === 'd') {
        w.set(`${path}/${args.at(-2)!.split('/').at(-1)}`, link(args.at(-2)!, uid))
        return { exitCode: 0 }
      }
      if (w.has(path) || lines[path] || w.get(path.slice(0, path.lastIndexOf('/')) || '/')?.type !== 'd') return { exitCode: 1 }
      w.set(path, cmd === 'mkdir' ? dir('rwx------', uid) : link(args.at(-2)!, uid))
      return { exitCode: 0 }
    }
    return { exitCode: 127 }
  }
}

function setup(o: { id?: string; w?: Map<string, Node>; config?: Record<string, unknown>; settings?: unknown; target?: string | null; uid?: string; lines?: Record<string, string>; idExit?: number; lsFails?: string[] } = {}) {
  const w = o.w ?? world()
  const files: Record<string, string> = { [CONFIG]: JSON.stringify(o.config ?? { scratchpadAlias: true }) }
  if (o.settings !== null) files[SETTINGS] = typeof o.settings === 'string' ? o.settings : JSON.stringify(o.settings ?? BYPASS)
  const t = fake({
    id: o.id, files,
    info: o.target === null ? {} : { scratchpadDir: o.target ?? TARGET },
    answer: answer(w, o.uid, o.lines, o.idExit, o.lsFails),
  })
  return { ...t, w, links: (root = '/tmp/s1000') => [...w.keys()].filter(p => p.startsWith(root + '/')).sort() }
}
const start = (more: Record<string, unknown> = {}) => ({ session_id: SID, ...more }) as never

test('session_start_links_the_scratchpad_and_names_the_alias', async () => {
  const t = setup()
  expect(await aliasLine(t.$, start(), false)).toBe(SESSION_TEXT)
  expect(t.w.get('/tmp/s1000/0a1b')).toEqual(link(TARGET))
  expect(t.w.get(TARGET)).toEqual(dir())
})

test('tool calls count repeated alias uses and starts book the line cost', async () => {
  const t = setup({ id: 'alias-count' }), path = '/tmp/s1000/0a1b'
  let hook!: HookFor<'tool.call'>
  registerAlias(((event: string, fn: never) => { if (event === 'tool.call') hook = fn }) as On)
  const before = (await readSaved(t.$))![0]!.total
  await aliasLine(t.$, start(), false)
  const input = { tool: 'Bash', tool_use_id: 't1', command: path + 'aea0p/p1.md ' + path + '/x', agentId: 'sub' } as const
  await hook(t.$, input, ((e: unknown) => { expect(e).toBe(input); return {} }) as never)
  await addSaved(t.$, {})
  const week = (await readSaved(t.$))![0]!, tokens = estimateChars(TARGET.length - path.length)
  expect(week.total.aliasLine - before.aliasLine).toBe(estimateChars(SESSION_TEXT.length) * PRICE.write1h)
  expect(week.sub).toMatchObject({ aliasTokens: tokens, alias: tokens * (PRICE.out + PRICE.write1h) })
})

test('subagent_start_names_the_same_alias_to_the_subagent', async () => {
  const t = setup()
  await aliasLine(t.$, start(), false)
  expect(await aliasLine(t.$, start(), true)).toBe(SUBAGENT_TEXT)
  expect(t.links()).toEqual(['/tmp/s1000/0a1b'])
})

test('a_subagent_start_after_the_session_start_runs_4_processes_and_still_checks_the_owner', async () => {
  const t = setup()
  await aliasLine(t.$, start(), false)
  await settle()
  const before = t.runs.length
  expect(await aliasLine(t.$, start(), true)).toBe(SUBAGENT_TEXT)
  expect(t.runs.slice(before).map(argv => argv[0]).filter(name => name !== 'rename').sort()).toEqual(['id', 'ls', 'ls', 'readlink'])
  for (const [path, node] of [['/tmp/s1000', dir('rwx------', '1001')], ['/tmp/claude-1000', dir('rwxrwxrwx')], ['/tmp/s1000/0a1b', undefined]] as const) {
    const u = setup()
    await aliasLine(u.$, start(), false)
    if (node) u.w.set(path, node)
    else u.w.delete(path)
    expect(await aliasLine(u.$, start(), true)).toBe(node ? undefined : SUBAGENT_TEXT)
  }
})

test('a_resumed_session_finds_its_link_again', async () => {
  const t = setup()
  expect(await aliasLine(t.$, start(), false)).toBe(SESSION_TEXT)
  expect(await aliasLine(t.$, start(), false)).toBe(SESSION_TEXT)
  expect(t.links()).toEqual(['/tmp/s1000/0a1b'])
})

test('a_second_session_with_the_same_first_characters_gets_a_longer_name', async () => {
  const t = setup()
  await aliasLine(t.$, start(), false)
  const other = `/tmp/claude-1000/-p/${SAME_START}/scratchpad`
  const u = setup({ w: t.w, target: other })
  expect(await aliasLine(u.$, start({ session_id: SAME_START }), false)).toContain('/tmp/s1000/0a1b9/<file>')
  expect(t.w.get('/tmp/s1000/0a1b9')).toEqual(link(other))
  expect(t.links()).toEqual(['/tmp/s1000/0a1b', '/tmp/s1000/0a1b9'])
})

test('a_session_with_no_scratchpad_gets_nothing', async () => {
  const t = setup({ target: null })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.runs).toEqual([])
  expect(t.w.has('/tmp/claude-1000')).toBe(false)
})

test('a_new_scratchpad_layout_turns_the_alias_off_and_warns', async () => {
  const short = '/tmp/claude-1000/s/123456789012/scratchpad'
  const t = setup({ target: short })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.toasts).toEqual(["contextmon: Claude Code changed its scratchpad layout: this session's scratchpad is /tmp/claude-1000/s/123456789012/scratchpad. scratchpadAlias makes no alias for it; the setting can go off."])
  expect(await aliasLine(t.$, start(), true)).toBeUndefined()
  expect(t.toasts.length).toBe(1)
  expect(t.runs.filter(argv => argv[0] !== 'id')).toEqual([])
})

test('a_mode_that_denies_a_write_through_the_link_gets_nothing', async () => {
  for (const mode of ['default', 'acceptEdits', 'plan', 'dontAsk']) {
    const t = setup()
    expect(await aliasLine(t.$, start({ permission_mode: mode }), false)).toBeUndefined()
    expect(t.runs).toEqual([])
  }
})

test('bypass_permissions_mode_in_the_input_gets_the_alias', async () => {
  const t = setup({ settings: null })
  expect(await aliasLine(t.$, start({ permission_mode: 'bypassPermissions' }), false)).toBe(SESSION_TEXT)
})

test('input_the_hook_cannot_use_is_passed_in_silence', async () => {
  for (const sid of ['../../etc', '', SID.toUpperCase(), SID + '0']) {
    const t = setup({ target: `/tmp/claude-1000/-p/${sid}/scratchpad` })
    expect(await aliasLine(t.$, start({ session_id: sid }), false)).toBeUndefined()
    expect(t.runs).toEqual([])
  }
  const t = setup({ target: '' })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.runs).toEqual([])
})

test('a_link_folder_open_to_other_users_is_left_alone', async () => {
  const t = setup({ w: world({ '/tmp/s1000': dir('rwxrwxrwx') }) })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.links()).toEqual([])
})

test('a_link_folder_that_is_itself_a_link_is_left_alone', async () => {
  const t = setup({ w: world({ '/tmp/elsewhere': dir(), '/tmp/s1000': link('/tmp/elsewhere') }) })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.runs.filter(argv => argv[0] === 'ln')).toEqual([])
  expect(t.links('/tmp/elsewhere')).toEqual([])
})

test('a_default_mode_other_than_bypass_permissions_gets_nothing', async () => {
  for (const settings of [{ permissions: { defaultMode: 'default' } }, { permissions: { defaultMode: 'acceptEdits' } }, {}, null, 'not json', { permissions: 'bypassPermissions' }]) {
    const t = setup({ settings })
    expect(await aliasLine(t.$, start(), false)).toBeUndefined()
    expect(t.runs).toEqual([])
  }
})

test('the_mode_in_the_input_wins_over_the_settings', async () => {
  const t = setup({ settings: { permissions: { defaultMode: 'default' } } })
  expect(await aliasLine(t.$, start({ permission_mode: 'bypassPermissions' }), false)).toBe(SESSION_TEXT)
  const u = setup()
  expect(await aliasLine(u.$, start({ permission_mode: 'default' }), false)).toBeUndefined()
})

test('a_scratchpad_path_with_a_parent_step_is_no_known_layout', async () => {
  for (const target of [`/tmp/claude-1000/../${SID}/scratchpad`, `/tmp/./claude-1000/-p/${SID}/scratchpad`, `/tmp//claude-1000/-p/${SID}/scratchpad`, `tmp/x/claude-1000/-p/${SID}/scratchpad`]) {
    const t = setup({ target })
    expect(await aliasLine(t.$, start(), false)).toBeUndefined()
    expect(t.toasts.length).toBe(1)
    expect(t.runs.filter(argv => argv[0] !== 'id')).toEqual([])
  }
})

test('a_scratchpad_path_through_a_link_gets_no_alias', async () => {
  const t = setup({ w: world({ '/tmp/elsewhere': dir(), '/tmp/claude-1000': dir(), '/tmp/claude-1000/-p': link('/tmp/elsewhere') }) })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.links()).toEqual([])
  expect(t.runs.filter(argv => argv[0] === 'mkdir' && argv.at(-1)!.startsWith('/tmp/claude-1000/-p/'))).toEqual([])
})

test('a_project_folder_the_group_can_write_still_gets_the_alias', async () => {
  const t = setup({ w: world({ '/tmp/claude-1000': dir(), '/tmp/claude-1000/-p': dir('rwxrwx---') }) })
  expect(await aliasLine(t.$, start(), false)).toBe(SESSION_TEXT)
  expect(t.links()).toEqual(['/tmp/s1000/0a1b'])
})

test('a_link_folder_other_users_can_read_is_left_alone', async () => {
  const t = setup({ w: world({ '/tmp/s1000': dir('rwxr-xr-x') }) })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.links()).toEqual([])
})

test('a_claude_folder_other_users_can_enter_gets_no_alias', async () => {
  const t = setup({ w: world({ '/tmp/claude-1000': dir('rwxr-x---') }) })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.links('/tmp/claude-1000')).toEqual([])
})

test('a_temp_folder_where_others_can_swap_entries_gets_no_alias', async () => {
  for (const perms of ['rwxrwxrwx', 'rwxrwxr-x']) {
    const t = setup({ w: world({ '/tmp/shared': dir(perms) }), target: `/tmp/shared/claude-1000/-p/${SID}/scratchpad` })
    expect(await aliasLine(t.$, start(), false)).toBeUndefined()
    expect(t.runs.filter(argv => argv[0] === 'mkdir' || argv[0] === 'ln')).toEqual([])
  }
})

test('a_sticky_temp_folder_keeps_the_alias', async () => {
  const t = setup({ w: world({ '/tmp/shared': dir('rwxrwxrwt', '0') }), target: `/tmp/shared/claude-1000/-p/${SID}/scratchpad` })
  expect(await aliasLine(t.$, start(), false)).toContain('/tmp/shared/s1000/0a1b/<file>')
})

test('a_temp_folder_reached_through_a_link_gets_no_alias', async () => {
  const t = setup({ w: world({ '/tmp/real': dir(), '/tmp/link': link('/tmp/real') }), target: `/tmp/link/claude-1000/-p/${SID}/scratchpad` })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.links('/tmp/real')).toEqual([])
  expect(t.runs.filter(argv => argv[0] === 'mkdir' || argv[0] === 'ln')).toEqual([])
})

test('a folder owned by another user gets no alias', async () => {
  for (const more of <Record<string, Node>[]>[{ '/tmp/claude-1000': dir('rwx------', '1001') }, { '/tmp/s1000': dir('rwx------', '1001') }, { '/tmp/shared': dir('rwxr-xr-x', '1001') }]) {
    const t = setup({ w: world(more), target: `${'/tmp/shared' in more ? '/tmp/shared' : '/tmp'}/claude-1000/-p/${SID}/scratchpad` })
    expect(await aliasLine(t.$, start(), false)).toBeUndefined()
    expect(t.runs.filter(argv => argv[0] === 'ln')).toEqual([])
  }
})

test('the real ls lines of GNU coreutils pass the checks, and a link line fails them', async () => {
  const lines = {
    '/': 'drwxr-xr-x    19 0    0       4096 Oct 18 23:14 /',
    '/tmp': 'drwxrwxrwt 43313 0    0    1441792 Dec  7 13:38 /tmp',
    '/tmp/claude-1002': 'drwx------  1056 1002 1002  208896 Dec  7 13:38 /tmp/claude-1002',
    '/tmp/s1002': 'drwx------     2 1002 1002    4096 Dec  7 13:32 /tmp/s1002',
  }
  const target = `/tmp/claude-1002/-p/${SID}/scratchpad`
  const w = world({ '/tmp/claude-1002': dir('rwx------', '1002'), '/tmp/s1002': dir('rwx------', '1002') })
  const t = setup({ w, uid: '1002', lines, target })
  expect(await aliasLine(t.$, start(), false)).toContain('/tmp/s1002/0a1b/<file>')
  const u = setup({ w: world({ '/tmp/claude-1002': dir('rwx------', '1002') }), uid: '1002', target, lines: { ...lines, '/tmp/s1002': 'lrwxrwxrwx     1 1002 1002      29 Dec  7 13:38 /tmp/s1002 -> /x/target' } })
  expect(await aliasLine(u.$, start(), false)).toBeUndefined()
  expect(u.runs.filter(argv => argv[0] === 'ln')).toEqual([])
})

test('a uid that is no number, or an ls line of another shape, gets no alias', async () => {
  expect(await aliasLine(setup({ uid: 'x' }).$, start(), false)).toBeUndefined()
  expect(await aliasLine(setup({ lines: { '/tmp': 'total 0' } }).$, start(), false)).toBeUndefined()
})

test('no free name after 8 characters gets no alias', async () => {
  const taken = Object.fromEntries([4, 5, 6, 7, 8].map(n => ['/tmp/s1000/' + SID.slice(0, n), link('/tmp/other')]))
  const t = setup({ w: world({ '/tmp/s1000': dir(), ...taken }) })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.runs.filter(argv => argv[0] === 'ln')).toEqual([])
})

test('a_real_folder_at_the_name_gets_no_ln_and_the_next_name', async () => {
  const t = setup({ w: world({ '/tmp/s1000': dir(), '/tmp/s1000/0a1b': dir() }) })
  expect(await aliasLine(t.$, start(), false)).toContain('/tmp/s1000/0a1b2/<file>')
  expect(t.runs.filter(argv => argv[0] === 'ln' && argv.at(-1) === '/tmp/s1000/0a1b')).toEqual([])
  expect(t.w.get('/tmp/s1000/0a1b2')).toEqual(link(TARGET))
})

test('a_failed_look_at_a_taken_name_puts_no_link_inside_it', async () => {
  const t = setup({ w: world({ '/tmp/s1000': dir(), '/tmp/s1000/0a1b': dir() }), lsFails: ['/tmp/s1000/0a1b'] })
  expect(await aliasLine(t.$, start(), false)).toContain('/tmp/s1000/0a1b2/<file>')
  expect(t.links()).toEqual(['/tmp/s1000/0a1b', '/tmp/s1000/0a1b2'])
})

test('a_link_that_reaches_the_scratchpad_through_another_link_is_refused', async () => {
  const t = setup({ w: world({ '/tmp/s1000': dir(), '/tmp/mid': link(TARGET), '/tmp/s1000/0a1b': link('/tmp/mid') }) })
  expect(await aliasLine(t.$, start(), false)).toContain('/tmp/s1000/0a1b2/<file>')
  expect(t.w.get('/tmp/s1000/0a1b')).toEqual(link('/tmp/mid'))
})

test('a_link_whose_own_target_is_the_scratchpad_is_reused_with_no_ln', async () => {
  const t = setup({ w: world({ '/tmp/s1000': dir(), '/tmp/s1000/0a1b': link(TARGET) }) })
  expect(await aliasLine(t.$, start(), false)).toBe(SESSION_TEXT)
  expect(t.runs.filter(argv => argv[0] === 'ln')).toEqual([])
})

test('a_failed_id_gets_nothing_whatever_it_printed', async () => {
  const t = setup({ idExit: 1 })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.runs.filter(argv => argv[0] === 'mkdir' || argv[0] === 'ln')).toEqual([])
  expect(t.toasts).toEqual([])
})

test('the setting off makes nothing and runs no command', async () => {
  for (const config of [{}, { scratchpadAlias: false }]) {
    const t = setup({ config })
    expect(await aliasLine(t.$, start(), false)).toBeUndefined()
    expect(t.runs).toEqual([])
    expect(t.toasts).toEqual([])
  }
})

test('ln always carries -n and -T', async () => {
  const t = setup()
  await aliasLine(t.$, start(), false)
  const other = `/tmp/claude-1000/-p/${SAME_START}/scratchpad`
  const u = setup({ w: t.w, target: other })
  await aliasLine(u.$, start({ session_id: SAME_START }), false)
  expect([...t.runs, ...u.runs].filter(argv => argv[0] === 'ln')).toEqual([
    ['ln', '-snT', '--', TARGET, '/tmp/s1000/0a1b'],
    ['ln', '-snT', '--', other, '/tmp/s1000/0a1b9'],
  ])
})

test('the checks start at /: a root folder others can write gets no alias', async () => {
  const t = setup({ w: world({ '/': dir('rwxrwxrwx', '0') }) })
  expect(await aliasLine(t.$, start(), false)).toBeUndefined()
  expect(t.runs.filter(argv => argv[0] === 'ls').map(argv => argv.at(-1))).toEqual(['/'])
})

/** The engine beneath the mod, which the kit loads whole: the config, the file system model, the scratchpad and `bottom` as the start's result. */
function beneath(on: On, w: Map<string, Node>, bottom: Record<string, unknown>, infoFails = false) {
  const ask = answer(w)
  const toasts: string[] = []
  on('classic.SessionStart', () => bottom as never)
  on('classic.SubagentStart', () => ({}) as never)
  on('env.get', (_, e) => ({ value: (e as { name?: string }).name === 'HOME' ? '/h' : undefined }) as never)
  on('fs.read', (_, e) => {
    if (e.path !== CONFIG) throw new Error('read failed')
    return { value: JSON.stringify({ scratchpadAlias: true }) } as never
  })
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }) as never)
  on('process.run', (_, e) => {
    const r = ask((e as { argv: string[] }).argv)
    return { value: { stdout: r?.stdout ?? '', stderr: '', exitCode: r?.exitCode ?? 0, isStdoutTruncated: false, isStderrTruncated: false, interrupted: false } } as never
  })
  on('session.info', () => {
    if (infoFails) throw new Error('info failed')
    return { value: { transcriptPath: '', scratchpadDir: TARGET } } as never
  })
  return toasts
}

test('wiring: a session start through the engine appends the line and keeps the entries there', async ($, on) => {
  const w = world()
  const toasts = beneath(on, w, { additionalContext: ['kept'] })
  const r = await $.classic.SessionStart({ source: 'startup', session_id: SID, permission_mode: 'bypassPermissions' } as never)
  expect(r.additionalContext).toEqual(['kept', SESSION_TEXT])
  const sub = await $.classic.SubagentStart({ session_id: SID, agent_id: 'a1', agent_type: 'coder', permission_mode: 'bypassPermissions' } as never)
  expect(sub.additionalContext).toEqual([SUBAGENT_TEXT])
  expect(w.get('/tmp/s1000/0a1b')).toEqual(link(TARGET))
  expect(toasts).toEqual([])
})

test('wiring: a failed aliasLine leaves the event result unchanged', async ($, on) => {
  const w = world()
  beneath(on, w, { additionalContext: ['kept'] }, true)
  const r = await $.classic.SessionStart({ source: 'startup', session_id: SID, permission_mode: 'bypassPermissions' } as never)
  expect(r.additionalContext).toEqual(['kept'])
  expect(w.size).toBe(2)
})

const BASE = CONFIG.slice(0, CONFIG.lastIndexOf('/'))
const DIR = BASE + '/prune/' + SID
const NAME = SID.slice(0, 8) + 'p'
const SHORT = '/tmp/s1000/' + NAME
const RECORD = BASE + '/links/' + NAME

test('only a verified main start shortens prune notes', async () => {
  for (const mode of ['ok', 'off', 'default', 'sub', 'owner', 'taken']) {
    const w = world({ [BASE]: dir(), [BASE + '/links']: dir(), '/tmp/s1000': dir() })
    if (mode === 'owner') w.set(RECORD, link(SID.replace('1111', '2222')))
    if (mode === 'taken') w.set(SHORT, link('/other'))
    const t = setup({ id: SID, w, config: { scratchpadAlias: mode !== 'off' } })
    await aliasLine(t.$, start({ permission_mode: mode === 'default' ? 'default' : 'bypassPermissions' }), mode === 'sub')
    expect(w.get(SHORT)).toEqual(mode === 'ok' ? link(DIR) : mode === 'taken' ? link('/other') : undefined)
    expect(shownPrunePath(DIR + '/p1.md')).toBe((mode === 'ok' ? SHORT : DIR) + '/p1.md')
    const note = 'read ' + DIR + '/p1.md'
    expect(replaceStored([call('t'), res('t')], [{ first: 't', last: 't', note }]).messages[0]!.content).toEqual([{ type: 'text', text: 'read ' + (mode === 'ok' ? SHORT : DIR) + '/p1.md' }])
    if (mode === 'ok') expect(w.get(RECORD)).toEqual(link(SID))
  }
})

test('fork restores only the recorded owner folder from state', async () => {
  const parent = SAME_START, name = parent.slice(0, 8) + 'p', path = '/tmp/s1000/' + name
  const target = BASE + '/prune/' + parent
  const w = world({ [BASE]: dir(), [BASE + '/links']: dir(), [BASE + '/links/' + name]: link(parent), [target.replace('1111', '2222')]: dir() })
  const t = setup({ id: SID, w })
  t.files.set(DIR + '/state.json', JSON.stringify({ note: 'read ' + path + '/p1.md' }))
  await aliasLine(t.$, start(), false)
  expect(w.get(path)).toBeUndefined()
  w.set(target, dir())
  await aliasLine(t.$, start(), false)
  expect(w.get(path)).toEqual(link(target))
})
