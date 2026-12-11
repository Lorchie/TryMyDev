import { app as electronApp } from 'electron'
import { environment, readLogTail, reportMarkdown, type ReportData } from '../overlay/report'
import { machineContext, redactText } from '../overlay/redact'
import { appLogPath } from './paths'
import { readState } from './provision'
import * as registry from './registry'
import { refLabel, sourceLabel, sourceName } from './source-url'
import { failureTitle, PHASES, type BranchState, type JobError } from './types'

/**
 * A start that failed, as a report for the developer: the same masked page as the overlay's
 * Report bug button — the sentence the tester read, the error, the branch log and TryMyDev's own.
 */
export async function failureReport(error: JobError): Promise<{ data: ReportData; description: string }> {
  const context = machineContext()
  const mask = (text: string): string => redactText(text, context)
  const branch = registry.branches().find((b) => b.key === error.key)
  const app = branch ? registry.apps().find((a) => a.id === branch.appId) : undefined
  const state: BranchState = branch ? readState(branch.appId, branch.key) : {}
  const at = Date.now()
  const phase = PHASES[error.phase ?? PHASES.length - 1]
  const failed = failureTitle(error.step, error.phase ?? PHASES.length - 1)

  const log = error.logPath ? await readLogTail(error.logPath, context, 200) : []
  const own = await readLogTail(appLogPath(), context, 40)
  const data: ReportData = {
    label: mask(branch ? `${app?.name ?? branch.appId} · ${refLabel(branch)}` : error.key),
    source: branch ? { source: mask(sourceLabel(branch)), commit: state.builtSha ?? state.sha } : undefined,
    at,
    environment: [...(await environment()), `TryMyDev: ${electronApp.getVersion()}`, `Failed at: ${phase} (${error.step})`],
    journal: {
      timeline: [],
      warnings: [],
      errors: [{ t: at, kind: 'error', text: mask(`${failed}: ${error.message.split('\n')[0]}`), detail: mask(error.message) }]
    },
    log: [...log, ...(own.length ? ['', "--- TryMyDev's own log ---", ...own] : [])]
  }
  const description = [error.summary ?? `${failed}.`, ...(error.hint ? ['', `What the tester can do: ${error.hint}`] : [])].join('\n')
  return { data, description: mask(description) }
}

/** What a tester pastes into an issue about TryMyDev itself: no user or host name. */
export async function systemInfo(): Promise<string> {
  const lines = (await environment()).filter((line) => /^(System|GPU): /.test(line))
  return redactText([`TryMyDev: ${electronApp.getVersion()}`, ...lines].join('\n'), machineContext())
}

const ISSUE_FORM = 'https://github.com/Lorchie/TryMyDev/issues/new?template=1-repo-wont-start.yml'
/** GitHub and browsers cut longer addresses. */
export const ISSUE_URL_MAX = 7_500
const SYSTEM_OPTION: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
/** The `step` dropdown's options, in `PHASES` order: a prefilled value must be one of them exactly. */
const STEP_OPTION = ['Download', 'Install', 'Build', 'Start (it built, but the application did not open or closed at once)']
const CUT = '\n\n[… cut to fit the link: the whole report is in your clipboard, paste it over this one …]\n\n'

export interface IssueFields {
  title?: string
  source?: string
  phase?: number
  /** The step cannot be told from the phase: a project TryMyDev could not read. */
  unsure?: boolean
  report?: string
  platform: string
}

/**
 * The "This repo won't start" form, filled through its field ids. A report too long for the
 * address keeps its head and tail; `cut` says so, and the caller hands over the whole one.
 */
export function issueUrl(fields: IssueFields): { url: string; cut: boolean } {
  const params: [string, string][] = []
  if (fields.title) params.push(['title', fields.title])
  if (fields.source) params.push(['source', fields.source])
  const step = fields.unsure ? 'Not sure' : fields.phase === undefined ? undefined : STEP_OPTION[fields.phase]
  if (step) params.push(['step', step])
  const system = SYSTEM_OPTION[fields.platform]
  if (system) params.push(['system', system])
  const build = (report?: string): string => {
    const pairs: [string, string][] = report === undefined ? params : [...params, ['report', report]]
    return pairs.reduce((url, [k, v]) => `${url}&${k}=${encodeURIComponent(v)}`, ISSUE_FORM)
  }

  const report = fields.report
  const full = build(report)
  if (report === undefined || full.length <= ISSUE_URL_MAX) return { url: full, cut: false }
  const budget = ISSUE_URL_MAX - build('').length
  let keep = Math.floor((report.length * budget) / (full.length - build('').length) / 2)
  const shortened = (n: number): string => `${report.slice(0, n)}${CUT}${report.slice(report.length - n)}`
  while (keep > 0 && build(shortened(keep)).length > ISSUE_URL_MAX) keep = Math.floor(keep * 0.95) - 1
  return { url: build(keep > 0 ? shortened(keep) : CUT.trim()), cut: true }
}

/**
 * An issue about a failed start, from the failure TryMyDev showed: its masked report, or none
 * at all when the failure is no longer known — the raw text is never put in a public form.
 */
export async function failureIssue(key: string, error: JobError | undefined): Promise<{ url: string; full?: string; reported: boolean }> {
  const branch = registry.branches().find((b) => b.key === key)
  const mask = (text: string): string => redactText(text, machineContext())
  const source =
    branch?.kind === 'github'
      ? `https://github.com/${branch.owner}/${branch.repo}/${branch.pr ? `pull/${branch.pr}` : `tree/${branch.ref}`}`
      : !branch && error
        ? mask(error.key)
        : undefined
  const report = error ? await failureReport(error) : undefined
  const markdown = report ? reportMarkdown(report.data, report.description) : undefined
  const phase = error ? (error.phase ?? PHASES.length - 1) : undefined
  const name = branch?.kind === 'github' ? sourceName(branch) : branch ? undefined : source
  const failed = error && phase !== undefined ? failureTitle(error.step, phase) : undefined
  const title = `[Repo] ${[name, failed].filter(Boolean).join(' — ')}`.trim()
  const { url, cut } = issueUrl({ title, source, phase, unsure: error?.step === 'manifest', report: markdown, platform: process.platform })
  return { url, full: cut ? markdown : undefined, reported: markdown !== undefined }
}
