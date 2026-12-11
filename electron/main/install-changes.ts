import { createHash } from 'crypto'
import { readdir, readFile } from 'fs/promises'
import { join, posix } from 'path'
import { hashString } from './fsx'
import { rawFile } from './github'
import type { InstallChange, InstallReview } from './types'

const GRADLE_WRAPPER = ['gradlew', 'gradlew.bat', 'gradle/wrapper/gradle-wrapper.jar']

/**
 * What runs at install besides the manifest's commands: npm's lifecycle scripts and the packages
 * it fetches, pip's requirements, Gradle's build and the Gradle it downloads. The approval shows
 * `npm install`; these files say what it really does. A branch from someone else is compared with
 * the official project's default branch, file by file. Scripts only count when they run.
 */
export const INSTALL_FILES = [
  'package.json',
  'package-lock.json',
  '.npmrc',
  // pnpm and yarn: their lockfiles, and what runs code of the branch at install — pnpm's hooks
  // file, yarn's `yarnPath` and plugins, the workspaces they install.
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.pnpmfile.cjs',
  'yarn.lock',
  '.yarnrc',
  '.yarnrc.yml',
  'requirements.txt',
  'api/requirements.txt',
  'pyproject.toml',
  // Its versions are what gets installed: a fork can point a package at its own index or archive there.
  'uv.lock',
  'setup.py',
  // What `pip install .` and `-e .` run besides: setuptools' `cmdclass` from setup.cfg, Hatch's and PDM's default
  // build hook files.
  'setup.cfg',
  'hatch_build.py',
  'pdm_build.py',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'app/build.gradle',
  'app/build.gradle.kts',
  // npm runs `node-gyp rebuild` for it by itself, and gyp runs the commands written in `<!(…)`.
  'binding.gyp',
  'gradle/wrapper/gradle-wrapper.properties',
  'gradle/libs.versions.toml',
  'buildSrc/build.gradle',
  'buildSrc/build.gradle.kts',
  'android/build.gradle',
  'android/build.gradle.kts',
  'android/settings.gradle',
  'android/settings.gradle.kts',
  'android/gradle/wrapper/gradle-wrapper.properties',
  'android/gradle/libs.versions.toml',
  'pubspec.yaml',
  // The wrapper itself is what `gradlew` runs.
  ...GRADLE_WRAPPER.flatMap((file) => [file, `android/${file}`])
]

/** Folders never holding a module or a workspace of the project. */
const NOT_MODULES = new Set(['node_modules', 'build', 'dist', 'out'])

async function folders(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !NOT_MODULES.has(e.name)).map((e) => e.name)
}

/** The `packages:` list of a pnpm-workspace.yaml, read line by line: `- 'apps/*'`. */
export function pnpmPackages(yaml: string): string[] {
  const block = yaml.split(/\r?\n/)
  const start = block.findIndex((line) => /^packages:\s*$/.test(line))
  if (start < 0) return []
  const found: string[] = []
  for (const line of block.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue
    const item = line.match(/^\s+-\s*['"]?([^'"#\s]+)/)
    if (!item) break
    found.push(item[1])
  }
  return found
}

/**
 * Workspaces of the branch — package.json's, or pnpm-workspace.yaml's — written as folders or
 * `folder/*`: they are installed too, scripts included.
 */
async function workspaces(checkout: string): Promise<string[]> {
  let declared: unknown
  try {
    declared = (JSON.parse(await readFile(join(checkout, 'package.json'), 'utf-8')) as { workspaces?: unknown }).workspaces
  } catch {
    declared = undefined
  }
  const yaml = await readFile(join(checkout, 'pnpm-workspace.yaml'), 'utf-8').catch(() => undefined)
  const listed = Array.isArray(declared) ? declared : (declared as { packages?: unknown } | undefined)?.packages
  const patterns: unknown[] = [...(Array.isArray(listed) ? listed : []), ...(yaml ? pnpmPackages(yaml) : [])]
  if (!patterns.length) return []
  const found: string[] = []
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') continue
    const path = posix.normalize(pattern.replace(/\\/g, '/')).replace(/\/$/, '')
    if (path.startsWith('..') || path.startsWith('/')) continue
    if (path.endsWith('/*')) {
      const parent = path.slice(0, -2)
      if (!parent.includes('*')) found.push(...(await folders(join(checkout, parent))).map((name) => `${parent}/${name}`))
    } else if (!path.includes('*')) {
      found.push(path)
    }
  }
  return found
}

/** A path a project file names, inside the checkout — or nothing. */
function inside(path: string): string | undefined {
  const file = posix.normalize(path.replace(/\\/g, '/'))
  return file.startsWith('..') || file.startsWith('/') || /^[A-Za-z]:/.test(file) || file === '.' ? undefined : file
}

/** The value of a top-level `key:` of a YAML file, and the items of its block below. */
function yamlBlock(yaml: string, key: string): { value?: string; items: string[] } {
  const lines = yaml.split(/\r?\n/)
  const start = lines.findIndex((line) => line.startsWith(`${key}:`))
  if (start < 0) return { items: [] }
  const value = lines[start].slice(key.length + 1).replace(/#.*$/, '').trim().replace(/^['"]|['"]$/g, '')
  const items: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue
    if (!/^\s/.test(line)) break
    items.push(line.trim())
  }
  return { value: value || undefined, items }
}

const unquote = (text: string): string => text.replace(/#.*$/, '').trim().replace(/^['"]|['"]$/g, '')

/**
 * Code the package managers run from the branch itself: yarn's `yarnPath` and plugins, pnpm's
 * patched dependencies, and patch-package's `patches/` folder.
 */
async function programsAndPatches(checkout: string): Promise<string[]> {
  const found: string[] = []
  const yarnrc = await readFile(join(checkout, '.yarnrc.yml'), 'utf-8').catch(() => undefined)
  if (yarnrc) {
    const yarnPath = yamlBlock(yarnrc, 'yarnPath').value
    if (yarnPath) found.push(yarnPath)
    for (const item of yamlBlock(yarnrc, 'plugins').items) {
      const path = item.match(/^(?:-\s*)?path:\s*(.+)$/)?.[1] ?? item.match(/^-\s*([^\s:]+)$/)?.[1]
      if (path) found.push(unquote(path))
    }
  }
  try {
    const pnpm = (JSON.parse(await readFile(join(checkout, 'package.json'), 'utf-8')) as PackageJson).pnpm as
      | { patchedDependencies?: Record<string, unknown> }
      | undefined
    for (const path of Object.values(pnpm?.patchedDependencies ?? {})) if (typeof path === 'string') found.push(path)
  } catch {
    // No package.json, or not JSON: nothing patched.
  }
  const workspace = await readFile(join(checkout, 'pnpm-workspace.yaml'), 'utf-8').catch(() => undefined)
  for (const item of workspace ? yamlBlock(workspace, 'patchedDependencies').items : []) {
    const path = item.match(/^(?:'[^']*'|"[^"]*"|[^\s:'"]+):\s*(.+)$/)?.[1]
    if (path) found.push(unquote(path))
  }
  const patches = await readdir(join(checkout, 'patches'), { withFileTypes: true }).catch(() => [])
  found.push(...patches.filter((e) => e.isFile()).map((e) => `patches/${e.name}`))
  return found.map(inside).filter((file): file is string => file !== undefined)
}

/**
 * Every install file a checkout may hold: the fixed ones, each Gradle module one folder down
 * (in `android/` too), npm workspaces, what yarn and pnpm run or patch from the branch, and the
 * project scripts the commands run.
 */
export async function installFiles(checkout: string, commands: string[] = [], starts = commands.slice(-1)): Promise<string[]> {
  const modules = [
    ...(await folders(checkout)),
    ...(await folders(join(checkout, 'android'))).map((name) => `android/${name}`)
  ].flatMap((dir) => [`${dir}/build.gradle`, `${dir}/build.gradle.kts`])
  const packages = (await workspaces(checkout)).flatMap((dir) => [`${dir}/package.json`, `${dir}/binding.gyp`])
  const run = filesRun(commands, starts)
  return [
    ...new Set([
      ...INSTALL_FILES,
      ...modules,
      ...packages,
      ...(await programsAndPatches(checkout)),
      ...run,
      ...installedIn(commands),
      ...(await requirementsIncluded(checkout, run)),
      ...(await projectBuildFiles(checkout, commands, starts))
    ])
  ]
}

const PIP_INSTALL = /^(?:python3?\s+-m\s+)?(?:uv\s+)?pip3?\s+install\b/
/** Relative, inside the checkout, in plain characters. */
const INSIDE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w@.-]+(?:\/[\w@.-]+)*$/

/**
 * What a requirement file pulls in itself: `-r base.txt`, `-c constraints.txt`, and local projects (`-e ./sub`,
 * `./localpkg`), whose build files then run. A fork could change `requirements/base.txt` alone.
 */
async function requirementsIncluded(checkout: string, files: string[]): Promise<string[]> {
  const found = new Set<string>()
  const queue = files.filter((file) => /\.(?:txt|in)$/.test(file))
  while (queue.length > 0 && found.size < 200) {
    const file = queue.shift()!
    const text = await readFile(join(checkout, file), 'utf-8').catch(() => '')
    for (const line of text.split(/\r?\n/)) {
      const ref = line.trim().match(/^(?:(-r|--requirement|-c|--constraint)\s*=?\s*|(?:-e|--editable)\s+)?(\.{0,2}\/?[\w@./-]+)$/)
      if (!ref || (!ref[1] && !/^\.{1,2}\//.test(ref[2]) && !line.trim().startsWith('-e'))) continue
      const path = posix.normalize(posix.join(posix.dirname(file), ref[2])).replace(/\/$/, '')
      if (!INSIDE.test(path) || found.has(path)) continue
      if (ref[1]) {
        found.add(path)
        queue.push(path)
      } else {
        for (const build of ['setup.py', 'setup.cfg', 'pyproject.toml']) found.add(`${path}/${build}`)
      }
    }
  }
  return [...found].map((file) => posix.normalize(file))
}

/**
 * Installing the project itself (`pip install .`, `-e .`) runs more than setup.py: the top-level modules it imports
 * (`versioneer.py`, a `_version.py` it executes), the files pyproject.toml names for its backend and hooks (Hatch's
 * `path`, Poetry's build `script`, an in-tree `backend-path`), CMake and Meson builds (scikit-build, meson-python).
 */
async function projectBuildFiles(checkout: string, commands: string[], starts: string[]): Promise<string[]> {
  const builds = commands
    .filter((line) => !starts.includes(line))
    .some((line) => {
      const command = line.split(/\s{4}\(in .+\)$/)[0]
      return PIP_INSTALL.test(command) && /\s(?:(?:-e|--editable)\s+)?\.(?:\[[\w,-]+\])?(?:\s|$)/.test(command)
    })
  if (!builds) return []
  const found = new Set(['CMakeLists.txt', 'meson.build'])
  const setup = await readFile(join(checkout, 'setup.py'), 'utf-8').catch(() => '')
  for (const m of setup.matchAll(/^[ \t]*(?:from|import)[ \t]+([\w.]+)/gm)) found.add(`${m[1].replace(/\./g, '/')}.py`)
  const pyproject = await readFile(join(checkout, 'pyproject.toml'), 'utf-8').catch(() => '')
  for (const m of [...setup.matchAll(/["']([\w./-]+\.py)["']/g), ...pyproject.matchAll(/["']([\w./-]+\.py)["']/g)]) found.add(m[1].replace(/^\.\//, ''))
  for (const dir of pyproject.match(/^backend-path\s*=\s*\[([^\]]*)\]/m)?.[1].match(/[\w./-]+/g) ?? []) {
    const names = await readdir(join(checkout, dir)).catch(() => [] as string[])
    for (const name of names.filter((n) => n.endsWith('.py'))) found.add(posix.join(dir, name))
  }
  return [...found].map((file) => posix.normalize(file)).filter((file) => INSIDE.test(file))
}

/**
 * What the install files of a checkout hold, as one digest: an approval of someone else's code
 * is for these, and a commit changing them is shown again.
 */
export async function installDigest(checkout: string, commands: string[] = [], starts?: string[]): Promise<string> {
  const parts: string[] = []
  for (const file of await installFiles(checkout, commands, starts)) {
    const content = await readFile(join(checkout, file)).catch(() => undefined)
    if (content) parts.push(`${file}\t${createHash('sha256').update(content).digest('hex')}`)
  }
  return hashString(parts.join('\n'))
}

/** Lines shown per file: enough to judge, not a diff to read. */
const MAX_LINES = 12

const DEPENDENCIES = ['dependencies', 'devDependencies', 'optionalDependencies'] as const

/** Scripts npm runs by itself when it installs: of the project, and of a git dependency. */
const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare']

/** The scripts that run: npm's own at install, and those the commands name, with their pre and post. */
export function scriptsRun(commands: string[]): string[] {
  const named = commands.flatMap((command) => {
    const m = command.match(
      /^(?:npm|pnpm|yarn)\s+(?:run|run-script)\s+(\S+)|^(?:npm|pnpm|yarn)\s+(start|test)\b|^yarn\s+(?!install\b|add\b)([\w:-]+)/
    )
    const name = m?.[1] ?? m?.[2] ?? m?.[3]
    return name ? [`pre${name}`, name, `post${name}`] : []
  })
  return [...new Set([...LIFECYCLE, ...named])]
}

interface PackageJson {
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  workspaces?: unknown
  /** The pnpm or yarn version Corepack fetches and runs. */
  packageManager?: string
  /** pnpm's settings — overrides, patches, which dependencies may build — and yarn's overrides. */
  pnpm?: unknown
  resolutions?: unknown
  /** npm's: a package anywhere in the tree replaced by another. */
  overrides?: unknown
}

function packageChanges(official: string | undefined, branch: string, run: string[]): string[] {
  let before: PackageJson
  let after: PackageJson
  try {
    before = official ? (JSON.parse(official) as PackageJson) : {}
    after = JSON.parse(branch) as PackageJson
  } catch {
    return ['Changed, and not readable as JSON.']
  }
  const lines: string[] = []
  let others = 0
  for (const [name, command] of Object.entries(after.scripts ?? {})) {
    const was = before.scripts?.[name]
    if (was === command) continue
    if (!run.includes(name)) others++
    else if (was === undefined) lines.push(`script "${name}" added: ${command}`)
    else lines.push(`script "${name}" now runs: ${command}`)
  }
  for (const field of DEPENDENCIES) {
    for (const [name, spec] of Object.entries(after[field] ?? {})) {
      const was = DEPENDENCIES.map((f) => before[f]?.[name]).find((s) => s !== undefined)
      if (was === undefined) lines.push(`dependency ${name} added: ${spec}`)
      else if (was !== spec) lines.push(`dependency ${name}: ${was} → ${spec}`)
    }
  }
  // Each workspace is installed too, with its own scripts.
  if (JSON.stringify(after.workspaces) !== JSON.stringify(before.workspaces)) {
    lines.push(`workspaces now: ${JSON.stringify(after.workspaces ?? [])}`)
  }
  for (const field of ['packageManager', 'pnpm', 'resolutions', 'overrides'] as const) {
    if (JSON.stringify(after[field]) !== JSON.stringify(before[field])) {
      lines.push(`${field} now: ${JSON.stringify(after[field] ?? null)}`)
    }
  }
  if (others > 0) lines.push(`${others} other script(s) changed — not run by these commands`)
  return lines
}

const REGISTRY = 'https://registry.npmjs.org/'

/** The package a registry tarball address belongs to: `react`, `@scope/name` (or `@scope%2fname`). */
function registryPackage(url: string): string | undefined {
  const name = url.slice(REGISTRY.length).split('/-/')[0]
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

/** `npm:other@1` in package.json: the name installed under is another package's, on purpose. */
function aliases(packageJson: string | undefined): Map<string, string> {
  const found = new Map<string, string>()
  try {
    const json = JSON.parse(packageJson ?? '{}') as PackageJson
    for (const field of DEPENDENCIES) {
      for (const [name, spec] of Object.entries(json[field] ?? {})) {
        const target = typeof spec === 'string' ? spec.match(/^npm:((?:@[^/@]+\/)?[^@]+)/)?.[1] : undefined
        if (target) found.set(name, target)
      }
    }
  } catch {
    // Not JSON: no alias explains anything.
  }
  return found
}

/**
 * What a lockfile installs from anywhere but the npm registry — and registry tarballs of another
 * package than the name they are installed under, unless package.json aliases it. Keyed by address.
 */
function unusualSources(lock: string | undefined, packageJson?: string): Map<string, string> {
  const found = new Map<string, string>()
  if (!lock) return found
  let json: { packages?: Record<string, { resolved?: string }>; dependencies?: Record<string, { resolved?: string }> }
  try {
    json = JSON.parse(lock)
  } catch {
    return found
  }
  const aliased = aliases(packageJson)
  for (const [key, entry] of [...Object.entries(json.packages ?? {}), ...Object.entries(json.dependencies ?? {})]) {
    const url = entry?.resolved
    if (!url) continue
    const name = key.replace(/^.*node_modules\//, '') || key
    if (!url.startsWith(REGISTRY)) {
      found.set(url, `package ${name} fetched from outside the npm registry: ${url}`)
      continue
    }
    const fetched = registryPackage(url)
    if (fetched && fetched !== name && aliased.get(name) !== fetched) {
      found.set(url, `package ${name} installed from the registry package ${fetched}: ${url}`)
    }
  }
  return found
}

function lockChanges(official: string | undefined, branch: string, packageJson?: string): string[] {
  const known = unusualSources(official)
  return [...unusualSources(branch, packageJson)].filter(([url]) => !known.has(url)).map(([, line]) => line)
}

/** Lines that say something: not blank, not a comment. */
const meaningful = (text: string | undefined): string[] =>
  (text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('//'))

function textChanges(official: string | undefined, branch: string): string[] {
  const before = new Set(meaningful(official))
  const after = meaningful(branch)
  const now = new Set(after)
  const added = after.filter((line) => !before.has(line)).map((line) => `+ ${line}`)
  const removed = [...before].filter((line) => !now.has(line)).length
  return removed > 0 ? [...added, `${removed} line(s) removed`] : added
}

/**
 * What a branch's version of one install file changes, for a person deciding whether to run it.
 * `packageJson` is the branch's, whose aliases explain a lockfile.
 */
export function changesOf(
  file: string,
  official: string | undefined,
  branch: string | undefined,
  run = LIFECYCLE,
  packageJson?: string
): string[] {
  if (branch === undefined || branch === official) return []
  if (file.endsWith('.jar')) return ['Changed: a program Gradle runs at every build, not readable here.']
  if (/^\.yarn\/.*\.c?js$/.test(file)) return ['Changed: a program yarn runs at every install, not readable here.']
  const lines = file.endsWith('package.json')
    ? packageChanges(official, branch, run)
    : file.endsWith('package-lock.json')
      ? lockChanges(official, branch, packageJson)
      : textChanges(official, branch)
  if (official === undefined && lines.length === 0) return []
  if (lines.length <= MAX_LINES) return lines
  return [...lines.slice(0, MAX_LINES), `… and ${lines.length - MAX_LINES} more`]
}

/**
 * Scripts of the project the install and build commands run themselves — `node scripts/x.js`,
 * `python setup_env.py` — as an approval line shows them. `starts` are the lines starting the
 * application itself, not its installation: the last one, unless the manifest has fallbacks.
 */
export function filesRun(commands: string[], starts = commands.slice(-1)): string[] {
  const files = commands.filter((line) => !starts.includes(line)).flatMap((line) => {
    const [command, cwd] = line.split(/\s{4}\(in (.+)\)$/)
    const script = command.match(/^(?:node|python3?|uv run)\s+([\w./-]+\.(?:m?js|cjs|py))(?:\s|$)/)?.[1]
    // Requirement files pip installs, wherever they are: `-r requirements-app.txt`.
    const requirements = /^(?:python3?\s+-m\s+)?pip3?\s+install\b/.test(command)
      ? [...command.matchAll(/(?:^|\s)(?:-r|--requirement)\s+([\w./-]+)/g)].map((m) => m[1])
      : []
    return [...(script ? [script] : []), ...requirements]
      .filter((file) => !file.startsWith('/'))
      .map((file) => posix.normalize(cwd ? `${cwd}/${file}` : file))
  })
  return [...new Set(files)].filter((file) => !file.startsWith('..'))
}

/** The install files of a folder a command runs in — a project of its own, `npm install    (in web)`. */
export function installedIn(commands: string[]): string[] {
  const dirs = commands.flatMap((line) => {
    const cwd = line.split(/\s{4}\(in (.+)\)$/)[1]
    const dir = cwd && posix.normalize(cwd.replace(/\\/g, '/')).replace(/\/+$/, '')
    return dir && dir !== '.' && !dir.startsWith('..') && !dir.startsWith('/') ? [dir] : []
  })
  return [...new Set(dirs)].flatMap((dir) => INSTALL_FILES.map((file) => `${dir}/${file}`))
}

const readOrUndefined = (path: string): Promise<string | undefined> => readFile(path, 'utf-8').catch(() => undefined)

/**
 * The install files of a checkout against those of `official`'s default branch. Never throws: a
 * comparison GitHub cannot serve says so, and the approval goes on without it.
 */
export async function reviewInstall(checkout: string, official: string, commands: string[] = [], starts?: string[]): Promise<InstallReview> {
  const run = scriptsRun(commands)
  const present = (
    await Promise.all((await installFiles(checkout, commands, starts)).map(async (file) => ({ file, text: await readOrUndefined(join(checkout, file)) })))
  ).filter((f): f is { file: string; text: string } => f.text !== undefined)
  try {
    const changes: InstallChange[] = []
    const officials = await Promise.all(present.map((f) => rawFile(official, f.file)))
    const packageJson = present.find((f) => f.file === 'package.json')?.text
    present.forEach(({ file, text }, i) => {
      const lines = changesOf(file, officials[i], text, run, packageJson)
      if (lines.length > 0) changes.push({ file, added: officials[i] === undefined, lines })
    })
    return { against: official, changes }
  } catch (err) {
    return { against: official, changes: [], unavailable: (err as Error).message }
  }
}
