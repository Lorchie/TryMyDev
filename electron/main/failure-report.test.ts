import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { reportMarkdown } from '../overlay/report'
import { failureIssue, failureReport, ISSUE_URL_MAX, issueUrl } from './failure-report'
import { failurePhase } from './jobs'
import * as registry from './registry'
import { cleanup, tempDir, useUserData } from './testing'

let data: string
let work: string

before(() => {
  data = useUserData()
  work = tempDir('trymydev-failure-')
})
after(() => cleanup(data, work))

describe('failureReport', () => {
  it("reports a failed start with the tester's sentence, the error and the masked log", async () => {
    const app = registry.addApp('owner/broken')
    const branch = registry.addBranch(app.id, { kind: 'github' as const, owner: 'owner', repo: 'broken', ref: 'main' })
    const log = join(work, 'branch.log')
    writeFileSync(log, `$ npm install\nnpm error path ${join(homedir(), 'secret-project')}\nnpm error code 1\n`)
    const { data: report, description } = await failureReport({
      key: branch.key,
      step: 'install',
      phase: 1,
      message: `Command failed (exit code 1): npm install`,
      logTail: '',
      logPath: log,
      summary: "The project's dependencies could not be installed. Nothing on this computer can fix it: send this report to the developer.",
      forDeveloper: true
    })
    const markdown = reportMarkdown(report, description)
    assert.match(markdown, /# Bug report: broken · main/)
    assert.match(markdown, /send this report to the developer/)
    assert.match(markdown, /Install failed: Command failed \(exit code 1\): npm install/)
    assert.match(markdown, /Failed at: Install \(install\)/)
    assert.ok(report.log.some((line) => line.includes('npm error code 1')))
    assert.ok(!markdown.includes(homedir()), 'the user folder is masked')
  })

  it('fills the issue form with the masked report, by its field ids', async () => {
    const app = registry.addApp('owner/issue')
    const branch = registry.addBranch(app.id, { kind: 'github' as const, owner: 'owner', repo: 'issue', ref: 'main', pr: 7 })
    const log = join(work, 'issue.log')
    writeFileSync(log, `npm error path ${join(homedir(), 'secret-project')}\n`)
    const error = { key: branch.key, step: 'build' as const, phase: 2, message: 'Command failed', logTail: '', logPath: log, summary: 'The build failed.' }
    const { url, full, reported } = await failureIssue(branch.key, error)
    const params = new URL(url).searchParams
    assert.equal(reported, true)
    assert.equal(full, undefined)
    assert.equal(params.get('template'), '1-repo-wont-start.yml')
    assert.equal(params.get('source'), 'https://github.com/owner/issue/pull/7')
    assert.equal(params.get('step'), 'Build')
    assert.equal(params.get('title'), '[Repo] owner/issue — Build failed')
    assert.match(params.get('report')!, /Build failed: Command failed/)
    assert.ok(!params.get('report')!.includes(homedir()), 'the user folder is masked')
  })

  it('names a project TryMyDev could not read as such, not as a failed download', async () => {
    const app = registry.addApp('owner/unread')
    const branch = registry.addBranch(app.id, { kind: 'github' as const, owner: 'owner', repo: 'unread', ref: 'main' })
    assert.equal(failurePhase('manifest'), 1)
    const error = { key: branch.key, step: 'manifest' as const, phase: failurePhase('manifest'), message: 'This project could not be recognised automatically.', logTail: '', logPath: '' }
    const params = new URL((await failureIssue(branch.key, error)).url).searchParams
    assert.equal(params.get('title'), '[Repo] owner/unread — Could not read the project')
    assert.equal(params.get('step'), 'Not sure')
    assert.match(params.get('report')!, /Could not read the project: This project could not be recognised/)
    assert.doesNotMatch(params.get('report')!, /Download failed|Install failed/)
  })

  it('keeps the head and tail of a report too long for the address', () => {
    const report = `HEAD${'x'.repeat(20_000)}TAIL`
    const short = issueUrl({ report: 'short', phase: 3, platform: 'darwin' })
    assert.equal(short.cut, false)
    assert.equal(new URL(short.url).searchParams.get('step'), 'Start (it built, but the application did not open or closed at once)')
    assert.equal(new URL(short.url).searchParams.get('system'), 'macOS')
    const long = issueUrl({ report, source: 'https://github.com/o/r/tree/main', platform: 'win32' })
    assert.equal(long.cut, true)
    assert.ok(long.url.length <= ISSUE_URL_MAX, `${long.url.length}`)
    assert.ok(long.url.length > ISSUE_URL_MAX - 500, 'the room is used')
    const kept = new URL(long.url).searchParams.get('report')!
    assert.ok(kept.startsWith('HEAD') && kept.endsWith('TAIL'))
    assert.match(kept, /whole report is in your clipboard/)
    const wide = issueUrl({ report: 'é'.repeat(10_000), platform: 'linux' })
    assert.ok(wide.cut && wide.url.length <= ISSUE_URL_MAX)
  })

  it('reports an address that never became a branch', async () => {
    const { data: report } = await failureReport({ key: 'nobody/nothing@x', step: 'resolve', message: 'Not Found', logTail: '', logPath: '' })
    assert.equal(report.label, 'nobody/nothing@x')
    assert.equal(report.source, undefined)
  })
})
