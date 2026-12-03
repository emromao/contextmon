import { bodyKind, parseBody } from './body'

/** The request text with the last unscoped system cache mark moved to the instruction block; undefined when the request does not fit. */
export function moveStartMark(text: string): string | undefined {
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
  return JSON.stringify(body)
}
