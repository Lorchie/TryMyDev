import { app } from 'electron'
import { appLog, errorText } from './applog'
import { readJson, writeJson } from './fsx'
import { request } from './network'
import { updatePath } from './paths'
import { preferences } from './settings'

/**
 * Says that a newer TryMyDev is out; the tester downloads and installs it. Never installed by TryMyDev itself: its
 * installers are not signed, so nothing would tell a release made by someone who took the GitHub account over.
 */
const REPO = 'Lorchie/TryMyDev'
const RELEASES = `https://github.com/${REPO}/releases`
const DAY_MS = 24 * 60 * 60_000

export interface Update {
  version: string
  current: string
  /** The installer for this system, or the release's page where there is none (an Intel Mac). */
  download: string
  notes: string
}

interface UpdateFile {
  /** The newest version GitHub gave, and when it was asked. */
  version?: string
  checkedAt?: number
  /** "Later": nothing is shown before then. */
  hiddenUntil?: number
}

const VERSION = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/

export function newer(candidate: string, current: string): boolean {
  const [a, b] = [candidate, current].map((version) => VERSION.exec(version)?.slice(1).map(Number))
  if (!a || !b) return false
  const at = a.findIndex((part, i) => part !== b[i])
  return at !== -1 && a[at] > b[at]
}

/** The file release.yml attaches for a system. */
export function installerFor(platform: string, arch: string): string | undefined {
  if (platform === 'win32') return 'TryMyDev-Setup.exe'
  if (platform === 'darwin') return arch === 'arm64' ? 'TryMyDev-arm64.dmg' : undefined
  return 'TryMyDev.AppImage'
}

/** The version of GitHub's answer, once the installer is attached: a release exists minutes before its files. */
export function releasedVersion(release: unknown, installer: string | undefined): string | undefined {
  const { tag_name: tag, assets } = (release ?? {}) as { tag_name?: unknown; assets?: unknown }
  if (typeof tag !== 'string' || !VERSION.test(tag)) return undefined
  if (installer && !(Array.isArray(assets) && assets.some((asset) => asset?.name === installer && asset?.state === 'uploaded'))) return undefined
  return tag.replace(/^v/, '')
}

/** Asks GitHub once a day at most. Offline or refused, nothing is shown and the next start asks again. */
export async function availableUpdate({ ask = app.isPackaged, now = Date.now(), current = app.getVersion() } = {}): Promise<Update | null> {
  if (!preferences().updates) return null
  const file = readJson<UpdateFile>(updatePath(), {})
  const installer = installerFor(process.platform, process.arch)
  const age = now - (file.checkedAt ?? 0)
  // A clock set back would otherwise put the next check off for as long.
  if (ask && (age >= DAY_MS || age < 0)) {
    try {
      const res = await request(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'TryMyDev' }
      })
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
      const version = releasedVersion(await res.json(), installer)
      if (version) {
        Object.assign(file, { version, checkedAt: now })
        writeJson(updatePath(), file)
      }
    } catch (err) {
      appLog(`[update] not checked: ${errorText(err)}`)
    }
  }
  if (!file.version || !newer(file.version, current) || now < (file.hiddenUntil ?? 0)) return null
  return {
    version: file.version,
    current,
    download: installer ? `${RELEASES}/latest/download/${installer}` : `${RELEASES}/latest`,
    notes: `${RELEASES}/latest`
  }
}

/** "Later": shown again at the first start after a day. */
export function postponeUpdate(now = Date.now()): void {
  writeJson(updatePath(), { ...readJson<UpdateFile>(updatePath(), {}), hiddenUntil: now + DAY_MS })
}
