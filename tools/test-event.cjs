// Run the production event writer against a real shell in the runner's scratch directory.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { logEvent } = require(join(process.argv[2], 'hooks/events.js'))
const dir = join(process.argv[2], 'config with spaces')
const reason = "apostrophe ' and newline\n"
logEvent({
  clock: { now: async () => 1000 }, session: { id: async () => 'test' },
  env: { get: async () => dir },
  process: { run: async ([cmd, ...args], opts) => execFileSync(cmd, args, { timeout: opts.timeoutMs }) },
}, 'refused', 1, reason).then(() => {
  const row = JSON.parse(readFileSync(join(dir, 'contextmon/events.jsonl'), 'utf8'))
  assert.equal(row.reason, reason)
})
