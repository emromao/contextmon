// The scratchpad alias: a short symlink <temp>/s<uid>/<4 to 8 hex> to the session's scratchpad, named in 1 context line.
// The temp folder is shared, so the link is made only where no other local user can swap a folder on its path; any failed
// check ends in no alias, no text and no error.
import type { EngineInterface, On } from 'claude-code'

import { estimateChars } from './body'
import { streamPrice } from './cache'
import { addSaved, PRICE } from './saved'
import { claudeDir, readConfig, RUN } from './config'
import { logError } from './events'

// shortcut: tool.call has no session id; use the main start's id until the event supplies one.
let current = ''
// shortcut: later reads of the saved text and line are both omitted; a reload forgets the alias until the next start.
const aliases = new Map<string, { path: string; savedChars: number }>()
const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
// ls -ldn: type, permission string, owner uid.
const LS = /^([a-z-])([rwxsStT-]{9})\S*\s+\d+\s+(\d+)\s/

export function aliasText(alias: string, forSubagent: boolean): string {
  const brief = forSubagent ? '' : ', and in every brief for a subagent,'
  return `Scratchpad alias: ${alias} is a short symlink to this session's scratchpad directory. In every tool call${brief} write ${alias}/<file> in place of the long scratchpad path: the long path costs output tokens on each use. Both paths name the same files, and the alias is a complete absolute path: name a scratchpad file to the user by it too. If a write through the alias is denied, use the long path.`
}

export const LAYOUT_TEXT = (path: string) =>
  `contextmon: Claude Code changed its scratchpad layout: this session's scratchpad is ${path}. scratchpadAlias makes no alias for it; the setting can go off.`

const run = ($: EngineInterface, argv: string[]) => $.process.run(argv, RUN).catch(() => undefined)

/** permissions.defaultMode of the user settings; '' for a missing or bad file. */
async function defaultMode($: EngineInterface): Promise<string> {
  try {
    const raw: unknown = JSON.parse(await $.fs.read(`${await claudeDir($)}/settings.json`))
    const perms = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>).permissions : undefined
    const mode = typeof perms === 'object' && perms !== null ? (perms as Record<string, unknown>).defaultMode : undefined
    return typeof mode === 'string' ? mode : ''
  } catch {
    return ''
  }
}

type Folder = { type: string; perms: string; owner: string }

/** A real folder of the user's own, closed to everyone else when `closed`. */
const isOwn = (f: Folder | undefined, uid: string, closed: boolean) => f?.type === 'd' && f.owner === uid && (!closed || f.perms.slice(3) === '------')

/** The folder's type, permission string and owner, read without following a link; undefined when ls fails. */
async function folder($: EngineInterface, path: string): Promise<Folder | undefined> {
  const r = await run($, ['ls', '-ldn', '--', path])
  const m = r?.exitCode === 0 ? LS.exec(r.stdout.split('\n')[0]!) : null
  return m ? { type: m[1]!, perms: m[2]!, owner: m[3]! } : undefined
}

/** No other user can rename an entry on the way to temp: each step from / down is a real folder, root's or the user's, and sticky or closed to writes by others. */
async function keepsEntries($: EngineInterface, temp: string, uid: string): Promise<boolean> {
  const segs = temp.split('/')
  for (let i = 1; i <= segs.length; i++) {
    const f = await folder($, segs.slice(0, i).join('/') || '/')
    if (f?.type !== 'd' || (f.owner !== '0' && f.owner !== uid)) return false
    if ((f.perms[4] === 'w' || f.perms[7] === 'w') && f.perms[8] !== 't' && f.perms[8] !== 'T') return false
  }
  return true
}

/** Makes path as a 0700 folder; true when what is there is a real folder of the user's own, closed to everyone else when `closed`. */
async function ownDir($: EngineInterface, path: string, uid: string, closed: boolean): Promise<boolean> {
  await run($, ['mkdir', '-m', '700', '--', path])
  return isOwn(await folder($, path), uid, closed)
}

let pruneLink: { dir: string; alias: string } | undefined

export function shownPrunePath(file: string): string {
  return pruneLink && file.startsWith(pruneLink.dir + '/') ? pruneLink.alias + file.slice(pruneLink.dir.length) : file
}

export function shownInNote(text: string): string {
  return pruneLink ? text.replaceAll(pruneLink.dir + '/', pruneLink.alias + '/') : text
}

async function linkTarget($: EngineInterface, path: string, target?: string): Promise<string | undefined> {
  if (target !== undefined) await run($, ['ln', '-snT', '--', target, path])
  const r = await run($, ['readlink', '--', path])
  return r?.exitCode === 0 ? r.stdout.replace(/\n$/, '') : undefined
}

async function pruneLinks($: EngineInterface, root: string, uid: string, sid: string) {
  const base = (await claudeDir($)) + '/contextmon', records = base + '/links'
  if (!(await ownDir($, records, uid, true))) return
  const name = sid.slice(0, 8) + 'p', alias = root + '/' + name, dir = base + '/prune/' + sid
  // shortcut: a stale record reserves its name forever; a later prefix collision costs only the short path.
  // shortcut: records live per config dir but links per uid, so after a reboot a session of another config dir with the same 8 hex can take the link; add the config dir to the name if 2 config dirs share a uid.
  if (await linkTarget($, records + '/' + name, sid) === sid && await linkTarget($, alias, dir) === dir && current === sid) pruneLink = { dir, alias }
  const state = await $.fs.read(dir + '/state.json').catch(() => '')
  // The own name stays in the loop: a fork whose prefix matches its parent's remakes the parent's link; ln on an existing link is a no-op.
  const seen = new Set<string>()
  for (const part of state.split(root + '/').slice(1)) {
    const parent = /^([0-9a-f]{8}p)\//.exec(part)?.[1]
    if (!parent || seen.has(parent)) continue
    seen.add(parent)
    const owner = await linkTarget($, records + '/' + parent)
    if (!owner || !SESSION_ID.test(owner) || owner.slice(0, 8) + 'p' !== parent) continue
    const target = base + '/prune/' + owner
    if ((await folder($, target))?.type === 'd') await linkTarget($, root + '/' + parent, target)
  }
}

/** The context line for this start, or undefined when there is no alias. */
export async function aliasLine($: EngineInterface, e: { session_id: string; permission_mode?: string }, forSubagent: boolean): Promise<string | undefined> {
  if (!forSubagent) {
    current = e.session_id
    pruneLink = undefined
    aliases.delete(current)
  }
  if (!(await readConfig($)).scratchpadAlias) return undefined
  const sid = e.session_id
  const target = (await $.session.info()).scratchpadDir
  if (typeof sid !== 'string' || !SESSION_ID.test(sid) || typeof target !== 'string' || target === '') return undefined
  // A write through the link passes in bypassPermissions mode only.
  if ((e.permission_mode || (await defaultMode($))) !== 'bypassPermissions') return undefined
  const id = await run($, ['id', '-u'])
  const uid = id?.exitCode === 0 ? id.stdout.trim() : ''
  if (!/^\d+$/.test(uid)) return undefined
  const segs = target.split('/')
  const known = segs.length >= 6 && segs[0] === '' && segs.slice(1).every(s => s !== '' && s !== '.' && s !== '..')
    && segs.at(-4) === 'claude-' + uid && segs.at(-2) === sid && segs.at(-1) === 'scratchpad'
  if (!known) {
    // The detector for a new Claude Code scratchpad layout.
    if (!forSubagent) {
      try {
        await $.ui.toast(LAYOUT_TEXT(target))
      } catch {
        // A toast that fails must not fail the start.
      }
    }
    return undefined
  }
  const temp = segs.slice(0, -4).join('/')
  const base = `${temp}/claude-${uid}`
  const root = `${temp}/s${uid}`
  const said = (alias: string) => {
    const line = aliasText(alias, forSubagent)
    void addSaved($, { aliasLine: estimateChars(line.length) * (forSubagent ? PRICE.write5m : PRICE.write1h) }, forSubagent)
    return line
  }
  // This process checked every step at the session's start. While both 0700 folders are still the user's own, no other user can change what is in them.
  const made = forSubagent ? aliases.get(sid)?.path : undefined
  if (made !== undefined) {
    const [b, r, to] = await Promise.all([folder($, base), folder($, root), linkTarget($, made)])
    if (isOwn(b, uid, true) && isOwn(r, uid, true) && to === target) return said(made)
  }
  if (!(await keepsEntries($, temp, uid)) || !(await ownDir($, base, uid, true)) || !(await ownDir($, root, uid, true))) return undefined
  let path = base
  for (const seg of segs.slice(-3)) {
    path += '/' + seg
    if (!(await ownDir($, path, uid, false))) return undefined
  }
  for (let n = 4; n <= 8; n++) {
    const alias = `${root}/${sid.slice(0, n)}`
    // ln only where nothing is, with -T: without it GNU ln puts the link inside a folder at the path when the look failed.
    // shortcut: -T is a GNU coreutils flag, an ln without it fails and there is no alias; use a symlink call when the mod API has one.
    const there = await folder($, alias)
    if (there === undefined) await run($, ['ln', '-snT', '--', target, alias])
    const r = await run($, ['readlink', '--', alias])
    if (r?.exitCode === 0 && r.stdout.replace(/\n$/, '') === target) {
      if (!aliases.has(sid) && aliases.size >= 200) aliases.delete(aliases.keys().next().value!)
      aliases.set(sid, { path: alias, savedChars: target.length - alias.length })
      if (!forSubagent) await pruneLinks($, root, uid, sid).catch((err: unknown) => logError($, `contextmon: prune links: ${err}`))
      return said(alias)
    }
  }
  return undefined
}

/** The start's result with the line appended to its context; unchanged when there is none or aliasLine failed. */
async function withLine<R extends { additionalContext?: string[] }>($: EngineInterface, e: { session_id: string; permission_mode?: string }, forSubagent: boolean, r: R): Promise<R> {
  const line = await aliasLine($, e, forSubagent).catch((err: unknown) => void logError($, `contextmon: the scratchpad alias: ${err}`))
  return line === undefined ? r : { ...r, additionalContext: [...(r.additionalContext ?? []), line] }
}

export function registerAlias(on: On): void {
  on('tool.call', async ($, e, next) => {
    try {
      const alias = aliases.get(current)
      if (alias) {
        const { tool, tool_use_id, agentId, requestMeta, ...input } = e
        const n = JSON.stringify(input).split(alias.path + '/').length - 1
        if (n) {
          const tokens = estimateChars(n * alias.savedChars)
          const price = streamPrice(agentId)
          void addSaved($, { alias: tokens * (price.out + price.write1h), aliasTokens: tokens, plainCut: tokens }, agentId !== undefined)
        }
      }
    } catch (err) { logError($, `contextmon: counting scratchpad aliases: ${err}`) }
    return next(e)
  })
  // The matcher matches every start: entry.ts holds the mod's one SessionStart hook without a matcher.
  on('classic.SessionStart', { hook_event_name: 'SessionStart' }, async ($, e, next) => withLine($, e, false, await next(e)))
  on('classic.SubagentStart', async ($, e, next) => withLine($, e, true, await next(e)))
}
