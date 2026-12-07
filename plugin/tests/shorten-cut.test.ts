// Modified from MIT-licensed code (commit e4763cf), Copyright (c) 2026 Vedant Andhale; see ../../THIRD-PARTY.md.
import { expect, test } from 'claude-code/testing'
import { parseConfig } from '../hooks/config'
import { grepCut, isFileView, passesGain, shortenTool, textOf, within } from '../hooks/shorten/cut'
import { COMMAND_FAMILIES, optionsOf } from '../hooks/shorten/options'
import { opts } from './shorten-fixtures'

const lines = (n: number, special: Record<number, string> = {}) =>
  Array.from({ length: n }, (_, i) => special[i + 1] ?? `line ${i + 1}`).join('\n')

const LIMITS = { chars: 6000, lines: 120 }
const PATH = '/s/tool-results/shortened-t1.txt'
const OPTS = opts()

// 30 files of 20 lines each, as `grep -n` prints them.
const GREP = Array.from({ length: 600 }, (_, i) => `src/f${Math.floor(i / 20)}.ts:${(i % 20) + 1}:match ${(i % 20) + 1}`).join('\n')

test('reads plain string results and text-block results', () => {
  expect(textOf('plain')).toBe('plain')
  expect(textOf([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])).toBe('a\nb')
  expect(textOf([{ type: 'image', source: {} }])).toBeUndefined()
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

test('within checks both limits', () => {
  expect(within(lines(120), LIMITS)).toBe(true)
  expect(within(lines(121), LIMITS)).toBe(false)
  expect(within('x'.repeat(6001), LIMITS)).toBe(false)
})

test('optionsOf maps the switches and fixes the unsafe modes', () => {
  const o = optionsOf(parseConfig(JSON.stringify({ shortenLevel: 'low' })))
  expect([o.jsonMinify, o.jsonTable, o.paths, o.logs, o.outline, o.structured]).toEqual([true, true, false, false, false, true])
  expect([o.skipFailed, o.skipFileViews, o.logFileViews, o.logGzip, o.logLines, o.diffContext, o.lineClip]).toEqual([true, true, true, true, 100, 2, 400])
  expect([o.commandFamilies, o.wrappers, o.minGain]).toEqual([COMMAND_FAMILIES, [], 10])
})
