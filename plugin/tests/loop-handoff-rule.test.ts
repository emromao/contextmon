import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

function setup(on: On, configText?: string) {
  on('env.get', (_, e) => ({ value: e.name === 'CLAUDE_CONFIG_DIR' ? '/cfg' : undefined }))
  on('session.model', () => ({ value: 'main' }))
  on('fs.read', () => {
    if (configText === undefined) throw new Error('missing config')
    return { value: configText }
  })
  on('classic.SessionStart', () => ({ additionalContext: ['existing'] }))
  on('clock.now', () => ({ value: 1000 }) as never)
}
const start = (session_id: string, source: 'startup' | 'compact' | 'clear' = 'startup') => ({ session_id, source, hook_event_name: 'SessionStart' as const })

test('the configured target appears in the rule and all brief fields remain', async ($, on) => {
  setup(on, '{"loopHandoff":true,"loopHandoffCalls":5}')
  const result = await $.classic.SessionStart(start('configured'))
  expect(result.additionalContext?.[0]).toBe('existing')
  const text = result.additionalContext?.[1] ?? ''
  for (const part of ['contextmon:scout', 'Goal:', 'Hypothesis:', 'Known:', 'Checks:', 'Stop:', 'Target: 5 or fewer for each task in this session, a guideline', 'model requests with read-only tool calls', '1 REPL script with all its reads, count as 1']) expect(text).toContain(part)
  expect(text).not.toContain('refuses')
  expect(text).not.toContain('8')
})

for (const [name, text] of [['a missing config', undefined], ['a broken config', '{']] as const) {
  test(name + ' gives no rule', async ($, on) => {
    setup(on, text)
    expect((await $.classic.SessionStart(start(name))).additionalContext).toEqual(['existing'])
  })
}

for (const [name, config] of [['no target', '{"loopHandoff":true}'], ['out-of-range target', '{"loopHandoff":true,"loopHandoffCalls":0}']] as const) {
  test(name + ' uses 8', async ($, on) => {
    setup(on, config)
    expect((await $.classic.SessionStart(start(name))).additionalContext?.[1]).toContain('Target: 8 or fewer')
  })
}

test('a repeated start of one session adds nothing', async ($, on) => {
  setup(on, '{"loopHandoff":true}')
  expect((await $.classic.SessionStart(start('s-1'))).additionalContext?.[1]).toContain('contextmon:scout')
  expect((await $.classic.SessionStart(start('s-1'))).additionalContext).toEqual(['existing'])
  expect((await $.classic.SessionStart(start('s-1', 'compact'))).additionalContext?.[1]).toContain('contextmon:scout')
  expect((await $.classic.SessionStart(start('s-2'))).additionalContext?.[1]).toContain('contextmon:scout')
})

test('the rule comes back after a compact or clear', async ($, on) => {
  setup(on, '{"loopHandoff":true}')
  for (const source of ['startup', 'clear', 'compact'] as const) expect((await $.classic.SessionStart(start('after', source))).additionalContext?.[1]).toContain('contextmon:scout')
})
