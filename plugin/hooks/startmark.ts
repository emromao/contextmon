import { blocksOf, bodyKind, parseBody, type Body } from './body'

const MOVED = /^(?:# Output Style|# Language\b|Available agent types for the Agent tool:|The following skills are available)/
const SECTION = /^(?:# |The following |Available agent types )/
const SKILLS = 'The following skills are available'

/** The output style, language, agent list and skill list leave the first system message and become the last system block. Every other section stays: the tool lists and the MCP instructions differ between starts. */
function moveSections(body: Body): void {
  const message = body.messages.find(m => m.role === 'system')
  if (!message || !Array.isArray(body.system)) return
  const blocks = blocksOf(message)
  for (const [i, block] of blocks.entries()) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const move: string[] = [], stay: string[] = []
    let moving = false, list = false, skills = false
    for (const p of block.text.split('\n\n')) {
      // The skill list ends at the first paragraph that is no list item.
      if (list && !p.startsWith('- ')) moving = list = false
      if (SECTION.test(p)) {
        moving = MOVED.test(p)
        list = p.startsWith(SKILLS)
        skills ||= list
      }
      ;(moving ? move : stay).push(p)
    }
    if (!move.length) continue
    if (!skills) return
    const rest = stay.join('\n\n')
    // A message must keep some text: with nothing else in it, the sections stay.
    if (!rest.trim() && !blocks.some((b, j) => j !== i && b?.type === 'text' && b.text)) return
    if (typeof message.content === 'string') message.content = rest
    else if (rest.trim()) block.text = rest
    else message.content.splice(i, 1)
    body.system.push({ type: 'text', text: move.join('\n\n') })
    return
  }
}

/** The request text with the last unscoped system cache mark moved to the instruction block, and with `sections` the start sections moved before it; undefined when the request does not fit. */
export function moveStartMark(text: string, sections = false): string | undefined {
  const body = parseBody(text)
  if (!body || bodyKind(body) !== 'main' || !Array.isArray(body.system)) return undefined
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
