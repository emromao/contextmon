// Run the production event writer and the cold guard's transcript read against a real shell in the runner's scratch directory.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { logEvent } = require(join(process.argv[2], 'hooks/events.js'))
const { SCRIPT } = require(join(process.argv[2], 'hooks/coldguard.js'))
const dir = join(process.argv[2], 'config with spaces')

// Only the last real model reply of the main session dates the cache.
const project = join(dir, 'projects/p')
mkdirSync(project, { recursive: true })
const transcriptRow = (type, second, model, isSidechain = false) => JSON.stringify({ isSidechain, message: { model }, type, timestamp: `2026-01-01T00:00:0${second}.000Z` }) + '\n'
writeFileSync(join(project, 'one.jsonl'), transcriptRow('user', 0) + transcriptRow('assistant', 1, 'claude') + transcriptRow('assistant', 2, 'claude', true) + transcriptRow('assistant', 3, '<synthetic>') + transcriptRow('system', 4))
assert.equal(execFileSync('sh', ['-c', SCRIPT, 'sh', dir, 'one']).toString().trim(), '2026-01-01T00:00:01.000Z')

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
  // A tail that fails half way must not replace the log with its part.
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'tail'), '#!/bin/sh\nprintf "cut\\npart\\n"\nexit 1\n', { mode: 0o755 })
  process.env.PATH = bin + ':' + process.env.PATH
  writeFileSync(log, ('x'.repeat(1023) + '\n').repeat(16 * 1024 + 1))
  return logEvent($, 'refused', 3)
}).then(() => {
  assert.ok(statSync(log).size > 16 * 1024 * 1024, 'a failed cut keeps the log')
  assert.deepEqual(readdirSync(join(dir, 'contextmon')), ['events.jsonl'])
})
