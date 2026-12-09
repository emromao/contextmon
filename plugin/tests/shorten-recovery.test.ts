import { expect, test } from 'claude-code/testing'

import { Recovery } from '../hooks/shorten/recovery'

test('a read within ten results recovers its kinds once, in the same agent only', () => {
  const r = new Recovery()
  r.cut('main', '/out/t1.txt', 'json-min', 10)
  for (let i = 0; i < 9; i++) r.result('main')
  r.result('other')
  r.cut('main', '/out/t2.txt', 'json-table', 20)
  const command = 'cat /out/t1.txt /out/t2.txt'
  expect(r.read('other', command)).toEqual([])
  expect(r.read('main', command)).toEqual([{ kind: 'json-min', tokens: 10 }, { kind: 'json-table', tokens: 20 }])
  expect(r.read('main', command)).toEqual([])
})

test('after ten results the saved path no longer counts', () => {
  const r = new Recovery()
  r.cut('main', '/out/t1.txt', 'json-min', 10)
  for (let i = 0; i < 10; i++) r.result('main')
  expect(r.read('main', '/out/t1.txt')).toEqual([])
})
