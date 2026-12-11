/** The Node a project gets: what it asks, what its direct dependencies need, what its old tools still run on. */
import { join } from 'path'
import { satisfies, SHIPPED_NODE } from '../runtimes/node'
import { type PackageJson, depsOf, devEngine, LOCKFILE_MAX, readPackage, readText } from './files'
import { nestedProjects } from './package-manager'

/**
 * The Node the project asks for: `engines.node`, else `devEngines.runtime` (nodejs.org), else `.nvmrc` or
 * `.node-version` (vscode's preinstall refuses anything older than its `.nvmrc`). A version file meeting the
 * `engines` range is more precise than the range, and wins.
 */
export function nodeVersion(checkout: string, pkg: PackageJson): string | undefined {
  const file = ['.nvmrc', '.node-version']
    .map((f) => readText(checkout, f)?.split(/\r?\n/)[0].trim().replace(/^v/, ''))
    .find((v) => v && /^\d+(\.\d+){0,2}$/.test(v))
  const range = pkg.engines?.node ?? devEngine(pkg.devEngines?.runtime, 'node')
  if (!range) return file
  return file && /^\d+\.\d+\.\d+$/.test(file) && satisfies(file, range) ? file : range
}

/** `engines.node` of each direct dependency, as the lockfile recorded it (npm's `packages`, pnpm's `packages:`). */
function dependencyEngines(checkout: string, pkg: PackageJson): string[] {
  const names = Object.keys(depsOf(pkg))
  const npm = readText(checkout, 'package-lock.json', LOCKFILE_MAX)
  if (npm) {
    try {
      const packages = (JSON.parse(npm) as { packages?: Record<string, { engines?: { node?: unknown } }> }).packages ?? {}
      return names.map((name) => packages[`node_modules/${name}`]?.engines?.node).filter((r): r is string => typeof r === 'string')
    } catch {
      return []
    }
  }
  const pnpm = readText(checkout, 'pnpm-lock.yaml', LOCKFILE_MAX)
  if (!pnpm) return []
  const engines = pnpmEngines(pnpm)
  return names.flatMap((name) => engines.get(name) ?? [])
}

/**
 * `engines.node` of the first entry of each package of a pnpm lockfile, in one pass rather than a regular expression
 * per dependency over the whole file (400 dependencies, 6 MB: 121 ms before, the whole detection 44 ms after).
 */
function pnpmEngines(lock: string): Map<string, string> {
  const engines = new Map<string, string>()
  const seen = new Set<string>()
  let section = false
  let current: string | undefined
  for (const line of lock.split(/\r?\n/)) {
    if (line.trim() === '') continue
    if (!line.startsWith(' ')) {
      section = /^packages:\s*$/.test(line)
      current = undefined
    } else if (section && /^ {2}\S/.test(line)) {
      // `  '@scope/name@1.2.3':`, `  /name@1.2.3:` (lockfile 6), `  name@1.2.3(peer@4):`
      const name = line.match(/^ {2}'?\/?((?:@[^/@\s']+\/)?[^/@\s']+)@/)?.[1]
      current = name && !seen.has(name) ? name : undefined
      if (name) seen.add(name)
    } else if (section && current) {
      const range = line.match(/^ {4}engines: \{node: '?([^'}]+?)'?(?:,|\})/)?.[1]?.trim()
      if (range) engines.set(current, range)
    }
  }
  return engines
}

/** Both ranges at once, `||` distributed: undefined when that would make too long a range to read. */
function bothRanges(a: string, b: string): string | undefined {
  const sets = (range: string): string[] => range.split('||').map((s) => s.trim()).filter(Boolean)
  const combined = sets(a).flatMap((x) => sets(b).map((y) => `${x} ${y}`))
  return combined.length > 0 && combined.length <= 64 ? combined.join(' || ') : undefined
}

/**
 * What the project asks of Node, and what its direct dependencies ask that the Node it would get does not meet:
 * Astro wants 22.23.4, the shipped Node is 22.23.2, and AdminLTE asks only `>=20`. Dependencies' ranges are
 * advisory: they are left out when no Node line would meet them all with the project's.
 */
export function withDependencyEngines(asked: string | undefined, checkout: string, pkg: PackageJson): string | undefined {
  const exact = asked !== undefined && /^\d+\.\d+\.\d+$/.test(asked)
  // A range the shipped Node is outside of (an `.nvmrc` of `20`) may resolve to any release of its line, an old one
  // already on disk too (20.5.1 for realworld's `^20.19` dependencies): compared from the start of that line.
  const lowest = Array.from({ length: 60 }, (_, line) => line).find((line) => asked !== undefined && satisfies(`${line}.999.999`, asked))
  const reference = exact
    ? asked
    : !asked || satisfies(SHIPPED_NODE, asked)
      ? SHIPPED_NODE
      : lowest !== undefined
        ? `${lowest}.0.0`
        : undefined
  if (!reference) return asked
  const someLine = (range: string, from: number): boolean =>
    Array.from({ length: 40 }, (_, i) => i + from).some((line) => satisfies(`${line}.999.999`, range))
  // Only a dependency asking for a newer Node counts: one capping it (`^20`) does not overrule the project's own
  // choice (super-productivity's .nvmrc), and a range nothing meets is one this reader cannot read.
  const major = Number(reference.split('.')[0])
  const binding = dependencyEngines(checkout, pkg).filter((range) => !satisfies(reference, range) && someLine(range, major))
  if (binding.length === 0) return asked
  const together = (ranges: string[]): string | undefined => {
    const [first, ...rest] = ranges
    let combined: string | undefined = first
    for (const range of rest) combined = combined && bothRanges(combined, range)
    return combined && someLine(combined, major) ? combined : undefined
  }
  const withProject = together(asked ? [exact ? `>=${asked}` : asked, ...binding] : binding)
  if (withProject) return withProject
  // An `.nvmrc` naming only a line (`20`) older than what the locked dependencies need, under pnpm's engine-strict
  // (realworld-svelte: sanitize-html wants 22.12): the lockfile is what installs, the file was left behind.
  const fileOnly = !pkg.engines?.node && !devEngine(pkg.devEngines?.runtime, 'node')
  return (fileOnly && !exact && together(binding)) || asked
}

/**
 * The newest Node each node-sass major line has binaries for, and builds against: node-sass 4 on Node 22 compiles
 * with node-gyp 3 and fails (startbootstrap-sb-admin-2, svelte-electron-boilerplate). Data, not a rule: one line per
 * release line, from node-sass's own support table.
 */
const NODE_SASS_NODE: Record<number, string> = { 3: '10', 4: '14', 5: '14', 6: '16', 7: '18', 8: '20', 9: '20' }

/**
 * The Node asked for, held to what node-sass supports when the project asks for nothing older. node-sass often
 * comes through gulp-sass (startbootstrap-sb-admin-2): the lockfile says which one is installed.
 */
export function oldEnough(asked: string | undefined, checkout: string, pkg: PackageJson): string | undefined {
  const ceiling = NODE_SASS_NODE[nodeSassMajor(checkout, pkg) ?? NaN]
  if (!ceiling) return asked
  if (!asked) return ceiling
  return satisfies(`${ceiling}.999.999`, asked) ? ceiling : asked
}

/** node-sass's major version, from package.json or, when it comes through gulp-sass, the lockfile. */
function nodeSassMajor(checkout: string, pkg: PackageJson): number | undefined {
  const sass =
    depsOf(pkg)['node-sass'] ??
    readText(checkout, 'package-lock.json', LOCKFILE_MAX)?.match(/"(?:node_modules\/)?node-sass":\s*\{\s*"version":\s*"(\d+)/)?.[1] ??
    readText(checkout, 'yarn.lock', LOCKFILE_MAX)?.match(/^"?node-sass@[^\n]*:\r?\n\s+version:?\s+"?(\d+)/m)?.[1]
  const major = Number(sass?.match(/\d+/)?.[0])
  return Number.isNaN(major) ? undefined : major
}

/** Majors of every node-gyp a lockfile pins: npm's `packages`, pnpm's `node-gyp@9.4.0:` or `/node-gyp/9.4.0:`, yarn's entries. */
export function lockedNodeGyps(dir: string): number[] {
  const majors: string[] = []
  const npm = readText(dir, 'package-lock.json', LOCKFILE_MAX)
  if (npm) for (const m of npm.matchAll(/node-gyp":\s*\{\s*"version":\s*"(\d+)\./g)) majors.push(m[1])
  const pnpm = readText(dir, 'pnpm-lock.yaml', LOCKFILE_MAX)
  if (pnpm) for (const m of pnpm.matchAll(/^ {2}'?\/?node-gyp[@/](\d+)\./gm)) majors.push(m[1])
  const yarn = readText(dir, 'yarn.lock', LOCKFILE_MAX)
  if (yarn) for (const m of yarn.matchAll(/^"?node-gyp@[^\n]*\n\s+version:?\s+"?(\d+)\./gm)) majors.push(m[1])
  return majors.map(Number)
}

/**
 * The Python an old node-gyp (5 to 9) builds with — node-sass 5+'s, or one a lockfile pins (MIDI2.0Workbench's 8.4.1,
 * hyper's 9.4.0): it imports `distutils`, gone from Python 3.12, and took whatever Python the tester had — 3.14 failed
 * svelte-electron-boilerplate, none fails too. node-gyp 10 runs on 3.12. node-sass 4's node-gyp 3 wants Python 2,
 * which uv does not provide: nothing for it.
 */
export function gypPython(checkout: string, pkg: PackageJson): string | undefined {
  const major = nodeSassMajor(checkout, pkg)
  if (major !== undefined && major >= 5) return '3.11'
  const dirs = ['', ...nestedProjects(checkout, pkg).map((n) => n.dir)]
  return dirs.some((dir) => lockedNodeGyps(join(checkout, dir)).some((gyp) => gyp >= 5 && gyp < 10)) ? '3.11' : undefined
}

/**
 * webpack before 4.47 hashes with MD4, which OpenSSL 3 (Node 17 and later) refuses: `ERR_OSSL_EVP_UNSUPPORTED`
 * (Panaderia-La-Esquina: react-scripts 4 locks webpack 4.44.2). 4.47 carries its own MD4 (vue-element-admin started
 * without it). Node before 17 refuses the option itself, and Electron does not take it: never for an Electron project.
 */
export function legacyOpenSsl(checkout: string, pkg: PackageJson, node: string | undefined): boolean {
  // The client a project's scripts install by hand counts too (Panaderia's `client/`).
  const dirs = ['', ...nestedProjects(checkout, pkg).map((n) => n.dir)]
  const old = dirs.some((dir) => {
    const p = dir ? (readPackage(join(checkout, dir)) ?? {}) : pkg
    const deps: Record<string, string> = depsOf(p)
    if (deps.electron) return false
    const locked = readText(join(checkout, dir), 'package-lock.json', LOCKFILE_MAX)?.match(/"(?:node_modules\/)?webpack":\s*\{\s*"version":\s*"(\d+)\.(\d+)/)
    if (locked) return Number(locked[1]) < 4 || (Number(locked[1]) === 4 && Number(locked[2]) < 47)
    return Number(deps['react-scripts']?.match(/\d+/)?.[0] ?? NaN) <= 4
  })
  if (!old || depsOf(pkg).electron) return false
  const first = Number(node?.match(/\d+/)?.[0] ?? NaN)
  return !node || satisfies('22.99.0', node) || first >= 17
}
