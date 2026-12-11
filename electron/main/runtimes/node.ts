import { existsSync, readdirSync } from 'fs'
import { join } from 'path'
import { withLock } from '../lock'
import { request } from '../network'
import { runtimeDir, storeDir } from '../paths'
import { fetchArchive } from './download'
import type { BranchLog } from '../logger'

/**
 * Electron can run as Node, but not well enough: under ELECTRON_RUN_AS_NODE the
 * Electron 33 postinstall stalls inside @electron/get and exits 0 without
 * downloading its binary. A real Node makes every npm lifecycle script behave as
 * it does on a developer machine, and it is the same download for every app.
 */
export const SHIPPED_NODE = '22.23.2'

/**
 * Digests of the SHIPPED_NODE archives, copied from nodejs.org/dist/v22.23.2/SHASUMS256.txt:
 * the Node shipped by default is checked against what was reviewed, not only against the
 * server that serves it. Other versions are checked against SHASUMS256.txt.
 */
const DEFAULT_SHA256: Record<string, string> = {
  'win-x64': '1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97',
  'win-arm64': 'fec025a6da31757e3b6af84c5a1628e9d38442ca99a2161091d78f2fcfa35ef3',
  'darwin-x64': '58e99022c2ff89395576cc7fd4d98cea24bb68081475d5f88b801ee8729fb026',
  'darwin-arm64': '61130f394c1630d211dd50aecc4353d379480f36d3ac913cd85dbba1aed585c6',
  'linux-x64': 'b294a556e639d64338823920e5866c21c02741742d2e1529ee1a225c1ec9252a',
  'linux-arm64': '013b59cfd2819703a6f4a14ab891fc46fc2a4e3f5bcd92de3fb4929b43e35b30'
}

type Wanted = { exact: string } | { major: string; range: string }

/**
 * What a manifest or an `engines` field asks for. An exact version is taken as is.
 * Anything else — "20", "20.x", "^20.17", ">=18" — names a major line: the version
 * we ship when it satisfies the request, otherwise the latest release of that line.
 * Never "20.0.0": the npm we ship requires Node 20.17 or later.
 */
function wanted(version?: string): Wanted {
  const clean = (version ?? '').trim().replace(/^v/, '')
  if (/^\d+\.\d+\.\d+$/.test(clean)) return { exact: clean }
  const major = clean.match(/\d+/)?.[0]
  if (!major || satisfies(SHIPPED_NODE, clean)) return { exact: SHIPPED_NODE }
  // The newest line the range allows, a long-term one (even) first: "^18 || ^20" and ">=18 <21"
  // are 20, ">=18 <20" and "<20 >=18" are 18.
  const named = (clean.match(/(?<![\d.])\d+/g) ?? []).map(Number).filter((n) => n < 1000)
  const allowed: number[] = []
  for (let line = Math.max(...named); line >= Math.min(...named); line--) {
    if (satisfies(`${line}.999.999`, clean)) allowed.push(line)
  }
  return { major: String(allowed.find((line) => line % 2 === 0) ?? allowed[0] ?? major), range: clean }
}

/**
 * Whether a version meets an npm range: `||`, `>=` `<=` `>` `<` `=`, `^`, `~`, x-ranges and
 * hyphen ranges. Anything it cannot read is not met, and the range's first major is taken.
 */
export function satisfies(version: string, range: string): boolean {
  const v = version.split('.').map(Number)
  const cmp = (a: number[], b: number[]): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  /** A partial version: its numbers, and how many were given before an x or the end. */
  const partial = (text: string): { at: number[]; given: number } | undefined => {
    const parts = text.replace(/^v/, '').split('.')
    if (parts.length > 3) return undefined
    const at: number[] = []
    for (const part of parts) {
      if (/^[x*]$/i.test(part)) break
      if (!/^\d+$/.test(part)) return undefined
      at.push(Number(part))
    }
    const given = at.length
    while (at.length < 3) at.push(0)
    return { at, given }
  }
  /** The first version past `at` once part `i` goes up: bump([18, 2, 1], 1) is 18.3.0. */
  const bump = (at: number[], i: number): number[] => at.map((n, k) => (k < i ? n : k === i ? n + 1 : 0))
  /** The version just above everything a partial covers: 18.2 → 18.3.0, 18 → 19.0.0. */
  const above = ({ at, given }: { at: number[]; given: number }): number[] =>
    given === 0 ? [Infinity, 0, 0] : bump(at, given - 1)

  const meets = (comparator: string): boolean | undefined => {
    const m = comparator.match(/^(>=|<=|>|<|=|\^|~)?\s*(\S+)$/)
    if (!m) return undefined
    const p = partial(m[2])
    if (!p) return undefined
    const low = p.at
    switch (m[1]) {
      case '>=': return cmp(v, low) >= 0
      case '>': return cmp(v, above(p)) >= 0
      case '<': return cmp(v, low) < 0
      case '<=': return cmp(v, above(p)) < 0
      case '^': {
        if (!p.given) return true
        const first = low.slice(0, p.given).findIndex((n) => n !== 0)
        return cmp(v, low) >= 0 && cmp(v, bump(low, first < 0 ? p.given - 1 : first)) < 0
      }
      case '~': return !p.given || (cmp(v, low) >= 0 && cmp(v, bump(low, Math.min(p.given, 2) - 1)) < 0)
      default: return cmp(v, low) >= 0 && cmp(v, above(p)) < 0
    }
  }

  return range.split('||').some((set) => {
    const hyphen = set.trim().match(/^(\S+)\s+-\s+(\S+)$/)
    const comparators = hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`] : set.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/).filter(Boolean)
    if (!comparators.length) return true
    return comparators.every((c) => meets(c) === true)
  })
}

function slug(): string {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  if (process.platform === 'win32') return `win-${arch}`
  if (process.platform === 'darwin') return `darwin-${arch}`
  return `linux-${arch}`
}

export interface NodeRuntime {
  id: string
  bin: string
  /** Directory holding the binary, to put on PATH. */
  dir: string
}

function layout(version: string): NodeRuntime {
  const id = `node-${version}-${slug()}`
  const dir = runtimeDir('node', id)
  const bin = process.platform === 'win32' ? join(dir, 'node.exe') : join(dir, 'bin', 'node')
  return { id, bin, dir: process.platform === 'win32' ? dir : join(dir, 'bin') }
}

/** The runtime already on disk, or null. Never touches the network. */
export function cachedNode(version?: string): NodeRuntime | null {
  const want = wanted(version)
  const exact = 'exact' in want ? want.exact : newestInstalled(want.major, want.range)
  if (!exact) return null
  const rt = layout(exact)
  return existsSync(rt.bin) ? rt : null
}

/** Highest complete release of a major line already on disk, one meeting the range first. */
function newestInstalled(major: string, range: string): string | undefined {
  let names: string[]
  try {
    names = readdirSync(join(storeDir(), 'node'))
  } catch {
    return undefined
  }
  const pattern = new RegExp(`^node-(${major}\\.\\d+\\.\\d+)-${slug()}$`)
  const installed = names
    .map((name) => name.match(pattern)?.[1])
    .filter((version): version is string => version !== undefined && existsSync(layout(version).bin))
    .sort((a, b) => {
      const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)]
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
    })
  return installed.filter((version) => satisfies(version, range)).pop()
}

/**
 * Latest release of a major line meeting the range, from the index nodejs.org publishes newest first:
 * `>=22.23.5` is a later 22 than the one shipped (material-ui), not the shipped one.
 */
async function latestOf(major: string, range: string): Promise<string> {
  const res = await request('https://nodejs.org/dist/index.json')
  if (!res.ok) throw new Error(`Could not list the Node.js releases (HTTP ${res.status}).`)
  const releases = ((await res.json()) as { version: string }[]).filter((r) => r.version.startsWith(`v${major}.`))
  const release = releases.find((r) => satisfies(r.version.slice(1), range)) ?? releases[0]
  if (!release) throw new Error(`Node.js ${major} does not exist.`)
  return release.version.slice(1)
}

export async function ensureNode(version: string | undefined, log: BranchLog): Promise<NodeRuntime> {
  const cached = cachedNode(version)
  if (cached) return cached

  const want = wanted(version)
  const resolved = 'exact' in want ? want.exact : await latestOf(want.major, want.range)
  const rt = layout(resolved)

  return withLock(`runtime:${rt.id}`, async () => {
    if (existsSync(rt.bin)) return rt

    const isZip = process.platform === 'win32'
    const name = `node-v${resolved}-${slug()}`
    const file = `${name}.${isZip ? 'zip' : 'tar.gz'}`
    log.line(`[runtime] Node ${resolved} (${slug()})`)

    const pinned = resolved === SHIPPED_NODE ? DEFAULT_SHA256[slug()] : undefined
    await fetchArchive({
      url: `https://nodejs.org/dist/v${resolved}/${file}`,
      dest: runtimeDir('node', rt.id),
      checksum: pinned ? { value: pinned } : { url: `https://nodejs.org/dist/v${resolved}/SHASUMS256.txt`, file },
      strip: 1,
      log
    })

    if (!existsSync(rt.bin)) throw new Error(`Node runtime missing after extraction: ${rt.bin}`)
    log.line(`[runtime] Node ready: ${rt.bin}`)
    return rt
  })
}
