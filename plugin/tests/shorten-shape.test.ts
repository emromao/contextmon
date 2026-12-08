import { describe, expect, test } from 'claude-code/testing'

import { isStructured, jsonBody, namesFile, readsSaved, shapeOf, type Shape } from '../hooks/shorten/shape'
import * as F from './shorten-fixtures'

const SAVED = '/h/.claude/projects/-w/s/tool-results/shortened-1.txt'
const lines = (...parts: string[]) => parts.join('\n')
const range = (n: number) => Array.from({ length: n }, (_, i) => i)
const YAML_BODY = F.YAML_MANIFEST.split('\n').slice(1).join('\n')

// Text that only looks like key-value lines (Review Focus 2).
const KUBECTL_APPLY = lines('deployment.apps/web configured', 'service/web unchanged', 'configmap/web-config created')
const COMPOSE_LOGS = lines(
  'web-1  | 2026-11-05T10:00:01Z INFO listening on :8080',
  'db-1   | 2026-11-05 10:00:00.123 UTC [1] LOG:  database system is ready to accept connections',
  'web-1  | 2026-11-05T10:00:02Z INFO connected to db:5432',
)
const ANSIBLE_DIFF = lines(
  'TASK [app : render config] *****************************************************',
  '--- before: /etc/app/config.yml',
  '+++ after: /etc/app/config.yml',
  '@@ -1,3 +1,3 @@',
  ' port: 8080',
  '-workers: 2',
  '+workers: 4',
  ' log: info',
  '',
  'changed: [web1]',
)
const INVENTORY_YAML = lines('all:', '  children:', '    web:', '      hosts:', '        web1: {}', '        web2: {}')

describe('shapeOf: JSON', () => {
  test('JSON is what JSON.parse takes: pretty, one line, a result array, a curl reply with its status line', () => {
    for (const text of [F.GRAFANA_DASHBOARD, F.COMPACT_JSON, F.SNOW_RESULT, F.CURL_JSON_WITH_STATUS]) expect(shapeOf(text)).toBe('json')
    expect(shapeOf(`HTTP/2 200\n${F.SNOW_RESULT}`)).toBe('json')
    expect(shapeOf(`${F.GRAFANA_DASHBOARD}\n200`)).toBe('json')
    expect(shapeOf(`\n${F.COMPACT_JSON}\n\n`)).toBe('json')
    expect(shapeOf(F.SNOW_RESULT, 'curl -s https://h/api/now/table/incident')).toBe('json')
  })

  test('only one short non-JSON line may go; a cut document, a long extra line or a bare value is not JSON', () => {
    expect(shapeOf(`HTTP/2 200\n${F.SNOW_RESULT}\n200`)).not.toBe('json')
    expect(shapeOf(`${'x'.repeat(300)}\n${F.SNOW_RESULT}`)).not.toBe('json')
    expect(shapeOf(F.COMPACT_JSON.slice(0, 5000))).not.toBe('json')
    expect(shapeOf(F.GRAFANA_DASHBOARD.split('\n').slice(0, 150).join('\n'))).not.toBe('json')
    expect(shapeOf(F.COMPACT_JSON.slice(0, 5000), 'cat dashboard.json')).not.toBe('json')
    expect(shapeOf('42')).toBe('other')
    expect(shapeOf('"a string"')).toBe('other')
  })

  test('two JSON objects on two lines are JSON Lines, so a log, not a document with a dropped line', () => {
    expect(shapeOf('{"a":1}\n{"a":2}')).toBe('log')
  })

  test('curl: a status glued after the JSON, and the header blocks of curl -i and -iL (Review Focus 1)', () => {
    for (const text of [F.CURL_JSON_GLUED_STATUS, F.CURL_I_JSON, F.CURL_IL_JSON]) expect(shapeOf(text)).toBe('json')
    expect(shapeOf(`HTTP/2 200\ncontent-type: application/json\n\n${F.SNOW_RESULT}`)).toBe('json')
    expect(shapeOf(`${F.CURL_I_JSON}200\n`)).toBe('json')
    expect(shapeOf(`HTTP/1.1 100 Continue\r\n\r\n${F.CURL_I_JSON}`)).toBe('json')
  })

  test('JSON.parse still proves the body: HTML under headers, text after the status, a status before the JSON', () => {
    expect(shapeOf(`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<!DOCTYPE html>\n<html>\n<body>{"a":1}</body>\n</html>`)).not.toBe('json')
    expect(shapeOf('{"a":1} 200 extra')).not.toBe('json')
    expect(shapeOf('{"a":1} 200')).not.toBe('json')
    expect(shapeOf(`200${F.COMPACT_JSON}`)).not.toBe('json')
    expect(shapeOf(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${F.COMPACT_JSON.slice(0, 5000)}`)).not.toBe('json')
  })
})

describe('jsonBody', () => {
  test('splits the text into the header lines or status kept verbatim and the body JSON.parse takes', () => {
    expect(jsonBody(F.CURL_JSON_GLUED_STATUS)).toEqual({ prefix: '', body: F.COMPACT_JSON, suffix: '200' })
    expect(jsonBody(F.CURL_JSON_WITH_STATUS)?.suffix).toBe('\n200')
    expect(jsonBody(`HTTP/2 200\n${F.SNOW_RESULT}`)).toEqual({ prefix: 'HTTP/2 200\n', body: F.SNOW_RESULT, suffix: '' })
    expect(jsonBody(F.CURL_I_JSON)?.body).toBe(F.COMPACT_JSON)
    const il = jsonBody(F.CURL_IL_JSON)!
    expect([il.body, il.prefix.match(/^HTTP\//gm)?.length, il.prefix.endsWith('\r\n\r\n')]).toEqual([F.COMPACT_JSON, 2, true])
  })

  test('prefix + body + suffix is the text, and the body parses, for every JSON input', () => {
    for (const text of [F.GRAFANA_DASHBOARD, F.COMPACT_JSON, F.SNOW_RESULT, F.CURL_JSON_WITH_STATUS, F.CURL_JSON_GLUED_STATUS, F.CURL_I_JSON, F.CURL_IL_JSON, `\n${F.COMPACT_JSON}\n\n`]) {
      const found = jsonBody(text)!
      expect(found.prefix + found.body + found.suffix).toBe(text)
      expect(() => JSON.parse(found.body)).not.toThrow()
    }
  })

  test('undefined for text that is not JSON', () => {
    for (const text of [F.JSON_LINES, F.ANSIBLE_RUN, F.KUBECTL_DESCRIBE, F.YAML_MANIFEST, '42', '{"a":1} 200 extra', 'HTTP/2 200\n\n'.repeat(60) + '{"a":1}']) expect(jsonBody(text)).toBeUndefined()
  })
})

describe('shapeOf: logs, diff, doc, paths, grep', () => {
  test('JSON Lines, journalctl and logs with stack traces are logs, also from a jq of a saved file', () => {
    for (const text of [F.JSON_LINES, F.JOURNALCTL, F.JAVA_TRACE, F.PYTHON_TRACE]) expect(shapeOf(text)).toBe('log')
    expect(shapeOf(F.JSON_LINES, `jq -c '.[]' ${SAVED}`)).toBe('log')
  })

  test('a unified diff is a diff before any YAML check: diff -u output starts with ---', () => {
    expect(shapeOf(F.GIT_DIFF_40_FILES)).toBe('diff')
    expect(shapeOf(lines('--- a/app.yml', '+++ b/app.yml', '@@ -1,3 +1,3 @@', ' a: 1', '-b: 2', '+b: 3', ' c: 4'), 'diff -u a/app.yml b/app.yml')).toBe('diff')
    expect(shapeOf(lines('---', 'a: 1', '@@ -1,2 +1,2 @@', '-b: 2', '+b: 3'))).toBe('diff')
    expect(shapeOf(lines('--- a/app.yml', '+++ b/app.yml', '@@ -1 +1 @@', '-a: 1', '+a: 2'), 'cat fix.yml')).toBe('diff')
  })

  test('a Markdown page is a doc, with its front matter or without', () => {
    expect(shapeOf(F.MARKDOWN_PAGE)).toBe('doc')
    expect(shapeOf(F.MARKDOWN_PAGE.split('\n').slice(6).join('\n'))).toBe('doc')
  })

  test('YAML with a strong start and ## comment banners stays YAML: apiVersion:, or --- with no closing fence', () => {
    const banners = ['', '## Database', 'db_host: x', '', '## Cache', 'cache_ttl: 60', '', '## Logs', 'log_level: info']
    expect(shapeOf(lines('apiVersion: v1', 'kind: ConfigMap', ...banners))).toBe('yaml')
    expect(shapeOf(lines('---', ...banners))).toBe('yaml')
    expect(shapeOf(lines('---', ...banners), 'git show HEAD:group_vars/all.yml')).toBe('yaml')
  })

  test('front matter and 3 or more headings make a doc only with a prose line; a YAML body stays YAML (ruling)', () => {
    const page = lines('---', 'title: Runbook', '---', '', '## Setup', 'Install the agent on each host first.', '', '## Deploy', '- step one', '', '## Check', 'Status: done')
    const code = lines('---', 'title: x', '---', '', '## Setup', '```yaml', 'a: 1', '```', '', '## Run', '- go', '', '## Stop', 'b: 2')
    for (const text of [F.MARKDOWN_PAGE, page, code]) expect(shapeOf(text)).toBe('doc')
    // Key lines, '- ' items, indented lines, # lines and --- or ... markers are no prose: YAML is never line-cut.
    const runbook = lines('---', 'title: Runbook', '---', '', '## Setup', '', '## Deploy', '- step one', '', '## Check', 'Status: done')
    const changelog = lines('---', 'title: Changelog', '---', '', '## 1.2', '- fix a', 'Note: x', '', '## 1.1', '- add b', '', '## 1.0', '- first')
    const banners = ['', '## B', 'b: 2', '', '## C', 'c:', '  - x', '', '## D', '# d is optional', 'd: "4"', '---', 'e: 5']
    const yamlDocs = [lines('---', 'a: 1', '---', ...banners), lines('---', '# Source: chart/a.yaml', 'apiVersion: v1', '...', ...banners)]
    for (const text of [runbook, changelog, ...yamlDocs]) {
      for (const command of [undefined, 'git show HEAD:deploy.yml', 'cat values.yaml']) expect(shapeOf(text, command)).toBe('yaml')
    }
    // Fewer than 3 headings after a blank line or at the body start: the lone --- first line makes it YAML.
    expect(shapeOf(lines('---', 'title: Runbook', '---', '## Setup', '## Deploy', '- step one', '## Check', 'Status: done'))).toBe('yaml')
  })

  test('comment lines are no headings: a shebang, only single #, no blank line before, or fewer than 3', () => {
    const shell = lines('#!/bin/bash', '', '## Setup', 'set -e', '', '## Build', 'make', '', '## Deploy', 'make deploy')
    const python = lines('import os', '', '# Helpers', 'def a(): pass', '', '# Main', 'def b(): pass', '', '# Entry', 'b()')
    const yaml = lines('# Settings', '## Cache', 'cache: on', '# Logs', '## Level', 'level: info')
    const dockerfile = lines('# syntax=docker/dockerfile:1', 'FROM node:22', '', '# deps', 'RUN npm ci', '', '# build', 'RUN npm run build')
    for (const text of [shell, python, yaml, dockerfile, lines('# Title', '', '## One', 'text')]) expect(shapeOf(text)).not.toBe('doc')
  })

  test('a Glob list or find output is paths; other text with slashes is not', () => {
    expect(shapeOf(F.GLOB_LIST)).toBe('paths')
    expect(shapeOf(lines('.', './src/a.ts', './src/lib/b.ts', 'src/c.ts'))).toBe('paths')
    expect(shapeOf(lines('C:\\work\\shop\\a.ts', 'C:\\work\\shop\\My Files\\b.ts'))).toBe('paths')
    expect(shapeOf(KUBECTL_APPLY, 'kubectl apply -f deploy.yaml')).not.toBe('paths')
    expect(shapeOf(lines('./src/a.ts', "find: './private': Permission denied", './src/b.ts'))).not.toBe('paths')
  })

  test('grep -n lines keep the round 1 grep rule, before CSV and paths', () => {
    expect(shapeOf(lines('src/a.ts:1:import x', 'src/a.ts:9:x()', 'src/b.ts:4:x()'))).toBe('grep')
    expect(shapeOf(lines('data.csv:2:a,b,c', 'data.csv:3:d,e,f', 'data.csv:4:g,h,i'))).toBe('grep')
    expect(shapeOf(lines('10:00:12 started', '10:00:13 ready', '10:00:14 stopped'))).not.toBe('grep')
  })
})

describe('shapeOf: structured data needs a strong signal', () => {
  test('YAML: a first line that is apiVersion: or only ---, else a reader naming a .yml or .yaml file', () => {
    expect(shapeOf(F.YAML_MANIFEST)).toBe('yaml')
    expect(shapeOf(YAML_BODY)).not.toBe('yaml')
    expect(shapeOf(YAML_BODY, 'cat deploy.yml')).toBe('yaml')
    expect(shapeOf(YAML_BODY, 'sed -n 2,80p k8s/deploy.yaml')).toBe('yaml')
    expect(shapeOf(YAML_BODY, "yq '.spec | keys' deploy.yaml")).toBe('yaml')
    expect(shapeOf(YAML_BODY, 'cat "my deploy.yml" 2>/dev/null')).toBe('yaml')
    expect(shapeOf(YAML_BODY, 'cat < deploy.yml')).toBe('yaml')
    expect(shapeOf(`---\n${YAML_BODY}`)).toBe('yaml')
    expect(shapeOf(`--- \n${YAML_BODY}`)).toBe('yaml')
  })

  test('--- is a YAML start only as the whole first line', () => {
    for (const text of [`--- start of run\n${YAML_BODY}`, `----\n${YAML_BODY}`, `${YAML_BODY}\n---\nkind: Service`]) expect(shapeOf(text)).not.toBe('yaml')
  })

  test('a weak YAML look falls through: key: value lines with no strong signal are not YAML', () => {
    expect(shapeOf(INVENTORY_YAML, 'ansible-inventory --list -y')).not.toBe('yaml')
  })

  test('TOML and INI: a [section] line, then key = value; TOML when every value is a TOML literal', () => {
    expect(shapeOf(F.TOML_FILE)).toBe('toml')
    expect(shapeOf(lines('[database]', 'host = db.example.com', 'port = 5432', '', '[cache]', 'size = 64M'))).toBe('ini')
    expect(shapeOf(lines('[2026-11-05 10:00:00] started', 'mode = fast'))).toBe('other')
    expect(shapeOf(lines('[web]', 'web1', 'web2'))).toBe('other')
    const body = F.TOML_FILE.split('\n').slice(1).join('\n')
    expect(isStructured(shapeOf(body))).toBe(false)
    expect(shapeOf(body, 'cat pyproject.toml')).toBe('toml')
    expect(shapeOf('a = 1\nb = 2', 'head setup.ini')).toBe('ini')
  })

  test('.env only from a reader naming the file; XML from <?xml or a .xml file', () => {
    expect(isStructured(shapeOf(F.ENV_FILE))).toBe(false)
    expect(isStructured(shapeOf(lines('Type=simple', 'Restart=on-failure', 'MainPID=2211'), 'systemctl show app'))).toBe(false)
    expect(shapeOf(F.ENV_FILE, 'cat .env')).toBe('env')
    expect(shapeOf(F.ENV_FILE, 'cat config/prod.env')).toBe('env')
    expect(shapeOf('<?xml version="1.0"?>\n<a>\n  <b/>\n</a>')).toBe('xml')
    expect(shapeOf('<project>\n  <b/>\n</project>', 'cat pom.xml')).toBe('xml')
    expect(shapeOf('<!DOCTYPE html>\n<html></html>')).not.toBe('xml')
  })

  test('PEM, base64 (both letter cases, wrapped lines of one width) and CSV (one field count on every line)', () => {
    expect(shapeOf(F.PEM_BLOCK)).toBe('pem')
    expect(shapeOf(F.PEM_BLOCK.split('\n').slice(1, -1).join('\n'))).toBe('base64')
    expect(shapeOf(Array(6).fill('0123456789abcdef'.repeat(4)).join('\n'))).not.toBe('base64')
    expect(shapeOf(lines('QUJD', 'REVG', 'R0hJ'))).not.toBe('base64')
    expect(shapeOf(F.CSV_EXPORT)).toBe('csv')
    expect(shapeOf(lines('name\tstatus\tports', 'web\tUp 2 hours\t80/tcp', 'db\tUp 2 hours\t5432/tcp'))).toBe('csv')
    expect(shapeOf(lines('a,b,c', 'd,e', 'f,g,h'))).not.toBe('csv')
    expect(shapeOf(lines('a,b', 'c,d', 'e,f'))).not.toBe('csv')
    const commaLog = range(5).map(i => `2026-11-05 10:00:0${i},12${i} INFO batch ${i} done, ${i} items, 0 errors`)
    expect(shapeOf(lines(...commaLog))).toBe('log')
  })
})

describe('shapeOf: key-value output is never structured (Review Focus 2)', () => {
  const cases: [string, string, string | undefined][] = [
    ['ansible', F.ANSIBLE_RUN, undefined],
    ['ansible site.yml', F.ANSIBLE_RUN, 'ansible-playbook site.yml'],
    ['ansible inventory.ini', F.ANSIBLE_RUN, 'ansible-playbook -i inventory.ini site.yml --limit web'],
    ['ansible sudo', F.ANSIBLE_RUN, 'sudo ansible-playbook site.yml'],
    ['ansible stdin', F.ANSIBLE_RUN, 'cat site.yml | ansible-playbook /dev/stdin'],
    ['ansible --diff', ANSIBLE_DIFF, 'ansible-playbook site.yml --check --diff'],
    ['kubectl describe', F.KUBECTL_DESCRIBE, undefined],
    ['kubectl describe -f', F.KUBECTL_DESCRIBE, 'kubectl describe -f pod.yaml'],
    ['kubectl apply -f', KUBECTL_APPLY, 'kubectl apply -f deploy.yaml'],
    ['compose logs', COMPOSE_LOGS, 'docker compose -f compose.yml logs'],
    ['systemctl', F.SYSTEMCTL_STATUS, undefined],
    ['systemctl status', F.SYSTEMCTL_STATUS, 'systemctl status app.service'],
    ['reader in a chain', F.SYSTEMCTL_STATUS, 'cat app.yml && systemctl status app'],
    ['git log', F.GIT_LOG, undefined],
    ['git log -- x.yml', F.GIT_LOG, 'git log -- deploy.yml'],
  ]
  for (const [name, text, command] of cases) {
    test(`${name}: not structured`, () => {
      expect(isStructured(shapeOf(text, command))).toBe(false)
    })
  }

  test('the other command fixtures are not structured either', () => {
    for (const text of [F.PYTEST_FAIL, F.SHELLCHECK_OUT]) expect(isStructured(shapeOf(text))).toBe(false)
  })
})

describe('isStructured', () => {
  test('json, yaml, toml, ini, env, xml, pem, base64 and csv; no other shape', () => {
    const yes: Shape[] = ['json', 'yaml', 'toml', 'ini', 'env', 'xml', 'pem', 'base64', 'csv']
    const no: Shape[] = ['diff', 'log', 'doc', 'paths', 'grep', 'other']
    for (const s of yes) expect(isStructured(s)).toBe(true)
    for (const s of no) expect(isStructured(s)).toBe(false)
  })
})

describe('namesFile', () => {
  test('a reader with a path argument, or any path in a tool-results folder', () => {
    for (const command of [
      'jq .a /x/tool-results/shortened-1.txt',
      `jq '.items[0:50]' ${SAVED}`,
      `jq '.items[] | .name' ${SAVED} | head -50`,
      'jq -r .title dashboard.json',
      'yq .spec deploy.yaml',
      'yq e .spec deploy.yaml',
      'cat /etc/app/config.yml',
      'head -n 40 data.csv',
      'tail -100 app.log',
      "sed -n '1,80p' notes.json",
      'less big.json',
      'cd /work && jq . out.json',
      '/usr/bin/jq . out.json',
      'cat "my data.json"',
      'jq . < data.json',
      `python3 -c 'import json,sys; print(json.load(sys.stdin)["a"])' < ${SAVED}`,
      'python3 script.py < data.json',
      `jq --arg n web '.[] | select(.name == $n)' ${SAVED}`,
      "python3 - <<'EOF'\nimport json\nprint(json.load(open('/x/tool-results/a.txt'))['a'])\nEOF",
      `grep -c error ${SAVED}`,
      `wc -l ${SAVED} 2>/dev/null`,
      "grep -n x 'C:\\Users\\a\\.claude\\projects\\p\\s\\tool-results\\x.txt'",
    ]) {
      expect([command, namesFile(command)]).toEqual([command, true])
    }
  })

  test('no file on disk: a network call, a reader on stdin, a filter or a script alone, a redirect target', () => {
    for (const command of [
      'curl -s https://h/api',
      'curl -s https://h/api | jq .',
      "curl -s https://h/api | jq '.result[] | {number, state}'",
      'curl -s https://h/api | jq -r .x 2>&1',
      'curl -s https://h/api | jq . >out.json',
      'curl -s https://h/api | head -c 5000',
      "curl -s https://h/api | sed -n '1,100p'",
      'curl -s https://h/api | sed -e s/a/b/',
      'curl -s https://h/api | yq e .spec',
      'curl -s https://h/tool-results/x.json',
      'kubectl get pods -o json',
      'cat',
      'cat -',
      'jq -n "{a: 1}"',
      'jq . 2>/dev/null',
      "curl -s https://h/api | jq --arg n web '.[] | select(.name == $n)'",
      'curl -s https://h/api | tee /tmp/a.json | jq .',
      'cat <<EOF',
      "cat <<'EOF'",
    ]) {
      expect([command, namesFile(command)]).toEqual([command, false])
    }
  })

  test('node and python3: a later data-file or tool-results argument counts, never the script itself', () => {
    for (const command of [
      `node filter.js ${SAVED}`,
      'node snow-filter.js result.json',
      `python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' ${SAVED}`,
      'python3 -m json.tool dashboard.json',
      'python3 tools/sum.py export.csv',
      `node -e "const d = require('/x/tool-results/a.json')"`,
    ]) {
      expect([command, namesFile(command)]).toEqual([command, true])
    }
    for (const command of ['node build.js', 'python3 script.py', 'node /x/tool-results/gen.js', 'python3 -c "print(1)"', 'python3 -m pytest tests/']) {
      expect([command, namesFile(command)]).toEqual([command, false])
    }
  })
})

describe('readsSaved', () => {
  test('a read of a saved tool result, whatever shape it prints: jq streams are log or other (Review Focus 3)', () => {
    expect([shapeOf(F.JSON_LINES, `jq -c '.[]' ${SAVED}`), shapeOf(lines('{', '  "a": 1', '}', '{', '  "a": 2', '}'))]).toEqual(['log', 'other'])
    for (const command of [
      `jq '.items[]' ${SAVED}`,
      `jq -c '.[]' ${SAVED}`,
      `cat ${SAVED} | jq '.items[]'`,
      `grep -n ERROR ${SAVED}`,
      `awk '{print $1}' ${SAVED} | sort`,
      `python3 -c 'import json,sys; print(json.load(open(sys.argv[1])))' ${SAVED}`,
      `node -e "const d = require('/x/tool-results/a.json')"`,
      "grep -n x 'C:\\Users\\a\\.claude\\projects\\p\\s\\tool-results\\x.txt'",
    ]) {
      expect([command, readsSaved(command)]).toEqual([command, true])
    }
    for (const command of [
      'cat big.log',
      'tail -n 5000 app.log',
      'jq . out.json',
      'curl -s https://h/tool-results/x.json',
      'node /x/tool-results/gen.js',
      'echo done > /x/tool-results/a.txt',
      'kubectl get pods -o json | jq .items',
    ]) {
      expect([command, readsSaved(command)]).toEqual([command, false])
    }
  })
})

describe('fixtures', () => {
  test('have the sizes the later diet tests rely on', () => {
    expect(F.GRAFANA_DASHBOARD.split('\n').length).toBeGreaterThan(250)
    expect(JSON.stringify(JSON.parse(F.GRAFANA_DASHBOARD)).length).toBeLessThan(6000)
    expect(F.COMPACT_JSON.includes('\n')).toBe(false)
    expect(F.COMPACT_JSON.length).toBeGreaterThan(18_000)
    expect((JSON.parse(F.SNOW_RESULT) as unknown[]).length).toBe(60)
    expect(F.CSV_EXPORT.split('\n').length).toBe(201)
    expect(F.JOURNALCTL.split('\n').filter(line => line.includes('GET /healthz')).length).toBe(500)
    expect(F.GIT_DIFF_40_FILES.split('\n').filter(line => line.startsWith('diff --git ')).length).toBe(40)
    expect(F.JAVA_TRACE.split('\n').filter(line => line.startsWith('Caused by: ')).length).toBe(5)
    expect(F.PYTHON_TRACE.split('\n').filter(line => line.startsWith('Traceback ')).length).toBe(8)
  })
})
