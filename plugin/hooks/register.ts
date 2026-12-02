import type { Register } from 'claude-code'

import { registerCommand } from './command'
import { registerFetch } from './fetchflow'
import { registerFlow } from './flow'
import { registerPanel } from './panel'

export const register: Register = on => {
  registerFlow(on)
  registerCommand(on)
  registerFetch(on)
  registerPanel(on)
}
