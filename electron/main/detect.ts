import { existsSync } from 'fs'
import { join, posix } from 'path'
import type { Fallback, Manifest, StartSpec, Step } from './types'
import { type PackageJson, readText, INSIDE, readPackage, depsOf, listDir } from './detect/files'
import { nodeVersion, withDependencyEngines, oldEnough, legacyOpenSsl } from './detect/node-version'
import { LOCKFILE, INSTALL, Unsupported, packageManagerOf, listsBuilds, nestedProjects, toolOf } from './detect/package-manager'
import { pythonVersion, PYTHON_ENTRIES, NOT_APPS, pythonPackages, pythonProject, pythonDeps, dependsOn, NOT_RUN, opensWindow, streamlitStarts, flaskApp, projectScripts, asgiStarts, declaredForApp } from './detect/python'
import { type ReadmeHints, readmeHints } from './detect/readme'
import { PRODUCTION, SERVES, frameworkDev, byRank, subdirs, workspaceStarts } from './detect/workspace'
import { mobileProject } from './detect/mobile'

/**
 * A best guess for projects that ship no manifest. It covers the common shapes —
 * an npm project, an Electron application, a Python application — and nothing
 * more: anything unusual is what the manifest is for.
 */
export function detectManifest(checkout: string, fallbackName: string): Manifest {
  try {
    return detectHere(checkout, fallbackName)
  } catch (error) {
    if (error instanceof Unsupported) throw error
    // Nothing the root starts: a page at the root (WorldCupROI's index.html beside its notebooks), else the
    // application in a folder below — GDevelop's `newIDE/app`, bee-budget's frontend, flowy's `demo`.
    if (existsSync(join(checkout, 'index.html'))) return staticSite(fallbackName)
    const below = belowRoot(checkout, fallbackName)
    if (below) return below
    throw error
  }
}

/** A folder holding one of these is a project of its own. */
const PROJECT_FILES = ['package.json', 'requirements.txt', 'pyproject.toml', 'manage.py', 'index.html']
/** Three levels down at most (drawio's `src/main/webapp`); bounded, a stranger's tree being read before approval. */
const BELOW_DEPTH = 3
const BELOW_PROJECTS = 12
const BELOW_FOLDERS = 200

function belowRoot(checkout: string, fallbackName: string): Manifest | undefined {
  const found: string[] = []
  let level = subdirs(checkout, '').filter((dir) => !NOT_APPS.test(dir))
  for (let depth = 1; depth <= BELOW_DEPTH && level.length > 0 && found.length < BELOW_PROJECTS; depth++) {
    found.push(...level.filter((dir) => PROJECT_FILES.some((f) => existsSync(join(checkout, dir, f)))))
    level = level
      .filter((dir) => !found.includes(dir))
      .flatMap((dir) => subdirs(checkout, dir).filter((d) => !NOT_APPS.test(d.split('/').pop()!)))
      .slice(0, BELOW_FOLDERS)
  }
  for (const dir of byRank(found)) {
    try {
      const manifest = detectHere(join(checkout, dir), fallbackName)
      if (manifest.start && !Array.isArray(manifest.start) && (manifest.start.mode === 'android' || manifest.start.mode === 'expo')) continue
      return inFolder(dir, manifest)
    } catch {
      /* the next folder */
    }
  }
  return undefined
}

/** A manifest detected in `dir`, its steps, starts and keys moved there. */
function inFolder(dir: string, manifest: Manifest): Manifest {
  const at = (cwd?: string): string => posix.join(dir, cwd ?? '')
  const step = (s: Step): Step => ({ ...s, cwd: at(s.cwd) })
  const start = (s: StartSpec): StartSpec => ('run' in s || s.mode === 'electron' ? ({ ...s, cwd: at((s as { cwd?: string }).cwd) } as StartSpec) : s)
  return {
    ...manifest,
    install: manifest.install?.map(step),
    build: manifest.build?.map(step),
    start: start(manifest.start as StartSpec),
    ...(manifest.fallbacks ? { fallbacks: manifest.fallbacks.map((f) => ({ ...(f.build ? { build: f.build.map(step) } : {}), start: start(f.start) })) } : {}),
    ...(manifest.cacheKeys
      ? { cacheKeys: Object.fromEntries(Object.entries(manifest.cacheKeys).map(([k, files]) => [k, files.map((f) => posix.join(dir, f))])) }
      : {})
  }
}

function detectHere(checkout: string, fallbackName: string): Manifest {
  const mobile = mobileProject(checkout, fallbackName)
  if (mobile) return mobile

  const pkg = readPackage(checkout)
  const hints = readmeHints(checkout, pkg?.scripts)
  const python = pythonProject(checkout, hints.requirements)
  if (!pkg && !python && existsSync(join(checkout, 'index.html'))) return staticSite(fallbackName)
  if (!pkg && !python) {
    throw new Error(
      'This project could not be recognised automatically.\n' +
        'Ask its developer for a manifest, or write one describing how to install, ' +
        'build and start it.'
    )
  }

  const install: Step[] = []
  const build: Step[] = []

  const pm = pkg ? packageManagerOf(checkout, pkg) : undefined
  const tool = pkg && pm ? toolOf(pkg, pm) : undefined
  const subprojects = pkg ? nestedProjects(checkout, pkg) : []
  if (pkg && pm && tool) {
    const root = pm === 'pnpm' && listsBuilds(checkout, pkg) ? { run: 'pnpm install' } : INSTALL[pm]
    install.push({ run: root.run.replace(pm, tool) })
    for (const nested of subprojects) {
      // pnpm reads its build list from the workspace root as well: allowing every build overrode n8n's `libpq: false`.
      const own = nested.pm === 'pnpm' && (listsBuilds(checkout, pkg) || listsBuilds(join(checkout, nested.dir), readPackage(join(checkout, nested.dir)) ?? {}))
      install.push({ ...(own ? { run: 'pnpm install' } : INSTALL[nested.pm]), cwd: nested.dir })
    }
    if (pkg.scripts?.build && !electronDevScript(pkg)) build.push({ run: `${tool} run build` })
  }
  if (python) install.push(...python.install)
  // Django serves its pages from a database it creates itself: without `migrate` every page is an error. A database
  // the project expects elsewhere (Postgres) fails here, and the start without the build is tried next.
  if (python && existsSync(join(checkout, 'manage.py'))) build.push({ run: 'python manage.py migrate --noinput' })
  const pythonNeeds = pythonDeps(checkout, [...hints.requirements, ...(python?.keys ?? []).filter((key) => key.endsWith('.txt'))])
  const flask = python ? flaskApp(checkout, pythonNeeds) : undefined
  const [start, ...others] = startsOf(checkout, pkg, tool ?? 'npm', hints, pythonNeeds, flask)
  // One package whose first start is its own dev server serves its sources, not its production build: chartdb's
  // `lint && tsc -b && vite build` cost 70 s before `vite`. Monorepos keep the build: members need each other's output.
  const devFirst =
    !!pkg &&
    !python &&
    build.length > 0 &&
    !depsOf(pkg).electron &&
    !pkg.workspaces &&
    !existsSync(join(checkout, 'pnpm-workspace.yaml')) &&
    'run' in start &&
    start.run === `${tool} run dev` &&
    SERVES.test(pkg.scripts?.dev ?? '')
  const forApp = python ? declaredForApp(checkout) : undefined
  const node = pkg ? oldEnough(withDependencyEngines(nodeVersion(checkout, pkg), checkout, pkg), checkout, pkg) : undefined
  const env = {
    ...(pkg && legacyOpenSsl(checkout, pkg, node) ? { NODE_OPTIONS: '--openssl-legacy-provider' } : {}),
    ...(flask ? { FLASK_APP: flask } : {})
  }

  return {
    name: pkg?.name ?? fallbackName,
    // Passed as written: the Node runtime understands ranges such as ">=18".
    runtime: { ...(pkg ? { node } : {}), ...(python ? { python: pythonVersion(checkout) } : {}) },
    install,
    ...(devFirst ? devServerFirst(build, start, others) : { build, start, ...fallbacksOf(build, start, others, forApp) }),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    cacheKeys: {
      ...(pkg && pm ? { node: [LOCKFILE[pm], ...subprojects.map((n) => `${n.dir}/${LOCKFILE[n.pm]}`)] } : {}),
      ...(python ? { python: python.keys } : {})
    },
    source: 'detected'
  }
}

/**
 * A page and its files, nothing to install (2048, GitHub Pages sites): served as they are by Python's own
 * server — no package fetched — on the loopback only.
 */
function staticSite(name: string): Manifest {
  return {
    name,
    install: [],
    build: [],
    start: { mode: 'web', run: 'python -m http.server {port} --bind 127.0.0.1', port: 8000 },
    source: 'detected'
  }
}

const SCRIPT_REF = /\b(?:npm run|npm run-script|pnpm run|pnpm|yarn run|yarn)\s+([\w:.-]+)/g

/** The scripts a script runs, itself and its pre and post included. */
function reachedFrom(scripts: Record<string, string>, name: string, seen = new Set<string>()): Set<string> {
  if (seen.has(name) || scripts[name] === undefined) return seen
  seen.add(name)
  reachedFrom(scripts, `pre${name}`, seen)
  reachedFrom(scripts, `post${name}`, seen)
  for (const m of scripts[name].matchAll(SCRIPT_REF)) reachedFrom(scripts, m[1], seen)
  return seen
}

/**
 * A web project with a desktop shell beside it: its `build` builds the website, never the Electron entry, and
 * `electron:dev` is how its developers run the desktop application (next-ai-draw-io: `next build`, then
 * `dist-electron/main/index.js` was missing). Read from package.json alone, as the Forge case.
 */
function electronDevScript(pkg: PackageJson): string | undefined {
  const deps = depsOf(pkg)
  const scripts = pkg.scripts ?? {}
  if (!deps.electron) return undefined
  const reached = reachedFrom(scripts, 'build')
  return Object.keys(scripts).find((name) => /^(?:electron[:-](?:dev|start)|(?:dev|start):electron)$/.test(name) && !reached.has(name))
}

/** An Electron project: its window, or the project's own scripts when its entry is made as it starts. */
function electronStarts(pkg: PackageJson, tool: string, hints: ReadmeHints): StartSpec[] {
  const starts: StartSpec[] = []
  const scripts = pkg.scripts ?? {}
  const dev = electronDevScript(pkg)
  if (dev) starts.push({ mode: 'command', run: `${tool} run ${dev}` })
  // Electron Forge with a bundler writes the entry package.json names (`.webpack/main`) only
  // when it starts the application: nothing to hand to Electron, the project's own script is run.
  // Read from package.json alone — a file check would change once that script has run.
  const deps = depsOf(pkg)
  const bundled = deps['@electron-forge/plugin-webpack'] ?? deps['@electron-forge/plugin-vite']
  if (bundled && !scripts.build && scripts.start) starts.push({ mode: 'command', run: `${tool} start` })
  starts.push({ mode: 'electron' })
  // No entry where package.json says: the project's own scripts start it their way.
  if (scripts.start) starts.push({ mode: 'command', run: `${tool} start` })
  if (scripts.dev) starts.push({ mode: 'command', run: `${tool} run dev` })
  // What the README runs, after what package.json says.
  for (const name of hints.scripts) starts.push({ mode: 'command', run: `${tool} run ${name}` })
  return unique(starts)
}

/**
 * Each way the project offers to start, the likeliest first; the next one is tried when one fails before the
 * application is up. A `command` start is up as soon as it runs: it comes after those that can fail.
 */
function startsOf(
  checkout: string,
  pkg: PackageJson | undefined,
  tool: string,
  hints: ReadmeHints,
  pythonNeeds: string,
  flask: string | undefined
): StartSpec[] {
  if (pkg && depsOf(pkg).electron) return electronStarts(pkg, tool, hints)
  const starts: StartSpec[] = []
  const scripts = pkg?.scripts ?? {}

  starts.push(...streamlitStarts(checkout, pythonNeeds))
  starts.push(...asgiStarts(checkout, pythonNeeds))
  // A game or a desktop window serves no address: it is up once it runs (Masendor, Atari-Racer).
  const entryMode = opensWindow(pythonNeeds) ? 'command' : 'web'
  for (const entry of PYTHON_ENTRIES.filter((f) => existsSync(join(checkout, f)))) starts.push({ mode: entryMode, run: `python ${entry}` })
  for (const entry of hints.python) starts.push({ mode: entryMode, run: `python ${entry}` })
  if (existsSync(join(checkout, 'manage.py'))) {
    starts.push({ mode: 'web', run: 'python manage.py runserver 127.0.0.1:{port}', port: 8000 })
  }
  if (flask) starts.push({ mode: 'web', run: 'python -m flask run --port {port}', port: 5000 })
  if (dependsOn(pythonNeeds, 'mkdocs') && existsSync(join(checkout, 'mkdocs.yml'))) {
    starts.push({ mode: 'web', run: 'python -m mkdocs serve --dev-addr 127.0.0.1:{port}', port: 8000 })
  }
  starts.push(...projectScripts(checkout))

  const members = pkg ? workspaceStarts(checkout, pkg, tool) : []
  // A root `dev` running every package at once (turbo, vue-vben-admin's `turbo-run`, `pnpm -r`) stops when any of
  // them does: one application first.
  const wide = /\bturbo(?:-run)?\b|\bnx\s+run-many\b|\blerna\b|\s(?:-r|--recursive|--parallel)\b/.test(scripts.dev ?? '')
  if (wide) starts.push(...members)
  // Next serves nothing without `app` or `pages`: next-learn's root only holds the course folders, each its own app.
  const noNext = !!pkg && !!depsOf(pkg).next && !NEXT_SOURCES.some((dir) => existsSync(join(checkout, dir)))
  const runsNext = (script?: string): boolean => noNext && /\bnext\b/.test(script ?? '')
  const framework = pkg && !noNext ? frameworkDev(depsOf(pkg), tool) : undefined
  if (scripts.dev && !runsNext(scripts.dev)) starts.push({ mode: 'web', run: `${tool} run dev` })
  // `next start` serves a production build the project may never have made (next-learn): its dev server first.
  if (framework && PRODUCTION.test(scripts.start ?? '')) starts.push(framework)
  if (scripts.start && !runsNext(scripts.start)) starts.push({ mode: 'web', run: `${tool} start` })
  if (framework) starts.push(framework)
  for (const name of ['serve', 'server'].filter((n) => scripts[n])) starts.push({ mode: 'web', run: `${tool} run ${name}` })
  // A monorepo whose desktop application lives in a package: the root only names it (Trilium's
  // `electron:start` → `pnpm run --filter desktop dev`), and that application opens its own window.
  const desktop = Object.keys(scripts).find((name) => /^(?:(?:electron|desktop)[:-](?:start|dev|serve)|(?:start|dev|serve)[:-](?:electron|desktop))$/.test(name))
  if (desktop) starts.push({ mode: 'command', run: `${tool} run ${desktop}` })
  for (const name of hints.scripts) starts.push({ mode: 'web', run: `${tool} run ${name}` })
  if (!wide) starts.push(...members)

  // The one top-level script meant to be run (UVR.py, a Tk window): it may open no address.
  if (!pkg) {
    const main = listDir(checkout)
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .filter((f) => f.endsWith('.py') && INSIDE.test(f) && !NOT_RUN.test(f) && /if\s+__name__\s*==\s*['"]__main__['"]/.test(readText(checkout, f) ?? ''))
    if (main.length === 1) starts.push({ mode: 'command', run: `python ${main[0]}` })
    else starts.push(...pythonPackages(checkout))
  }
  if (starts.length > 0) return unique(starts)

  // Never `test`: todomvc's ran Cypress, element-web's and graphic-walker's did not exist.
  throw new Error(
    pkg
      ? 'package.json names no script that starts the application (dev, start, serve) and no framework TryMyDev knows.\n' +
          'Ask its developer for a manifest, or write one describing how to start it.'
      : 'This Python project has no entry point TryMyDev recognises (main.py, app.py, server.py, webui.py, manage.py, a package with __main__.py).\n' +
          'Ask its developer for a manifest, or write one describing how to start it.'
  )
}

const NEXT_SOURCES = ['app', 'pages', 'src/app', 'src/pages']

/** One start per command: the same command in another mode would only fail the same way. */
function unique(starts: StartSpec[]): StartSpec[] {
  const seen = new Set<string>()
  return starts.filter((start) => {
    const id = `${'run' in start ? start.run : start.mode}\n${'cwd' in start ? start.cwd : ''}`
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/** The dev server without the build first; with it next, should it need what the build writes; then the others. */
function devServerFirst(build: Step[], start: StartSpec, others: StartSpec[]): Pick<Manifest, 'build' | 'start' | 'fallbacks'> {
  return {
    build: [],
    start,
    fallbacks: [{ build, start }, ...others.map((other) => ({ build, start: other })), ...others.map((other) => ({ start: other }))]
  }
}

/**
 * The other starts after the build, then every start without it: a build failing at what starting does not
 * need — an installer for every architecture (actual), FreeTube's NSIS after its entry was written — is no
 * reason not to start. Last, the likeliest starts once more, with what the project declares for its application apart.
 */
function fallbacksOf(build: Step[], first: StartSpec, others: StartSpec[], forApp?: Step): { fallbacks?: Fallback[] } {
  const fallbacks: Fallback[] = [
    ...others.map((start) => ({ ...(build.length > 0 ? { build } : {}), start })),
    ...(build.length > 0 ? [first, ...others].map((start) => ({ start })) : []),
    ...(forApp ? [first, ...others].slice(0, 2).map((start) => ({ build: [...build, forApp], start })) : [])
  ]
  return fallbacks.length > 0 ? { fallbacks } : {}
}
