import { mkdir, writeFile } from 'fs/promises'
import { basename, isAbsolute, join, relative } from 'path'
import { spawnTool } from './proc'
import { ensureOsvScanner, osvDir } from './runtimes/osv'
import type { BranchLog } from './logger'
import type { DependencyScan, KnownPackage } from './types'

/** The approval waits this long at most: osv.dev answers in seconds. */
const SCAN_MS = 60_000
/** More output than a real lockfile gives: the rest is not read. */
const OUTPUT_MAX = 32 * 1024 * 1024

/**
 * Before approval, on a stranger's checkout:
 * - `--config` replaces any `osv-scanner.toml` the project ships, which could ignore its own malicious package;
 * - `--no-call-analysis=all`: call analysis compiles the project (Rust runs build scripts) — the only thing in
 *   OSV-Scanner that runs a program, read in its v2.7.1 sources;
 * - `--no-resolve`: lockfiles only, nothing resolved through deps.dev;
 * - `--no-ignore`: a `.gitignore` listing a lockfile does not hide it — npm still installs from it.
 * Package names and versions go to osv.dev; the code does not.
 */
export function scanArgs(checkout: string, config: string): string[] {
  return [
    'scan',
    'source',
    '--recursive',
    '--no-ignore',
    '--no-resolve',
    '--no-call-analysis=all',
    '--x-exclude=node_modules',
    '--x-exclude=.venv',
    '--x-exclude=venv',
    `--config=${config}`,
    '--format=json',
    '--verbosity=error',
    checkout
  ]
}

interface OsvOutput {
  results?: Array<{
    source?: { path?: string }
    packages?: Array<{
      package?: { name?: string; version?: string; ecosystem?: string }
      vulnerabilities?: Advisory[]
    }>
  }>
}

type Advisory = { id?: string; summary?: string; aliases?: string[]; database_specific?: { cwe_ids?: unknown } }

/**
 * OpenSSF's entries are `MAL-…`; GitHub's malware advisories are `GHSA-…` filed under CWE-506, "embedded malicious
 * code" (crossenv) — not every one has an OpenSSF twin.
 */
function isMalicious(advisory: Advisory): boolean {
  const cwe = advisory.database_specific?.cwe_ids
  return [advisory.id, ...(advisory.aliases ?? [])].some((id) => id?.startsWith('MAL-')) || (Array.isArray(cwe) && cwe.includes('CWE-506'))
}

/** OSV-Scanner's JSON: malicious packages one by one, the vulnerable ones counted. */
export function readScan(json: string, checkout: string): DependencyScan {
  const out = JSON.parse(json) as OsvOutput
  const malicious: KnownPackage[] = []
  const vulnerable = new Set<string>()
  for (const result of out.results ?? []) {
    const path = result.source?.path ?? ''
    const rel = isAbsolute(path) ? relative(checkout, path) : path
    const file = (rel.startsWith('..') || isAbsolute(rel) ? basename(path) : rel).replace(/\\/g, '/')
    for (const entry of result.packages ?? []) {
      const pkg = { ecosystem: entry.package?.ecosystem ?? '', name: entry.package?.name ?? '', version: entry.package?.version ?? '' }
      const vulns = entry.vulnerabilities ?? []
      const bad = vulns.filter(isMalicious)
      // One line per package: its OpenSSF entry when there is one, else the first advisory saying so.
      const first = bad.find((v) => v.id?.startsWith('MAL-')) ?? bad[0]
      if (first) malicious.push({ id: first.id ?? '', ...pkg, summary: first.summary, file })
      else if (vulns.length > 0) vulnerable.add(`${pkg.ecosystem}\n${pkg.name}\n${pkg.version}`)
    }
  }
  return { malicious, vulnerable: vulnerable.size }
}

/** Never throws: a check that could not be made says why, and the approval goes on without it. */
export async function scanDependencies(
  checkout: string,
  log: BranchLog,
  signal: AbortSignal,
  proxy?: string,
  scanner: (log: BranchLog) => Promise<string> = ensureOsvScanner
): Promise<DependencyScan> {
  const unavailable = (reason: string): DependencyScan => {
    log.line(`[scan] dependencies not checked: ${reason}`)
    return { malicious: [], vulnerable: 0, unavailable: reason }
  }
  let bin: string
  try {
    bin = await scanner(log)
  } catch (err) {
    return unavailable((err as Error).message.split('\n')[0])
  }
  const config = join(osvDir(), 'trymydev.toml')
  await mkdir(osvDir(), { recursive: true })
  await writeFile(config, "# TryMyDev's own: a project's osv-scanner.toml never decides what is reported.\n")

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(SCAN_MS)])
  const ctx = { toolchain: { pathDirs: [], proxy }, cwd: osvDir(), log, signal: deadline }
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawnTool(bin, scanArgs(checkout, config), ctx, false)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < OUTPUT_MAX) stdout += d.toString()
    })
    child.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)))
    child.on('error', (err) => resolve({ code: null, stdout: '', stderr: err.message }))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
  signal.throwIfAborted()
  if (deadline.aborted) return unavailable(`no answer within ${SCAN_MS / 1000} s`)
  // 128: no lockfile it reads. 0: nothing known. 1: something known.
  if (code === 128) {
    log.line('[scan] no lockfile to check against osv.dev')
    return { malicious: [], vulnerable: 0, nothing: true }
  }
  if (code !== 0 && code !== 1) {
    const last = stderr.trim().split(/\r?\n/).pop()
    return unavailable(`OSV-Scanner stopped (exit code ${code})${last ? `: ${last}` : ''}`)
  }
  let scan: DependencyScan
  try {
    scan = readScan(stdout, checkout)
  } catch {
    return unavailable('OSV-Scanner gave an answer TryMyDev cannot read')
  }
  log.line(
    scan.malicious.length > 0
      ? `[scan] KNOWN MALICIOUS: ${scan.malicious.map((m) => `${m.name}@${m.version} (${m.id}, ${m.file})`).join(', ')}`
      : `[scan] no known malicious package; ${scan.vulnerable} with known vulnerabilities`
  )
  return scan
}
