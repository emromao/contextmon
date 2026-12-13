// Loop handoff counts model requests with reads. At the stop a Bash call is refused only when
// every command is a known read; any other Bash call runs. The write verbs come from contextmon's shell parser
// (bash-parse.ts): every command of a pipe or list is a Cmd of its own, and one
// write among them makes the whole call a write. Redirects are matched on the
// source with quoted spans and heredoc bodies dropped: their `>` is data (a
// python body, a jq filter), and a command with no name word (`> out.txt echo
// hi`) is dropped by the parser, so the source is the only place a leading
// redirect shows. What the parser proves a shell executes again (a `bash -c`
// string, a heredoc fed to sh) is scanned from that command's own text. Output
// aimed at a temp dir is scratch, not a change: a redirect, mkdir, tee, cp or
// mv whose every target is under /tmp, $TMPDIR or $TMP counts as a read; `rm`
// never does. A command name in the caller's always-a-write set is a write, and so
// is an interpreter whose script's basename is in that set.
// shortcut: this parser does not follow a printf piped to sh (`printf 'git %s f' add | sh`), so that write counts as a read; port deck's printf case if a real loop hits it.
import { commands, type Cmd } from '../shorten/bash-parse'

export const BRIEF_FIELDS = ['Goal', 'Hypothesis', 'Known', 'Checks', 'Stop'] as const

const READ_NAMES = new Set(('cat head tail less more grep egrep fgrep rg ag ls tree fd wc stat file du df nl sort uniq cut tr awk jq yq diff cmp comm column xxd od hexdump strings basename dirname realpath readlink pwd echo printf date env printenv which whereis type id whoami hostname uname ps pgrep free uptime lsof ss netstat ip dig nslookup host ping journalctl dmesg test [ true false sleep md5sum sha1sum sha256sum zcat zgrep bat tac rev cd pushd popd export ' +
  'git kubectl helm docker podman systemctl aws sed tar find tee mkdir cp mv').split(' '))
const WRITE_NAMES = new Set(['rm', 'dd', 'touch', 'chmod', 'chown', 'ln', 'truncate', 'install', 'rmdir', 'shred', 'unlink', 'patch'])
const GIT_WRITES = new Set(['commit', 'push', 'reset', 'checkout', 'merge', 'rebase', 'pull', 'fetch', 'switch', 'restore', 'clean', 'tag', 'am', 'apply', 'cherry-pick', 'revert', 'rm', 'mv', 'add', 'init', 'clone', 'gc', 'prune', 'update-ref', 'commit-tree', 'filter-branch', 'replace', 'bisect'])
// git's global options whose value sits in the next word (`-C x`, `-c k=v`, `--git-dir x`); an
// attached value (`-Cpath`, `--git-dir=x`) stays in its own word, so nothing after it is skipped.
const GIT_GLOBAL_VALUE = /^(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env))$/
// A git subcommand whose action word decides the class: this action writes, any other action (or
// none) is a read (`git worktree list`, bare `git remote`).
const GIT_SUB_WRITES: Record<string, Set<string>> = {
  worktree: new Set(['add', 'remove', 'move', 'prune', 'lock', 'unlock', 'repair']),
  remote: new Set(['add', 'remove', 'rm', 'rename', 'set-url', 'set-head', 'prune', 'set-branches', 'update']),
  reflog: new Set(['expire', 'delete']),
  lfs: new Set(['install', 'track', 'untrack', 'push', 'pull', 'fetch', 'migrate', 'prune']),
}
// The mirror: these actions read, every other action of the subcommand writes (`git submodule
// update`); with `bare`, the subcommand with no action reads too (`git notes` lists, `git submodule`
// shows its status), while bare `git stash` and `git sparse-checkout` write.
const GIT_SUB_READS: Record<string, { words: Set<string>, bare?: boolean }> = {
  submodule: { words: new Set(['status', 'summary']), bare: true },
  notes: { words: new Set(['list', 'show']), bare: true },
  'sparse-checkout': { words: new Set(['list']) },
  stash: { words: new Set(['list', 'show']) },
}
// A branch write flag: a delete, rename, copy or an upstream change (`git branch -d old`, `-M`,
// `-c`, `-C`, `-u`, `--delete`, `--move`, `--copy`, `--set-upstream-to`, `--unset-upstream`).
const GIT_BRANCH_WRITE_FLAG = /^(?:-[dDmMCcu]|--(?:delete|move|copy|unset-upstream)|--set-upstream-to(?:=.*)?$)/
// A branch read flag: a listing (`-a`, `-r`, `-v`, `-l`, `--list`, `--show-current`, `--contains`,
// `--merged`, `--points-at`, `--format`, `--sort`, `--column`, `--no-column`); a pattern word after
// `-l` or `--list` is no new branch.
const GIT_BRANCH_READ_FLAG = /^(?:-[arvl]+$|--(?:list|show-current|contains|merged|no-merged|points-at|format|sort|column|no-column)(?:=.+)?$)/
// A config read flag; `git config key` with no value reads the key too, key and value write it.
const GIT_CONFIG_READ = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin'])
const GIT_CONFIG_WRITE = new Set(['--unset', '--unset-all', '--add', '--replace-all', '--remove-section', '--rename-section'])
// The action words of git config's new syntax: these read (`git config get user.name`,
// `git config list`), every other action word writes (`git config set user.name x`).
const GIT_CONFIG_GET = new Set(['get', 'list'])
const GIT_CONFIG_SET = new Set(['set', 'unset', 'rename-section', 'remove-section', 'edit'])
// The value of `--file`/`-f`/`--blob` is no key: attached it ends the flag's own word, apart it is
// the next word.
const GIT_CONFIG_VALUE = /^(?:--(?:file|blob)=|-f.)/
const GIT_CONFIG_VALUE_NEXT = new Set(['--file', '--blob', '-f'])
const KUBECTL_WRITES = new Set(['apply', 'edit', 'patch', 'delete', 'create', 'scale', 'rollout', 'label', 'annotate', 'drain', 'cordon', 'uncordon', 'replace', 'set', 'taint', 'cp', 'exec', 'run', 'expose', 'autoscale'])
const HELM_WRITES = new Set(['install', 'upgrade', 'uninstall', 'rollback', 'delete'])
const DOCKER_WRITES = new Set(['rm', 'rmi', 'run', 'stop', 'kill', 'start', 'restart', 'exec', 'build', 'push', 'pull'])
const COMPOSE_WRITES = new Set(['up', 'down'])
const SYSTEMCTL_WRITES = new Set(['start', 'stop', 'restart', 'reload', 'enable', 'disable', 'mask', 'unmask', 'daemon-reload'])
const S3_WRITES = new Set(['rm', 'cp', 'mv', 'sync'])
// Any aws subcommand word that starts with one of these is a write (`s3api put-object`); a flag word never matches.
const AWS_WRITES = /^(?:create|put|update|delete|modify|terminate|start|stop|reboot|run|attach|detach|associate|disassociate|tag|untag|invoke|publish|send|restore|import|copy|register|deregister|enable|disable|reset|replace|revoke|authorize|cancel|execute|set)/
const FIND_EXEC = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir'])
// A target under a temp dir holds scratch output, not a change: /tmp/x, $TMPDIR/x, ${TMPDIR}/x, $TMP/x.
const TEMP_TARGET = /^(?:\/tmp\/|\$\{?TMPDIR\}?\/|\$TMP\/)/
// tar's mode letters and long names: x extracts, c r u A and --delete write the archive, t and d read.
const TAR_MODES: Record<string, string> = { extract: 'x', get: 'x', create: 'c', append: 'r', update: 'u', catenate: 'A', concatenate: 'A', delete: 'D', list: 't', diff: 'd', compare: 'd' }

// An out-redirect operator (`>`, `>>`, `2>`, `&>`); heredoc `<<` never matches.
const REDIRECT = /&?>{1,2}(?!>)/g

/** True when the text holds an out-redirect to a real path: not /dev/null, not an fd number (`2>&1`),
 * and not a target under a temp dir. */
function redirectsOut(text: string): boolean {
  for (const m of text.matchAll(REDIRECT)) {
    const after = text.slice(m.index! + m[0].length)
    // An fd dup, `2>&1` or `>&2`: its target starts with `&` and a number, so check it before the
    // target word, whose characters exclude `&`. A file named `1` stays a write.
    if (/^[ \t]*&\d+/.test(after)) continue
    const target = /^[ \t]*([^\s|;&<>)]+)/.exec(after)?.[1]?.replace(/^['"]|['"]$/g, '')
    if (target === undefined) return true
    if (target === '/dev/null' || TEMP_TARGET.test(target)) continue
    return true
  }
  return false
}

/** A quoted span that directly follows `<<` is the heredoc's tag, and one that follows a redirect
 * operator is the redirect's target: their content is shell, only the quotes are not. */
const QUOTED_SHELL = /(?:<<-?|&?>{1,2}|\d>?>{1,2})[ \t]*$/

/** The source without its data: quoted spans first (a `<<TAG` inside quotes is data too, and an
 * unclosed quote keeps the rest, so a real redirect after it still counts), then heredoc bodies,
 * which run from the line after `<<TAG` to the tag's own line. */
function shellOf(text: string): string {
  const parts: string[] = []
  // The last 4 characters of the kept text's last run without blanks: all an operator before a quote spans.
  // A test of the whole kept text at each quote is quadratic (a 1 MB heredoc took 32 s).
  let tail = ''
  let blank = false
  const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t'
  const push = (s: string): void => {
    parts.push(s)
    let end = s.length
    while (end > 0 && isBlank(s[end - 1])) end--
    // Only blanks: the run before them stays the last run.
    if (end === 0) { blank ||= s.length > 0; return }
    let start = end
    while (start > 0 && end - start < 4 && !isBlank(s[start - 1])) start--
    const run = s.slice(start, end)
    // A run that reaches the start of s goes on from the run before it, unless a blank parts them.
    tail = start === 0 && !blank ? (tail + run).slice(-4) : run
    blank = end < s.length
  }
  const special = /[\\"']/g
  let i = 0
  while (i < text.length) {
    special.lastIndex = i
    const at = special.exec(text)?.index ?? text.length
    if (at > i) push(text.slice(i, at))
    if (at >= text.length) break
    const c = text[at]!
    if (c === '\\') { push(text.slice(at, at + 2)); i = at + 2; continue }
    const end = text.indexOf(c, at + 1)
    if (end < 0) { parts.push(text.slice(at)); break }
    if (QUOTED_SHELL.test(tail)) push(text.slice(at + 1, end))
    i = end + 1
  }
  const noQuotes = parts.join('')
  const kept: string[] = []
  let tag: RegExp | undefined
  for (const line of noQuotes.split('\n')) {
    if (tag !== undefined) {
      if (tag.test(line)) tag = undefined
      continue
    }
    kept.push(line)
    const m = /<<-?[ \t]*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(line)
    if (m !== null) tag = new RegExp(`^[ \\t]*${m[1]}[ \\t]*$`)
  }
  return kept.join('\n')
}

/** True when every target is a temp path; no target at all is a write. */
const allTemp = (targets: string[]): boolean => targets.length > 0 && targets.every(a => TEMP_TARGET.test(a))

/** Index of git's subcommand: the first plain word after git's global options, whose value word
 * (`-C x`, `-c k=v`, `--git-dir x`) the loop skips. -1 when a word is unread or none is plain. */
function gitSubAt(args: (string | undefined)[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === undefined || a === '--') return -1
    if (!a.startsWith('-')) return i
    if (GIT_GLOBAL_VALUE.test(a)) i += 1
  }
  return -1
}

/** The action word of a git subcommand: the first plain word after `at` (`git worktree list`,
 * `git remote -v` has none). Undefined when a word is unread or the subcommand is bare. */
function gitAction(args: (string | undefined)[], at: number): string | undefined {
  for (let i = at + 1; i < args.length; i++) {
    const a = args[i]
    if (a === undefined) return undefined
    if (!a.startsWith('-')) return a
  }
  return undefined
}

/** True when `git branch` writes: a delete, rename, copy or upstream flag, or a branch name — a plain
 * word after `branch` with no listing flag beside it (`git branch -a`, `-l 'feat*'`, `--points-at HEAD`
 * stay reads). */
function gitBranchWrite(args: (string | undefined)[], at: number): boolean {
  const rest = args.slice(at + 1)
  if (rest.some(a => a !== undefined && GIT_BRANCH_WRITE_FLAG.test(a))) return true
  return rest.some(a => a !== undefined && !a.startsWith('-')) && !rest.some(a => a !== undefined && GIT_BRANCH_READ_FLAG.test(a))
}

/** True when `git config` writes. New syntax: the action `get` or `list` reads, `set`, `unset`,
 * `rename-section`, `remove-section`, `edit` write. Old syntax: a read flag or a bare key reads —
 * the value word of `--file`/`-f`/`--blob` is no key — a write flag or a key with a value writes. */
function gitConfigWrite(args: (string | undefined)[], at: number): boolean {
  const rest = args.slice(at + 1)
  if (rest.some(a => a !== undefined && GIT_CONFIG_READ.has(a))) return false
  const action = rest.find(a => a !== undefined && !a.startsWith('-'))
  if (action !== undefined && (GIT_CONFIG_GET.has(action) || GIT_CONFIG_SET.has(action))) return GIT_CONFIG_SET.has(action)
  if (rest.some(a => a !== undefined && GIT_CONFIG_WRITE.has(a))) return true
  let keys = 0
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === undefined) continue
    if (a.startsWith('-')) {
      if (!GIT_CONFIG_VALUE.test(a) && GIT_CONFIG_VALUE_NEXT.has(a)) i += 1
      continue
    }
    keys += 1
  }
  return keys >= 2
}

/** True when the subcommand at `at` writes: GIT_WRITES names it, its action names a write of
 * GIT_SUB_WRITES, or its action escapes the reads of GIT_SUB_READS (only `bare` subs read with no
 * action); `branch` and `config` split on their whole arg list. */
function gitSubWrite(args: (string | undefined)[], at: number): boolean {
  const sub = args[at]
  if (sub === undefined) return false
  if (sub === 'branch') return gitBranchWrite(args, at)
  if (sub === 'config') return gitConfigWrite(args, at)
  const writes = GIT_SUB_WRITES[sub]
  if (writes !== undefined) { const a = gitAction(args, at); return a !== undefined && writes.has(a) }
  const reads = GIT_SUB_READS[sub]
  if (reads !== undefined) { const a = gitAction(args, at); return a === undefined ? reads.bare !== true : !reads.words.has(a) }
  return GIT_WRITES.has(sub)
}

/** True when tar writes: an extract into its -C dir (the cwd with none), or a create, append, update,
 * concatenate or delete of its -f archive (none, or `-`, is stdout); a target under a temp dir is scratch.
 * Short options cluster (`-xzf a.tgz`, the old style `xzf a.tgz`); f and C take the rest of their
 * cluster or the next word. shortcut: an old-style cluster with 2 value letters (`xfC a d`) reads only the first. */
function tarWrite(args: (string | undefined)[]): boolean {
  let mode: string | undefined
  let file: string | undefined
  let dir: string | undefined
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === undefined) continue
    if (a.startsWith('--')) {
      const [key = '', value] = a.slice(2).split(/=(.*)/s)
      if (key === 'file' || key === 'directory') {
        const v = value ?? args[++i]
        if (key === 'file') file = v
        else dir = v
      } else mode ??= TAR_MODES[key]
    } else if (a.startsWith('-') || i === 0) {
      const letters = a.replace(/^-/, '')
      for (let j = 0; j < letters.length; j++) {
        const ch = letters[j]!
        if ('xcruAtd'.includes(ch)) mode ??= ch
        if (ch === 'f' || ch === 'C') {
          const v = letters.slice(j + 1) || args[++i]
          if (ch === 'f') file = v
          else dir = v
          break
        }
      }
    }
  }
  if (mode === undefined || mode === 't' || mode === 'd') return false
  if (mode === 'x') return dir === undefined || !TEMP_TARGET.test(dir)
  return file !== undefined && file !== '-' && !TEMP_TARGET.test(file)
}

/** True when any word of the command names a write verb; the verb may sit after the options (`kubectl -n ns delete pod`). */
function writesName({ name, args }: Cmd): boolean {
  const plain = args.filter((a): a is string => a !== undefined && !a.startsWith('-'))
  // Scratch targets are not a change: tee and mkdir write every plain arg, cp and mv their destination (the last one).
  if (name === 'tee' || name === 'mkdir') return !allTemp(plain)
  if (name === 'cp' || name === 'mv') return !allTemp(plain.slice(-1))
  const has = (set: Set<string>) => args.some(a => a !== undefined && set.has(a))
  const after = (i: number) => args[i + 1] ?? ''
  if (WRITE_NAMES.has(name)) return true
  if (name === 'git') { const at = gitSubAt(args); return at >= 0 && gitSubWrite(args, at) }
  if (name === 'kubectl') return has(KUBECTL_WRITES)
  if (name === 'helm') return has(HELM_WRITES)
  if (name === 'docker' || name === 'podman') return has(DOCKER_WRITES) || args.some((a, i) => a === 'compose' && COMPOSE_WRITES.has(after(i)))
  if (name === 'systemctl') return has(SYSTEMCTL_WRITES)
  if (name === 'awk') {
    let i = 0
    while (/^-[Fv]/.test(args[i] ?? '')) i += args[i]!.length === 2 ? 2 : 1
    if (args[i] === '--') i++
    const program = args[i]
    return program === undefined || program.startsWith('-') || /[>|]|\bsystem\s*\(/.test(program)
  }
  // sed's `-i` or a short-flag cluster that carries it (`-ri`); a printing sed is a read.
  if (name === 'sed') return args.some(a => a !== undefined && (/^--in-place/.test(a) || /^-[^-]*i/.test(a)))
  if (name === 'tar') return tarWrite(args)
  if (name === 'find') return args.some(a => a !== undefined && FIND_EXEC.has(a))
  if (name === 'aws') return args.some((a, i) => a !== undefined && !a.startsWith('-') && (AWS_WRITES.test(a) || (a === 's3' && S3_WRITES.has(after(i)))))
  return false
}

/** True when the command line changes something: a write verb anywhere in the pipe or list, or an
 * out-redirect to a real path — at the shell level (data dropped) and inside what the parser proves
 * a shell runs again (`bash -c '… > f'`, a heredoc fed to sh). */
// An interpreter's write is its script (`python3 ci_wait.py --merge`), so the always set also matches the script's basename.
const INTERPRETERS = new Set(['python', 'python3', 'node', 'bun', 'deno', 'bash', 'sh', 'zsh', 'ruby', 'perl', 'uv', 'npx', 'tsx'])
const base = (w: string) => w.slice(w.lastIndexOf('/') + 1)
function alwaysWrite({ name, args }: Cmd, always?: ReadonlySet<string>): boolean {
  if (!always) return false
  if (always.has(name)) return true
  if (!INTERPRETERS.has(base(name))) return false
  const script = args.find((a): a is string => a !== undefined && !a.startsWith('-'))
  return script !== undefined && always.has(base(script))
}

export function isWrite(command: string, always?: ReadonlySet<string>): boolean {
  const list = commands(command, true)
  if (!list) return false
  return redirectsOut(shellOf(command)) || list.some(c => alwaysWrite(c, always) || writesName(c) || (c.text !== undefined && redirectsOut(shellOf(c.text))))
}

export function provableRead(command: string, always?: ReadonlySet<string>): boolean {
  return !isWrite(command, always) && commands(command, true)?.every(c => READ_NAMES.has(c.name)) === true
}

export function refusable(tool: string, input: { command?: string }, always?: ReadonlySet<string>): boolean {
  return tool === 'Read' || tool === 'Grep' || tool === 'Glob' || (tool === 'Bash' && typeof input.command === 'string' && provableRead(input.command, always))
}

/** True for a plain read tool or a Bash that is not a write. */
export function countable(tool: string, input: { command?: string }, always?: ReadonlySet<string>): boolean {
  if (tool === 'Read' || tool === 'Grep' || tool === 'Glob') return true
  if (tool === 'Bash') return input.command === undefined ? true : !isWrite(input.command, always)
  return false
}

// The brief template the refusal and the context rule both show (spec, verbatim).
export const TEMPLATE = `Goal: <the question to answer>
Hypothesis: <what you think is true now, or "none">
Known: <facts and commands already run, so the scout does not repeat them>
Checks: <what to look at, in order>
Stop: <the condition that ends the search>`

export const STOP_REFUSALS = 3
export const yieldText = `contextmon: loop handoff, no scout report came after ${STOP_REFUSALS} refused requests, so reads run here again for the rest of this prompt.`

/** The first refusal in a request: hand the remaining checks to the scout, with the brief template. */
export function handoffText(n: number): string {
  return `You have run read-only tool calls in ${n} model requests in this prompt. Send the remaining checks and test runs to the contextmon:scout subagent instead of running them here, with a brief in this shape:\n\n${TEMPLATE}\n\nKeep the diagnosis, the decisions and every change in this session. A follow-up to a scout goes by SendMessage, not a new Agent. If the scout cannot start, say so and go on: after ${STOP_REFUSALS} refused requests the reads run here again.`
}

/** The note on the first read after the target is reached, once per count cycle. */
export function nudgeText(done: number, target: number): string {
  return `contextmon: loop handoff, ${done} model requests with reads in this prompt, the target is ${target}. If more checks remain, send them now to the contextmon:scout subagent, with a brief in the shape Goal, Hypothesis, Known, Checks, Stop, unless 1 or 2 more requests finish the task. Never skip or shrink a check to save requests.`
}

export const repeatHandoffText = 'contextmon: loop handoff, this read is refused too; the first refusal in this request gives the contextmon:scout brief.'

/** The refusal of a scout brief with missing or empty fields, naming each gap. */
export function briefText(gaps: string[]): string {
  return `contextmon: the contextmon:scout brief lacks a filled ${gaps.map(g => `${g}:`).join(' ')} line${gaps.length > 1 ? ' each' : ''}. Fill ${gaps.length > 1 ? 'them' : 'it'} and send the brief again.\n\n${TEMPLATE}`
}

/** The missing or empty brief fields of a prompt, in BRIEF_FIELDS order. A field line may sit behind a list
 * marker (`- Checks: x`); a field is filled when its line holds text after the colon, or the lines below it
 * do (`Checks:` then `- a`), until the next field's line. */
export function briefGaps(prompt: string): string[] {
  const lines = prompt.split('\n')
  const head = (line: string, field: string) => {
    const prefix = /^[ \t>#*_`]*(?:(?:[-*+]|\d+[.)])[ \t>#*_`]*)?/.exec(line)![0]
    const bare = line.slice(prefix.length)
    const match = new RegExp(`^${field}(?![a-z0-9])[^:]*:`, 'i').exec(bare) ??
      (prefix.includes('#') ? new RegExp(`^${field}(?![a-z0-9])[^:]*$`, 'i').exec(bare) : null)
    return match ? bare.slice(match[0].length) : undefined
  }
  const at = (field: string) => lines.findIndex(line => head(line, field) !== undefined)
  const isFieldLine = (line: string) => BRIEF_FIELDS.some(f => head(line, f) !== undefined)
  return BRIEF_FIELDS.filter(field => {
    const line = at(field)
    if (line < 0) return true
    if (/[^*_`\s]/.test(head(lines[line]!, field)!)) return false
    for (let i = line + 1; i < lines.length; i++) {
      if (isFieldLine(lines[i]!)) break
      if (lines[i]!.trim() !== '') return false
    }
    return true
  })
}
