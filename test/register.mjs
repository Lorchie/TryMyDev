import { registerHooks } from 'node:module'
import { resolve } from './hooks.mjs'

// In-thread hooks: `module.register()` is deprecated since Node 26.
registerHooks({ resolve })

// Unit tests never fetch and run OSV-Scanner: its own tests hand a fake one.
process.env.TRYMYDEV_NO_DEPENDENCY_SCAN = '1'

// The port of agent access belongs to the TryMyDev a developer may have open.
process.env.TRYMYDEV_AGENT_PORT = '47831'
