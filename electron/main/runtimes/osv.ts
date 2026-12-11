import { existsSync } from 'fs'
import { join } from 'path'
import { withLock } from '../lock'
import { runtimeDir } from '../paths'
import { fetchFile } from './download'
import type { BranchLog } from '../logger'

/** Google's OSV-Scanner: a project's lockfiles checked against osv.dev, OpenSSF's malicious packages included. */
const OSV_VERSION = '2.7.1'

/** Copied from `osv-scanner_SHA256SUMS` of the v2.7.1 release. */
const OSV_SHA256: Record<string, string> = {
  'osv-scanner_darwin_amd64': 'b8420d5485ba792626315f1bf9a5a2046e971d38eea75bf9090c38852dbc3b1b',
  'osv-scanner_darwin_arm64': 'b22c02877a811c8f78956e8643efa554932b7378f590d13f8e97d4e9448a29f3',
  'osv-scanner_linux_amd64': 'fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8',
  'osv-scanner_linux_arm64': '983d22fbad9724514e3fcc6acc83b5fa64c5ffa6b0d9f510028f22c1b223ff81',
  'osv-scanner_windows_amd64.exe': '7121dcf420aefbbf89a7f0050c4d3094e079ff93afd334dfc96f16b02ec85800',
  'osv-scanner_windows_arm64.exe': '5f3998b55c9268f8468502bbcb60645038fd5b145ee5e685e6ae2a32e923afc7'
}

/** The release file for this machine, if Google builds one. */
export function osvAsset(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
  const os = ({ win32: 'windows', darwin: 'darwin', linux: 'linux' } as Record<string, string>)[platform]
  const cpu = ({ x64: 'amd64', arm64: 'arm64' } as Record<string, string>)[arch]
  if (!os || !cpu) return undefined
  return `osv-scanner_${os}_${cpu}${os === 'windows' ? '.exe' : ''}`
}

export const osvDir = (): string => runtimeDir('osv-scanner', `osv-scanner-${OSV_VERSION}`)

/** Downloaded once, its digest pinned here: never run unverified. */
export async function ensureOsvScanner(log: BranchLog): Promise<string> {
  // Tests: no program fetched from the Internet runs on the developer's machine for them.
  if (process.env.TRYMYDEV_NO_DEPENDENCY_SCAN === '1') throw new Error('switched off (TRYMYDEV_NO_DEPENDENCY_SCAN)')
  const asset = osvAsset()
  if (!asset) throw new Error(`OSV-Scanner has no build for ${process.platform} ${process.arch}`)
  const bin = join(osvDir(), asset)
  if (existsSync(bin)) return bin
  return withLock(`runtime:osv-scanner-${OSV_VERSION}`, async () => {
    if (existsSync(bin)) return bin
    log.line(`[runtime] OSV-Scanner ${OSV_VERSION}`)
    return fetchFile({
      url: `https://github.com/google/osv-scanner/releases/download/v${OSV_VERSION}/${asset}`,
      dest: bin,
      checksum: { value: OSV_SHA256[asset] },
      log
    })
  })
}
