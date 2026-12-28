import type { Register } from 'claude-code'

import { registerAlias } from './alias'
import { registerColdGuard } from './coldguard'
import { registerCommand } from './command'
import { registerEntry } from './entry'
import { registerFetch } from './fetchflow'
import { registerFlow } from './flow'
import { registerLoopHandoff } from './handoff/hook'
import { registerPanel } from './panel'
import { registerPeerGuard } from './peerguard'
import { registerPictures } from './pictures'

export const register: Register = on => {
  registerColdGuard(on)
  registerPeerGuard(on)
  registerFlow(on)
  registerCommand(on)
  registerFetch(on)
  registerEntry(on)
  registerAlias(on)
  registerPictures(on)
  registerLoopHandoff(on)
  registerPanel(on)
}
