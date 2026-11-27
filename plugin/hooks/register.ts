import type { Register } from 'claude-code'

import { registerCommand } from './command'
import { registerFlow } from './flow'

export const register: Register = on => {
  registerFlow(on)
  registerCommand(on)
}
