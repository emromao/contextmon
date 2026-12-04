import { describe, expect, test } from 'claude-code/testing'

import { diffCut } from '../hooks/shorten/diff'
import * as F from './shorten-fixtures'

const SAVED = '/h/.claude/projects/-w/s/tool-results/shortened-1.txt'
const WIDE = { chars: 1_000_000, lines: 5000 }
const BARS = { chars: 6000, lines: 120 }
const OPTS = F.opts()
const range = (n: number) => Array.from({ length: n }, (_, i) => i)
const changes = (lines: readonly string[]) => lines.filter(line => /^[+-]/.test(line))
const NOTE = /^\[shortened: diff, (\d+)\/(\d+) lines; context cut, not appliable; the full patch is in (.+)\]$/

/** The cut's lines after its note. */
function bodyOf(cut: string | undefined): string[] {
  expect(cut).toBeDefined()
  return cut!.split('\n').slice(1)
}

/** Each hunk's context lines before its first change and after its last. */
function edges(lines: readonly string[]): Array<[number, number]> {
  const out: Array<[number, number]> = []
  let body: string[] | undefined
  const close = () => {
    if (body === undefined) return
    const first = body.findIndex(line => /^[+-]/.test(line))
    const last = body.length - 1 - [...body].reverse().findIndex(line => /^[+-]/.test(line))
    if (first >= 0) out.push([first, body.length - 1 - last])
    body = undefined
  }
  for (const line of lines) {
    if (line.startsWith('@@')) {
      close()
      body = line.includes('(hunk omitted') ? undefined : []
    } else if (body !== undefined && /^[ +\-\\]|^$/.test(line)) body.push(line)
    else close()
  }
  close()
  return out
}

// One file of `n` hunks shaped like git's; hunk `loud` gains an error line, so it scores above the others.
function oneFile(n: number, loud: number): string {
  const hunk = (h: number) => [
    `@@ -${10 + h * 20},6 +${10 + h * 20},6 @@ function f${h}() {`, `   const a${h} = 1`, '   const b = 2',
    h === loud ? "-  return a\n+  throw new Error('boom')" : `-  return a${h}\n+  return b${h}`, '   const c = 3', ' }',
  ]
  return ['diff --git a/src/one.ts b/src/one.ts', 'index 1111111..2222222 100644', '--- a/src/one.ts', '+++ b/src/one.ts', ...range(n).flatMap(hunk)].join('\n')
}

describe('diffCut', () => {
  test('a diff under 50 lines is left to the other cuts', () => {
    const short = F.GIT_DIFF_40_FILES.split('\n').slice(0, 49).join('\n')
    expect(diffCut(short, SAVED, { chars: 2000, lines: 40 }, OPTS)).toBeUndefined()
    expect(diffCut(F.GIT_DIFF_40_FILES.split('\n').slice(0, 50).join('\n'), SAVED, { chars: 2000, lines: 40 }, OPTS)).toBeDefined()
  })

  test('text with no hunk is no diff', () => {
    expect(diffCut(range(80).map(i => `line ${i}`).join('\n'), SAVED, BARS, OPTS)).toBeUndefined()
  })

  test('the note names the line counts and the saved file', () => {
    const cut = diffCut(F.GIT_DIFF_40_FILES, SAVED, WIDE, OPTS)!
    const [note] = cut.split('\n')
    const m = NOTE.exec(note!)
    expect(m).not.toBeNull()
    expect(Number(m![1])).toBe(cut.split('\n').length - 1)
    expect(Number(m![2])).toBe(F.GIT_DIFF_40_FILES.split('\n').length)
    expect(m![3]).toBe(SAVED)
  })

  test('within the bars: every file header, every hunk header and every +/- line, 2 context lines each side', () => {
    const input = F.GIT_DIFF_40_FILES.split('\n')
    const body = bodyOf(diffCut(F.GIT_DIFF_40_FILES, SAVED, WIDE, OPTS))
    expect(body.filter(line => line.startsWith('diff --git '))).toEqual(input.filter(line => line.startsWith('diff --git ')))
    expect(body.filter(line => line.startsWith('@@'))).toEqual(input.filter(line => line.startsWith('@@')))
    expect(changes(body)).toEqual(changes(input))
    expect(body).toContain('Binary files a/assets/logo.png and b/assets/logo.png differ')
    expect(body.length).toBeLessThan(input.length)
    const sides = edges(body)
    expect(sides.length).toBe(input.filter(line => line.startsWith('@@')).length)
    expect(sides.every(([before, after]) => before <= 2 && after <= 2)).toBe(true)
    expect(sides.some(([before, after]) => before === 2 && after === 2)).toBe(true)
  })

  test('the diffContext row sets the context kept on each side', () => {
    for (const diffContext of [0, 1, 3]) {
      const body = bodyOf(diffCut(F.GIT_DIFF_40_FILES, SAVED, WIDE, { ...OPTS, diffContext }))
      expect(edges(body).every(([before, after]) => before <= diffContext && after <= diffContext)).toBe(true)
      expect(changes(body)).toEqual(changes(F.GIT_DIFF_40_FILES.split('\n')))
    }
    // The fixture's hunks carry 3 context lines each side, so 3 keeps the whole patch.
    expect(bodyOf(diffCut(F.GIT_DIFF_40_FILES, SAVED, WIDE, { ...OPTS, diffContext: 3 }))).toEqual(F.GIT_DIFF_40_FILES.split('\n'))
  })

  test('over the bars: the 20 heaviest files in diff order, the rest listed with +a −b', () => {
    const cut = diffCut(F.GIT_DIFF_40_FILES, SAVED, BARS, OPTS)
    expect(diffCut(F.GIT_DIFF_40_FILES, SAVED, BARS, OPTS)).toBe(cut)
    const body = bodyOf(cut)
    const kept = body.filter(line => line.startsWith('diff --git ')).map(line => Number(/module(\d+)/.exec(line)![1]))
    // File 0 has 12 hunks; then files with 4 hunks (f % 4 = 3), 3 hunks (f % 4 = 2) and the first with 2.
    expect(kept).toEqual([0, 1, ...range(36).filter(f => f % 4 === 2 || f % 4 === 3)])
    const rest = range(40).filter(f => !kept.includes(f))
    const listed = body.slice(body.indexOf(`… ${rest.length} more files not shown (+added −deleted):`) + 1)
    expect(listed.length).toBe(20)
    expect(listed).toContain('assets/logo.png +0 −0')
    expect(listed).toContain('src/module38/index.ts +4 −0')
    expect(listed).toContain('src/module39/index.ts +0 −3')
    expect(listed).toContain('src/module04/index.ts +2 −1')
    expect(listed.filter(line => line.startsWith('src/module')).length).toBe(19)
  })

  test('over the bars: at most 10 hunks of a file keep their body; the others keep their @@ line', () => {
    const body = bodyOf(diffCut(F.GIT_DIFF_40_FILES, SAVED, BARS, OPTS))
    const file0 = body.slice(0, body.findIndex((line, i) => i > 0 && line.startsWith('diff --git ')))
    const headers = file0.filter(line => line.startsWith('@@'))
    expect(headers.length).toBe(12)
    const omitted = headers.filter(line => line.endsWith('(hunk omitted, 9 lines)'))
    expect(omitted.length).toBe(2)
    expect(headers[0]).not.toContain('omitted')
    expect(headers[11]).not.toContain('omitted')
    expect(edges(body).every(([before, after]) => before <= 2 && after <= 2)).toBe(true)
  })

  test('the hunk cap keeps the first, the last and the top-scored hunks', () => {
    const text = oneFile(12, 10)
    const body = bodyOf(diffCut(text, SAVED, { chars: 2000, lines: 40 }, OPTS))
    const headers = body.filter(line => line.startsWith('@@'))
    expect(headers.length).toBe(12)
    // The error hunk (10) outscores the equal ones, which keep diff order: 1-7 stay, 8 and 9 go.
    expect(headers.map((line, h) => (line.includes('(hunk omitted, 6 lines)') ? h : -1)).filter(h => h >= 0)).toEqual([8, 9])
    expect(body).toContain("+  throw new Error('boom')")
    expect(body).toContain('+  return b0')
    expect(body).toContain('+  return b11')
    expect(body).not.toContain('+  return b8')
  })

  test('every line passes lineClip, so a minified change fits the bars (0 keeps it whole)', () => {
    const wide = 'x'.repeat(50_000)
    const text = [
      'diff --git a/app.min.js b/app.min.js', 'index 1111111..2222222 100644', '--- a/app.min.js', '+++ b/app.min.js', '@@ -1,49 +1,49 @@',
      ...range(24).map(i => ` keep ${i}`), `-${wide}a`, `+${wide}b`, ...range(24).map(i => ` tail ${i}`),
    ].join('\n')
    const cut = diffCut(text, SAVED, BARS, OPTS)!
    expect(cut.length).toBeLessThanOrEqual(BARS.chars)
    expect(bodyOf(cut).every(line => line.length <= OPTS.lineClip + ' [… line cut]'.length)).toBe(true)
    expect(bodyOf(cut)).toContain(`-${'x'.repeat(OPTS.lineClip - 1)} [… line cut]`)
    expect(bodyOf(cut)).toContain(`+${'x'.repeat(OPTS.lineClip - 1)} [… line cut]`)
    expect(bodyOf(diffCut(text, SAVED, WIDE, { ...OPTS, lineClip: 0 }))).toContain(`+${wide}b`)
  })

  test('a small lineClip leaves every file and hunk header whole, so the diff still parses', () => {
    const small = { ...OPTS, lineClip: 12 }
    const header = (line: string) => line.startsWith('diff --git') || line.startsWith('@@')
    const body = bodyOf(diffCut(F.GIT_DIFF_40_FILES, SAVED, WIDE, small))
    expect(body.filter(header)).toEqual(F.GIT_DIFF_40_FILES.split('\n').filter(header))
    const bodyLines = body.filter(line => /^[+-](?!\+\+ |-- )/.test(line))
    expect(bodyLines.some(line => line.endsWith(' [… line cut]'))).toBe(true)
    expect(bodyLines.every(line => line.length <= 12 + ' [… line cut]'.length)).toBe(true)
    // Capped: an omitted hunk's marker follows its whole @@ line.
    const capped = bodyOf(diffCut(oneFile(300, 10), SAVED, BARS, small)).filter(line => line.startsWith('@@'))
    expect(capped.length).toBe(300)
    expect(capped.filter(line => /^@@ -\d+,6 \+\d+,6 @@ function f\d+\(\) \{ \(hunk omitted, 6 lines\)$/.test(line)).length).toBe(290)
  })

  test('over the chars bar every hunk header stays: the capped cut is not fitted to the bars', () => {
    const cut = diffCut(oneFile(300, 10), SAVED, BARS, OPTS)!
    expect(cut.length).toBeGreaterThan(BARS.chars)
    const headers = bodyOf(cut).filter(line => line.startsWith('@@'))
    expect(headers.length).toBe(300)
    expect(headers.filter(line => line.endsWith('(hunk omitted, 6 lines)')).length).toBe(290)
    // One new file of 3000 lines: the caps drop nothing, so the cut is the input whole (the router's minGain decides).
    const added = range(3000).map(i => `+line ${i}`)
    const text = ['diff --git a/new.txt b/new.txt', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1,3000 @@', ...added].join('\n')
    expect(bodyOf(diffCut(text, SAVED, BARS, OPTS))).toEqual(text.split('\n'))
  })

  test('text around the files stays as it is: a commit header, a log between commits, a no-newline marker', () => {
    const commit = (c: number) => [`commit ${String(c).repeat(40)}`, 'Author: A Person <a@example.com>', '', `    change ${c}`, '']
    const file = (c: number) => [
      `diff --git a/f${c}.txt b/f${c}.txt`, `--- a/f${c}.txt`, `+++ b/f${c}.txt`, `@@ -1,24 +1,24 @@`,
      ...range(10).map(i => ` keep ${i}`), '-old', '\\ No newline at end of file', '+new', ...range(10).map(i => ` tail ${i}`), '',
    ]
    const text = [...commit(1), ...file(1), ...commit(2), ...file(2)].join('\n')
    const body = bodyOf(diffCut(text, SAVED, WIDE, OPTS))
    for (const line of [...commit(1), ...commit(2)].filter(line => line !== '')) expect(body).toContain(line)
    expect(body.indexOf('    change 2')).toBeGreaterThan(body.indexOf('+new'))
    expect(body.filter(line => line === '\\ No newline at end of file').length).toBe(2)
    expect(body).not.toContain(' keep 0')
    expect(body).toContain(' keep 8')
  })
})
