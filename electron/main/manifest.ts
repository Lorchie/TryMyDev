import { existsSync, readFileSync } from 'fs'
import { basename, isAbsolute, join } from 'path'
import { detectManifest } from './detect'
import { hashString } from './fsx'
import { machine, matches } from './machine'
import { builtinFor } from './profiles/builtin'
import { FOLDER_PLACEHOLDERS, PLACEHOLDER, ROOT_PLACEHOLDERS } from './seed'
import { githubRepo, sourceName } from './source-url'
import { LICENCE_URL } from './runtimes/android'
import {
  PRODUCT,
  type App,
  type Approval,
  type Fallback,
  type Manifest,
  type Source,
  type StartSpec,
  type Step
} from './types'

/**
 * Where a manifest comes from, in order:
 *
 *   1. the repository, at the commit being tested — always right, and a branch
 *      that changes its own build is exactly what a tester needs to try;
 *   2. the one the developer handed over — works on projects that have never
 *      heard of this tool, which is most of them;
 *   3. a profile shipped with the application, looked up by the upstream
 *      repository so its forks and pull requests get it too;
 *   4. detection, for ordinary npm and Python projects.
 */
export function resolveManifest(checkout: string, app: App, src: Source): Manifest {
  const fromRepo = readRepoManifest(checkout)
  if (fromRepo) return { ...fromRepo, source: 'repository' }
  if (app.manifest) return { ...app.manifest, source: app.manifestBy === 'agent' ? 'proposed' : 'provided' }

  const repo = app.repo ?? githubRepo(src)
  const builtin = repo ? builtinFor(repo) : undefined
  if (builtin) return builtin

  return detectManifest(checkout, githubRepo(src) ?? basename(sourceName(src)))
}

function readRepoManifest(checkout: string): Manifest | undefined {
  const path = join(checkout, PRODUCT.manifestFile)
  if (!existsSync(path)) return undefined
  return validate(readFileSync(path, 'utf-8'), `${PRODUCT.manifestFile} of the repository`)
}

const MODES = ['electron', 'web', 'command', 'android', 'expo']
/** An Android application id: letters, digits and underscores, in at least two dotted parts. */
export const ANDROID_ID = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/

/** Parses and checks a manifest, with errors a developer can act on. */
export function validate(text: string, origin: string): Manifest {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new Error(`${origin} is not valid JSON: ${(err as Error).message}`)
  }
  const m = raw as Partial<Manifest>

  if (typeof m.name !== 'string' || m.name.trim() === '') {
    throw new Error(`${origin}: "name" is required.`)
  }
  const starts: unknown[] = Array.isArray(m.start) ? m.start : [m.start]
  if (!m.start || typeof m.start !== 'object' || starts.length === 0) {
    throw new Error(`${origin}: "start" is required (mode ${MODES.join(', ')}).`)
  }
  for (const [index, start] of starts.entries()) {
    checkStart(start, `${origin}: "${Array.isArray(m.start) ? `start[${index}]` : 'start'}`)
    condition((start as { when?: unknown }).when, `${origin}: "${Array.isArray(m.start) ? `start[${index}]` : 'start'}" when`)
  }
  checkSteps(m.install, origin, 'install')
  checkSteps(m.build, origin, 'build')
  if (m.fallbacks !== undefined) {
    if (!Array.isArray(m.fallbacks)) throw new Error(`${origin}: "fallbacks" must be a list.`)
    for (const [index, fallback] of m.fallbacks.entries()) {
      const where = `${origin}: "fallbacks[${index}]`
      if (!fallback || typeof fallback !== 'object') throw new Error(`${where}" must be an object.`)
      checkStart(fallback.start, `${where}.start`)
      if ((fallback.start as { when?: unknown }).when !== undefined) {
        throw new Error(`${where}.start" takes no "when": a fallback is one start for every machine.`)
      }
      checkSteps(fallback.build, origin, `fallbacks[${index}].build`)
    }
  }
  if (m.share !== undefined) {
    if (!Array.isArray(m.share)) throw new Error(`${origin}: "share" must be a list.`)
    for (const share of m.share) {
      inside(share?.path, `${origin}: "share" path`)
      if (share.env !== undefined && typeof share.env !== 'string') {
        throw new Error(`${origin}: "share" env must be a variable name.`)
      }
    }
  }
  if (m.isolate !== undefined) {
    if (!Array.isArray(m.isolate)) throw new Error(`${origin}: "isolate" must be a list.`)
    for (const iso of m.isolate) {
      if (typeof iso?.env !== 'string' || iso.env === '') {
        throw new Error(`${origin}: every "isolate" entry needs an "env" name.`)
      }
      inside(iso.dir, `${origin}: "isolate" dir`)
    }
  }
  const folderIds = new Set<string>()
  if (m.folders !== undefined) {
    if (!Array.isArray(m.folders)) throw new Error(`${origin}: "folders" must be a list.`)
    for (const folder of m.folders) {
      if (typeof folder?.id !== 'string' || !/^[A-Za-z][A-Za-z0-9]*$/.test(folder.id) || folderIds.has(folder.id)) {
        throw new Error(`${origin}: every folder needs its own "id", made of letters and digits.`)
      }
      folderIds.add(folder.id)
      const what = `${origin}: folder ${folder.id}`
      if (typeof folder.label !== 'string' || folder.label.trim() === '') throw new Error(`${what} needs a "label".`)
      rooted(folder.own, `${what}: "own"`, OWN_ROOTS)
      if (folder.installed !== undefined) {
        rooted(folder.installed?.file, `${what}: "installed.file"`)
        rooted(folder.installed.usual, `${what}: "installed.usual"`)
        if (typeof folder.installed.key !== 'string' || folder.installed.key === '') {
          throw new Error(`${what}: "installed.key" must name the key holding the path.`)
        }
      }
      if (folder.use !== 'own' && !(folder.use === 'installed' && folder.installed)) {
        throw new Error(`${what}: "use" must be "own", or "installed" with an "installed" folder.`)
      }
    }
  }
  if (m.seed !== undefined) {
    if (!Array.isArray(m.seed)) throw new Error(`${origin}: "seed" must be a list.`)
    for (const seed of m.seed) {
      inside(seed?.path, `${origin}: "seed" path`)
      const what = `${origin}: "seed" ${seed.path}`
      if ((seed.json === undefined) === (seed.link === undefined)) {
        throw new Error(`${what} needs either "json" or "link".`)
      }
      if (seed.always !== undefined && typeof seed.always !== 'boolean') {
        throw new Error(`${what}: "always" must be true or false.`)
      }
      if (seed.merge !== undefined) {
        if (typeof seed.merge !== 'boolean') throw new Error(`${what}: "merge" must be true or false.`)
        if (seed.merge && (seed.always || !seed.json || typeof seed.json !== 'object' || Array.isArray(seed.json))) {
          throw new Error(`${what}: "merge" needs "json" to be an object, and cannot go with "always".`)
        }
      }
      if (seed.link !== undefined) {
        // A link lands in a folder TryMyDev knows, never at an arbitrary place on the disk.
        const folder = typeof seed.link === 'string' ? seed.link.match(/^\{([a-z]+)\}(.*)$/) : null
        if (!folder || !FOLDER_PLACEHOLDERS.includes(folder[1]) || folder[2].split(/[\\/]+/).includes('..')) {
          throw new Error(`${what}: "link" must start with {${FOLDER_PLACEHOLDERS.join('}, {')}} and stay inside it.`)
        }
      }
      for (const text of strings(seed.link ?? seed.json)) placeholders(text, what, folderIds)
    }
  }
  const env: unknown = m.env
  if (
    env !== undefined &&
    (typeof env !== 'object' ||
      env === null ||
      Array.isArray(env) ||
      Object.values(env).some((value) => typeof value !== 'string'))
  ) {
    throw new Error(`${origin}: "env" must map variable names to strings.`)
  }
  // The characters GitHub allows: the repository names a folder and an API path.
  if (m.repo !== undefined && (typeof m.repo !== 'string' || !/^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(m.repo))) {
    throw new Error(`${origin}: "repo" must look like owner/name.`)
  }
  return m as Manifest
}

/** A manifest as a developer commits it: `$schema` first, so editors complete and check it. */
export function committable(text: string): string {
  const { $schema: _, ...rest } = JSON.parse(text) as Record<string, unknown>
  return `${JSON.stringify({ $schema: PRODUCT.manifestSchema, ...rest }, null, 2)}\n`
}

/** `where` is the field's quoted name, still open: `origin: "start`. */
function checkStart(start: unknown, where: string): void {
  if (!start || typeof start !== 'object') throw new Error(`${where}" must be an object.`)
  const mode = (start as { mode?: string }).mode
  if (!MODES.includes(mode ?? '')) {
    throw new Error(`${where}.mode" must be ${MODES.join(', ')}.`)
  }
  if (mode !== 'electron' && mode !== 'android' && typeof (start as { run?: string }).run !== 'string') {
    throw new Error(`${where}.run" is required for mode ${mode}.`)
  }
  const cwd = (start as { cwd?: unknown }).cwd
  if (cwd !== undefined) {
    if (mode !== 'electron' && mode !== 'web' && mode !== 'command') throw new Error(`${where}.cwd" is for electron, web and command starts.`)
    inside(cwd, `${where}.cwd"`)
  }
  if (mode === 'android') {
    const android = start as { apk?: unknown; package?: unknown; artifact?: unknown }
    if (android.apk !== undefined) inside(android.apk, `${where}.apk"`)
    if (android.package !== undefined && (typeof android.package !== 'string' || !ANDROID_ID.test(android.package))) {
      throw new Error(`${where}.package" must be an application id, such as com.example.app.`)
    }
    if (android.artifact !== undefined && (typeof android.artifact !== 'string' || android.artifact.trim() === '')) {
      throw new Error(`${where}.artifact" must name a GitHub Actions artifact.`)
    }
  }
}

function checkSteps(steps: unknown, origin: string, field: string): void {
  if (steps === undefined) return
  if (!Array.isArray(steps)) throw new Error(`${origin}: "${field}" must be a list.`)
  for (const step of steps) {
    if (typeof (step as Step)?.run !== 'string') {
      throw new Error(`${origin}: every "${field}" entry needs a "run" string.`)
    }
    if ((step as Step).cwd !== undefined) inside((step as Step).cwd, `${origin}: "${field}" cwd`)
    condition((step as Step).when, `${origin}: "${field}" when`)
  }
}

/**
 * A path a manifest points inside the project. Links are created there and whatever
 * stands in the way is deleted, so "", "." or ".." would take the checkout — or more —
 * with them.
 */
function inside(path: unknown, what: string): void {
  const parts =
    typeof path === 'string' ? path.split(/[\\/]+/).filter((p) => p !== '' && p !== '.') : []
  if (
    typeof path !== 'string' ||
    isAbsolute(path) ||
    /^[A-Za-z]:/.test(path) ||
    parts.length === 0 ||
    parts.includes('..')
  ) {
    throw new Error(`${what} must be a relative path inside the project, not ${JSON.stringify(path)}.`)
  }
}

/** Every string inside a JSON value, however deep. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (value && typeof value === 'object') return Object.values(value).flatMap(strings)
  return []
}

/** A misspelt placeholder would reach the application as text, so each one is checked. */
function placeholders(text: string, what: string, folderIds: Set<string>): void {
  for (const [whole, name, arg] of text.matchAll(PLACEHOLDER)) {
    if (name === 'sha256' && arg !== undefined) {
      inside(arg, `${what}: the file of ${whole}`)
    } else if (name === 'folder' && arg !== undefined) {
      if (!folderIds.has(arg)) throw new Error(`${what}: ${whole} is not one of the manifest's "folders".`)
    } else if (arg !== undefined || !ROOT_PLACEHOLDERS.includes(name)) {
      throw new Error(
        `${what}: unknown placeholder ${whole} (${ROOT_PLACEHOLDERS.map((p) => `{${p}}`).join(', ')}, {folder:id} or {sha256:file}).`
      )
    }
  }
}

/** Folders known for every branch of an application: where an installed copy's folders may be. */
const FOLDER_ROOTS = ['shared', 'short', 'documents', 'appData']
/** TryMyDev's own folders for an application. */
const OWN_ROOTS = ['shared', 'short']

/** A path starting in one of `roots`, and staying inside it. */
function rooted(path: unknown, what: string, roots: string[] = FOLDER_ROOTS): void {
  const match = typeof path === 'string' ? path.match(/^\{([A-Za-z]+)\}([^{}]*)$/) : null
  if (!match || !roots.includes(match[1]) || match[2].split(/[\\/]+/).includes('..')) {
    throw new Error(`${what} must start with {${roots.join('}, {')}} and stay inside it.`)
  }
}

const CONDITIONS = { platform: ['windows', 'macos', 'linux'], gpu: ['nvidia', 'amd', 'none'] } as const

/** A misspelt condition would silently run its step everywhere, so every part is checked. */
function condition(when: unknown, what: string): void {
  if (when === undefined) return
  if (typeof when !== 'object' || when === null || Array.isArray(when)) {
    throw new Error(`${what} must be an object with "platform" and/or "gpu".`)
  }
  for (const [field, value] of Object.entries(when)) {
    const allowed: readonly string[] | undefined = CONDITIONS[field as keyof typeof CONDITIONS]
    if (!allowed) throw new Error(`${what}: unknown condition "${field}" (platform or gpu).`)
    const values: unknown[] = Array.isArray(value) ? value : [value]
    if (values.length === 0 || values.some((v) => typeof v !== 'string' || !allowed.includes(v))) {
      throw new Error(`${what}.${field} must be ${allowed.join(', ')} or a list of them.`)
    }
  }
}

/** The steps of a list that run on this machine. */
export function stepsFor(steps: Step[] | undefined): Step[] {
  return (steps ?? []).filter((step) => matches(step.when))
}

/** The start used on this machine: the only one, or the first variant whose condition matches. */
export function startFor(m: Manifest): StartSpec {
  if (!Array.isArray(m.start)) return m.start
  const start = m.start.find((variant) => matches(variant.when))
  if (!start) {
    const { platform, gpu } = machine()
    throw new Error(`${m.name} has no start for this machine (${platform}, GPU: ${gpu}).`)
  }
  return start
}

/**
 * Every way to build and start on this machine, in the order they are tried: the manifest's own
 * build and start first, then its fallbacks.
 */
export function waysOf(m: Manifest): Fallback[] {
  return [{ build: m.build, start: startFor(m) }, ...(m.fallbacks ?? [])]
}

/** The manifest as one way runs it: that way's build and start, and nothing to fall back to. */
export function wayOf(m: Manifest, way: number): Manifest {
  const chosen = waysOf(m)[way] ?? waysOf(m)[0]
  const { fallbacks: _, ...rest } = m
  return way === 0 ? rest : { ...rest, build: chosen.build, start: chosen.start }
}

export type RuntimeKind = 'node' | 'python' | 'java' | 'android' | 'flutter'

const TOOLS: Record<Exclude<RuntimeKind, 'java' | 'android'>, RegExp> = {
  node: /^(npm|npx|node|electron|pnpm|pnpx|yarn)\b/,
  python: /^(pip|pip3|python|python3|uv)\b/,
  flutter: /^(flutter|dart)\b/
}
/** Gradle builds Android applications: it needs the SDK, and the SDK a JDK. */
const GRADLE = /^(\.[\\/])?gradlew(\.bat)?\b/

/**
 * Whether a manifest needs a runtime: asked for explicitly, or implied by its commands. The
 * Android SDK comes with Gradle and Flutter, the JDK with the SDK.
 */
export function wants(m: Manifest, kind: RuntimeKind): boolean {
  const ways = waysOf(m)
  const lines = [...stepsFor(m.install), ...ways.flatMap((way) => stepsFor(way.build))]
    .map((s) => s.run)
    .concat(ways.flatMap(({ start }) => (start.mode === 'electron' ? 'electron' : start.mode === 'android' ? [] : start.run)))
  if (kind === 'android') return wants(m, 'flutter') || lines.some((line) => GRADLE.test(line))
  if (kind === 'java') return m.runtime?.java !== undefined || wants(m, 'android')
  if (m.runtime?.[kind] !== undefined) return true
  return lines.some((line) => TOOLS[kind].test(line))
}

/** What an `android` start needs at launch, besides what builds the APK: adb, and a device. */
export const startsOnAndroid = (m: Manifest): boolean => waysOf(m).some((way) => way.start.mode === 'android')

/** Identity of a manifest's *behaviour*: what would run, not how it is formatted. */
export function manifestHash(m: Manifest): string {
  return hashString(
    JSON.stringify({
      install: m.install ?? [],
      build: m.build ?? [],
      start: m.start,
      share: m.share ?? [],
      isolate: m.isolate ?? [],
      env: m.env ?? {},
      runtime: m.runtime ?? {},
      // Only when present: approvals given before seeds existed stay valid.
      ...(m.seed ? { seed: m.seed } : {}),
      ...(m.folders ? { folders: m.folders } : {}),
      ...(m.fallbacks ? { fallbacks: m.fallbacks } : {})
    })
  )
}

interface Line {
  text: string
  /** The line starts the application rather than installing or building it. */
  start?: boolean
}

const stepLine = (s: Step): string => (s.cwd ? `${s.run}    (in ${s.cwd})` : s.run)

/**
 * The lines that run on this machine, in order, then each fallback's: its build when it differs from
 * the manifest's, and its start — said to come without the build when it skips one.
 */
function linesOf(m: Manifest): Line[] {
  const [first, ...fallbacks] = waysOf(m)
  const build = JSON.stringify(stepsFor(first.build))
  const lines: Line[] = [...stepsFor(m.install), ...stepsFor(first.build)].map((s) => ({ text: stepLine(s) }))
  lines.push({ text: launchLine(first.start), start: true })
  for (const way of fallbacks) {
    const steps = stepsFor(way.build)
    const own = JSON.stringify(steps) !== build
    if (own) lines.push(...steps.map((s) => ({ text: stepLine(s) })))
    const skips = own && steps.length === 0 && build !== '[]'
    lines.push({ text: `${launchLine(way.start)}${skips ? '    (without the build)' : ''}`, start: true })
  }
  return lines
}

/** The commands that run on this machine, in order, fallbacks last. */
export function commandsOf(m: Manifest): string[] {
  return linesOf(m).map((line) => line.text)
}

/** The lines of `commandsOf` that start the application. */
export function startLines(m: Manifest): string[] {
  return linesOf(m).flatMap((line) => (line.start ? [line.text] : []))
}

/** Where the fallbacks begin in `commandsOf`, when there are any. */
function fallbackFrom(m: Manifest): number | undefined {
  if (!m.fallbacks?.length) return undefined
  return linesOf(m).findIndex((line) => line.start) + 1
}

function launchLine(start: StartSpec): string {
  const at = 'cwd' in start && start.cwd ? `    (in ${start.cwd})` : ''
  if (start.mode === 'electron') return `launch the Electron application${at}`
  if (start.mode === 'android') {
    const from = start.artifact ? `the "${start.artifact}" artifact of GitHub Actions, else ${start.apk ?? 'the APK built'}` : (start.apk ?? 'the APK built')
    return `install ${from} on an Android phone or emulator and open it`
  }
  return `${start.run}${at}`
}

/** The folder an application starts in: the checkout, or the start's `cwd` inside it. */
export function startDir(checkout: string, start: StartSpec): string {
  return 'cwd' in start && start.cwd ? join(checkout, start.cwd) : checkout
}

/** Everything besides commands that changes the disk or what the commands see. */
function settingsOf(m: Manifest): string[] {
  return [
    ...(m.share ?? []).map((s) => `shared by every branch: ${s.path}${s.env ? ` (${s.env})` : ''}`),
    ...(m.isolate ?? []).map((i) => `separate per branch: ${i.env} → ${i.dir}`),
    ...(m.folders ?? []).map((f) => {
      const installed = f.installed
        ? `the installed application's (${f.installed.key} in ${f.installed.file}, else ${f.installed.usual})`
        : undefined
      const first = f.use === 'installed' && installed ? `${installed}, else TryMyDev's ${f.own}` : `TryMyDev's ${f.own}`
      return `folder "${f.label}": ${first}${installed && f.use === 'own' ? `, or ${installed}` : ''} — you can switch`
    }),
    ...(m.seed ?? []).map((s) =>
      s.link !== undefined
        ? `link in the data folder: ${s.path} → ${s.link}`
        : s.merge
          ? `keys set in the data folder at every start: ${s.path} = ${JSON.stringify(s.json)}`
          : `file in the data folder, ${s.always ? 'at every start' : 'once'}: ${s.path} = ${JSON.stringify(s.json)}`
    ),
    ...Object.entries(m.env ?? {}).map(([name, value]) => `environment: ${name}=${value}`)
  ]
}

/** Code from another GitHub repository than the application's own: a fork, a stranger's pull request. */
export function isForeign(app: App, src: Source): boolean {
  return src.kind !== 'local' && app.repo !== undefined && app.repo.toLowerCase() !== sourceName(src).toLowerCase()
}

/**
 * What the tester is shown before anything from a manifest runs on their machine.
 * Nothing is hidden or shortened: a manifest is arbitrary commands, and the person
 * running them is often not the person who wrote them.
 */
export function approvalOf(
  app: App,
  m: Manifest,
  src: Source,
  warnings: string[] = [],
  previous?: string[]
): Approval {
  const commands = commandsOf(m)
  const downloads: string[] = []
  if (wants(m, 'node')) downloads.push('Node.js runtime (~100 MB, once for every application)')
  if (wants(m, 'python')) downloads.push('Python runtime and uv (~150 MB, once for every application)')
  if (wants(m, 'java')) downloads.push('Java runtime, Eclipse Temurin (~190 MB, once for every application)')
  if (wants(m, 'flutter')) downloads.push('Flutter SDK (~1.5 GB, once for every application)')
  const android = wants(m, 'android') || startsOnAndroid(m)
  if (wants(m, 'android')) {
    downloads.push('Android SDK command-line tools (~150 MB), then what the Gradle build asks for (often 1 GB or more)')
  }
  if (startsOnAndroid(m)) {
    downloads.push('adb and scrcpy (~25 MB), to install the application on a phone and show its screen here')
    downloads.push('Without a phone plugged in: the Android emulator and a system image (~2 GB, once)')
  }
  if (android) {
    downloads.push(`Approving accepts the Android Software Development Kit License Agreement for you: ${LICENCE_URL}`)
  }
  if (waysOf(m).some((way) => way.start.mode === 'expo')) {
    downloads.push('Expo Go on the phone (Play Store or App Store) — not installed by TryMyDev')
    warnings = [
      ...warnings,
      'While it runs, the Expo dev server — and the project\'s code it serves — can be reached by every device on this network, not only your phone. Use a network you trust, not a public Wi-Fi.'
    ]
  }
  if (m.source === 'proposed') {
    warnings = [
      ...warnings,
      "An AI client wrote these commands, after reading the project's files and logs — text anyone can write. Approve only commands you would run yourself."
    ]
  }
  const local = src.kind === 'local'
  const repo = sourceName(src)
  if (!local) downloads.push(`Sources of ${repo}`)

  return {
    appId: app.id,
    appName: m.name,
    repo,
    ...(local ? { local } : {}),
    upstream: app.repo,
    foreign: isForeign(app, src),
    manifestHash: manifestHash(m),
    source: m.source,
    commands,
    ...(m.fallbacks?.length ? { fallbackFrom: fallbackFrom(m) } : {}),
    settings: settingsOf(m),
    downloads,
    warnings,
    ...(previous ? { changed: commands.flatMap((command, index) => (previous.includes(command) ? [] : [index])) } : {})
  }
}
