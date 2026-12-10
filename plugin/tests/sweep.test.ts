// The first finished main turn of a process: the 30-day sweep and the toast when the prune saw no request.
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'

import { NO_LINE_TEXT, registerFetch, resetFetch } from '../hooks/fetchflow'
import { engine, start, turnEnd } from './engine'
import { settle, type Fake } from './fake'
import { bodyOf, dispatch, eventOf, fetchTest, plainBodyOf, u } from './fetchhelp'

const ROOT = '/h/.claude/contextmon/prune'
const NO_SEAT = 'contextmon: the prune saw no model request in this session, so it does nothing: it has no seat, or this API route is not one it reads. See “Seat” in the repository README. pruneEnabled off stops this message.'

async function twoTurns($: Engine, on: On, config?: { pruneEnabled: boolean }) {
  resetFetch()
  const clock = mock.clock(on)
  const b = engine(on, { dirs: [ROOT], config })
  await start($, clock)
  for (let i = 0; i < 2; i++) {
    await $.turn.complete(turnEnd())
    await clock.settle()
  }
  return b
}

test('two_turns_start_one_sweep_and_one_toast', async ($, on) => {
  const b = await twoTurns($, on)
  expect(b.runs.filter(argv => argv[0] === 'find').length).toBe(1)
  expect(b.toasts).toEqual([NO_SEAT])
})
// The engine runs its own module copy and has no http.fetch call: the seen request goes through this copy's hooks.
async function firstTurn(f: Fake, body?: string) {
  let hook: ((...args: unknown[]) => Promise<unknown>) | undefined
  registerFetch(((name: string, ...rest: unknown[]) => {
    if (name === 'turn.complete') hook = rest.at(-1) as typeof hook
    return { catch: () => undefined }
  }) as On)
  if (body) await dispatch(f, eventOf(body))
  const next = Object.assign(async () => ({}), { origin: { plugin: 'engine' } })
  for (let i = 0; i < 2; i++) await hook!(f.$, turnEnd(), next)
  await settle()
}
fetchTest('a_seen_request_gives_no_toast', async f => {
  await firstTurn(f, bodyOf([u('p')]))
  expect(f.toasts).toEqual([])
})
fetchTest('checked requests without a main-loop request give only the no-line toast once', async f => {
  await firstTurn(f, plainBodyOf([u('p')]))
  expect(f.toasts).toEqual([NO_LINE_TEXT])
})
fetchTest('no_seen_request_in_this_copy_gives_the_toast', async f => {
  await firstTurn(f)
  expect(f.toasts).toEqual([NO_SEAT])
})
test('prune_off_gives_no_toast', async ($, on) => {
  const b = await twoTurns($, on, { pruneEnabled: false })
  expect(b.toasts).toEqual([])
})

test('the sweep removes temp files older than 1 day', async ($, on) => {
  resetFetch()
  const clock = mock.clock(on)
  const b = engine(on, { dirs: ['/h/.claude/contextmon'] })
  await start($, clock)
  await $.turn.complete(turnEnd())
  await clock.settle()
  expect(b.runs.filter(argv => argv.includes('*.tmp'))).toEqual([['find', '/h/.claude/contextmon', '-maxdepth', '1', '-type', 'f', '-name', '*.tmp', '-mmin', '+1440', '-exec', 'rm', '-f', '--', '{}', '+']])
})
