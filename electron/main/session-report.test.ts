import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ReportData } from '../overlay/report'
import { newSession, screenshots, sessionFileName, sessionHtml, sessionMarkdown, type Session, type SessionReport } from './session-report'

const at = new Date(2026, 10, 18, 14, 0, 0).getTime()

const data: ReportData = {
  label: 'Modly · dev',
  source: { source: 'lightningpixel/modly@dev', commit: '0123456789abcdef' },
  at,
  environment: ['System: Windows 11 (x64)'],
  journal: { timeline: [], errors: [{ t: at, kind: 'error', text: 'Network: POST /api/generate → 500' }], warnings: [] },
  log: ['server ready', 'Traceback: boom']
}

function session(): Session {
  const s = newSession(at)
  s.checks.push({ t: at, name: 'Import an image', result: 'passed', observed: 'The image shows in the viewport.' })
  s.checks.push({ t: at, name: 'Generate a mesh', result: 'failed', observed: 'An error toast.', screenshot: 'UE5H' })
  s.checks.push({ t: at, name: 'Export to STL', result: 'blocked', observed: 'No mesh to export.' })
  s.bugs.push({
    t: at,
    title: 'Minor <b>layout</b> glitch',
    severity: 'minor',
    steps: '1. Open settings',
    expected: 'Aligned',
    actual: 'Shifted',
    errors: []
  })
  s.bugs.push({
    t: at + 1,
    title: 'Generate fails with <script>alert(1)</script>',
    severity: 'critical',
    steps: '1. Import chair.png\n2. Click Generate',
    expected: 'A mesh',
    actual: 'An error toast',
    screenshot: 'UE5H',
    errors: [{ t: at, kind: 'error', text: 'Network: POST /api/generate → 500' }],
    file: 'C:\\Users\\Jerome\\data\\reports\\bug-report-modly-dev.html'
  })
  return s
}

const report = (s: Session): SessionReport => ({ session: s, finished: at + 25 * 60_000, summary: 'Generation is broken.', untested: 'Extensions: none installed.', data })

describe('session report', () => {
  it('gives the verdict and counts first, the worst bug first', () => {
    const md = sessionMarkdown(report(session()))
    assert.match(md, /^# Test report: Modly · dev/)
    assert.match(md, /\*\*Not ready: critical bugs found\*\* — 1 passed, 1 failed, 1 blocked, 2 bugs\./)
    assert.match(md, /Source: lightningpixel\/modly@dev · commit 0123456789ab/)
    assert.match(md, /25 min/)
    assert.ok(md.indexOf('Generate fails') < md.indexOf('Minor'))
    assert.match(md, /\| 2 \| Generate a mesh \| Failed \| An error toast\. \|/)
    assert.match(md, /## Not tested\n\nExtensions: none installed\./)
    assert.match(md, /Traceback: boom/)
  })

  it('writes a page that shows the agent\'s text and never runs it', () => {
    const html = sessionHtml(report(session()))
    assert.doesNotMatch(html, /<script>/)
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.match(html, /Content-Security-Policy" content="default-src 'none'; img-src data:/)
    assert.match(html, /<img src="data:image\/png;base64,UE5H"/)
    assert.match(html, /<ol><li>Import chair\.png<\/li><li>Click Generate<\/li><\/ol>/)
    assert.match(html, /class="pill critical">critical/)
    assert.match(html, /<code>bug-report-modly-dev\.html<\/code>/)
    assert.doesNotMatch(html, /Jerome/)
  })

  it('refuses anything but base64 as an image', () => {
    const s = session()
    s.bugs[1].screenshot = '" onerror="alert(1)'
    s.checks[1].screenshot = undefined
    assert.doesNotMatch(sessionHtml(report(s)), /onerror/)
  })

  it('says when nothing was verified, and when everything passed', () => {
    assert.match(sessionMarkdown(report(newSession(at))), /\*\*Nothing was verified\*\*/)
    const ok = newSession(at)
    ok.checks.push({ t: at, name: 'Open', result: 'passed', observed: 'Opens.' })
    assert.match(sessionMarkdown(report(ok)), /\*\*Passed\*\* — 1 passed/)
  })

  it('counts its screenshots and names its files', () => {
    assert.equal(screenshots(session()), 2)
    assert.equal(sessionFileName('Modly · dev', at, 'html'), 'test-report-modly-dev-20261118-140000.html')
  })
})
