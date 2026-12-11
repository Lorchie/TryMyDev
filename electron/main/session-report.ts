import type { Entry } from '../overlay/journal'
import { CSP, esc, image, prose, STYLE } from '../overlay/html'
import { clock, fence, type ReportData } from '../overlay/report'

/** The bug report sits beside the test report: its name is enough, and the path would show the user's folder. */
const fileName = (path: string): string => path.split(/[\\/]/).pop() ?? path

/**
 * The report of an agent's test session: what it checked, the bugs it found with their
 * screenshots, and the environment — one self-contained HTML page, and the same as Markdown
 * for an issue. Everything in it was masked when it was recorded.
 */

export type CheckResult = 'passed' | 'failed' | 'blocked'
export type Severity = 'critical' | 'major' | 'minor'

export interface Check {
  t: number
  name: string
  result: CheckResult
  observed: string
  /** A PNG, base64. */
  screenshot?: string
}

export interface Bug {
  t: number
  title: string
  severity: Severity
  steps: string
  expected: string
  actual: string
  screenshot?: string
  /** Errors of the application when the bug was reported, newest first. */
  errors: Entry[]
  /** The bug report page written for it. */
  file?: string
}

export interface Session {
  started: number
  checks: Check[]
  bugs: Bug[]
}

export interface SessionReport {
  session: Session
  finished: number
  /** The agent's conclusion. */
  summary: string
  /** What could not be tested, and why. */
  untested: string
  data: ReportData
}

/** Screenshots a session keeps: a long session would make a page of hundreds of megabytes. */
export const SCREENSHOTS_KEPT = 40
const LOG_LINES = 60

export function newSession(now = Date.now()): Session {
  return { started: now, checks: [], bugs: [] }
}

/** How many screenshots the session holds already. */
export function screenshots(session: Session): number {
  return [...session.checks, ...session.bugs].filter((item) => item.screenshot).length
}

const SEVERITIES: Severity[] = ['critical', 'major', 'minor']
const RESULT_WORDS: Record<CheckResult, string> = { passed: 'Passed', failed: 'Failed', blocked: 'Blocked' }

function counts(session: Session): { passed: number; failed: number; blocked: number; bugs: number } {
  const of = (result: CheckResult): number => session.checks.filter((c) => c.result === result).length
  return { passed: of('passed'), failed: of('failed'), blocked: of('blocked'), bugs: session.bugs.length }
}

/** Failed first: the bugs, worst first, then the checks in the order they were made. */
function sortedBugs(session: Session): Bug[] {
  return [...session.bugs].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.t - b.t)
}

function verdict(session: Session): string {
  const c = counts(session)
  if (session.bugs.some((b) => b.severity === 'critical')) return 'Not ready: critical bugs found'
  if (c.bugs > 0 || c.failed > 0) return 'Bugs found'
  if (c.passed === 0) return 'Nothing was verified'
  if (c.blocked > 0) return 'Passed, with parts not tested'
  return 'Passed'
}

function duration(from: number, to: number): string {
  const minutes = Math.max(0, Math.round((to - from) / 60_000))
  return minutes < 1 ? 'less than a minute' : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

function day(t: number): string {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${clock(t)}`
}

const oneLine = (text: string): string => text.replace(/\s*\r?\n\s*/g, ' ').replace(/</g, '\\<').replace(/\|/g, '\\|')

function source(data: ReportData): string | undefined {
  if (!data.source) return undefined
  return `${data.source.source}${data.source.commit ? ` · commit ${data.source.commit.slice(0, 12)}` : ''}`
}

// ── Markdown ─────────────────────────────────────────────────────────────────

export function sessionMarkdown(report: SessionReport): string {
  const { session, data } = report
  const c = counts(session)
  const out: string[] = [`# Test report: ${oneLine(data.label)}`, '']
  out.push(`**${verdict(session)}** — ${c.passed} passed, ${c.failed} failed, ${c.blocked} blocked, ${c.bugs} bug${c.bugs === 1 ? '' : 's'}.`, '')
  const from = source(data)
  if (from) out.push(`- Source: ${oneLine(from)}`)
  out.push(`- Tested: ${day(session.started)}, ${duration(session.started, report.finished)}`, '')

  if (report.summary.trim()) out.push('## Summary', '', report.summary.trim(), '')

  out.push('## Bugs', '')
  if (session.bugs.length === 0) out.push('_No bug was reported._', '')
  sortedBugs(session).forEach((bug, i) => {
    out.push(`### ${i + 1}. ${oneLine(bug.title)} (${bug.severity})`, '')
    out.push('**Steps to reproduce**', '', bug.steps.trim() || '_Not given._', '')
    out.push(`**Expected:** ${oneLine(bug.expected) || '_not given_'}`, '', `**Actual:** ${oneLine(bug.actual) || '_not given_'}`, '')
    if (bug.errors.length > 0) {
      out.push('Errors in the application at that moment:', '')
      for (const e of bug.errors) out.push(`- ${clock(e.t)} ${oneLine(e.text)}`)
      out.push('')
    }
  })

  out.push('## Checks', '')
  if (session.checks.length === 0) out.push('_No check was recorded._', '')
  else {
    out.push('| # | Check | Result | Observed |', '|---|---|---|---|')
    session.checks.forEach((check, i) => out.push(`| ${i + 1} | ${oneLine(check.name)} | ${RESULT_WORDS[check.result]} | ${oneLine(check.observed)} |`))
    out.push('')
  }

  if (report.untested.trim()) out.push('## Not tested', '', report.untested.trim(), '')

  const errors = data.journal.errors.slice(0, 15)
  if (errors.length > 0) {
    out.push(`## Errors during the session (${data.journal.errors.length})`, '')
    for (const e of errors) out.push(`- ${clock(e.t)} ${oneLine(e.text)}${e.count && e.count > 1 ? ` (×${e.count})` : ''}`)
    out.push('')
  }

  out.push('## Environment', '', `- Application: ${oneLine(data.label)}`)
  for (const line of data.environment) out.push(`- ${oneLine(line)}`)
  out.push('')
  if (data.log.length > 0) out.push('## Log', '', fence(data.log.slice(-LOG_LINES).join('\n')), '')
  out.push('---', '', '_Made with TryMyDev by an AI agent testing through the application\'s windows. Masking is best-effort: read the report before sending it._', '')
  return out.join('\n')
}

// ── HTML ─────────────────────────────────────────────────────────────────────

export function sessionHtml(report: SessionReport): string {
  const { session, data } = report
  const c = counts(session)
  const from = source(data)
  const errorList = (entries: Entry[]): string =>
    `<ul class="errors">${entries.map((e) => `<li>${esc(clock(e.t))} ${esc(e.text)}${e.count && e.count > 1 ? ` (×${e.count})` : ''}</li>`).join('')}</ul>`

  const bugs = sortedBugs(session)
    .map(
      (bug, i) => `<article class="card bug"><header><h3>${i + 1}. ${esc(bug.title)}</h3><span class="pill ${bug.severity}">${bug.severity}</span></header>
<dl><dt>Steps</dt><dd>${prose(bug.steps) || '<em>Not given.</em>'}</dd><dt>Expected</dt><dd>${prose(bug.expected) || '<em>Not given.</em>'}</dd><dt>Actual</dt><dd>${prose(bug.actual) || '<em>Not given.</em>'}</dd>
<dt>Reported</dt><dd>${esc(clock(bug.t))}${bug.file ? ` · <code>${esc(fileName(bug.file))}</code>` : ''}</dd></dl>
${bug.errors.length ? `<details open><summary>Errors in the application at that moment</summary>${errorList(bug.errors)}</details>` : ''}
${image(bug.screenshot, bug.title)}</article>`
    )
    .join('\n')

  const checks = session.checks
    .map(
      (check, i) => `<tr><td>${i + 1}</td><td>${esc(check.name)}</td><td><span class="pill ${check.result}">${RESULT_WORDS[check.result]}</span></td><td>${prose(check.observed)}${
        check.screenshot ? `<details><summary>Screenshot</summary>${image(check.screenshot, check.name)}</details>` : ''
      }</td></tr>`
    )
    .join('\n')

  const errors = data.journal.errors.slice(0, 15)
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${CSP}
<title>Test report — ${esc(data.label)}</title><style>${STYLE}</style></head>
<body><main>
<h1>Test report: ${esc(data.label)}</h1>
<p class="meta">${from ? `${esc(from)} · ` : ''}${esc(day(session.started))} · ${esc(duration(session.started, report.finished))}</p>
<section class="card verdict"><strong>${esc(verdict(session))}</strong>
<span class="pill passed">${c.passed} passed</span><span class="pill failed">${c.failed} failed</span><span class="pill blocked">${c.blocked} blocked</span><span class="pill critical">${c.bugs} bug${c.bugs === 1 ? '' : 's'}</span></section>
${report.summary.trim() ? `<h2>Summary</h2><section class="card">${prose(report.summary)}</section>` : ''}
<h2>Bugs</h2>${bugs || '<p class="meta">No bug was reported.</p>'}
<h2>Checks</h2>${checks ? `<table><thead><tr><th>#</th><th>Check</th><th>Result</th><th>Observed</th></tr></thead><tbody>${checks}</tbody></table>` : '<p class="meta">No check was recorded.</p>'}
${report.untested.trim() ? `<h2>Not tested</h2><section class="card">${prose(report.untested)}</section>` : ''}
${errors.length ? `<h2>Errors during the session (${data.journal.errors.length})</h2><section class="card">${errorList(errors)}</section>` : ''}
<h2>Environment</h2><section class="card"><ul><li>Application: ${esc(data.label)}</li>${data.environment.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></section>
${data.log.length ? `<h2>Log</h2><details><summary>Last ${Math.min(LOG_LINES, data.log.length)} lines</summary><pre>${esc(data.log.slice(-LOG_LINES).join('\n'))}</pre></details>` : ''}
<footer>Made with TryMyDev by an AI agent testing through the application's windows. Masking is best-effort: read the report before sending it.</footer>
</main></body></html>
`
}

export function sessionFileName(label: string, at: number, extension: 'html' | 'md'): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const slug = label.normalize('NFKD').replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase()
  return `test-report-${slug || 'app'}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${extension}`
}
