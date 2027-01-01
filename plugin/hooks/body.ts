import type { StoredRun } from '../types'

export type Block = { type: string; [key: string]: unknown }
export type BodyMessage = { role: string; content: string | Block[]; [key: string]: unknown }
export type Body = { messages: BodyMessage[]; [key: string]: unknown }
/** Message indexes, end exclusive. */
export type Span = { start: number; end: number }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseBody(text: string): Body | undefined {
  try {
    const body: unknown = JSON.parse(text)
    if (isObject(body) && Array.isArray(body.messages) && body.messages.every(m =>
      isObject(m) && typeof m.role === 'string' && (typeof m.content === 'string' || Array.isArray(m.content)))) {
      return body as Body
    }
  } catch {
    return undefined
  }
}

export function bodyKind(body: Body, agent?: string): 'main' | 'other' | 'unknown' {
  if (agent !== undefined) return 'other'
  const first: unknown = Array.isArray(body.system) ? body.system[0] : undefined
  const line = isObject(first) && typeof first.text === 'string' ? first.text : ''
  if (line.includes('cc_is_subagent') || Object.hasOwn(body, 'fallbacks')) return 'other'
  return line.includes('cc_turn_origin=') ? 'main' : 'unknown'
}

/** A main-loop step's key: its assistant message count, and its last user message by tool result ids, or else by the text outside reminders. The engine moves reminders to system messages on the wire, so both are left out. A side request adds its own user message, so it never has a step's key. Undefined before the first answer. */
export function tailKey(messages: readonly { role: string; content: unknown }[]): string | undefined {
  const assistants = messages.filter(message => message.role === 'assistant').length
  const user = messages.filter(message => message.role === 'user').at(-1)
  if (!assistants || !user) return undefined
  const blocks: unknown[] = typeof user.content === 'string' ? [{ type: 'text', text: user.content }] : Array.isArray(user.content) ? user.content : []
  const ids = blocks.flatMap(block => isObject(block) && block.type === 'tool_result' ? [String(block.tool_use_id)] : [])
  const text = blocks.flatMap(block => isObject(block) && block.type === 'text' && typeof block.text === 'string' && !block.text.startsWith('<system-reminder>') ? [block.text] : [])
  return JSON.stringify([assistants, ids, ids.length ? [] : text])
}

/** A subagent's own model request. A compaction body has no `cc_turn_origin` in its first line, or carries `fallbacks`. */
export function isSubagent(body: Body, agent?: string): boolean {
  return bodyKind(body, agent) === 'other' && !Object.hasOwn(body, 'fallbacks')
}

export function blocksOf(m: BodyMessage): Block[] {
  return typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content
}

export function toolIds(messages: BodyMessage[]): string[] {
  const ids: string[] = []
  for (const { content } of messages) {
    if (!Array.isArray(content)) continue
    for (const block of content) if (block?.type === 'tool_use' && typeof block.id === 'string') ids.push(block.id)
  }
  return ids
}

export function isToolMessage(m: BodyMessage): boolean {
  const type = m.role === 'assistant' ? 'tool_use' : m.role === 'user' ? 'tool_result' : undefined
  return type !== undefined && blocksOf(m).some(b => b?.type === type)
}

/** The call message at `at` has every result of it in the next message: the form in which the first call of a body stays. */
export function hasResults(messages: readonly BodyMessage[], at: number): boolean {
  const next = messages[at + 1]
  return next?.role === 'user' && isToolMessage(next)
    && blocksOf(messages[at]!).every(b => b?.type !== 'tool_use' || blocksOf(next).some(r => r?.type === 'tool_result' && r.tool_use_id === b.id))
}

// A system message written again costs its size times the write price less the read price (1.9); a kept call costs its size times the read price (0.1) on each of about 50 later requests.
const KEEP_CALL_RATIO = 3

/** The run that starts at `at` keeps its first call, with the note in the result: the first call of the body, or a call behind system messages much larger than it, such as the files and skills a compaction restores. A user note must stand before those messages, so each jump would write them again. */
export function keepsCall(messages: readonly BodyMessage[], at: number): boolean {
  if (!hasResults(messages, at)) return false
  if (messages.findIndex(m => m.role === 'assistant') === at) return true
  let lead = at
  while (lead > 0 && messages[lead - 1]!.role === 'system') lead--
  return lead < at && estimate(messages, { start: lead, end: at }) >= KEEP_CALL_RATIO * estimate(messages, { start: at, end: at + 1 })
}

/** A system message is no place for a mark: the API can miss the entry there once the message after it changes. A call that the jump keeps stays, so the mark before it stands; any other first run gets a user note before those system messages. */
export function settled(messages: readonly BodyMessage[], at: number): number {
  if (keepsCall(messages, at + 1)) return at
  while (at > 0 && messages[at]?.role === 'system') at--
  return at
}

export function isRider(m: BodyMessage): boolean {
  if (m.role === 'system') return true
  if (m.role !== 'user') return false
  const blocks = blocksOf(m)
  return blocks.length > 0 && blocks.every(b =>
    b?.type === 'text' && typeof b.text === 'string' && b.text.trimStart().startsWith('<system-reminder>'))
}

function isThinking(type: string | undefined): boolean {
  return type === 'thinking' || type === 'redacted_thinking'
}

export function startsWithThinking(m: BodyMessage): boolean {
  return m.role === 'assistant' && isThinking(blocksOf(m)[0]?.type)
}

export function turnsOf(messages: readonly BodyMessage[], notes: ReadonlySet<number>): Span[] {
  const turns: Span[] = []
  let start: number | undefined
  for (const [i, m] of messages.entries()) {
    if (m.role !== 'user' || notes.has(i) || isToolMessage(m) || isRider(m)) continue
    if (start !== undefined) turns.push({ start, end: i })
    start = i
  }
  if (start !== undefined) turns.push({ start, end: messages.length })
  return turns
}

export function isFinished(messages: readonly BodyMessage[], turn: Span): boolean {
  for (let i = turn.end - 1; i >= turn.start; i--) {
    const m = messages[i]!
    if (isRider(m)) continue
    return m.role === 'assistant' && !isToolMessage(m) && blocksOf(m).some(b =>
      b?.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '')
  }
  return false
}

export function isFresh(messages: readonly BodyMessage[], turn: Span): boolean {
  return messages.slice(turn.start + 1, turn.end).every(isRider)
}

export function excludedTools(body: Body): Set<string> | undefined {
  const management = body.context_management
  if (!isObject(management) || !Array.isArray(management.edits)) return
  return new Set(management.edits.flatMap(edit => isObject(edit) && Array.isArray(edit.exclude_tools)
    ? edit.exclude_tools.filter((name): name is string => typeof name === 'string') : []))
}

function isPairedRun(messages: readonly BodyMessage[], span: Span, excluded?: ReadonlySet<string>): boolean {
  const calls = new Set<string>()
  const results = new Set<string>()
  for (let i = span.start; i < span.end; i++) {
    const m = messages[i]!
    if (isRider(m)) continue
    if (!isToolMessage(m)) return false
    for (const b of blocksOf(m)) {
      if (b?.type === 'text') continue
      if (m.role === 'assistant') {
        if (isThinking(b?.type)) continue
        if (b?.type !== 'tool_use' || typeof b.id !== 'string') return false
        // A tool name, or the id of a call whose result stays.
        if ((typeof b.name === 'string' && excluded?.has(b.name)) || excluded?.has(b.id)) return false
        calls.add(b.id)
      } else {
        if (b?.type !== 'tool_result' || typeof b.tool_use_id !== 'string') return false
        if (Array.isArray(b.content) && b.content.some(part => part?.type === 'tool_reference')) return false
        results.add(b.tool_use_id)
      }
    }
  }
  return calls.size === results.size && [...calls].every(id => results.has(id))
}

export function runsIn(messages: readonly BodyMessage[], span: Span, notes: ReadonlySet<number>, excluded?: ReadonlySet<string>): Span[] {
  const runs: Span[] = []
  for (let i = span.start; i < span.end;) {
    const m = messages[i]!
    if (notes.has(i) || m.role !== 'assistant' || !isToolMessage(m)) {
      i++
      continue
    }
    const start = i++
    let end = start
    for (; i < span.end && !notes.has(i); i++) {
      const next = messages[i]!
      if (isRider(next)) {
        if (end === i) end++
      } else if (!isToolMessage(next)) {
        break
      } else if (next.role === 'user') {
        end = i + 1
      }
    }
    if (end > start && isPairedRun(messages, { start, end }, excluded)) runs.push({ start, end })
  }
  return runs
}

export function runIndex(messages: readonly BodyMessage[]) {
  const calls = new Map<string, number>(), results = new Map<string, number>()
  for (const [i, m] of messages.entries()) {
    if (!Array.isArray(m.content)) continue
    for (const b of m.content) {
      if (m.role === 'assistant' && b?.type === 'tool_use' && typeof b.id === 'string' && !calls.has(b.id)) calls.set(b.id, i)
      if (m.role === 'user' && b?.type === 'tool_result' && typeof b.tool_use_id === 'string' && !results.has(b.tool_use_id)) results.set(b.tool_use_id, i)
    }
  }
  return { calls, results }
}

export function findRun(messages: readonly BodyMessage[], first: string, last: string, index = runIndex(messages)): Span | undefined {
  const start = index.calls.get(first), lastCall = index.calls.get(last)
  if (start === undefined || lastCall === undefined || lastCall < start) return
  let end = lastCall + 1
  for (const id of toolIds(messages.slice(start, end))) {
    const result = index.results.get(id)
    if (result === undefined || result < index.calls.get(id)!) return
    end = Math.max(end, result + 1)
  }
  while (end < messages.length && isRider(messages[end]!)) end++
  if (isPairedRun(messages, { start, end })) return { start, end }
}

/** The span of each stored run, undefined for one that does not match. A resume can lose the last calls of a run: it then ends at the last of its ids that the body holds. */
export function storedSpans(messages: readonly BodyMessage[], runs: readonly StoredRun[], index = runIndex(messages)): (Span | undefined)[] {
  return runs.map(run => {
    const { first, last, ids } = run
    if (index.calls.has(last)) return findRun(messages, first, last, index)
    if (!ids) return spanToNext(messages, run, runs, index)
    const end = ids.findLast(id => index.calls.has(id))
    return end === undefined ? undefined : findRun(messages, first, end, index)
  })
}

/** A run with no ids and a lost last call ends at the last complete call before the next stored run, if no user prompt stands between them and its note counts that many calls: a call that no note names would be lost to the model.
 * shortcut: the note gives a count and no ids, so a lost call leaves room for 1 foreign call; drop this path when no session holds a run from before 0.6.75. */
function spanToNext(messages: readonly BodyMessage[], { first, note }: StoredRun, runs: readonly StoredRun[], index: ReturnType<typeof runIndex>): Span | undefined {
  const start = index.calls.get(first)
  if (start === undefined) return
  const next = Math.min(...runs.map(run => index.calls.get(run.first) ?? -1).filter(at => at > start))
  if (next === Infinity) return
  const gap = messages.slice(start, next)
  if (gap.some(m => m.role === 'user' && !isToolMessage(m) && !isRider(m))) return
  const end = toolIds(gap).findLast(id => (index.results.get(id) ?? Infinity) < next)
  const span = end === undefined ? undefined : findRun(messages, first, end, index)
  const noted = Number(/^\[contextmon prune: (\d+) tool calls? ran here,/m.exec(note)?.[1] ?? 0)
  return span && span.end <= next && toolIds(messages.slice(span.start, span.end)).length <= noted ? span : undefined
}

export function keptBlocks(messages: readonly BodyMessage[], run: Span): Block[] {
  return messages.slice(run.start, run.end).filter(m => m.role === 'user' && isToolMessage(m))
    .flatMap(m => blocksOf(m).filter(b => b?.type === 'text').map(b => ({ type: 'text', text: b.text })))
}

export function estimate(messages: readonly BodyMessage[], span: Span): number {
  return bodyTokens(messages.slice(span.start, span.end).map(m => JSON.stringify(m)).join(''))
}

export function estimateChars(chars: number): number {
  return Math.ceil(chars / 2.6)
}

// An image counts as about 1600 tokens: its base64 length says nothing of its tokens.
export const IMAGE_TOKENS = 1600

/** The tokens of a request body, estimated from its length with each base64 image as IMAGE_TOKENS. */
export function bodyTokens(text: string): number {
  let images = 0
  const rest = text.replace(/"data":"[A-Za-z0-9+/=]{256,}"/g, () => (images++, '""'))
  return estimateChars(rest.length) + IMAGE_TOKENS * images
}

function hasMark(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, 'cache_control')
}

function marksIn(value: unknown): number {
  return Array.isArray(value) ? value.filter(hasMark).length : 0
}

export function countMarks(body: Body): number {
  return Number(hasMark(body)) + marksIn(body.system) + marksIn(body.tools)
    + body.messages.reduce((count, m) => count + marksIn(blocksOf(m)), 0)
}

export function engineMark(body: Body): unknown {
  let mark: unknown
  function inspect(block: unknown): boolean {
    if (!isObject(block) || !hasMark(block)) return false
    mark = block.cache_control
    return isObject(mark) && mark.ttl === '1h'
  }
  if (inspect(body)) return mark
  for (const blocks of [body.tools, body.system]) if (Array.isArray(blocks) && blocks.some(inspect)) return mark
  for (const m of body.messages) if (Array.isArray(m.content) && m.content.some(inspect)) return mark
  return mark
}

function isMarkable(b: Block): boolean {
  return typeof b?.type === 'string' && !isThinking(b.type) && !(b.type === 'text' && b.text === '')
}

export function markTarget(messages: readonly BodyMessage[], index: number): number | undefined {
  for (let i = Math.min(index, messages.length - 1); i >= 0; i--) {
    const content = messages[i]?.content
    if (Array.isArray(content) ? content.some(isMarkable) : content !== '' && content !== undefined) return i
  }
}

export function setMark(messages: BodyMessage[], index: number, mark: unknown, body?: Body): number | undefined {
  const i = markTarget(messages, index)
  if (i === undefined) return undefined
  const m = messages[i]!
  const content = blocksOf(m).slice()
  const j = content.findLastIndex(isMarkable)
  // A scope shares a system block between accounts: a message takes the mark without it.
  if (isObject(mark) && 'scope' in mark) mark = Object.fromEntries(Object.entries(mark).filter(([key]) => key !== 'scope'))
  if (isObject(mark) && mark.ttl === '1h') {
    const short = (b: unknown) => isObject(b) && isObject(b.cache_control) && b.cache_control.ttl !== '1h'
    if ([body?.tools, body?.system].some(bs => Array.isArray(bs) && bs.some(short)) ||
        messages.slice(0, i).some(m => Array.isArray(m.content) && m.content.some(short)) || content.slice(0, j).some(short)) {
      mark = { ...mark, ttl: '5m' }
    }
  }
  content[j] = { ...content[j]!, cache_control: mark }
  messages[i] = { ...m, content }
  return i
}

function withoutFirstMark(blocks: Block[]): Block[] | undefined {
  const i = blocks.findIndex(hasMark)
  if (i < 0) return
  const { cache_control: _, ...block } = blocks[i]!
  return blocks.with(i, block)
}

/** Make room for the ahead mark without leaving the tail uncached. */
export function dropFirstMark(body: Body, messages: BodyMessage[]): Body {
  for (const key of ['tools', 'system']) {
    const blocks = body[key]
    const rest = Array.isArray(blocks) && withoutFirstMark(blocks)
    if (rest) return { ...body, [key]: rest }
  }
  if (messages.reduce((n, m) => n + marksIn(m.content), 0) > 1) {
    for (const [i, m] of messages.entries()) {
      const content = Array.isArray(m.content) && withoutFirstMark(m.content)
      if (content) {
        messages[i] = { ...m, content }
        break
      }
    }
  }
  return body
}

export function shapeOf(body: Body): { keys: string; roles: string; riders: string; blocks: string; marks: string; model: string; tools: string; system: string } {
  let roles = ''
  let riders = 0
  let chars = 0
  const blocks = new Map<string, number>()
  const marks = [`s${marksIn(body.system)}`, `t${marksIn(body.tools)}`]
  for (const [i, m] of body.messages.entries()) {
    const rider = isRider(m)
    if (rider) {
      riders++
      chars += JSON.stringify(m).length
    }
    if (m.role === 'system') roles += 's'
    else if (m.role === 'user') roles += rider ? 'm' : isToolMessage(m) ? 'r' : 'u'
    else if (m.role === 'assistant') roles += isToolMessage(m) ? (startsWithThinking(m) ? 'k' : 'c') : 'a'
    else roles += '?'
    for (const [j, b] of blocksOf(m).entries()) {
      if (typeof b?.type === 'string') blocks.set(b.type, (blocks.get(b.type) ?? 0) + 1)
      if (hasMark(b)) marks.push(`${i}.${j}`)
    }
  }
  return {
    keys: Object.keys(body).sort().join(','),
    roles,
    riders: `${riders}/${chars}`,
    blocks: [...blocks.keys()].sort().map(type => `${type}:${blocks.get(type)}`).join(','),
    marks: marks.join(','),
    model: typeof body.model === 'string' ? body.model : '-',
    tools: Array.isArray(body.tools) ? String(body.tools.length) : '-',
    system: Array.isArray(body.system) ? String(body.system.length) : typeof body.system === 'string' ? 'str' : '-',
  }
}
