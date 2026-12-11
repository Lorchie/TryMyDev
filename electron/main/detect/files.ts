/** Reading a checkout during detection: before approval, from a stranger, in the process drawing the window. */
import { type Dirent, readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'

export interface PackageJson {
  name?: string
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  engines?: { node?: string; pnpm?: string; yarn?: string }
  devEngines?: { runtime?: unknown; packageManager?: unknown }
  workspaces?: string[] | { packages?: string[] }
  packageManager?: string
}

/** A folder's entries: none when it is missing or unreadable. */
export function listDir(checkout: string, dir = ''): Dirent[] {
  try {
    return readdirSync(join(checkout, dir), { withFileTypes: true })
  } catch {
    return []
  }
}

/** What a package depends on, to run or to build alike. */
export const depsOf = (pkg: PackageJson | undefined): Record<string, string> => ({ ...pkg?.dependencies, ...pkg?.devDependencies })

/**
 * Detection reads a stranger's files before anything is approved, in the process drawing the window: a file bigger
 * than any real README, manifest or script is taken as absent. Lockfiles are larger, and only read in linear passes.
 */
const TEXT_MAX = 1024 * 1024

export const LOCKFILE_MAX = 64 * 1024 * 1024

export function readText(checkout: string, file: string, max = TEXT_MAX): string | undefined {
  try {
    const path = join(checkout, file)
    // A regular file only: a link to /dev/zero has size 0 and never ends.
    const info = statSync(path)
    return info.isFile() && info.size <= max ? readFileSync(path, 'utf-8') : undefined
  } catch {
    return undefined
  }
}

/** A folder or file a project names for itself: relative, inside the checkout, in plain characters. */
export const INSIDE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w@.-]+(?:\/[\w@.-]+)*$/

export function readPackage(checkout: string): PackageJson | undefined {
  const text = readText(checkout, 'package.json')
  if (text === undefined) return undefined
  try {
    return JSON.parse(text) as PackageJson
  } catch {
    return undefined
  }
}

/** `devEngines.runtime` or `.packageManager` naming one tool: `{ name, version }`, or a list of them. */
export function devEngine(field: unknown, name: string): string | undefined {
  const entries = Array.isArray(field) ? field : [field]
  const entry = entries.find((e): e is { name: string; version?: unknown } => typeof e === 'object' && e !== null && (e as { name?: unknown }).name === name)
  return typeof entry?.version === 'string' ? entry.version : undefined
}
