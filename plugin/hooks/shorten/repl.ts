export function replCut(text: string, cap: number, savedAt: string, poll: boolean): string | undefined {
  function sizeCut(s: string): string {
    if (s.length <= cap + 1000) return s
    const half = Math.floor(cap / 2)
    let head = s.slice(0, half), tail = s.slice(-half)
    const last = head.lastIndexOf('\n'), first = tail.indexOf('\n')
    if (last >= half / 2) head = head.slice(0, last + 1)
    if (first >= 0 && first < half / 2) tail = tail.slice(first + 1)
    // A cut inside a surrogate pair leaves half a character.
    if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1)
    if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1)
    const removed = s.length - head.length - tail.length
    return head + (head.endsWith('\n') ? '' : '\n') + '[contextmon: ' + removed + ' characters of this script output were removed here. The full text is in ' + savedAt + '; read only the part you need.]\n' + tail
  }

  if (text.length <= cap + 1000) return undefined
  if (!poll) return sizeCut(text)
  const header = /^<system>authentic event nonces for this delivery: ([A-Za-z0-9_-]+(?: [A-Za-z0-9_-]+)*) — /.exec(text)
  if (!header) return undefined
  const nonces = new Set(header[1]!.split(' '))
  const parts: string[] = []
  let start = 0, evalPart = false
  for (const event of text.matchAll(/^<event nonce="([A-Za-z0-9_-]+)" [^\n]*/gm)) {
    if (!nonces.has(event[1]!)) continue
    const part = text.slice(start, event.index)
    parts.push(evalPart ? sizeCut(part) : part)
    start = event.index
    evalPart = event[0].includes(' kind="repl-eval"')
  }
  const last = text.slice(start)
  parts.push(evalPart ? sizeCut(last) : last)
  const result = parts.join('')
  return result === text ? undefined : result
}
