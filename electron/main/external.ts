import { AGENT_PORT, claudeCommand } from './agent'
import { PRODUCT } from './types'

/**
 * External AI: what to paste into each MCP client so it reaches TryMyDev's agent access, and the
 * sentence to tell it. The configurations hold the token: they go from the main process to the
 * clipboard, never to the window.
 */

export type ClientId = 'claude-code' | 'codex' | 'claude-desktop' | 'cursor' | 'vscode' | 'gemini' | 'lmstudio' | 'other'

export interface ExternalClient {
  id: ClientId
  label: string
  /** Where the copied text goes, said to the tester. */
  where: string
}

export const CLIENTS: ExternalClient[] = [
  { id: 'claude-code', label: 'Claude Code', where: 'Run the copied command once in a terminal.' },
  { id: 'codex', label: 'Codex', where: 'Merge the copied block into ~/.codex/config.toml, then restart Codex.' },
  {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    where:
      'Settings → Developer → Edit Config, merge the copied block into claude_desktop_config.json, then restart Claude Desktop. It needs Node.js: Claude Desktop reaches local servers through mcp-remote.'
  },
  { id: 'cursor', label: 'Cursor', where: 'Merge the copied block into ~/.cursor/mcp.json (Settings → MCP → Add new global MCP server).' },
  { id: 'vscode', label: 'VS Code (Copilot)', where: 'Merge the copied block into .vscode/mcp.json, or run "MCP: Open User Configuration".' },
  { id: 'gemini', label: 'Gemini CLI', where: 'Merge the copied block into ~/.gemini/settings.json.' },
  { id: 'lmstudio', label: 'LM Studio', where: 'Program → Install → Edit mcp.json, and merge the copied block.' },
  { id: 'other', label: 'Another MCP client', where: 'Give your client this address and header — it must speak MCP over HTTP (streamable).' }
]

const name = PRODUCT.name.toLowerCase()
/** Read when asked: agent.ts imports this module, and its constants are not set yet while it loads. */
const address = (): string => `http://127.0.0.1:${AGENT_PORT}/mcp`
const json = (value: unknown): string => JSON.stringify(value, null, 2)

/** The text to paste into a client, with the token. */
export function clientConfig(id: ClientId, token: string): string {
  const url = address()
  const headers = { Authorization: `Bearer ${token}` }
  switch (id) {
    case 'claude-code':
      return claudeCommand(token)
    case 'codex':
      return [`[mcp_servers.${name}]`, `url = ${JSON.stringify(url)}`, `http_headers = { Authorization = ${JSON.stringify(headers.Authorization)} }`].join('\n')
    case 'claude-desktop':
      // "Bearer <token>" holds a space, which npx splits on Windows: mcp-remote reads it from its environment.
      return json({
        mcpServers: {
          [name]: {
            command: 'npx',
            args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH_HEADER}'],
            env: { AUTH_HEADER: `Bearer ${token}` }
          }
        }
      })
    case 'cursor':
    case 'lmstudio':
      return json({ mcpServers: { [name]: { url, headers } } })
    case 'vscode':
      return json({ servers: { [name]: { type: 'http', url, headers } } })
    case 'gemini':
      return json({ mcpServers: { [name]: { httpUrl: url, headers } } })
    case 'other':
      return `URL: ${url}\nHeader: Authorization: Bearer ${token}`
    default:
      throw new Error(`Unknown client: ${String(id)}`)
  }
}

export const isClient = (id: unknown): id is ClientId => CLIENTS.some((client) => client.id === id)

/** How to test, for an agent that sees only the window. */
function testerMethod(): string[] {
  return [
    'Method:',
    '1. Read the window and work out what the application is for. Plan the scenarios a real user would go through toward the mission.',
    '2. Normal use first, then edge cases: empty fields, very long text, wrong values, cancelling, going back, reloading, double clicks.',
    '3. After each action, check the window shows what a user would expect, and look at errors: console errors, crashes and failed network requests are bugs even when the page looks fine. A message saying something failed is a bug.',
    '4. Record every scenario you verify with check — passed, failed, or blocked when it could not be tested.',
    '5. Whenever something is wrong — an error message, a crash, nothing happening, a wrong result, a broken layout, a dead button — report it at once with report: a one-line title, numbered steps to reproduce it from the start, what you expected, what happened, and its severity.',
    '6. Never repeat the same action more than twice: when stuck, try something else.',
    '7. When the mission is covered, or nothing is left to try, call finish_report with your conclusion and what you could not test, then tell me the verdict and where the report is.'
  ]
}

/**
 * What the tester tells the AI. The black box is asked for, not enforced: an agent that also has
 * the project's files could read them.
 */
export function testerPhrase(target: string, mission: string): string {
  return [
    `Use ${PRODUCT.name} to test ${target.trim() || '<paste the URL of the branch or pull request>'}${mission.trim() ? `: ${mission.trim()}` : ''}.`,
    `Test it as a person who never saw its source code: only through the ${PRODUCT.name} tools (open_branch, snapshot, screenshot, click, type, select, hover, press, scroll, navigate, upload, wait, errors, logs).`,
    'Do not read, search or open the project files.',
    ...testerMethod()
  ].join('\n')
}
