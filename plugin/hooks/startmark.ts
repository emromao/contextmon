import { bodyTokens } from './saved'
import { blocksOf, bodyKind, isSubagent, parseBody, type Body } from './body'

const MOVED = /^(?:# Output Style|# Language\b|Available agent types for the Agent tool:|The following skills are available)/
const SECTION = /^(?:# |The following (?:deferred tools|MCP servers|skills) |Available agent types )/
const SKILLS = 'The following skills are available'
const STYLE = '# Output Style'
// The level-1 headings that can follow the output style, as whole lines: `# Language Rules` is a heading of the style.
// shortcut: a style heading with exactly one of these names reads as the end of the style, upgrade when a style uses one.
const AFTER_STYLE = /^# (?:Language|MCP Server Instructions)(?:\n|$)/

/** The output style, language, agent list and skill list leave the first system message and become the last system block. Every other section stays: the tool lists and the MCP instructions differ between starts. An output style with a paragraph that starts with a level-1 heading of its own has no known end, so then every section stays. */
function moveSections(body: Body): void {
  const message = body.messages[1]
  if (message?.role !== 'system' || !Array.isArray(body.system)) return
  const blocks = blocksOf(message)
  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const move: string[] = [], stay: string[] = []
    let moving = false, list = false, skills = false, style = false, fence = ''
    for (const p of block.text.split('\n\n')) {
      // The skill list ends at the first paragraph that is no list item.
      if (list && !p.startsWith('- ')) moving = list = false
      // A paragraph inside a code fence starts no section.
      if (!fence && SECTION.test(p)) {
        if (style && p.startsWith('# ') && !AFTER_STYLE.test(p)) return
        style = p.startsWith(STYLE)
        moving = MOVED.test(p)
        list = p.startsWith(SKILLS)
        skills ||= list
      }
      // A fence closes at a line that starts with its own marker.
      for (const [, mark = ''] of p.matchAll(/^ {0,3}(```|~~~)/gm)) fence = !fence ? mark : mark === fence ? '' : fence
      ;(moving ? move : stay).push(p)
    }
    if (!move.length) continue
    if (!skills) return
    const rest = stay.join('\n\n')
    // The block keeps some text and its cache mark: with nothing else in it, the sections stay.
    if (!rest.trim()) return
    if (typeof message.content === 'string') message.content = rest
    else block.text = rest
    body.system.push({ type: 'text', text: move.join('\n\n') })
    return
  }
}

/** The request text with the last unscoped system cache mark moved to the instruction block, and with `sections` the start sections moved before it; undefined when the request does not fit. `side` also takes a copy of the main conversation, such as a compaction. */
export function moveStartMark(text: string, sections = false, side = false): string | undefined {
  const body = parseBody(text)
  if (!body || (bodyKind(body) !== 'main' && (!side || isSubagent(body))) || !Array.isArray(body.system)) return undefined
  const user = body.messages[0]
  const target = user?.role === 'user' && Array.isArray(user.content) ? user.content[0] : undefined
  if (target?.type !== 'text' || typeof target.text !== 'string' || !target.text.startsWith('<system-reminder>') || 'cache_control' in target) return undefined
  // A scoped mark is shared between accounts: it stays.
  const source = body.system.findLast(b => b?.cache_control && typeof b.cache_control === 'object' && !Array.isArray(b.cache_control) && !('scope' in b.cache_control))
  if (!source) return undefined
  target.cache_control = source.cache_control
  delete source.cache_control
  if (sections) moveSections(body)
  return JSON.stringify(body)
}

/** A subagent's request text with 1 more cache mark, on the last instruction block at the start of the first message, so the next run with the same instructions reads them from the cache. No text moves and every other mark stays; undefined when the request does not fit. */
export function markSubStart(text: string, agent?: string): string | undefined {
  const body = parseBody(text)
  if (!body || !isSubagent(body, agent) || !Array.isArray(body.system)) return undefined
  const user = body.messages[0]
  const blocks = user?.role === 'user' && Array.isArray(user.content) ? user.content : []
  let lead = 0
  while (blocks[lead]?.type === 'text' && typeof blocks[lead]!.text === 'string' && (blocks[lead]!.text as string).startsWith('<system-reminder>')) lead++
  const target = blocks[lead - 1]
  // The task text must follow: the mark of the block that ends the message is the engine's.
  if (!target || lead === blocks.length || 'cache_control' in target) return undefined
  const source = body.system.findLast(b => b?.cache_control && typeof b.cache_control === 'object' && !Array.isArray(b.cache_control) && !('scope' in b.cache_control))
  // The API takes 4 marks in 1 request; a quote inside a text is escaped, so only a real mark matches.
  if (!source || (text.match(/"cache_control":/g)?.length ?? 0) > 3) return undefined
  target.cache_control = source.cache_control
  return JSON.stringify(body)
}

export function startSizes(original: string, moved: string): { base: number; block: number; sections: number; fresh: boolean } | undefined {
  const before = parseBody(original), after = parseBody(moved)
  const first = after?.messages[0]?.content
  // The marked block ends the part a later start can read.
  const end = Array.isArray(first) ? first.findIndex(b => b && typeof b === 'object' && 'cache_control' in b) : -1
  if (!Array.isArray(before?.system) || !Array.isArray(after?.system) || !Array.isArray(first) || end < 0) return undefined
  const size = (part: unknown) => bodyTokens(JSON.stringify(part))
  const tools = before.tools === undefined ? 0 : size(before.tools)
  const base = tools + size(before.system)
  return { base, block: Math.max(0, tools + size(after.system) + first.slice(0, end + 1).reduce((sum, b) => sum + size(b), 0) - base), sections: after.system.length > before.system.length ? size(after.system.at(-1)) : 0, fresh: !after.messages.some(m => m.role === 'assistant') }
}
