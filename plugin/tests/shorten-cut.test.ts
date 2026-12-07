// Modified from MIT-licensed code (commit e4763cf), Copyright (c) 2026 Vedant Andhale; see ../../THIRD-PARTY.md.
import { expect, test } from 'claude-code/testing'
import { parseConfig } from '../hooks/config'
import { genericCut, grepCut, isFileView, passesGain, shortenTool, textOf, within } from '../hooks/shorten/cut'
import { COMMAND_FAMILIES, optionsOf } from '../hooks/shorten/options'
import { opts } from './shorten-fixtures'

const lines = (n: number, special: Record<number, string> = {}) =>
  Array.from({ length: n }, (_, i) => special[i + 1] ?? `line ${i + 1}`).join('\n')

const LIMITS = { chars: 6000, lines: 120 }
const PATH = '/s/tool-results/shortened-t1.txt'
const OPTS = opts()
const cut = (text: string, options = OPTS) => genericCut(text.split('\n'), PATH, options)

// 30 files of 20 lines each, as `grep -n` prints them.
const GREP = Array.from({ length: 600 }, (_, i) => `src/f${Math.floor(i / 20)}.ts:${(i % 20) + 1}:match ${(i % 20) + 1}`).join('\n')

test('keeps the first 30 and last 50 lines of long output', () => {
  const slim = cut(lines(500))

  expect(slim.startsWith(`[shortened: 80/500 lines shown; all 500 in ${PATH}]`)).toBe(true)
  expect(slim).toContain('line 1\n')
  expect(slim).toContain('line 30\n')
  expect(slim).toContain('… [lines 31–450 omitted]')
  expect(slim).not.toContain('line 31\n')
  expect(slim).not.toContain('line 450\n')
  expect(slim).toContain('line 451\n')
  expect(slim.endsWith('line 500')).toBe(true)
})

test('keeps error and warning lines from the omitted middle, with their line numbers', () => {
  const slim = cut(lines(500, { 250: 'ERROR: build failed in src/app.ts', 300: 'Warning: deprecated API' }))

  expect(slim).toContain('[shortened: 82/500 lines shown;')
  expect(slim).toContain('… [lines 31–450 omitted; error/warning lines from them:]')
  expect(slim).toContain('   250│ ERROR: build failed in src/app.ts')
  expect(slim).toContain('   300│ Warning: deprecated API')
})

test('keeps at most 40 matched lines, and the marker says how many of them it shows', () => {
  const errors = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [100 + i, `error ${i}`]))
  const slim = cut(lines(500, errors))

  expect(slim).toContain('[shortened: 120/500 lines shown;')
  expect(slim).toContain('… [lines 31–450 omitted; 40 of 100 error/warning lines shown from them:]')
  expect(slim).toContain('   139│ error 39')
  expect(slim).not.toContain('   140│ error 40')
})

test('cuts very long lines when the output is few lines but many characters', () => {
  const slim = cut(lines(10, { 5: 'x'.repeat(10_000) }))

  expect(slim).toContain(`${'x'.repeat(400)} [… line cut]`)
  expect(slim).not.toContain('omitted')
  expect(slim.length).toBeLessThan(2_000)
})

test('reads plain string results and text-block results', () => {
  expect(textOf('plain')).toBe('plain')
  expect(textOf([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])).toBe('a\nb')
  expect(textOf([{ type: 'image', source: {} }])).toBeUndefined()
})

test('lineClip_0: a long line passes whole; the default cuts it at 400', () => {
  const text = Array.from({ length: 300 }, (_, i) => (i === 5 ? 'w'.repeat(900) : `line ${i + 1}`)).join('\n')
  expect(cut(text, { ...OPTS, lineClip: 0 })).toContain('w'.repeat(900))
  expect(cut(text)).toContain(`${'w'.repeat(400)} [… line cut]`)
})

test('keepErrors_false: the cut middle keeps no error lines', () => {
  const text = lines(500, { 250: 'ERROR: build failed in src/app.ts', 300: 'Warning: deprecated API' })
  const slim = cut(text, { ...OPTS, keepErrors: false })

  expect(slim).toContain('[shortened: 80/500 lines shown;')
  expect(slim).toContain('… [lines 31–450 omitted]')
  expect(slim).not.toContain('│')
  expect(slim).not.toContain('build failed')
  expect(slim).not.toContain('deprecated API')
})

test('shorten_tools: shell, search, fetch and MCP tools but the read/write ones; never Read, Edit or Agent', () => {
  for (const tool of ['Bash', 'Grep', 'Glob', 'WebFetch', 'mcp__memory__recall']) expect(shortenTool(tool)).toBe(true)
  for (const tool of ['mcp__docs__get_page', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Agent', 'TaskOutput', 'Skill', 'ToolSearch']) {
    expect(shortenTool(tool)).toBe(false)
  }
})

test('mcp_rw_skip: an MCP tool whose first or last word is a read/write word passes whole', () => {
  const rw = ['get_page', 'read', 'export_page', 'issue_read', 'create_page', 'put', 'update_page', 'delete_page', 'write_file', 'edit_file', 'set_value', 'add_comment', 'remove_tag', 'post', 'upload_file', 'download_file']
  const trimmed = ['search_content', 'list_issues', 'lookup', 'recall', 'list_my_repos', 'readme_lookup', 'getter']
  for (const name of rw) expect(shortenTool(`mcp__srv__${name}`)).toBe(false)
  for (const name of trimmed) expect(shortenTool(`mcp__srv__${name}`)).toBe(true)
  // The server part is no tool word: a server named get or read still trims.
  expect(shortenTool('mcp__get__search_content')).toBe(true)
  expect(shortenTool('mcp__plugin_x_read__lookup')).toBe(true)
})

test('file_view: a command whose first word is cat, sed, head, tail or nl', () => {
  for (const command of ['cat a.txt', '  sed -n 1,200p f', 'head -50 f', 'tail -n 20 f', 'nl -ba f']) expect(isFileView(command)).toBe(true)
  for (const command of ['catalog x', 'git log | head', 'cd /x && cat f', 'grep x f']) expect(isFileView(command)).toBe(false)
})

test('grep_keeps_files: every file stays, with its first lines', () => {
  const slim = grepCut(GREP.split('\n'), PATH, LIMITS, OPTS)!

  expect(slim.startsWith(`[shortened: 120/600 lines shown, every file kept; all 600 in ${PATH}]`)).toBe(true)
  for (let i = 0; i < 30; i++) expect(slim).toContain(`src/f${i}.ts:4:`)
  expect(slim).not.toContain('src/f0.ts:5:')
})

test('grep_many_files: more files than the lines bar declines the cut, so no wasted work runs', () => {
  const many = Array.from({ length: 500 }, (_, i) => `src/f${i}.ts:1:match`).join('\n')
  const wide = { chars: 60000, lines: 200 }
  expect(grepCut(many.split('\n'), PATH, wide, OPTS)).toBeUndefined()
})

test('passes_gain: the cut must be minGain% smaller; 0 only forbids a larger one', () => {
  expect(passesGain('a'.repeat(90), 'b'.repeat(100), 10)).toBe(true)
  expect(passesGain('a'.repeat(91), 'b'.repeat(100), 10)).toBe(false)
  expect(passesGain('a'.repeat(101), 'b'.repeat(100), 10)).toBe(false)
  expect(passesGain('a'.repeat(100), 'b'.repeat(100), 0)).toBe(true)
  expect(passesGain('a'.repeat(101), 'b'.repeat(100), 0)).toBe(false)
})

test('shorten_one_line: one long minified line keeps its first 400 chars and names the file', () => {
  const line = `{"a":"${'x'.repeat(50_000)}"}`
  const slim = cut(line)

  expect(slim).toContain(`${line.slice(0, 400)} [… line cut]`)
  expect(slim).toContain(PATH)
  expect(slim.length).toBeLessThan(1000)
})

test('within checks both limits', () => {
  expect(within(lines(120), LIMITS)).toBe(true)
  expect(within(lines(121), LIMITS)).toBe(false)
  expect(within('x'.repeat(6001), LIMITS)).toBe(false)
})

test('optionsOf maps the switches and fixes the unsafe modes', () => {
  const o = optionsOf(parseConfig(JSON.stringify({ shortenLevel: 'low' })))
  expect([o.jsonMinify, o.jsonTable, o.paths, o.logs, o.generic, o.outline, o.structured]).toEqual([true, true, false, false, false, false, true])
  expect([o.skipFailed, o.skipFileViews, o.keepErrors, o.logFileViews, o.logGzip, o.logLines, o.diffContext, o.lineClip]).toEqual([true, true, true, true, true, 100, 2, 400])
  expect([o.commandFamilies, o.wrappers, o.minGain]).toEqual([COMMAND_FAMILIES, [], 10])
})
