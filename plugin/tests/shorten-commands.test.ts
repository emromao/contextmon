import { describe, expect, test } from 'claude-code/testing'

import { peel, viewsFiles } from '../hooks/shorten/commands'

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
  test('every wrapper bash-parse peels, its options included, gives the inner command', () => {
    expect(peel('sudo -E git fetch', [])).toBe('git fetch')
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

test('a pipeline of views reads files, a mixed command does not', () => {
  expect(viewsFiles('cd x; cat a | head; echo ---; nl b')).toBe(true)
  expect(viewsFiles('echo ${x/$(printf /; date)/z}; cat file')).toBe(false)
  expect(viewsFiles('cat a; ./worker')).toBe(false)
})

test('an oversized command is not parsed', () => {
  expect(peel('echo ' + 'x'.repeat(9996), [])).toBeUndefined()
})
