import { app, shell } from 'electron'
import { existsSync, rmSync } from 'fs'
import { join } from 'path'
import { refLabel, sourceAddress, sourceName } from './source-url'
import type { App, Branch } from './types'

/**
 * A desktop shortcut that opens one branch directly, for the tester who follows it.
 * Windows only: Electron has no shortcut API elsewhere.
 */
export function shortcutPath(application: App, branch: Branch): string {
  const name = `${application.name} - ${refLabel(branch)}`.replace(/[<>:"/\\|?*]+/g, '-')
  return join(app.getPath('desktop'), `${name}.lnk`)
}

export function hasShortcut(application: App, branch: Branch): boolean {
  return process.platform === 'win32' && existsSync(shortcutPath(application, branch))
}

/** Also when the branch or its application is removed: a shortcut left behind would start nothing. */
export function removeShortcut(application: App, branch: Branch): void {
  if (process.platform === 'win32') rmSync(shortcutPath(application, branch), { force: true })
}

export function createShortcut(application: App, branch: Branch): string {
  if (process.platform !== 'win32') throw new Error('Desktop shortcuts are only available on Windows.')

  const path = shortcutPath(application, branch)
  // A folder may hold spaces.
  const address = sourceAddress(branch)
  const start = /\s/.test(address) ? `"--start=${address}"` : `--start=${address}`
  // Unpackaged, the Electron binary needs the application folder before its arguments.
  const args = app.isPackaged ? start : `"${app.getAppPath()}" ${start}`

  const written = shell.writeShortcutLink(path, 'create', {
    target: process.execPath,
    args,
    description: `${application.name} · ${sourceName(branch)} · ${refLabel(branch)}`,
    // Unpackaged, the executable is Electron's and carries its logo: TryMyDev's icon file instead.
    icon: app.isPackaged ? process.execPath : join(app.getAppPath(), 'resources', 'icon.ico'),
    iconIndex: 0
  })
  if (!written) throw new Error(`Could not create the shortcut ${path}.`)
  return path
}
