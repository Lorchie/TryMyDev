/** npm, pnpm or yarn, how each installs, and the projects the scripts install besides the root. */
import { existsSync } from 'fs'
import { join, posix } from 'path'
import { satisfies } from '../runtimes/node'
import type { Step } from '../types'
import { type PackageJson, readText, readPackage, devEngine } from './files'

type PackageManager = 'npm' | 'pnpm' | 'yarn'

export const LOCKFILE: Record<PackageManager, string> = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock' }

/**
 * Corepack fetches pnpm and yarn. pnpm 10 builds no dependency unless allowed, as npm 11 runs
 * no install script: Electron would never fetch its binary.
 */
export const INSTALL: Record<PackageManager, Step> = {
  npm: { run: 'npm install --dangerously-allow-all-scripts' },
  pnpm: { run: 'pnpm install --config.dangerously-allow-all-builds=true' },
  yarn: { run: 'yarn install' }
}

export const NPM_INSTALL = INSTALL.npm

/**
 * The tool that installs the project: package.json's `packageManager`, else its lockfile.
 * Installing with another would silently resolve a different tree than the project pins.
 */
export function packageManagerOf(checkout: string, pkg: PackageJson): PackageManager {
  const named = pkg.packageManager?.match(/^(npm|pnpm|yarn|bun)@/)?.[1]
  const lock = named
    ? undefined
    : existsSync(join(checkout, 'package-lock.json'))
      ? 'npm'
      : existsSync(join(checkout, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : existsSync(join(checkout, 'yarn.lock'))
          ? 'yarn'
          : ['bun.lock', 'bun.lockb'].some((f) => existsSync(join(checkout, f)))
            ? 'bun'
            : 'npm'
  const pm = named ?? lock
  if (pm === 'bun') {
    throw new Unsupported('This project uses bun, which is not supported yet.\nAdd a manifest describing its install and build commands.')
  }
  return pm as PackageManager
}

/**
 * A pnpm project naming the dependencies it lets build: pnpm refuses to allow them all on top
 * ("Cannot have both neverBuiltDependencies and onlyBuiltDependencies"), and its list is the one meant.
 */
export function listsBuilds(checkout: string, pkg: PackageJson): boolean {
  const settings = (pkg as { pnpm?: Record<string, unknown> }).pnpm ?? {}
  if (['onlyBuiltDependencies', 'neverBuiltDependencies', 'allowBuilds'].some((key) => key in settings)) return true
  return /^(onlyBuiltDependencies|neverBuiltDependencies|allowBuilds)\s*:/m.test(readText(checkout, 'pnpm-workspace.yaml') ?? '')
}

/**
 * Projects of their own the scripts step into — `cd src/client-viewer && npm run build`, `npm --prefix web run dev` —
 * with their own lockfile: their developers install them by hand (deskreen's README, step 3), and the build
 * fails on missing modules. A workspace member has no lockfile of its own and is installed with the root.
 */
export function nestedProjects(checkout: string, pkg: PackageJson): { dir: string; pm: PackageManager }[] {
  const named = Object.values(pkg.scripts ?? {}).flatMap((script) => [
    ...[...script.matchAll(/(?:^|&&|;)\s*cd\s+["']?([\w@./-]+?)["']?\s*&&\s*(?:npm|pnpm|yarn)\s/g)].map((m) => m[1]),
    ...[...script.matchAll(/\b(?:npm|pnpm)\s[^&|;]*?(?:--prefix|--dir|-C)[=\s]["']?([\w@./-]+)/g)].map((m) => m[1])
  ])
  const dirs = new Set(named.map((dir) => posix.normalize(dir).replace(/\/+$/, '')))
  return [...dirs].flatMap((dir) => {
    // `.github/scripts` and the like hold CI tooling, never the application (n8n's `install-workflow-scripts`).
    if (dir === '.' || dir.startsWith('.') || dir.startsWith('/')) return []
    const nested = readPackage(join(checkout, dir))
    const own = Object.values(LOCKFILE).some((lock) => existsSync(join(checkout, dir, lock)))
    if (!nested || !own) return []
    try {
      return [{ dir, pm: packageManagerOf(join(checkout, dir), nested) }]
    } catch {
      return []
    }
  })
}

/** Mobile projects stay on npm: their support is frozen. */
export function npmOnly(checkout: string, pkg: PackageJson): void {
  const pm = packageManagerOf(checkout, pkg)
  if (pm !== 'npm') {
    throw new Error(`This mobile project uses ${pm}, which is not supported yet.\nAdd a manifest describing its install and build commands.`)
  }
}

/**
 * How pnpm or yarn is called. Corepack fetches the version `packageManager` or `devEngines.packageManager`
 * names; without either it takes its own default, newer than an `engines.pnpm` range may allow (Flowise:
 * `^10.26` refused pnpm 12). Corepack then runs the version the range asks for.
 */
export function toolOf(pkg: PackageJson, pm: PackageManager): string {
  if (pm === 'npm' || pkg.packageManager || devEngine(pkg.devEngines?.packageManager, pm)) return pm
  const range = pkg.engines?.[pm]?.trim()
  // A range with no upper bound (`>=11.22`) the newest version meets: Corepack's default already does.
  if (!range || !/^[\w.^~<>=| *-]+$/.test(range) || satisfies('999.0.0', range)) return pm
  const spec = `${pm}@${range}`
  return `corepack ${/\s/.test(spec) ? `"${spec}"` : spec}`
}

/** The project's own tooling is not supported: no folder below it is started in its place (npm on a bun workspace). */
export class Unsupported extends Error {}
