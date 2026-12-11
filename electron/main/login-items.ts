import { execFile } from 'child_process'
import { join } from 'path'
import { promisify } from 'util'
import { appLog } from './applog'
import { rootDir, shortRoot } from './paths'

/**
 * A tested application may register itself to start with Windows (`app.setLoginItemSettings`):
 * Ferdium wrote the bare electron.exe of its checkout into the Run key, and an empty Electron
 * window opened at every log-in. Entries whose command lives in TryMyDev's folders are removed.
 */

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const execFileAsync = promisify(execFile)
const reg = (): string => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')

export interface RunEntry {
  name: string
  command: string
}

/** `reg query` output: `    <name>    REG_SZ    <command>` per value. */
export function parseRunEntries(output: string): RunEntry[] {
  const entries: RunEntry[] = []
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^ {4}(.+?) {4}REG_(?:EXPAND_)?SZ {4}(.*)$/)
    if (match) entries.push({ name: match[1], command: match[2] })
  }
  return entries
}

const folded = (path: string): string => path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()

/** Entries whose command starts a program inside one of `roots`. */
export function ownedEntries(entries: RunEntry[], roots: string[]): RunEntry[] {
  const prefixes = roots.map((root) => `${folded(root)}\\`)
  return entries.filter((entry) => {
    const command = folded(entry.command.trim().replace(/^"/, ''))
    return prefixes.some((prefix) => command.startsWith(prefix))
  })
}

/** Removes Run entries pointing into TryMyDev's folders. Windows only; never throws. */
export async function removeOwnLoginItems(roots: string[] = [shortRoot(), rootDir()]): Promise<string[]> {
  if (process.platform !== 'win32') return []
  try {
    const { stdout } = await execFileAsync(reg(), ['query', RUN_KEY], { windowsHide: true, timeout: 10_000 })
    const removed: string[] = []
    for (const entry of ownedEntries(parseRunEntries(stdout), roots)) {
      await execFileAsync(reg(), ['delete', RUN_KEY, '/v', entry.name, '/f'], { windowsHide: true, timeout: 10_000 })
      appLog(`[app] a tested application registered itself to start with Windows: "${entry.name}" removed (${entry.command})`)
      removed.push(entry.name)
    }
    return removed
  } catch (err) {
    appLog(`[app] checking startup entries failed: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}
