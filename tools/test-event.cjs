// Run the production event writer against a real shell in the runner's scratch directory.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { readFileSync, statSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { logEvent } = require(join(process.argv[2], 'hooks/events.js'))
const dir = join(process.argv[2], 'config with spaces')
const reason = "apostrophe ' and newline\n"
const $ = {
  clock: { now: async () => 1000 }, session: { id: async () => 'test' },
  env: { get: async () => dir },
  process: { run: async ([cmd, ...args], opts) => execFileSync(cmd, args, { timeout: opts.timeoutMs }) },
}
const log = join(dir, 'contextmon/events.jsonl')
logEvent($, 'refused', 1, reason).then(() => {
  const row = JSON.parse(readFileSync(log, 'utf8'))
  assert.equal(row.reason, reason)
  // Past 16 MiB the next write keeps the newest half, from a whole line.
  const line = JSON.stringify({ event: 'fill', pad: 'x'.repeat(1000) }) + '\n'
  writeFileSync(log, line.repeat(Math.ceil(16 * 1024 * 1024 / line.length) + 1))
  return logEvent($, 'refused', 2)
}).then(() => {
  const size = statSync(log).size
  assert.ok(size > 7 * 1024 * 1024 && size <= 8 * 1024 * 1024, `size after the cut: ${size}`)
  const rows = readFileSync(log, 'utf8').trimEnd().split('\n').map(row => JSON.parse(row))
  assert.equal(rows.at(-1).tokens, 2)
})
