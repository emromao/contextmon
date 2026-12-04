import { parseConfig } from '../hooks/config'
import { optionsOf, type ShortenOptions } from '../hooks/shorten/options'

export const opts = (over: Partial<ShortenOptions> = {}) => ({ ...optionsOf(parseConfig(JSON.stringify({ shortenLevel: 'high' }))), ...over })

const range = (n: number) => Array.from({ length: n }, (_, i) => i)
const two = (n: number) => String(n).padStart(2, '0')
const clock = (s: number) => `${two(10 + Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`
const pick = <T>(list: readonly T[], i: number) => list[i % list.length]!
const hex = (n: number, len = 32) => {
  let x = n + 1
  let out = ''
  while (out.length < len) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0
    out += (x >>> 4).toString(16).padStart(7, '0')
  }
  return out.slice(0, len)
}


const panel = (i: number) => ({
  id: i + 1,
  type: i % 3 === 0 ? 'stat' : 'timeseries',
  title: `Panel ${i + 1}`,
  datasource: { type: 'prometheus', uid: 'prom-main' },
  gridPos: { h: 8, w: 12, x: (i % 2) * 12, y: Math.floor(i / 2) * 8 },
  targets: [{ refId: 'A', expr: `sum(rate(http_requests_total{job="api",code=~"5.."}[5m])) by (instance)`, legendFormat: '{{instance}}' }],
  fieldConfig: { defaults: { unit: 'reqps', thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'red', value: 80 }] } }, overrides: [] },
  options: { legend: { displayMode: 'list', placement: 'bottom' }, tooltip: { mode: 'single' } },
})
const dashboard = (panels: number) => ({
  annotations: { list: [{ builtIn: 1, datasource: { type: 'grafana', uid: '-- Grafana --' }, enable: true, hide: true, name: 'Annotations & Alerts', type: 'dashboard' }] },
  editable: true, graphTooltip: 0, id: 42, links: [], panels: range(panels).map(panel), refresh: '30s', schemaVersion: 39, tags: ['api', 'latency'],
  templating: { list: [{ name: 'instance', type: 'query', query: 'label_values(up, instance)', current: { text: 'All', value: '$__all' }, includeAll: true, multi: true }] },
  time: { from: 'now-6h', to: 'now' }, timezone: 'browser', title: 'API overview', uid: 'api-overview', version: 17,
})
export const GRAFANA_DASHBOARD = JSON.stringify(dashboard(5), null, 2)
export const COMPACT_JSON = JSON.stringify(dashboard(36))

const GROUPS = ['Service Desk', 'Linux Ops', 'Database', 'Network']
const incident = (i: number) => ({
  sys_id: hex(i), number: `INC00${10001 + i}`, short_description: `Disk usage above 90% on app server ${(i % 7) + 1}`,
  state: pick(['1', '2', '3', '6', '7'], i), priority: String((i % 4) + 1), impact: String((i % 3) + 1), urgency: String(((i + 1) % 3) + 1),
  category: pick(['software', 'hardware', 'network', 'database'], i), assignment_group: pick(GROUPS, i), assigned_to: `user${two(i % 9)}`,
  opened_at: `2026-10-${two((i % 28) + 1)} ${clock(i * 97)}`, sys_updated_on: `2026-11-0${(i % 4) + 1} ${clock(i * 61)}`, cmdb_ci: `app-server-${(i % 7) + 1}`,
})
export const SNOW_RESULT = JSON.stringify(range(60).map(incident))

const hit = (i: number) => ({
  id: 100 + i, uid: hex(i, 9), title: `Service ${i + 1} overview`, uri: `db/service-${i + 1}-overview`, url: `/d/${hex(i, 9)}/service-${i + 1}-overview`,
  type: 'dash-db', tags: ['service', `team-${i % 4}`], isStarred: i % 5 === 0, folderUid: 'services', folderTitle: 'Services',
})
export const CURL_JSON_WITH_STATUS = `${JSON.stringify(range(40).map(hit))}\n200`
export const CURL_JSON_GLUED_STATUS = `${COMPACT_JSON}200` // -w '%{http_code}': the status right after the JSON
const block = (status: string, ...headers: string[]) => [`HTTP/1.1 ${status}`, ...headers, '', ''].join('\r\n') // curl -i: one per response
export const CURL_I_JSON = `${block('200 OK', 'Content-Type: application/json', `Content-Length: ${COMPACT_JSON.length}`)}${COMPACT_JSON}`
export const CURL_IL_JSON = `${block('301 Moved Permanently', 'Location: https://h/api/v2/dashboards', 'Content-Length: 0')}${CURL_I_JSON}`


const featureEnv = range(12).map(i => `            - name: FEATURE_${i + 1}\n              value: "${i % 2 === 0 ? 'on' : 'off'}"`)
export const YAML_MANIFEST = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
  labels:
    app: web
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: registry.example.com/shop/web:1.42.0
          ports:
            - containerPort: 8080
          env:
${featureEnv.join('\n')}
          resources:
            requests:
              cpu: 250m
              memory: 256Mi
          readinessProbe:
            httpGet:
              path: /healthz
              port: 8080
---
apiVersion: v1
kind: Service
metadata:
  name: web
spec:
  selector:
    app: web
  ports:
    - port: 80
      targetPort: 8080
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: web-config
data:
  LOG_LEVEL: info
  CACHE_TTL: "300"
`

export const TOML_FILE = `[project]
name = "inventory-sync"
version = "2.3.1"
description = "Sync assets between two inventories"
requires-python = ">=3.10"
dependencies = [
  "httpx>=0.27",
  "pydantic>=2.6",
]

[project.scripts]
inventory-sync = "inventory_sync.cli:main"

[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"

[tool.ruff]
line-length = 120
select = ["E", "F", "I", "B", "UP"]

[tool.pytest.ini_options]
addopts = "-q"
testpaths = ["tests"]

[[tool.mypy.overrides]]
module = "httpx.*"
ignore_missing_imports = true
`

export const ENV_FILE = [
  '# Application settings', 'APP_ENV=production', 'APP_PORT=8080', 'LOG_LEVEL=info', '',
  '# Database', 'DB_HOST=db.example.com', 'DB_PORT=5432', 'DB_NAME=shop', 'DB_POOL_SIZE=20', '',
  '# Feature switches', ...range(16).map(i => `FEATURE_${i + 1}=${i % 3 === 0 ? 'false' : 'true'}`), '',
].join('\n')

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const b64Line = (n: number, len = 64) => range(len).map(j => B64[Math.imul(n * 64 + j + 1, 2654435761) >>> 26]).join('')
export const PEM_BLOCK = ['-----BEGIN CERTIFICATE-----', ...range(18).map(i => b64Line(i)), `${b64Line(18, 42)}==`, '-----END CERTIFICATE-----'].join('\n')

const csvRow = (i: number) => {
  const what = i % 9 === 0 ? '"Login fails, then retries"' : `Printer ${i + 1} offline`
  return [`INC00${10001 + i}`, `2026-10-${two((i % 28) + 1)} ${clock(i * 97)}`, pick(['Low', 'Medium', 'High', 'Critical'], i), what, pick(GROUPS, i), (i * 37) % 500].join(',')
}
export const CSV_EXPORT = ['number,opened_at,priority,short_description,assignment_group,minutes_open', ...range(200).map(csvRow)].join('\n')


const jsonLine = (i: number) => {
  const level = i % 50 === 49 ? 'error' : i % 10 === 9 ? 'warn' : 'info'
  const msg = { error: 'upstream timeout', warn: 'slow response', info: 'request served' }[level]
  const time = `2026-11-05T${clock(i * 3)}.${String((i * 7) % 1000).padStart(3, '0')}Z`
  return JSON.stringify({ time, level, msg, method: 'GET', path: `/api/items/${i % 17}`, status: level === 'error' ? 504 : 200, duration_ms: (i * 13) % 250, request_id: hex(i, 16) })
}
export const JSON_LINES = range(300).map(jsonLine).join('\n')

const journal = (s: number, msg: string) => `Nov 05 ${clock(s)} web-1 ${msg}`
const health = (i: number) => journal(5 + i * 2, `app[2211]: GET /healthz 200 ${((i * 7) % 40) + 1}ms from 10.0.${i % 4}.${((i * 11) % 250) + 2}`)
export const JOURNALCTL = [
  journal(0, 'systemd[1]: Started app.service - Shop web app.'),
  journal(1, 'app[2211]: INFO listening on 0.0.0.0:8080'),
  journal(2, 'app[2211]: INFO connected to database db.example.com:5432'),
  ...range(250).map(health),
  journal(504, 'app[2211]: WARN slow query on orders took 1532ms'),
  journal(504, 'app[2211]: ERROR payment gateway returned 502 for order 88123'),
  ...range(250).map(i => health(250 + i)),
  journal(1004, 'systemd[1]: Stopping app.service - Shop web app...'),
  journal(1005, 'app[2211]: INFO shutting down, 12 requests in flight'),
  journal(1006, 'systemd[1]: app.service: Deactivated successfully.'),
].join('\n')

const jlog = (s: number, level: string, logger: string, msg: string) =>
  `2026-11-05T${clock(s)}.${String((s * 37) % 1000).padStart(3, '0')}Z ${level.padEnd(5)} 4242 --- [nio-8080-exec-${(s % 9) + 1}] ${logger.padEnd(40)} : ${msg}`
const javaError = (s: number, k: number) => [
  jlog(s, 'ERROR', 'o.a.c.c.C.[.[.[/].[dispatcherServlet]', `Servlet.service() threw exception [Request processing failed: java.lang.IllegalStateException: order ${9000 + k} has no lines]`),
  `java.lang.IllegalStateException: order ${9000 + k} has no lines`,
  ...range(12 + k).map(i => `\tat com.example.shop.orders.OrderService.step${i}(OrderService.java:${100 + i * 3})`),
  '\tat java.base/jdk.internal.reflect.DirectMethodHandleAccessor.invoke(DirectMethodHandleAccessor.java:103)',
  '\tat java.base/java.lang.reflect.Method.invoke(Method.java:580)',
  '\tat org.springframework.aop.support.AopUtils.invokeJoinpointUsingReflection(AopUtils.java:354)',
  '\tat org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:885)',
  '\tat org.apache.tomcat.util.threads.ThreadPoolExecutor$Worker.run(ThreadPoolExecutor.java:659)',
  '\tat java.base/java.lang.Thread.run(Thread.java:1583)',
  'Caused by: java.sql.SQLTransientConnectionException: HikariPool-1 - Connection is not available, request timed out after 30000ms.',
  '\tat com.zaxxer.hikari.pool.HikariPool.createTimeoutException(HikariPool.java:696)',
  '\tat com.zaxxer.hikari.pool.HikariPool.getConnection(HikariPool.java:181)',
  '\t... 42 more',
]
export const JAVA_TRACE = [
  jlog(0, 'INFO', 'c.e.shop.ShopApplication', 'Starting ShopApplication v1.42.0 using Java 21.0.4'),
  jlog(3, 'INFO', 'o.s.b.w.embedded.tomcat.TomcatWebServer', 'Tomcat started on port 8080 (http)'),
  ...range(5).flatMap(k => [
    ...range(6).map(j => jlog(10 + k * 60 + j, 'INFO', 'c.e.shop.orders.OrderController', `order ${8000 + k * 6 + j} accepted`)),
    jlog(17 + k * 60, 'WARN', 'com.zaxxer.hikari.pool.HikariPool', 'HikariPool-1 - Thread starvation or clock leap detected'),
    ...javaError(20 + k * 60, k),
  ]),
  jlog(400, 'INFO', 'c.e.shop.ShopApplication', 'Shutdown complete'),
].join('\n')

const plog = (s: number, level: string, msg: string) => `2026-11-05 ${clock(s)},${String((s * 53) % 1000).padStart(3, '0')} ${level} [sync.worker] ${msg}`
const frame = (file: string, line: number, fn: string, code: string) => [`  File "${file}", line ${line}, in ${fn}`, `    ${code}`]
const SITE = '/srv/app/.venv/lib/python3.12/site-packages'
const pyTrace = (k: number) => [
  'Traceback (most recent call last):',
  ...frame(`${SITE}/httpx/_transports/default.py`, 101, 'map_httpcore_exceptions', 'yield'),
  ...frame(`${SITE}/httpcore/_sync/connection_pool.py`, 216, 'handle_request', 'raise exc from None'),
  'httpcore.ReadTimeout: timed out', '', 'The above exception was the direct cause of the following exception:', '',
  'Traceback (most recent call last):',
  ...range(6 + k).flatMap(i => frame(`/srv/app/sync/step${i}.py`, 20 + i * 4, `run_step${i}`, `return run_step${i + 1}(batch)`)),
  ...frame(`${SITE}/httpx/_client.py`, 1014, 'send', 'response = self._send_handling_auth('),
  `httpx.ReadTimeout: timed out after 30s (batch ${700 + k})`,
]
export const PYTHON_TRACE = [
  plog(0, 'INFO', 'sync started, 4 batches queued'),
  ...range(4).flatMap(k => [
    ...range(5).map(j => plog(5 + k * 40 + j, 'INFO', `batch ${700 + k}: page ${j + 1} fetched (200 rows)`)),
    plog(11 + k * 40, 'WARNING', `batch ${700 + k}: retrying after timeout`),
    plog(12 + k * 40, 'ERROR', `batch ${700 + k} failed`),
    ...pyTrace(k),
  ]),
  plog(200, 'INFO', 'sync finished: 0 of 4 batches done'),
].join('\n')


const SUITES = range(36).map(i => pick(['orders', 'refunds', 'export'], i) + (i < 3 ? '' : two(i)))
const suiteMarks = (i: number) => '.'.repeat(9 + (i % 4)) + (['F..', 'F.', '.E.'][i] ?? '...')
const PYTEST_COUNT = SUITES.reduce((n, _, i) => n + suiteMarks(i).length, 0)
export const PYTEST_FAIL = [
  `${'='.repeat(29)} test session starts ${'='.repeat(30)}`, 'platform linux -- Python 3.12.3, pytest-8.3.2, pluggy-1.5.0', 'rootdir: /work/shop',
  'configfile: pyproject.toml', `collected ${PYTEST_COUNT} items`, '',
  ...SUITES.map((name, i) => `tests/test_${name}.py ${suiteMarks(i).padEnd(20)} [${String(Math.round(((i + 1) / SUITES.length) * 100)).padStart(3)}%]`), '',
  `${'='.repeat(36)} ERRORS ${'='.repeat(36)}`, `${'_'.repeat(23)} ERROR at setup of test_export_csv ${'_'.repeat(23)}`, '',
  '    @pytest.fixture', '    def export_dir(tmp_path_factory):', '>       return make_export_dir(tmp_path_factory, mode=0o500)',
  "E       PermissionError: [Errno 13] Permission denied: '/tmp/pytest-of-ci/pytest-0/export0'", '', 'tests/conftest.py:31: PermissionError',
  `${'='.repeat(35)} FAILURES ${'='.repeat(35)}`, `${'_'.repeat(31)} test_order_total ${'_'.repeat(31)}`, '',
  '    def test_order_total():', '        order = make_order(lines=[(2, 9.99), (1, 5.00)])', '>       assert order.total == 24.98',
  'E       assert 24.97 == 24.98', 'E        +  where 24.97 = <Order id=1 lines=2>.total', '', 'tests/test_orders.py:42: AssertionError',
  `${'_'.repeat(26)} test_refund_rejects_closed ${'_'.repeat(26)}`, '',
  '    def test_refund_rejects_closed():', '        order = make_order(state="closed")', '>       with pytest.raises(RefundError):',
  "E       Failed: DID NOT RAISE <class 'shop.errors.RefundError'>", '', 'tests/test_refunds.py:17: Failed',
  `${'='.repeat(31)} warnings summary ${'='.repeat(31)}`, 'tests/test_orders03.py::test_list_items',
  "  /work/shop/.venv/lib/python3.12/site-packages/httpx/_models.py:408: DeprecationWarning: Use 'content=<...>' to upload raw bytes/text content.", '',
  '-- Docs: https://docs.pytest.org/en/stable/how-to/capture-warnings.html', `${'='.repeat(27)} short test summary info ${'='.repeat(28)}`,
  'FAILED tests/test_orders.py::test_order_total - assert 24.97 == 24.98',
  "FAILED tests/test_refunds.py::test_refund_rejects_closed - Failed: DID NOT RAISE <class 'shop.errors.RefundError'>",
  "ERROR tests/test_export.py::test_export_csv - PermissionError: [Errno 13] Permission denied: '/tmp/pytest-of-ci/pytest-0/export0'",
  `${'='.repeat(13)} 2 failed, ${PYTEST_COUNT - 3} passed, 1 warning, 1 error in 12.34s ${'='.repeat(13)}`,
].join('\n')

const banner = (title: string) => `${title} ${'*'.repeat(Math.max(3, 79 - title.length))}`
const quiet = (hosts: readonly string[]) => (i: number) => [banner(`TASK [common : step ${i + 1}]`), ...hosts.map((h, j) => ((i + j) % 4 === 0 ? `skipping: [${h}]` : `ok: [${h}]`)), '']
const WEB = ['web1', 'web2', 'web3']
export const ANSIBLE_RUN = [
  '[WARNING]: Could not match supplied host pattern, ignoring: legacy', '', banner('PLAY [web and db servers]'), '', banner('TASK [Gathering Facts]'),
  ...WEB.map(h => `ok: [${h}]`),
  'fatal: [db1]: UNREACHABLE! => {"changed": false, "msg": "Failed to connect to the host via ssh: ssh: connect to host db1 port 22: Connection timed out", "unreachable": true}',
  '', banner('TASK [common : install packages]'), ...WEB.flatMap(h => ['nginx', 'git', 'curl'].map(p => `ok: [${h}] => (item=${p})`)), '',
  ...range(12).flatMap(quiet(WEB)),
  banner('TASK [app : render config]'), 'changed: [web1]', 'ok: [web2]', 'changed: [web3]', '',
  banner('TASK [app : run migrations]'), 'skipping: [web2]', 'skipping: [web3]',
  'fatal: [web1]: FAILED! => {"changed": true, "cmd": ["/srv/app/bin/migrate"], "msg": "non-zero return code", "rc": 1, "stderr": "migration 0042 failed: column \\"total\\" already exists", "stdout": ""}',
  '', ...range(6).flatMap(i => quiet(['web2', 'web3'])(12 + i)), banner('RUNNING HANDLER [app : reload nginx]'), 'changed: [web3]', '', banner('PLAY RECAP'),
  'db1                        : ok=0    changed=0    unreachable=1    failed=0    skipped=0    rescued=0    ignored=0   ',
  'web1                       : ok=15   changed=1    unreachable=0    failed=1    skipped=4    rescued=0    ignored=0   ',
  'web2                       : ok=19   changed=0    unreachable=0    failed=0    skipped=6    rescued=0    ignored=0   ',
  'web3                       : ok=19   changed=2    unreachable=0    failed=0    skipped=5    rescued=0    ignored=0   ',
  '',
].join('\n')

const SC = [
  ['SC2086', 'info', 'Double quote to prevent globbing and word splitting.', 'cp $SRC /srv/app/', 3, 4],
  ['SC2034', 'warning', 'COUNT appears unused. Verify use (or export if used externally).', 'COUNT=0', 0, 5],
  ['SC2155', 'warning', 'Declare and assign separately to avoid masking return values.', '  local dir=$(pwd)', 8, 3],
  ['SC2164', 'warning', "Use 'cd ... || exit' or 'cd ... || return' in case cd fails.", 'cd /srv/app', 0, 11],
] as const
const scHit = (i: number) => {
  const [code, level, msg, src, col, width] = pick(SC, i % 5 === 4 ? 3 : i % 3)
  const fix = code === 'SC2086' ? ['', 'Did you mean:', 'cp "$SRC" /srv/app/'] : []
  return ['', `In ${pick(['deploy.sh', 'backup.sh', 'lib/common.sh'], i)} line ${10 + i * 7}:`, src, `${' '.repeat(col)}^${'-'.repeat(width - 2)}^ ${code} (${level}): ${msg}`, ...fix]
}
export const SHELLCHECK_OUT = [...range(24).flatMap(scHit), '', 'For more information:', ...SC.map(([code, , msg]) => `  https://www.shellcheck.net/wiki/${code} -- ${msg.slice(0, 40)}...`)].join('\n')


const hunk = (f: number, h: number) => [
  `@@ -${10 + h * 40},7 +${10 + h * 40},8 @@ export function step${h}(input: Input) {`, `   const a = load(input, ${f})`, '   const b = parse(a)', '   const c = check(b)',
  '-  return save(c)', '+  const d = normalize(c)', `+  return save(d, { file: ${f} })`, ' }', ' ', ` export const name${h} = 'step${h}'`,
]
const fileDiff = (f: number) => {
  const path = `src/module${two(f)}/index.ts`
  const head = (mode: string, from: string, to: string) => [`diff --git a/${path} b/${path}`, ...(mode ? [mode] : []), `index ${from}..${to}${mode ? '' : ' 100644'}`]
  if (f === 37) return [`diff --git a/assets/logo.png b/assets/logo.png`, `index ${hex(f, 7)}..${hex(f + 99, 7)} 100644`, 'Binary files a/assets/logo.png and b/assets/logo.png differ']
  if (f === 38) return [...head('new file mode 100644', '0000000', hex(f, 7)), '--- /dev/null', `+++ b/${path}`, '@@ -0,0 +1,4 @@', ...range(4).map(i => `+export const value${i} = ${i}`)]
  if (f === 39) return [...head('deleted file mode 100644', hex(f, 7), '0000000'), `--- a/${path}`, '+++ /dev/null', '@@ -1,3 +0,0 @@', ...range(3).map(i => `-export const old${i} = ${i}`)]
  return [...head('', hex(f, 7), hex(f + 99, 7)), `--- a/${path}`, `+++ b/${path}`, ...range(f === 0 ? 12 : (f % 4) + 1).flatMap(h => hunk(f, h))]
}
export const GIT_DIFF_40_FILES = range(40).flatMap(fileDiff).join('\n')

const PEOPLE = [['Ana Lima', 'ana'], ['Ben Ortiz', 'ben'], ['Chris Park', 'chris']] as const
const SUBJECTS = ['feat(orders): add refund reasons', 'fix(api): retry on 502 from the payment gateway', 'chore: bump httpx to 0.27', 'docs: describe the canary release', 'refactor(sync): split the batch loop']
const commit = (i: number) => [
  `commit ${hex(i, 40)}`, ...(i % 6 === 5 ? [`Merge: ${hex(i + 1, 7)} ${hex(i + 2, 7)}`] : []), `Author: ${pick(PEOPLE, i)[0]} <${pick(PEOPLE, i)[1]}@example.com>`,
  `Date:   ${pick(['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], i)} Nov ${(i % 5) + 1} ${clock(i * 311)} 2026 +0000`, '', `    ${pick(SUBJECTS, i)}`,
  ...(i % 3 === 0 ? ['', '    The old behaviour stays behind a setting for one release.'] : []), '',
]
export const GIT_LOG = range(40).flatMap(commit).join('\n')


const prose = (topic: string, n: number) => range(n).map(i => `${topic}, point ${i + 1}: compare the error rate with the last release and write the result in the change record.`)
const section = (heading: string, n: number) => [heading, '', ...prose(heading.replace(/^#+ /, ''), n), '']
export const MARKDOWN_PAGE = [
  '---', 'title: Deploying the shop service', 'description: How the shop service is built, released and rolled back.', 'tags: [deploy, runbook]', '---', '',
  ...section('# Deploying the shop service', 6), '## Prerequisites', '', ...range(5).map(i => `- Access to system ${i + 1}`), '',
  '## Build', '', '```bash', '# build and tag the image', 'make image VERSION=1.42.0', '```', '', ...prose('Build', 8), '',
  ...section('### Run the tests first', 10), ...section('## Release', 12), ...section('### Canary', 10), ...section('#### Watch the error rate', 8),
  ...section('## Roll back', 12), '## Troubleshooting', '', ...section('### The pods do not start', 10), ...section('### The health check fails', 10),
].join('\n')

const SOURCES = [['src/components', 'tsx', 46], ['src/pages', 'tsx', 24], ['src/hooks', 'ts', 9], ['src/lib/api', 'ts', 31], ['tests/unit', 'test.ts', 52], ['tests/e2e', 'spec.ts', 12], ['docs', 'md', 6]] as const
const allPaths = SOURCES.flatMap(([dir, ext, n]) => range(n).map(i => `/work/shop/${dir}/${dir.split('/').pop()}${two(i)}.${ext}`))
export const GLOB_LIST = allPaths.map((path, i) => [hex(i, 8), path] as const).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, path]) => path).join('\n')

export const KUBECTL_DESCRIBE = `Name:             web-7d9c5b8f6d-x2lkq
Namespace:        shop
Priority:         0
Service Account:  default
Node:             worker-2/10.0.4.12
Start Time:       Wed, 05 Nov 2026 09:58:12 +0000
Labels:           app=web
                  pod-template-hash=7d9c5b8f6d
Status:           Running
IP:               10.244.2.17
Controlled By:  ReplicaSet/web-7d9c5b8f6d
Containers:
  web:
    Image:          registry.example.com/shop/web:1.42.0
    Port:           8080/TCP
    State:          Running
      Started:      Wed, 05 Nov 2026 09:58:20 +0000
    Last State:     Terminated
      Reason:       Error
      Exit Code:    1
    Ready:          True
    Restart Count:  1
    Requests:
      cpu:      250m
      memory:   256Mi
    Readiness:  http-get http://:8080/healthz delay=0s timeout=1s period=10s #success=1 #failure=3
    Environment:
${range(12).map(i => `      FEATURE_${i + 1}:  ${i % 2 === 0 ? 'on' : 'off'}`).join('\n')}
    Mounts:
      /var/run/secrets/kubernetes.io/serviceaccount from kube-api-access-8xk2p (ro)
Conditions:
  Type              Status
  Initialized       True
  Ready             True
  ContainersReady   True
  PodScheduled      True
QoS Class:                   Burstable
Node-Selectors:              <none>
Tolerations:                 node.kubernetes.io/not-ready:NoExecute op=Exists for 300s
Events:
  Type     Reason     Age                From               Message
  ----     ------     ----               ----               -------
  Normal   Scheduled  2m                 default-scheduler  Successfully assigned shop/web-7d9c5b8f6d-x2lkq to worker-2
  Warning  BackOff    2m                 kubelet            Back-off restarting failed container web in pod web-7d9c5b8f6d-x2lkq_shop
  Normal   Started    2m (x2 over 2m)    kubelet            Started container web
`

export const SYSTEMCTL_STATUS = [
  '● app.service - Shop web app', '     Loaded: loaded (/etc/systemd/system/app.service; enabled; preset: enabled)',
  '     Active: active (running) since Wed 2026-11-05 09:58:00 UTC; 2h 3min ago', '   Main PID: 2211 (app)', '      Tasks: 14 (limit: 4613)',
  '     Memory: 182.4M (peak: 210.0M)', '        CPU: 1min 12.345s', '     CGroup: /system.slice/app.service',
  '             └─2211 /srv/app/bin/app --config /etc/app/config.yml', '', ...range(10).map(i => health(600 + i)),
].join('\n')
