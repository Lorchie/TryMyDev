import { app, screen, type BrowserWindow } from 'electron'
import { open } from 'fs/promises'
import { arch, cpus, release, totalmem, version } from 'os'
import { CSP, esc, image, link, prose, STYLE } from './html'
import type { Entry, Journal, JournalSnapshot } from './journal'
import { pullChecklist, readPull } from './pull'
import type { Checklist } from './pull-text'
import { redactText, type RedactContext } from './redact'

/** What TryMyDev knows about the branch, handed to the overlay. */
export interface ReportSource {
  /** `owner/repo@ref`, or its pull request. */
  source: string
  commit?: string
  /** The branch's log file: a backend's errors are only there. */
  log?: string
  /** A pull request's `pull.json`: its test boxes, as the tester ticked them, go in the report. */
  pull?: string
}

/** A pull request's boxes when the report was prepared. */
export interface PullSnapshot {
  title: string
  url: string
  checklist: Checklist[]
}

export interface ReportData {
  label: string
  source?: ReportSource
  at: number
  environment: string[]
  journal: JournalSnapshot
  /** The end of the branch's log, masked. */
  log: string[]
  pull?: PullSnapshot
}

export function pullSnapshot(source: ReportSource | undefined): PullSnapshot | undefined {
  const file = source?.pull ? readPull(source.pull) : undefined
  return file ? { title: file.title, url: file.url, checklist: pullChecklist(file) } : undefined
}

const LOG_LINES_IN_REPORT = 40
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ORPHAN_KEY_END = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/

const pad = (n: number): string => String(n).padStart(2, '0')

export function clock(t: number): string {
  const d = new Date(t)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function stamp(t: number): string {
  const d = new Date(t)
  const offset = -d.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const zone = `UTC${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock(t)} (${zone})`
}

/** A code block no line of `text` can close early. */
export function fence(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const ticks = '`'.repeat(Math.max(3, longest + 1))
  return `${ticks}text\n${text}\n${ticks}`
}

/**
 * Untrusted text as one line of an issue: no line breaks, no HTML, no link or image, and no
 * mention — it would notify people from the tester's account. Backslashes and backticks are
 * escaped first, so the code span around each `@name` is the only one in the line.
 */
const inline = (text: string): string =>
  text
    .replace(/\s*\r?\n\s*/g, ' ')
    .replace(/[\\`[\]<]/g, '\\$&')
    .replace(/(^|\W)@([A-Za-z0-9][\w-]*(?:\/[\w.-]+)?)/g, '$1`@$2`')

const repeated = (entry: Entry): string => (entry.count && entry.count > 1 ? ` (×${entry.count})` : '')

const LABELS: Partial<Record<Entry['kind'], string>> = { error: '**Error** ', crash: '**Crash** ' }

export function reportMarkdown(data: ReportData, description: string): string {
  const { journal } = data
  const out: string[] = [`# Bug report: ${inline(data.label)}`, '', '## What happened', '']
  out.push(description.trim() || '_No description given._', '')

  out.push('## Error', '')
  const [latest, ...earlier] = journal.errors
  if (!latest) {
    out.push('No error was recorded in the application. A failure of its backend or server would be in the log below.', '')
  } else {
    out.push(`**${clock(latest.t)}** ${inline(latest.text)}${repeated(latest)}`, '')
    if (latest.detail) out.push(fence(latest.detail), '')
    if (earlier.length > 0) {
      out.push('Earlier errors:', '')
      for (const entry of earlier.slice(0, 9)) out.push(`- ${clock(entry.t)} ${inline(entry.text)}${repeated(entry)}`)
      out.push('')
    }
  }

  if (journal.warnings.length > 0) {
    out.push(`## Warnings (${journal.warnings.length})`, '')
    for (const entry of journal.warnings.slice(0, 10)) out.push(`- ${clock(entry.t)} ${inline(entry.text)}${repeated(entry)}`)
    out.push('')
  }

  if (data.pull && data.pull.checklist.length > 0) {
    const done = data.pull.checklist.filter((task) => task.done).length
    out.push(`## Pull request checklist (${done}/${data.pull.checklist.length})`, '', `[${inline(data.pull.title)}](${data.pull.url})`, '')
    for (const task of data.pull.checklist) out.push(`- [${task.done ? 'x' : ' '}] ${inline(task.text)}`)
    out.push('')
  }

  out.push('## Steps (last 10 minutes)', '')
  if (journal.timeline.length === 0) out.push('_Nothing was recorded in the last 10 minutes._')
  for (const entry of journal.timeline) {
    out.push(`- ${clock(entry.t)} ${LABELS[entry.kind] ?? ''}${inline(entry.text)}${repeated(entry)}`)
  }
  out.push('')

  out.push('## Environment', '', `- Application: ${inline(data.label)}`)
  if (data.source) {
    const commit = data.source.commit ? ` · commit ${data.source.commit.slice(0, 12)}` : ''
    out.push(`- Source: ${inline(data.source.source)}${commit}`)
  }
  out.push(`- Reported: ${stamp(data.at)}`)
  for (const line of data.environment) out.push(`- ${inline(line)}`)
  out.push('')

  if (data.log.length > 0) {
    const shown = data.log.slice(-LOG_LINES_IN_REPORT)
    const more = data.log.length > shown.length ? ` — the last ${data.log.length} are in the report page` : ''
    out.push('## Log', '', `Last ${shown.length} lines${more}.`, '', fence(shown.join('\n')), '')
  }

  out.push(
    '---',
    '',
    '_Made with TryMyDev. Typed text is never recorded; tokens, e-mail addresses, user folders, computer names and web address parameters are masked. Masking is best-effort: read the report before sending it._',
    ''
  )
  return out.join('\n')
}

export interface PreparedReport {
  data: ReportData
  screenshot?: Buffer
  /** The screenshot, small enough for the report form. */
  preview?: string
}

/** The window as it is now: its last actions taken first, so the last click is in the report. */
export async function prepareReport(
  window: BrowserWindow,
  label: string,
  source: ReportSource | undefined,
  journal: Journal,
  take: () => Promise<void>
): Promise<PreparedReport> {
  await take()
  const image = await window.webContents.capturePage()
  const data: ReportData = {
    label,
    source,
    at: Date.now(),
    environment: await environment(window),
    journal: journal.snapshot(),
    log: source?.log ? await readLogTail(source.log, journal.context) : [],
    pull: pullSnapshot(source)
  }
  if (image.isEmpty()) return { data }
  return { data, screenshot: image.toPNG(), preview: image.resize({ width: 400 }).toDataURL() }
}

/** Said on every page: a report that comes as anything else did not come from TryMyDev. */
export const REPORT_NOTICE = 'A TryMyDev bug report is always one .html file with no script. A .zip, a program or any other file sent as a report did not come from TryMyDev.'

/** The whole report as one page, opened with a double click: screenshot inside, logs folded, the Markdown to copy into an issue. */
export function reportPage(data: ReportData, description: string, screenshot?: Buffer): Buffer {
  const { journal } = data
  const entry = (e: Entry): string => `<li>${esc(clock(e.t))} ${esc(e.text)}${esc(repeated(e))}</li>`
  const out: string[] = [
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${CSP}`,
    `<title>Bug report — ${esc(data.label)}</title><style>${STYLE}</style></head>
<body><main>`,
    `<h1>Bug report: ${esc(data.label)}</h1>`,
    `<p class="meta">${data.source ? `${esc(data.source.source)}${data.source.commit ? ` · commit ${esc(data.source.commit.slice(0, 12))}` : ''} · ` : ''}${esc(stamp(data.at))}</p>`,
    `<h2>What happened</h2><section class="card">${prose(description) || '<p><em>No description given.</em></p>'}</section>`
  ]

  const [latest, ...earlier] = journal.errors
  out.push('<h2>Error</h2><section class="card">')
  if (!latest) out.push('<p>No error was recorded in the application. A failure of its backend or server would be in the log below.</p>')
  else {
    out.push(`<p class="error"><strong>${esc(clock(latest.t))}</strong> ${esc(latest.text)}${esc(repeated(latest))}</p>`)
    if (latest.detail) out.push(`<pre>${esc(latest.detail)}</pre>`)
    if (earlier.length > 0) out.push(`<details open><summary>Earlier errors</summary><ul class="errors">${earlier.slice(0, 9).map(entry).join('')}</ul></details>`)
  }
  out.push('</section>')

  if (journal.warnings.length > 0) {
    out.push(`<h2>Warnings (${journal.warnings.length})</h2><section class="card"><ul class="errors">${journal.warnings.slice(0, 10).map(entry).join('')}</ul></section>`)
  }

  if (data.pull && data.pull.checklist.length > 0) {
    const done = data.pull.checklist.filter((task) => task.done).length
    const tasks = data.pull.checklist.map((task) => `<li>${task.done ? '☑' : '☐'} ${esc(task.text)}</li>`).join('')
    out.push(`<h2>Pull request checklist (${done}/${data.pull.checklist.length})</h2><section class="card"><p>${link(data.pull.url, data.pull.title)}</p><ul class="tasks">${tasks}</ul></section>`)
  }

  if (screenshot) out.push(`<h2>Screenshot</h2>${image(screenshot.toString('base64'), `The window of ${data.label}`)}`)

  const steps = journal.timeline.map((e) => `<li>${esc(clock(e.t))} ${e.kind === 'error' || e.kind === 'crash' ? `<strong class="error">${e.kind === 'error' ? 'Error' : 'Crash'}</strong> ` : ''}${esc(e.text)}${esc(repeated(e))}</li>`)
  out.push(`<h2>Steps (last 10 minutes)</h2><section class="card">${steps.length ? `<ul>${steps.join('')}</ul>` : '<p><em>Nothing was recorded in the last 10 minutes.</em></p>'}</section>`)

  out.push(`<h2>Environment</h2><section class="card"><ul><li>Application: ${esc(data.label)}</li>${data.environment.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></section>`)
  if (data.log.length > 0) out.push(`<h2>Log</h2><details><summary>Last ${data.log.length} lines</summary><pre>${esc(data.log.join('\n'))}</pre></details>`)
  out.push(`<h2>For an issue</h2><details><summary>The same report as Markdown, to copy</summary><pre>${esc(reportMarkdown(data, description))}</pre></details>`)
  out.push(
    `<footer><p>${esc(REPORT_NOTICE)}</p><p>Made with TryMyDev. Typed text is never recorded; tokens, e-mail addresses, user folders, computer names and web address parameters are masked. Masking is best-effort: read the report before sending it.</p></footer>`,
    '</main></body></html>',
    ''
  )
  return Buffer.from(out.join('\n'), 'utf-8')
}

export function reportFileName(label: string, at: number): string {
  const d = new Date(at)
  const slug = label
    .normalize('NFKD')
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
  const when = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  return `bug-report-${slug || 'app'}-${when}.html`
}

/**
 * The end of a log, masked as a whole — a private key spans several lines — and without
 * terminal colours. A partial first line is dropped.
 */
export async function readLogTail(path: string, context: RedactContext, maxLines = 400, maxBytes = 256_000): Promise<string[]> {
  let handle
  try {
    handle = await open(path, 'r')
  } catch {
    return []
  }
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, size - length)
    let text = buffer.toString('utf-8').replace(ANSI, '')
    if (length < size) {
      const first = text.indexOf('\n')
      text = first < 0 ? '' : text.slice(first + 1)
    }
    // Masked before the lines are cut, or a key whose BEGIN line falls out would leave its body.
    // The read itself may start inside a key: an END with no BEGIN before it ends one.
    const end = text.match(ORPHAN_KEY_END)
    if (end?.index !== undefined && !/-----BEGIN [A-Z ]*PRIVATE KEY/.test(text.slice(0, end.index))) {
      text = `[redacted]${text.slice(end.index + end[0].length)}`
    }
    return redactText(text, context)
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .slice(-maxLines)
  } finally {
    await handle.close()
  }
}

const VENDORS: Record<number, string> = { 0x10de: 'NVIDIA', 0x1002: 'AMD', 0x8086: 'Intel', 0x106b: 'Apple', 0x5143: 'Qualcomm' }

interface GpuDevice {
  vendorId?: number
  deviceId?: number
  deviceString?: string
  driverVersion?: string
  active?: boolean
}

/** The machine, as a developer needs it to reproduce: no names, no serial numbers. */
export async function environment(window?: BrowserWindow): Promise<string[]> {
  const lines = [`System: ${version()} ${release()} (${arch()})`]
  const locale = (app as { getSystemLocale?: () => string }).getSystemLocale?.() ?? app.getLocale()
  if (locale) lines.push(`Language: ${locale}`)
  const cpu = cpus()
  if (cpu.length > 0) lines.push(`CPU: ${cpu[0].model.trim()} · ${cpu.length} threads`)
  lines.push(`Memory: ${Math.round(totalmem() / 1024 ** 3)} GB`)
  try {
    const info = (await app.getGPUInfo('basic')) as { gpuDevice?: GpuDevice[] }
    const gpus = (info.gpuDevice ?? []).map((gpu) => {
      const name = gpu.deviceString || `${VENDORS[gpu.vendorId ?? 0] ?? 'GPU'} ${(gpu.deviceId ?? 0).toString(16)}`
      return `${name}${gpu.driverVersion ? ` (driver ${gpu.driverVersion})` : ''}`
    })
    if (gpus.length > 0) lines.push(`GPU: ${[...new Set(gpus)].join(', ')}`)
  } catch {
    /* no GPU information on this platform */
  }
  lines.push(`Runtime: Electron ${process.versions.electron} · Chrome ${process.versions.chrome}`)
  if (window && !window.isDestroyed()) {
    const [width, height] = window.getContentSize()
    const scale = screen.getDisplayMatching(window.getBounds()).scaleFactor
    lines.push(`Window: ${width}×${height} at ${Math.round(scale * 100)}%`)
  }
  return lines
}
