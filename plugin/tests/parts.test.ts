import { expect } from 'claude-code/testing'
import { requestPrune } from '../hooks/fetchflow'
import { settle } from './fake'
import { a, call, DIR, fetchTest, out, P1, res, send, tcall, u } from './fetchhelp'

const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh1sAAAAASUVORK5CYII='
const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [
  { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
  { type: 'document' },
] }] }

fetchTest('tool references remain loaded in their original result', async f => {
  await requestPrune(f.$, { keep: 0 })
  await send(f, [u('p'), call('t1'), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'tool_reference', tool_name: 'Foo' }] }] }, a('done'), u('next')])
  expect(JSON.stringify(out().messages)).toContain('tool_reference')
  expect(f.files.has(P1)).toBe(false)
})

for (const inside of [false, true]) fetchTest('removed result parts are accounted for at ' + (inside ? 'mid-turn' : 'turn end'), async f => {
  await requestPrune(f.$, inside ? { inside } : { keep: 0 })
  const tail = inside ? [tcall('t3'), res('t3'), call('t4'), res('t4'), call('t5'), res('t5')] : [a('done'), u('next')]
  await send(f, [u('first'), tcall('t1'), result, call('t2'), res('t2'), ...tail])
  await settle()
  const path = DIR + '/i1-1.png'
  expect(f.files.get(path)).toEqual({ base64: data })
  expect(f.files.get(P1)).toContain('[image: ' + path + ']\n| [document: no copy kept]')
  expect(f.events).not.toContain('prune-cut')
}, { files: { [DIR.split('/prune/')[0] + '/config.json']: JSON.stringify({ pruneSkills: true }) } })
