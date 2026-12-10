import type { Register } from 'claude-code'

import { registerAlias } from './alias'
import { registerColdGuard } from './coldguard'
import { registerCommand } from './command'
import { registerEntry } from './entry'
import { registerFetch } from './fetchflow'
import { registerFlow } from './flow'
import { registerLoopHandoff } from './handoff/hook'
import { registerPanel } from './panel'
import { registerShorten } from './shorten/hook'

export const register: Register = on => {
  registerColdGuard(on)
  registerFlow(on)
  registerCommand(on)
  registerFetch(on)
  registerEntry(on)
  registerAlias(on)
  registerLoopHandoff(on)
  registerShorten(on)
  registerPanel(on)
}
