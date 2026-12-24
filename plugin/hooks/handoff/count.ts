// Loop handoff counts model requests with reads. At the stop a Bash call is refused only when
// every command is a known read; any other Bash call runs. The commands come from contextmon's shell parser
// (bash-parse.ts): every command of a pipe or list is a Cmd of its own, and one
// write among them makes the whole call a write. For a program with verbs (git, docker) only a verb in its
// read table is a read. Redirects are matched on the
// source with quoted spans and heredoc bodies dropped: their `>` is data (a
// python body, a jq filter), and a command with no name word (`> out.txt echo
// hi`) is dropped by the parser, so the source is the only place a leading
// redirect shows. What the parser proves a shell executes again (a `bash -c`
// string, a heredoc fed to sh) is scanned from that command's own text. Output
// aimed at a temp dir is scratch, not a change: a redirect, mkdir, tee or cp whose every
// target, or an mv whose every operand, is under /tmp, $TMPDIR or $TMP counts as a read; `rm`
// never does. A command name in the caller's always-a-write set is a write, and so
// is an interpreter whose script's basename is in that set.
// shortcut: this parser does not follow a printf piped to sh (`printf 'git %s f' add | sh`), so that write counts as a read; add a printf case if a real loop hits it.
import { COMPOSE_GLOBAL, CONTAINER_GLOBAL, commands, skipOptions, type Cmd, type Wrapper } from './bash-parse'

export const BRIEF_FIELDS = ['Goal', 'Hypothesis', 'Known', 'Checks', 'Stop'] as const

const words = (text: string): string[] => text.split(' ')

/**
 * The verbs of a program that read; any other verb counts as a write. `options`: the options before a verb that take a
 * value. `groups`: the verbs under a group word (docker's `image ls`), where `-` is the group with no verb, and the group
 * `*` is any word (an aws service, an ip object). An entry that ends in `*` matches by its start.
 */
type Verbs = { options: Wrapper; reads: string[]; groups?: Map<string, string[]> }
const groups = (table: Record<string, string>) => new Map(Object.entries(table).map(([name, verbs]) => [name, words(verbs)]))

const DOCKER: Verbs = {
  options: { short: CONTAINER_GLOBAL.short + COMPOSE_GLOBAL.short, long: [...CONTAINER_GLOBAL.long, ...COMPOSE_GLOBAL.long] },
  reads: words('ps images logs inspect top stats port diff events history info version search help'),
  groups: groups({
    compose: 'ps ls logs config top images events port stats version',
    container: 'ls list ps logs inspect top stats port diff',
    image: 'ls list inspect history',
    volume: 'ls list inspect',
    network: 'ls list inspect',
    system: 'df info events',
    context: 'ls list inspect show',
    service: 'ls list ps logs inspect',
    stack: 'ls list ps services config',
    node: 'ls list ps inspect',
    secret: 'ls list inspect',
    config: 'ls list inspect',
    plugin: 'ls list inspect',
    buildx: 'ls du inspect version',
    manifest: 'inspect',
    pod: 'ls list ps logs inspect top stats',
  }),
}
const PIP: Verbs = {
  options: { short: '', long: words('--python --log --proxy --cache-dir --cert --client-cert --timeout --retries') },
  reads: words('list show freeze check index inspect hash debug help'),
  groups: groups({ config: 'list get debug', cache: 'dir info list' }),
}
const VERBS = new Map<string, Verbs>(Object.entries({
  git: {
    options: { short: 'Cc', long: words('--git-dir --work-tree --namespace --config-env --super-prefix --attr-source --ref') },
    reads: words('log show status diff grep blame annotate shortlog describe whatchanged range-diff cherry rev-parse rev-list ls-files ls-tree ls-remote cat-file for-each-ref show-ref show-branch name-rev merge-base merge-tree diff-tree diff-index diff-files count-objects var check-ignore check-attr check-mailmap check-ref-format verify-commit verify-tag verify-pack fsck version help'),
    groups: groups({
      worktree: '- list',
      remote: '- show get-url',
      lfs: '- status ls-files env logs locks version',
      submodule: '- status summary',
      notes: '- list show',
      stash: 'list show',
      'sparse-checkout': 'list',
      bisect: 'log',
      bundle: 'verify list-heads',
      rerere: 'status diff remaining',
    }),
  },
  gh: {
    options: { short: 'R', long: words('--repo --hostname') },
    reads: words('status version help'),
    groups: groups({
      pr: 'list ls view status checks diff',
      issue: 'list ls view status',
      repo: 'list ls view',
      run: 'list ls view watch',
      workflow: 'list ls view',
      release: 'list ls view',
      gist: 'list ls view',
      project: 'list ls view field-list item-list',
      ruleset: 'list ls view check',
      search: 'code commits issues prs repos',
      variable: 'list ls get',
      config: 'list ls get',
      auth: 'status',
      label: 'list ls',
      secret: 'list ls',
      cache: 'list ls',
      org: 'list ls',
      alias: 'list ls',
      extension: 'list ls search',
      'ssh-key': 'list ls',
      'gpg-key': 'list ls',
    }),
  },
  docker: DOCKER,
  podman: DOCKER,
  kubectl: {
    options: { short: 'nsv', long: words('--namespace --context --kubeconfig --cluster --user --server --token --as --as-group --as-uid --request-timeout --cache-dir --certificate-authority --client-certificate --client-key --tls-server-name --username --password --profile --profile-output --log-flush-frequency --vmodule') },
    reads: words('get describe logs top explain events diff version api-resources api-versions cluster-info kustomize options wait help'),
    groups: groups({
      config: 'view get-contexts current-context get-clusters get-users',
      rollout: 'status history',
      auth: 'can-i whoami',
      plugin: 'list',
    }),
  },
  helm: {
    options: { short: 'n', long: words('--namespace --kube-context --kubeconfig --kube-apiserver --kube-token --registry-config --repository-cache --repository-config --burst-limit --qps') },
    reads: words('list ls status history hist template lint version env verify help'),
    groups: groups({
      get: 'all hooks manifest metadata notes values',
      show: 'all chart crds readme values',
      inspect: 'all chart crds readme values',
      search: 'hub repo',
      repo: 'list ls',
      plugin: 'list ls',
      dependency: 'list ls',
    }),
  },
  systemctl: {
    options: { short: 'MHtpPnos', long: words('--machine --host --type --state --property --lines --output --signal --root --image --job-mode --kill-whom --what --timestamp --when') },
    reads: words('status show cat list-* is-* get-default show-environment help'),
  },
  aws: {
    options: { short: '', long: words('--profile --region --output --endpoint-url --query --ca-bundle --color --cli-read-timeout --cli-connect-timeout --cli-binary-format') },
    reads: ['help'],
    groups: groups({
      '*': 'describe-* list-* head-* get-* help',
      s3: 'ls',
      logs: 'tail filter-log-events',
      configure: 'list get',
      dynamodb: 'query scan',
    }),
  },
  ip: { options: { short: 'nf', long: [] }, reads: ['help'], groups: groups({ '*': '- show list ls get' }) },
  npm: {
    options: { short: 'wC', long: words('--prefix --workspace --registry --cache --userconfig --loglevel --audit-level --omit') },
    reads: words('ls list ll la view info show v outdated search find explain why fund root prefix ping whoami get query doctor help'),
    groups: groups({ audit: '- signatures', config: 'list ls get', pkg: 'get', run: '-', 'run-script': '-', version: '-', cache: 'ls', 'dist-tag': 'ls', owner: 'ls', token: 'list' }),
  },
  pip: PIP,
  pip3: PIP,
  cargo: {
    options: { short: 'CZ', long: words('--config --color --manifest-path') },
    reads: words('tree metadata search info pkgid locate-project read-manifest verify-project version help'),
  },
}))
const READ_NAMES = new Set([...words('cat head tail less more grep egrep fgrep rg ag ls tree fd wc stat file du df nl sort uniq cut tr awk jq yq diff cmp comm column xxd od hexdump strings basename dirname realpath readlink pwd echo printf date env printenv which whereis type id whoami hostname uname ps pgrep free uptime lsof ss netstat dig nslookup host ping journalctl dmesg test [ true false sleep md5sum sha1sum sha256sum zcat zgrep bat tac rev cd pushd popd export sed tar find tee mkdir cp mv'), ...VERBS.keys()])
const WRITE_NAMES = new Set(['rm', 'dd', 'touch', 'chmod', 'chown', 'ln', 'truncate', 'install', 'rmdir', 'shred', 'unlink', 'patch'])

type Args = (string | undefined)[]
// The flags of a `git branch` or `git tag` that lists; beside a flag of GIT_LISTS a plain word is a pattern or a commit, no new name.
const GIT_LIST_FLAG = /^--(?:all|remotes|verbose|list|show-current|contains|no-contains|merged|no-merged|points-at|format|sort|column|no-column|color|no-color|abbrev|no-abbrev|ignore-case|omit-empty)(?:=.*)?$/s
const GIT_LISTS = /^--(?:list|contains|no-contains|merged|no-merged|points-at)(?:=|$)/
/** True when `git branch` or `git tag` only lists. `flags`: its short read flags; `lists`: those that take a pattern. */
function gitLists(rest: Args, flags: RegExp, lists: RegExp): boolean {
  let name = false
  let listing = false
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!a?.startsWith('-')) name = true
    else if (!flags.test(a) && !GIT_LIST_FLAG.test(a)) return false
    else if (a === '--sort' || a === '--format') i += 1
    else listing ||= lists.test(a) || GIT_LISTS.test(a)
  }
  return listing || !name
}

const GIT_CONFIG_READ = /^(?:-l|--(?:list|get|get-all|get-regexp|get-urlmatch|get-color|get-colorbool))$/
const GIT_CONFIG_SCOPE = /^(?:-z|-f.+|--(?:global|system|local|worktree|show-origin|show-scope|null|name-only|includes|no-includes|bool|int|bool-or-int|path|expiry-date|(?:file|blob|type|default)=.*))$/s
const GIT_CONFIG_VALUE = new Set(['-f', '--file', '--blob', '--type', '--default'])
/** True when `git config` reads: a read flag, the action `get` or `list`, or a key (it holds a dot) with no value. */
function gitConfigReads(rest: Args): boolean {
  if (rest.some(a => a !== undefined && GIT_CONFIG_READ.test(a))) return true
  const plain: Args = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!a?.startsWith('-')) plain.push(a)
    else if (GIT_CONFIG_VALUE.has(a)) i += 1
    else if (!GIT_CONFIG_SCOPE.test(a)) return plain[0] === 'get' || plain[0] === 'list'
  }
  return plain.length === 0 || plain[0] === 'get' || plain[0] === 'list' || (plain.length === 1 && plain[0]?.includes('.') === true)
}

/** True when `gh api` sends a GET: its method says so, or it has none and no field or body, which make it a POST. */
function ghApiReads(rest: Args): boolean {
  let body = false
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? ''
    const method = a === '-X' || a === '--method' ? rest[i + 1] ?? '' : /^(?:-X=?|--method=)(.*)$/s.exec(a)?.[1]
    if (method !== undefined) return method.toUpperCase() === 'GET'
    body ||= /^(?:-[fF]|--(?:field|raw-field|input)(?:=|$))/.test(a)
  }
  return !body
}

// Verbs whose arguments decide: each gets the words after the verb.
const ARGS_READ = new Map<string, (rest: Args) => boolean>([
  ['git branch', rest => gitLists(rest, /^-[arvliq]+$/, /l/)],
  ['git tag', rest => gitLists(rest, /^-(?:[liv]|n\d*)$/, /[lnv]/)],
  ['git config', gitConfigReads],
  // Any other word is a ref, which reflog shows.
  ['git reflog', rest => !['expire', 'delete', 'drop', 'write'].includes(rest.find(a => !a?.startsWith('-')) ?? '')],
  ['git symbolic-ref', rest => rest.filter(a => !a?.startsWith('-')).length === 1 && !rest.some(a => a === '-d' || a === '--delete')],
  ['gh api', ghApiReads],
])

/** The read of a program with verbs, in the read table's own words (`log`, `compose ps`, `describe-*`; '' with no verb: a version,
 * a help text, a list); undefined when it is no known read or a word hides the verb. */
function readVerb({ name, args, raw, xargs }: Cmd): string | undefined {
  const table = VERBS.get(name)
  if (!table) return undefined
  // An option with its value attached hides no verb, also when the value is an expansion.
  const all = args.map((a, i) => a ?? /^--[\w-]+=/.exec(raw?.[i + 1] ?? '')?.[0])
  const entry = (list: string[] | undefined, word: string) => list?.find(e => e === word || (e.endsWith('*') && word.startsWith(e.slice(0, -1))))
  // What xargs adds may be the verb.
  const none = (at: number) => at >= all.length && !xargs
  if (name === 'ip' && all.some(a => a !== undefined && /^--?b(?:a|$)/.test(a))) return undefined
  const at = skipOptions(all, 0, table.options)
  if (at === undefined) return undefined
  const verb = all[at]
  if (verb === undefined) return none(at) ? '' : undefined
  const reads = ARGS_READ.get(`${name} ${verb}`)
  if (reads) return !xargs && reads(all.slice(at + 1)) ? verb : undefined
  const own = entry(table.reads, verb)
  if (own !== undefined) return own
  const group = table.groups?.get(verb)
  const any = table.groups?.get('*')
  const next = skipOptions(all, at + 1, table.options)
  if (next === undefined) return undefined
  const action = all[next] ?? (none(next) ? '-' : undefined)
  if (action === undefined || (name === 'aws' && action === 'get-object')) return undefined
  const found = entry(group, action)
  if (found !== undefined) return found === '-' ? verb : `${verb} ${found}`
  const shared = entry(any, action)
  return shared === '-' ? '' : shared
}

// A target under a temp dir holds scratch output, not a change: /tmp/x, $TMPDIR/x, ${TMPDIR}/x, $TMP/x.
const TEMP_TARGET = /^(?:\/tmp\/|\$\{?TMPDIR\}?\/|\$TMP\/)/
const isTemp = (path: string): boolean => TEMP_TARGET.test(path) && !path.split('/').includes('..')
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
    if (target === '/dev/null' || isTemp(target)) continue
    return true
  }
  return false
}

/** A quoted span that directly follows `<<` is the heredoc's tag, and one that follows a redirect
 * operator is the redirect's target: their content is shell, only the quotes are not. */
const QUOTED_SHELL = /(?:<<-?|&?>{1,2}|\d>?>{1,2})[ \t]*$/

/** The source without its data: quoted spans (a `<<TAG` inside quotes is data too, and an
 * unclosed quote keeps the rest, so a real redirect after it still counts) and heredoc bodies,
 * which run from the line after `<<TAG` to the tag's own line. A quote inside a body is data and opens no span. */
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
  const special = /[\\"'\n]/g
  let i = 0
  // Index in parts of the current line's first part.
  let line = 0
  while (i < text.length) {
    special.lastIndex = i
    const at = special.exec(text)?.index ?? text.length
    if (at > i) push(text.slice(i, at))
    if (at >= text.length) break
    const c = text[at]!
    if (c === '\\') { push(text.slice(at, at + 2)); i = at + 2; continue }
    if (c === '\n') {
      push(c)
      const tag = /<<-?[ \t]*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(parts.slice(line).join(''))?.[1]
      line = parts.length
      i = at + 1
      if (tag !== undefined) {
        const close = new RegExp(`^[ \\t]*${tag}[ \\t]*$`, 'gm')
        close.lastIndex = i
        i = close.exec(text) ? close.lastIndex : text.length
      }
      continue
    }
    const end = text.indexOf(c, at + 1)
    if (end < 0) { parts.push(text.slice(at)); break }
    if (QUOTED_SHELL.test(tail)) push(text.slice(at + 1, end))
    i = end + 1
  }
  return parts.join('')
}

/** True when every target is a temp path; no target at all is a write. */
const allTemp = (targets: string[]): boolean => targets.length > 0 && targets.every(isTemp)

/** The directory of cp's or mv's -t (`-t d`, `-rtd`, `--target-directory=d`), '' when it is missing; undefined with no -t. */
function targetDir(args: string[]): string | undefined {
  for (const [i, a] of args.entries()) {
    const value = /^(?:-[A-Za-z]*?t|--t[a-z-]*(?:=|$))(.*)$/s.exec(a)?.[1]
    if (value !== undefined) return value || (args[i + 1] ?? '')
  }
  return undefined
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
  if (mode === 'x') return dir === undefined || !isTemp(dir)
  return file !== undefined && file !== '-' && !isTemp(file)
}

/** True when the command writes; for a program with verbs, when it is no known read. */
function writesName(cmd: Cmd): boolean {
  const { name, args } = cmd
  if (WRITE_NAMES.has(name)) return true
  if (VERBS.has(name)) return readVerb(cmd) === undefined
  // Scratch targets are not a change: tee and mkdir write every plain arg, cp its destination (the last one, or -t's), and mv
  // removes its sources too. A word with an expansion counts as typed: `$TMPDIR/x` is scratch, `$x` is not.
  if (name === 'tee' || name === 'mkdir' || name === 'cp' || name === 'mv') {
    const typed = args.map((a, i) => a ?? (cmd.raw?.[i + 1] ?? '').replace(/["']/g, ''))
    const plain = typed.filter(a => !a.startsWith('-'))
    const dir = name === 'cp' || name === 'mv' ? targetDir(typed) : undefined
    if (name === 'cp') return !allTemp(dir === undefined ? plain.slice(-1) : [dir])
    return !allTemp(dir === undefined ? plain : [...plain, dir])
  }
  const flag = (re: RegExp) => args.some(a => a !== undefined && re.test(a))
  if (name === 'awk') {
    let i = 0
    while (/^-[Fv]/.test(args[i] ?? '')) i += args[i]!.length === 2 ? 2 : 1
    if (args[i] === '--') i++
    const program = args[i]
    return program === undefined || program.startsWith('-') || /[>|]|\bsystem\s*\(/.test(program)
  }
  // sed's `-i` or a short-flag cluster that carries it (`-ri`); a printing sed is a read.
  if (name === 'sed') return flag(/^(?:--in-place|-[^-]*i)/)
  // In a cluster, the letters before it take no value.
  if (name === 'sort') return flag(/^(?:--o|-[bcCdfghimMnRrsuVz]*o)/)
  if (name === 'yq') return flag(/^(?:--in-?place|-[^-opI=]*i)/)
  if (name === 'tar') return tarWrite(args)
  // What a find -exec runs is a Cmd of its own too, so its arguments are checked there.
  if (name === 'find') return flag(/^-(?:delete|fprint(?:0|f)?|fls|ok(?:dir)?)$/) || cmd.exec?.some(n => !READ_NAMES.has(n)) === true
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

/** Why a refused read counts as one: its first command's program and verb. Only words of the read tables, so no argument text reaches the log. */
export function readReason(command: string): string | undefined {
  const first = commands(command, true)?.[0]
  return first && READ_NAMES.has(first.name) ? `${first.name} ${readVerb(first) ?? ''}`.trim() : undefined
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

// A list, quote or heading marker before a field's label.
const LABEL_PREFIX = /^[ \t>#*_`]*(?:(?:[-*+]|\d+[.)])[ \t>#*_`]*)?/
const INLINE_LABEL = new RegExp(`\\s(?=(?:${BRIEF_FIELDS.join('|')}):)`, 'g')
const BRIEF_FILE = /[^\s"'`]\.(?:md|txt)(?![\w/-]|\.\w)/

/** The missing or empty brief fields of a prompt, in BRIEF_FIELDS order; none when it names a brief in a file. A field line may
 * sit behind a list marker (`- Checks: x`), and a capitalised label with its colon also starts a field inside a line; a field is
 * filled when its line holds text after the colon, or the lines below it do (`Checks:` then `- a`), until the next field. */
export function briefGaps(prompt: string): string[] {
  if (/\bbrief\b/i.test(prompt) && BRIEF_FILE.test(prompt)) return []
  const lines = prompt.split('\n').flatMap(line => {
    const from = LABEL_PREFIX.exec(line)![0].length
    return (line.slice(0, from) + line.slice(from).replace(INLINE_LABEL, '\n')).split('\n')
  })
  const head = (line: string, field: string) => {
    const prefix = LABEL_PREFIX.exec(line)![0]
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
