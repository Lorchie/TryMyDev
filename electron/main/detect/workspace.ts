/** Monorepos and frameworks: which member is the application, and the dev server a framework brings. */
import { existsSync } from 'fs'
import { join } from 'path'
import type { StartSpec } from '../types'
import { type PackageJson, depsOf, INSIDE, listDir, readPackage, readText } from './files'

/** A start script serving a build it does not make. */
export const PRODUCTION = /\b(?:next|nuxt|nuxi)\s+start\b|\b(?:vite|astro)\s+preview\b/

/** Dev servers known by their package: a project with no script for them is still started by them. */
const FRAMEWORKS: [string, string, number][] = [
  ['next', 'npx next dev --port {port}', 3000],
  ['nuxt', 'npx nuxi dev --port {port}', 3000],
  ['astro', 'npx astro dev --port {port}', 4321],
  ['@sveltejs/kit', 'npx vite dev --port {port} --strictPort', 5173],
  ['@angular/cli', 'npx ng serve --port {port}', 4200],
  ['gatsby', 'npx gatsby develop --port {port}', 8000],
  ['vite', 'npx vite --port {port} --strictPort', 5173]
]

/**
 * The framework's own dev server, through the project's package manager: npx in a pnpm tree ran a `.bin` shim
 * whose `%~dp0` cmd.exe took for the checkout (vue-vben-admin: `b\vite\bin\vite.js` not found).
 */
export function frameworkDev(deps: Record<string, string>, pm: string): StartSpec | undefined {
  const known = FRAMEWORKS.find(([name]) => deps[name])
  const exec = /\bpnpm\b/.test(pm) ? `${pm} exec` : /\byarn\b/.test(pm) ? pm : 'npx'
  return known && { mode: 'web', run: known[1].replace(/^npx\b/, exec), port: known[2] }
}

/** Names that say a folder holds the application, the likeliest first; backends and APIs come after any other. */
const PREFERRED = ['frontend', 'web', 'client', 'desktop', 'app', 'www', 'site', 'ui', 'demo', 'playground', 'project']

const BACKEND = /(?:^|[-_.])(?:backend|server|api|core|lib|shared|common|utils?)(?:[-_.]|$)/i

function rank(dir: string): number {
  const name = dir.split('/').pop()!.toLowerCase()
  const at = PREFERRED.findIndex((word) => new RegExp(`(?:^|[-_.])${word}(?:[-_.]|$)`).test(name))
  return at >= 0 ? at : PREFERRED.length + (BACKEND.test(name) ? 1 : 0)
}

export function byRank(dirs: string[]): string[] {
  return [...dirs].sort((a, b) => rank(a) - rank(b) || a.split('/').length - b.split('/').length || a.localeCompare(b))
}

export function subdirs(checkout: string, dir: string): string[] {
  return listDir(checkout, dir)
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !/^(?:node_modules|vendor|third_party|dist|build|out)$/.test(e.name))
    .map((e) => (dir ? `${dir}/${e.name}` : e.name))
}

/** The folders a workspace declares (`workspaces`, pnpm-workspace.yaml): `apps/*` read one level down. */
function workspaceDirs(checkout: string, pkg: PackageJson): string[] {
  const declared = Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces?.packages ?? [])
  // `[ \t]`, not `\s`: that crosses lines, and a file of blank lines was tried from each of them.
  const pnpm = [...(readText(checkout, 'pnpm-workspace.yaml') ?? '').matchAll(/^[ \t]*-[ \t]*['"]?([\w@./*-]+)['"]?[ \t]*$/gm)].map((m) => m[1])
  return [...new Set([...declared, ...pnpm])].flatMap((pattern) => {
    if (typeof pattern !== 'string' || pattern.startsWith('.')) return []
    // `a/../../x` would start another branch's checkout, its sibling in the short folder.
    const glob = pattern.match(/^(.+)\/\*\*?$/)
    if (glob) return INSIDE.test(glob[1]) ? subdirs(checkout, glob[1]) : []
    return INSIDE.test(pattern) && existsSync(join(checkout, pattern, 'package.json')) ? [pattern] : []
  })
}

/**
 * Applications inside a workspace whose root does not start one (element-web's `apps/web`): a member with a dev or
 * start script and a dev server, Electron or a framework, started in its folder. Libraries have neither.
 */
/** A script running a dev server or a desktop application itself. */
export const SERVES =
  /(?:^|[\s;&|])(?:vite|next\s+dev|nuxi?\s+dev|astro\s+dev|ng\s+serve|gatsby\s+develop|webpack(?:-dev-server|\s+serve)|react-scripts\s+start|vue-cli-service\s+serve|parcel|electron(?:-vite)?)(?=\s|$)/

export function workspaceStarts(checkout: string, pkg: PackageJson, pm: string): StartSpec[] {
  return byRank(workspaceDirs(checkout, pkg))
    .flatMap((dir): StartSpec[] => {
      const member = readPackage(join(checkout, dir))
      const deps = depsOf(member)
      const script = member?.scripts?.dev ? 'dev' : member?.scripts?.start ? 'start' : undefined
      // A dependency named, or the script calling a dev server itself (vue-vben-admin's members take vite from a catalog).
      const serves = SERVES.test(member?.scripts?.[script ?? ''] ?? '')
      if (!script || !(serves || deps.electron || FRAMEWORKS.some(([name]) => deps[name]) || deps['react-scripts'] || deps['webpack-dev-server'])) return []
      return [{ mode: deps.electron ? 'command' : 'web', run: `${pm} run ${script}`, cwd: dir } as StartSpec]
    })
    .slice(0, 3)
}
