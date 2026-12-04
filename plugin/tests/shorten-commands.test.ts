import { describe, expect, test } from 'claude-code/testing'

import { commandCut, FAILURE_SAFE, familyOf, peel, type Family } from '../hooks/shorten/commands'
import { diffCut } from '../hooks/shorten/diff'
import { logCut } from '../hooks/shorten/log'
import { COMMAND_FAMILIES } from '../hooks/shorten/options'
import * as F from './shorten-fixtures'

const SAVED = '/h/.claude/projects/-w/s/tool-results/shortened-1.txt'
const BARS = { chars: 6000, lines: 120 }
const OPTS = F.opts()
const range = (n: number) => Array.from({ length: n }, (_, i) => i)
const banner = (title: string) => `${title} ${'*'.repeat(Math.max(3, 79 - title.length))}`
// A line of a failed run the model must see: an error word anywhere in it.
const ERROR_LINE = /\b(error|errors|fail|failed|failure|fatal|unreachable|exception|traceback|rejected)\b|ERR!|INTERNALERROR/i

/** The cut's lines after its note and the blank line. */
function bodyOf(cut: string | undefined): string[] {
  expect(cut).toBeDefined()
  const [note, blank, ...body] = cut!.split('\n')
  expect(note).toContain(SAVED)
  expect(blank).toBe('')
  return body
}
const isSubsequence = (part: readonly string[], whole: readonly string[]) => {
  let at = 0
  for (const line of whole) if (at < part.length && line === part[at]) at++
  return at === part.length
}

// --- Fixtures shaped like the real tools; ansible in the default callback's result_format = yaml form

const quiet = (hosts: readonly string[]) => (i: number) => [banner(`TASK [common : step ${i + 1}]`), ...hosts.map((h, j) => ((i + j) % 3 ? `ok: [${h}]` : `skipping: [${h}]`)), '']
// A loop item that failed under ignore_errors, between two quiet items.
const LOOP_FAILED = [banner('TASK [app : check ports]'), 'ok: [web1] => (item=80)', 'failed: [web1] (item=443) => ', '    ansible_loop_var: item', '    item: 443', '    msg: port 443 closed', '...ignoring', 'ok: [web1] => (item=8080)']
const ANSIBLE_YAML = [
  '[WARNING]: Could not match supplied host pattern, ignoring: legacy', '', banner('PLAY [web servers]'), '',
  banner('TASK [Gathering Facts]'), 'ok: [web1]', 'ok: [web2]', '', ...range(14).flatMap(quiet(['web1', 'web2'])),
  banner('TASK [common : packages]'), 'ok: [web1] => (item=nginx)', 'skipping: [web2] => (item=nginx) ', '',
  banner('TASK [app : show version]'), 'ok: [web1] => ', '    msg: app 2.4.1 on web1', 'ok: [web2] => ', '    msg: app 2.4.1 on web2', '',
  ...LOOP_FAILED, '',
  banner('TASK [app : run migrations]'), 'fatal: [web1]: FAILED! => ', '    changed: true', '    cmd:', '    - /srv/app/bin/migrate',
  '    msg: non-zero return code', '    rc: 1', '    stderr: |-', '        migration 0042 failed', '        column "total" already exists',
  '    stderr_lines: <omitted>', "    stdout: ''", '    stdout_lines: <omitted>', '', ...range(8).flatMap(i => quiet(['web2'])(20 + i)),
  banner('PLAY RECAP'), 'web1                       : ok=12   changed=0    unreachable=0    failed=1    skipped=5    rescued=0    ignored=0   ',
  'web2                       : ok=18   changed=0    unreachable=0    failed=0    skipped=9    rescued=0    ignored=0   ', '',
].join('\n')
const FATAL_BLOCK = ANSIBLE_YAML.split('\n').slice(ANSIBLE_YAML.split('\n').indexOf('fatal: [web1]: FAILED! => '), ANSIBLE_YAML.split('\n').indexOf('    stdout_lines: <omitted>') + 1)

const pct = (i: number, n: number) => `[${String(Math.round(((i + 1) / n) * 100)).padStart(3)}%]`
const PYTEST_HEAD = ['='.repeat(29) + ' test session starts ' + '='.repeat(30), 'platform linux -- Python 3.12.3, pytest-8.3.2, pluggy-1.5.0', 'collected 1200 items', '']
// A plugin crash in the middle of the run, and a progress-looking line inside a captured-output section.
const PYTEST_INTERNAL = [
  ...PYTEST_HEAD, ...range(20).map(i => `tests/test_m${i}.py ${'.'.repeat(30)} ${pct(i, 40)}`),
  'INTERNALERROR> Traceback (most recent call last):', 'INTERNALERROR>   File "/w/.venv/lib/python3.12/site-packages/_pytest/main.py", line 283, in wrap_session',
  'INTERNALERROR>     session.exitstatus = doit(config, session) or 0', 'INTERNALERROR> RuntimeError: plugin crashed',
  ...range(20).map(i => `tests/test_n${i}.py ${'.'.repeat(30)} ${pct(i + 20, 40)}`), '',
  `${'='.repeat(35)} FAILURES ${'='.repeat(35)}`, `${'_'.repeat(31)} test_report ${'_'.repeat(31)}`, 'E       assert 1 == 2',
  `${'-'.repeat(30)} Captured stdout call ${'-'.repeat(30)}`, 'tests/test_fake.py ....  [ 50%]', '',
  `${'='.repeat(20)} 1 failed, 1199 passed in 3.2s ${'='.repeat(20)}`,
].join('\n')
const PYTEST_VERBOSE = [...PYTEST_HEAD, ...range(60).map(i => `tests/test_v.py::test_case_${i} ${i === 30 ? 'FAILED' : 'PASSED'}${' '.repeat(20)}${pct(i, 60)}`), '', '=== 1 failed, 59 passed in 1.1s ==='].join('\n')
const PYTEST_CONFTEST = ["ImportError while loading conftest '/w/tests/conftest.py'.", 'tests/conftest.py:3: in <module>', '    import missing_mod', "E   ModuleNotFoundError: No module named 'missing_mod'"].join('\n')

const sc = (path: string, line: number, code: string, msg: string) => ['', `In ${path} line ${line}:`, 'echo $x', `     ^-- ${code} (info): ${msg}`]
const SC_TWO_CODES = [...sc('a.sh', 3, 'SC2086', 'Double quote to prevent globbing.'), '     ^-- SC2154 (warning): x is referenced but not assigned.',
  ...range(12).flatMap(i => sc('b.sh', 10 + i, i % 2 ? 'SC2086' : 'SC2154', i % 2 ? 'Double quote to prevent globbing.' : 'x is referenced but not assigned.'))].join('\n')
const RUFF_CODES = [['F401', '[*] `os` imported but unused'], ['E741', 'Ambiguous variable name: `l`'], ['F841', 'Local variable `l` is assigned to but never used']]
const ruffHit = (i: number) => [RUFF_CODES[i % 3 ? 0 : i % 2 ? 1 : 2]!, `src/m${i % 5}.py`, 3 + i] as const
// ruff 0.17's default (full) output: the code line, the --> location, the snippet, help and the fix, a blank line between.
const RUFF_FULL = [...range(18).flatMap(i => {
  const [[code, msg], path, line] = ruffHit(i)
  return [`${code} ${msg}`, ` --> ${path}:${line}:8`, '  |', `${line} | import os`, '  |        ^^', '  |', 'help: Remove unused import: `os`', '']
}), 'Found 18 errors.', '[*] 12 fixable with `--fix`.'].join('\n')
const RUFF_CONCISE = [...range(30).map(i => {
  const [[code, msg], path, line] = ruffHit(i)
  return `${path}:${line}:8: ${code} ${msg}`
}), 'src/m9.py:1:7: invalid-syntax: Expected a parameter or the end of the parameter list', 'Found 31 errors.'].join('\n')

/** Every (file, line, code) a lint text names: shellcheck and ruff hits, and the cut's `CODE also at: f:l, …` lines. */
function triples(text: string): Set<string> {
  const out = new Set<string>()
  const lines = text.split('\n')
  let where = ''
  lines.forEach((line, i) => {
    const head = /^In (.+) line (\d+):$/.exec(line)
    if (head) where = `${head[1]}:${head[2]}`
    const marker = /^\s*\^.* (SC\d+) \(\w+\): /.exec(line)
    if (marker) out.add(`${where} ${marker[1]}`)
    const concise = /^(.+?):(\d+):\d+: ([A-Z]+\d+) /.exec(line)
    if (concise) out.add(`${concise[1]}:${concise[2]} ${concise[3]}`)
    const full = /^([A-Z]+\d+) /.exec(line)
    const arrow = /^ --> (.+?):(\d+):\d+$/.exec(lines[i + 1] ?? '')
    if (full && arrow) out.add(`${arrow[1]}:${arrow[2]} ${full[1]}`)
    const also = /^([A-Z]+\d+) also at: (.+)$/.exec(line)
    if (also) for (const at of also[2]!.split(', ')) out.add(`${at} ${also[1]}`)
  })
  return out
}

const progress = (prefix: string, what: string, n: number, end: string) =>
  `${range(101).map(p => `${prefix}${what}: ${String(p).padStart(3)}% (${Math.round((n * p) / 100)}/${n})`).join('\r')}${end}`
const GIT_CLONE = ["Cloning into 'app'...", 'remote: Enumerating objects: 4210, done.', progress('remote: ', 'Counting objects', 4210, ', done.'),
  progress('remote: ', 'Compressing objects', 1900, ', done.'), 'remote: Total 4210 (delta 1800), reused 4000 (delta 1700), pack-reused 0',
  progress('', 'Receiving objects', 4210, ', 2.31 MiB | 4.12 MiB/s, done.'), progress('', 'Resolving deltas', 1800, ', done.')].join('\n')
const GIT_PUSH_FAILED = ['Enumerating objects: 9, done.', 'Counting objects: 100% (9/9), done.', 'Delta compression using up to 8 threads', 'Compressing objects: 100% (5/5), done.',
  'Writing objects: 100% (5/5), 612 bytes | 612.00 KiB/s, done.', 'Total 5 (delta 3), reused 0 (delta 0), pack-reused 0', 'To https://git.example.com/o/app.git',
  ' ! [rejected]        main -> main (fetch first)', "error: failed to push some refs to 'https://git.example.com/o/app.git'"].join('\n')
const PIP_RUN = [...range(30).flatMap(i => [`Collecting pkg${i}==1.${i}.0 (from -r requirements.txt (line ${i + 1}))`, `  Downloading pkg${i}-1.${i}.0-py3-none-any.whl.metadata (${i + 2}.1 kB)`]),
  ...range(30).flatMap(i => [`Downloading pkg${i}-1.${i}.0-py3-none-any.whl (${100 + i} kB)`, `   ${'━'.repeat(40)} ${100 + i}.0/${100 + i}.0 kB 3.1 MB/s eta 0:00:00`]),
  '  Using cached idna-3.4-py3-none-any.whl (61 kB)', '  Preparing metadata (pyproject.toml) ... done', "WARNING: pkg7 1.7.0 does not provide the extra 'fast'",
  `Installing collected packages: ${range(30).map(i => `pkg${i}`).join(', ')}`,
  "ERROR: pip's dependency resolver does not currently take into account all the packages that are installed.", 'pkg3 1.3.0 requires pkg4<1.0, but you have pkg4 1.4.0 which is incompatible.',
  `Successfully installed ${range(30).map(i => `pkg${i}-1.${i}.0`).join(' ')}`].join('\n')
// A failed build: pip's subprocess block (`╰─> [N lines of output]` … `[end of output]`) holds pip-looking lines that stay,
// under a step (2 spaces) and at the top (the build dependencies; a backend's bar at its column 0 lands at 4 spaces).
const PIP_BUILD_BLOCK = ['  ╰─> [6 lines of output]', '      Collecting setuptools<40', '        Downloading setuptools-39.whl', '      Building thing ... done',
  '      Traceback (most recent call last):', '        File "<string>", line 2, in <module>', "      ModuleNotFoundError: No module named 'distutils.msvccompiler'", '      [end of output]']
const PIP_DEPS_BLOCK = ['╰─> [4 lines of output]', '    Collecting setuptools>=40.8.0', '      Downloading setuptools-75.1.0-py3-none-any.whl (1.2 MB)',
  `    ${'━'.repeat(40)} 100% backend build`, '    ERROR: No matching distribution found for wheel', '    [end of output]']
// pip before 21.2: no span, the subprocess output 4 spaces in.
const PIP_LEGACY_BLOCK = ['    Complete output (4 lines):', '    Collecting setuptools<40', '      Downloading setuptools-39.whl', '    Running setup ... done', '    ----------------------------------------']
const PIP_NOISE = range(30).flatMap(i => [`Collecting pkg${i}==1.${i}.0`, `  Downloading pkg${i}-1.${i}.0.tar.gz (${i + 2}.1 kB)`, '  Preparing metadata (setup.py) ... done'])
const PIP_DEPS_FAIL = [...PIP_NOISE, 'error: subprocess-exited-with-error', '', '× pip subprocess to install build dependencies did not run successfully.', '│ exit code: 1',
  ...PIP_DEPS_BLOCK, '', 'note: This error originates from a subprocess, and is likely not a problem with pip.'].join('\n')
const PIP_LEGACY_FAIL = [...PIP_NOISE, '    ERROR: Command errored out with exit status 1:', ...PIP_LEGACY_BLOCK, 'ERROR: Command errored out with exit status 1: python setup.py egg_info'].join('\n')
const PIP_FAIL = [...PIP_NOISE, 'Collecting thing==1.0', '  Downloading thing-1.0.tar.gz (12 kB)', '  Preparing metadata (setup.py) ... error', '  error: subprocess-exited-with-error', '  ',
  '  × python setup.py egg_info did not run successfully.', '  │ exit code: 1', ...PIP_BUILD_BLOCK, '  ',
  '  note: This error originates from a subprocess, and is likely not a problem with pip.', 'error: metadata-generation-failed', '',
  '× Encountered error while generating package metadata.', '╰─> See above for output.'].join('\n')
const NPM_RUN = [...range(60).map(i => `npm http fetch GET 200 https://registry.npmjs.org/pkg${i} ${10 + i}ms (cache revalidated)`),
  'npm WARN deprecated inflight@1.0.6: This module is not supported, and leaks memory.', '', 'added 412 packages, and audited 413 packages in 9s', '', 'found 0 vulnerabilities'].join('\n')

describe('peel', () => {
  test('strips cd &&, env, timeout, sudo -u, ssh and a ( … ) subshell', () => {
    expect(peel('cd /x && git log', [])).toBe('git log')
    expect(peel('env A=1 B=2 pytest -q', [])).toBe('pytest -q')
    expect(peel('A=1 B=2 pytest -q', [])).toBe('pytest -q')
    expect(peel('timeout 30 pytest', [])).toBe('pytest')
    expect(peel('sudo -u u journalctl -u x', [])).toBe('journalctl -u x')
    expect(peel("ssh h 'journalctl -u x'", [])).toBe('journalctl -u x')
    expect(peel('( cd infra/ansible && ansible-playbook site.yml )', [])).toBe('ansible-playbook site.yml')
    expect(peel("timeout 30 ssh h 'cd /x && sudo -u u env A=1 journalctl -u x'", [])).toBe('journalctl -u x')
  })
  test('every wrapper bash-parse peels, its options included, gives the command the filter needs', () => {
    expect(peel('sudo -E git fetch', [])).toBe('git fetch')
    expect(familyOf(peel('sudo -E git fetch', [])!)).toBe('git-net')
    expect(peel('nice -n 5 stdbuf -oL pytest -q', [])).toBe('pytest -q')
    expect(peel("ssh h 'journalctl -u x' 2>&1", [])).toBe('journalctl -u x')
    expect(peel('jq . < data.json', [])).toBe('jq . < data.json')
  })
  test('an extra wrapper, matched on its basename, gives its last single-quoted argument', () => {
    expect(peel("probe host 'journalctl -u x'", ['probe'])).toBe('journalctl -u x')
    expect(peel("probe host 'journalctl -u x'", [])).toBe("probe host 'journalctl -u x'")
    expect(peel("sudo -u probe-user /usr/local/bin/site-probe --root h 'journalctl -u x'", ['site-probe'])).toBe('journalctl -u x')
    expect(peel("sudo -u probe-user /usr/local/bin/site-probe h 'journalctl -u x'", ['site-probe'])).toBe('journalctl -u x')
  })
  test('a pipe, ;, && or || after peeling gives undefined; quoted ones and a redirection do not', () => {
    for (const cmd of ['git log | head', 'git fetch; git log', 'git fetch && git log', 'pytest || true', 'cd /x && git log | head', "ssh h 'journalctl -u x | tail'", '(cd a && pytest) && ls']) {
      expect(peel(cmd, [])).toBeUndefined()
    }
    expect(peel("git log --grep='a|b;c'", [])).toBe("git log --grep='a|b;c'")
    expect(peel('pytest -q 2>&1', [])).toBe('pytest -q 2>&1')
  })
})

describe('familyOf', () => {
  const cases: Array<[string, Family | undefined]> = [
    ['git log', 'git-log'], ['git log -n 5 src', 'git-log'], ['git -C /r log', 'git-log'], ['git log --oneline', undefined], ["git log --format='%h %s'", undefined],
    ['git log --pretty=oneline', undefined], ['git log -p', undefined], ['git show HEAD', 'git-diff'], ['git diff --cached', 'git-diff'],
    ['git fetch', 'git-net'], ['git pull --rebase', 'git-net'], ['git push origin main', 'git-net'], ['git clone https://h/r.git', 'git-net'], ['git status', undefined],
    ['pytest -q', 'pytest'], ['python3 -m pytest tests', 'pytest'], ['uv run pytest', 'pytest'], ['.venv/bin/python -m pytest -q tests/test_a.py', 'pytest'],
    ['ruff check src tests', 'lint'], ['.venv/bin/ruff check src', 'lint'], ['shellcheck a.sh', 'lint'], ['ruff format src', undefined],
    ['ansible-playbook site.yml', 'ansible'], ['journalctl -u x', 'logs'], ['docker logs web', 'logs'], ['kubectl logs pod/web', 'logs'], ['docker ps', undefined],
    ['npm install', 'install'], ['npm ci', 'install'], ['pip install x', 'install'], ['pip3 install -r r.txt', 'install'], ['python3 -m pip install x', 'install'],
    ['npm test', undefined], ['pip list', undefined], ['ls -la', undefined], ['', undefined],
  ]
  test('maps each command of the spec table to its family', () => {
    for (const [cmd, family] of cases) expect([cmd, familyOf(cmd)]).toEqual([cmd, family])
  })
  test('lint is recognized but never selected for routing', () => {
    expect(COMMAND_FAMILIES.includes(familyOf('ruff check src')!)).toBe(false)
  })

  test('FAILURE_SAFE is every family but git-log, git-diff and logs', () => {
    expect([...FAILURE_SAFE].sort()).toEqual(['ansible', 'git-net', 'install', 'lint', 'pytest'])
  })
})

describe('commandCut: ansible', () => {
  test('ANSIBLE_RUN: no ok: or skipping: line; changed, failed, fatal, unreachable, warnings and the PLAY RECAP kept', () => {
    const body = bodyOf(commandCut('ansible', F.ANSIBLE_RUN, SAVED, BARS, OPTS))
    expect(body.filter(line => /^(ok|skipping):/.test(line))).toEqual([])
    const keep = F.ANSIBLE_RUN.split('\n').filter(line => /^(changed|failed|fatal):|unreachable|^\[WARNING\]|^PLAY RECAP/.test(line))
    expect(keep.length).toBeGreaterThan(8)
    expect(isSubsequence(keep, body)).toBe(true)
    const recap = F.ANSIBLE_RUN.split('\n').slice(F.ANSIBLE_RUN.split('\n').findIndex(line => line.startsWith('PLAY RECAP')))
    expect(body.slice(-recap.length)).toEqual(recap)
    expect(body.some(line => line.startsWith('TASK [common : step 1]'))).toBe(false)
    for (const kept of ['TASK [Gathering Facts]', 'TASK [app : render config]', 'TASK [app : run migrations]', 'RUNNING HANDLER [app : reload nginx]']) {
      expect(body.some(line => line.startsWith(kept))).toBe(true)
    }
  })
  test('yaml form: a fatal result keeps its whole continuation block; an ok with a payload stays, a bare one goes', () => {
    const body = bodyOf(commandCut('ansible', ANSIBLE_YAML, SAVED, BARS, OPTS))
    const at = body.indexOf(FATAL_BLOCK[0]!)
    expect(body.slice(at, at + FATAL_BLOCK.length)).toEqual(FATAL_BLOCK)
    expect(isSubsequence(['ok: [web1] => ', '    msg: app 2.4.1 on web1', 'ok: [web2] => ', '    msg: app 2.4.1 on web2'], body)).toBe(true)
    expect(isSubsequence(LOOP_FAILED.filter(line => !line.startsWith('ok:')), body)).toBe(true)
    expect(body.filter(line => /^(ok|skipping): \[[^\]]+\]( => \(item=.*\))? *$/.test(line))).toEqual([])
    expect(body.some(line => line.startsWith('TASK [common : packages]') || line.startsWith('TASK [common : step'))).toBe(false)
    expect(body.filter(line => line.startsWith('web'))).toHaveLength(2)
  })
})

describe('commandCut: pytest', () => {
  test('PYTEST_FAIL as a failed result: the ERRORS and FAILURES sections, the short summary and the last line whole; pass dots gone', () => {
    const lines = F.PYTEST_FAIL.split('\n')
    const body = bodyOf(commandCut('pytest', F.PYTEST_FAIL, SAVED, BARS, OPTS))
    const sections = lines.slice(lines.findIndex(line => / ERRORS /.test(line)))
    expect(body.slice(-sections.length)).toEqual(sections)
    expect(body.filter(line => /^tests\/\S+\.py [.FE]+ +\[ *\d+%\]$/.test(line))).toEqual([])
    expect(body.slice(0, 5)).toEqual(lines.slice(0, 5))
  })
  test('an INTERNALERROR in the middle of the run survives; a progress-looking line in a section stays', () => {
    const body = bodyOf(commandCut('pytest', PYTEST_INTERNAL, SAVED, BARS, OPTS))
    const internal = PYTEST_INTERNAL.split('\n').filter(line => line.startsWith('INTERNALERROR>'))
    expect(isSubsequence(internal, body)).toBe(true)
    expect(body).toContain('tests/test_fake.py ....  [ 50%]')
    expect(body.filter(line => /^tests\/test_[mn]\d+\.py \.+/.test(line))).toEqual([])
  })
  test('-v: PASSED lines go, the FAILED line stays', () => {
    const body = bodyOf(commandCut('pytest', PYTEST_VERBOSE, SAVED, BARS, OPTS))
    expect(body.filter(line => line.includes(' PASSED '))).toEqual([])
    expect(body.filter(line => line.includes('::test_case_30 FAILED'))).toHaveLength(1)
  })
  test('a conftest import error has no noise: undefined, so it passes whole', () => {
    expect(commandCut('pytest', PYTEST_CONFTEST, SAVED, BARS, OPTS)).toBeUndefined()
  })
})

describe('commandCut: lint', () => {
  const cases: Array<[string, string]> = [['SHELLCHECK_OUT', F.SHELLCHECK_OUT], ['SC_TWO_CODES', SC_TWO_CODES], ['RUFF_FULL', RUFF_FULL], ['RUFF_CONCISE', RUFF_CONCISE]]
  test('every (file, line, code) of a failed run survives', () => {
    for (const [name, text] of cases) {
      const body = bodyOf(commandCut('lint', text, SAVED, BARS, OPTS)).join('\n')
      expect([name, [...triples(body)].sort()]).toEqual([name, [...triples(text)].sort()])
    }
  })
  test('SHELLCHECK_OUT: one full message per rule code, then a file:line list; the links kept', () => {
    const body = bodyOf(commandCut('lint', F.SHELLCHECK_OUT, SAVED, BARS, OPTS))
    for (const code of ['SC2086', 'SC2034', 'SC2155', 'SC2164']) {
      const first = F.SHELLCHECK_OUT.split('\n').findIndex(line => line.includes(` ${code} (`))
      const message = F.SHELLCHECK_OUT.split('\n').slice(first - 2, first + 1)
      expect(body.filter(line => line.includes(` ${code} (`))).toEqual([message[2]])
      expect(isSubsequence(message, body)).toBe(true)
      expect(body.filter(line => line.startsWith(`${code} also at: `))).toHaveLength(1)
    }
    expect(body).toContain('Did you mean:')
    expect(body.slice(-5)).toEqual(F.SHELLCHECK_OUT.split('\n').slice(-5))
  })
  test('ruff: the first block of each code whole, the summary and the unparsed lines kept', () => {
    const body = bodyOf(commandCut('lint', RUFF_FULL, SAVED, BARS, OPTS))
    expect(isSubsequence(RUFF_FULL.split('\n').slice(0, 7), body)).toBe(true)
    expect(body.slice(-2)).toEqual(['Found 18 errors.', '[*] 12 fixable with `--fix`.'])
    const concise = bodyOf(commandCut('lint', RUFF_CONCISE, SAVED, BARS, OPTS))
    expect(concise).toContain('src/m9.py:1:7: invalid-syntax: Expected a parameter or the end of the parameter list')
    expect(concise.filter(line => /^src\/\S+: F401 /.test(line))).toHaveLength(1)
  })
  test('one hit per code: nothing to fold, undefined', () => {
    expect(commandCut('lint', sc('a.sh', 1, 'SC2086', 'Double quote.').join('\n'), SAVED, BARS, OPTS)).toBeUndefined()
  })
})

describe('commandCut: git, install, logs', () => {
  test('git-net: progress lines gone, everything else kept', () => {
    const body = bodyOf(commandCut('git-net', GIT_CLONE, SAVED, BARS, OPTS))
    expect(body).toEqual(["Cloning into 'app'...", 'remote: Total 4210 (delta 1800), reused 4000 (delta 1700), pack-reused 0'])
    const pushed = bodyOf(commandCut('git-net', GIT_PUSH_FAILED, SAVED, BARS, F.opts({ minGain: 0 })))
    expect(pushed.some(line => /objects:/.test(line))).toBe(false)
    expect(pushed).toEqual(GIT_PUSH_FAILED.split('\n').filter(line => !/objects:/.test(line)))
  })
  test('install: download and progress lines gone; warnings, errors and the summary kept', () => {
    const body = bodyOf(commandCut('install', PIP_RUN, SAVED, BARS, OPTS))
    expect(body.filter(line => /Collecting|Downloading|Using cached|━|\.\.\. done$/.test(line))).toEqual([])
    expect(body).toEqual(PIP_RUN.split('\n').slice(-5))
    expect(bodyOf(commandCut('install', NPM_RUN, SAVED, BARS, OPTS))).toEqual(NPM_RUN.split('\n').slice(-5))
  })
  test('install: a failed build keeps its subprocess block whole; only top-level pip noise goes', () => {
    const cases: Array<[string, readonly string[], string]> = [[PIP_FAIL, PIP_BUILD_BLOCK, 'Collecting thing==1.0'], [PIP_DEPS_FAIL, PIP_DEPS_BLOCK, 'error: subprocess-exited-with-error'],
      [PIP_LEGACY_FAIL, PIP_LEGACY_BLOCK, '    ERROR: Command errored out with exit status 1:']]
    for (const [text, block, first] of cases) {
      const body = bodyOf(commandCut('install', text, SAVED, BARS, OPTS))
      const at = body.indexOf(block[0]!)
      expect(body.slice(at, at + block.length)).toEqual(block)
      const lines = text.split('\n')
      const from = lines.indexOf(first)
      expect(body).toEqual(first.startsWith('Collecting') ? lines.slice(from + 2) : lines.slice(from))
    }
  })
  test('git-log: one line per commit (short hash, date, subject); an unknown line gives undefined', () => {
    const body = bodyOf(commandCut('git-log', F.GIT_LOG, SAVED, BARS, OPTS))
    const lines = F.GIT_LOG.split('\n')
    const hashes = lines.filter(line => line.startsWith('commit ')).map(line => line.slice(7, 14))
    const subjects = lines.filter((line, i) => /^ {4}\S/.test(line) && lines[i - 1] === '' && lines[i - 2]!.startsWith('Date:')).map(line => line.trim())
    expect(body).toHaveLength(40)
    expect(body.map(line => line.slice(0, 7))).toEqual(hashes)
    expect(body.map(line => line.slice(19))).toEqual(subjects)
    expect(body[0]).toMatch(/^[0-9a-f]{7} 2026-11-01 \S/)
    expect(commandCut('git-log', F.GIT_LOG.replace('\n\n', '\n src/a.ts | 2 +-\n\n'), SAVED, BARS, OPTS)).toBeUndefined()
  })
  test('git-diff is the diff cut, logs the log cut', () => {
    const diff = commandCut('git-diff', F.GIT_DIFF_40_FILES, SAVED, BARS, OPTS)
    expect(diff).toBeDefined()
    expect(diff).toBe(diffCut(F.GIT_DIFF_40_FILES, SAVED, BARS, OPTS))
    const log = commandCut('logs', F.JOURNALCTL, SAVED, BARS, OPTS, 0.5)
    expect(log).toBeDefined()
    expect(log).toBe(logCut(F.JOURNALCTL, SAVED, BARS, OPTS, 0.5))
  })
})

describe('commandCut: properties', () => {
  const fixtures: Array<[Family, string]> = [
    ['ansible', F.ANSIBLE_RUN], ['ansible', ANSIBLE_YAML], ['pytest', F.PYTEST_FAIL], ['pytest', PYTEST_INTERNAL], ['pytest', PYTEST_VERBOSE],
    ['lint', F.SHELLCHECK_OUT], ['lint', RUFF_FULL], ['lint', RUFF_CONCISE], ['git-net', GIT_CLONE], ['install', PIP_RUN], ['install', PIP_FAIL], ['install', PIP_DEPS_FAIL], ['install', PIP_LEGACY_FAIL], ['install', NPM_RUN],
    ['git-log', F.GIT_LOG], ['git-diff', F.GIT_DIFF_40_FILES], ['logs', F.JOURNALCTL],
  ]
  // lint has its own (file, line, code) test; a family added to FAILURE_SAFE gets this check.
  test('every error line of a failed run survives a failure-safe drop-list filter', () => {
    const safe: Family[] = [...FAILURE_SAFE].filter(family => family !== 'lint')
    expect(safe.every(family => fixtures.some(([one]) => one === family))).toBe(true)
    for (const [family, text] of fixtures.filter(([family]) => safe.includes(family))) {
      const body = bodyOf(commandCut(family, text, SAVED, BARS, OPTS))
      expect([family, isSubsequence(text.split('\n').filter(line => ERROR_LINE.test(line)), body)]).toEqual([family, true])
    }
    const pushed = bodyOf(commandCut('git-net', GIT_PUSH_FAILED, SAVED, BARS, F.opts({ minGain: 0 })))
    expect(isSubsequence(GIT_PUSH_FAILED.split('\n').filter(line => ERROR_LINE.test(line)), pushed)).toBe(true)
  })
  test('every filter returns undefined when not minGain smaller, and is deterministic', () => {
    for (const [family, text] of fixtures) {
      const cut = commandCut(family, text, SAVED, BARS, { ...OPTS, minGain: 0 })
      expect([family, cut === undefined]).toEqual([family, false])
      const gain = 100 - (cut!.length * 100) / text.length
      expect(commandCut(family, text, SAVED, BARS, { ...OPTS, minGain: Math.floor(gain) })).toBe(cut)
      expect([family, commandCut(family, text, SAVED, BARS, { ...OPTS, minGain: Math.floor(gain) + 1 })]).toEqual([family, undefined])
      expect(commandCut(family, text, SAVED, BARS, OPTS)).toBe(commandCut(family, text, SAVED, BARS, OPTS))
    }
    expect(commandCut('git-net', 'Already up to date.', SAVED, BARS, OPTS)).toBeUndefined()
    expect(commandCut('ansible', 'PLAY RECAP ***\nweb1 : ok=1 changed=0', SAVED, BARS, OPTS)).toBeUndefined()
  })
})
