import type { Register } from 'claude-code'

import { registerCommand } from './command'
import { registerEntry } from './entry'
import { registerFetch } from './fetchflow'
import { registerFlow } from './flow'

export const register: Register = on => {
  registerFlow(on)
  registerCommand(on)
  registerFetch(on)
  registerEntry(on)
}
