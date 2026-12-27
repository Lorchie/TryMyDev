import { useEffect, useState } from 'react'
import { ExternalAIPanel } from './ai'
import type { AppView, Approval, BranchView, JobError, Settings, Theme, UsageEntry } from './env'

/** What the tester sees of a start, in order; the main process numbers its events the same way. */
export const PHASES = ['Download', 'Install', 'Build', 'Start'] as const

const SYSTEM_NAME: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
const systemName = (): string => SYSTEM_NAME[window.trymydev.platform] ?? 'system'

export function Modal({
  title,
  sub,
  tone,
  width,
  onClose,
  children,
  actions
}: {
  title: string
  sub?: string
  tone?: 'error'
  width?: 'narrow' | 'wide'
  onClose: () => void
  children: React.ReactNode
  actions: React.ReactNode
}): JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="overlay" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
        className={['dialog', tone, width].filter(Boolean).join(' ')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-head">
          <div>
            <h2 id="dialog-title">{title}</h2>
            {sub && <span className="dialog-sub">{sub}</span>}
          </div>
          <button className="close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="dialog-body">{children}</div>
        <div className="dialog-actions">{actions}</div>
      </div>
    </div>
  )
}

/**
 * The bug report of an application running on Android, written from this window: the overlay
 * cannot reach a phone. Its screen, the application's errors and the log, masked, as the
 * overlay's report has them; the tester describes, reads the preview, and saves.
 */
export function AndroidReportDialog({ branch, onClose }: { branch: BranchView; onClose: () => void }): JSX.Element {
  const [prepared, setPrepared] = useState<{ markdown: string; logs: string; screenshot?: string } | null>(null)
  const [description, setDescription] = useState('')
  const [preview, setPreview] = useState('')
  const [screenshot, setScreenshot] = useState(true)
  const [saved, setSaved] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    window.trymydev
      .reportStart(branch.key)
      .then((report) => {
        setPrepared(report)
        setPreview(report.markdown)
      })
      .catch((err) => setError(clean(err)))
    return () => void window.trymydev.reportClose(branch.key)
  }, [branch.key])

  useEffect(() => {
    if (!prepared) return
    const timer = setTimeout(() => void window.trymydev.reportPreview(branch.key, description).then(setPreview), 250)
    return () => clearTimeout(timer)
  }, [branch.key, description, prepared])

  const save = async (): Promise<void> => {
    setError(null)
    try {
      setSaved(await window.trymydev.reportSave(branch.key, description, screenshot))
    } catch (err) {
      setError(clean(err))
    }
  }

  return (
    <Modal
      title="Report a bug"
      sub={`${branch.name} · ${branch.ref}${branch.device ? ` · ${branch.device}` : ''}`}
      width="wide"
      onClose={onClose}
      actions={
        <>
          <button className="ghost" onClick={onClose}>
            {saved ? 'Close' : 'Cancel'}
          </button>
          {!saved && (
            <button className="primary" disabled={!prepared} onClick={() => void save()}>
              Save report…
            </button>
          )}
        </>
      }
    >
      {saved ? (
        <p className="message">Saved as {saved}. Send this file to the developer.</p>
      ) : (
        <>
          {!prepared && !error && <p className="message">Reading the device…</p>}
          <textarea
            value={description}
            autoFocus
            placeholder="What happened, and what did you expect? The steps to reproduce help most."
            onChange={(e) => setDescription(e.target.value)}
          />
          {prepared?.screenshot && (
            <label className="option">
              <input type="checkbox" checked={screenshot} onChange={(e) => setScreenshot(e.target.checked)} />
              <span>
                Include the screenshot — it is not masked
                <img className="report-shot" src={prepared.screenshot} alt="The device's screen" />
              </span>
            </label>
          )}
          {prepared && (
            <details>
              <summary>Preview — read it before sending</summary>
              <pre className="report-preview">{preview}</pre>
            </details>
          )}
        </>
      )}
      {error && (
        <div className="alert" role="alert">
          <b aria-hidden="true">!</b>
          <span>{error}</span>
        </div>
      )}
    </Modal>
  )
}

/** Expo Go opens the branch from this code: Android's Expo Go app, or an iPhone's camera. */
export function ExpoPanel({ url }: { url: string }): JSX.Element {
  const [image, setImage] = useState<string | null>(null)
  useEffect(() => {
    void window.trymydev.qrImage(url).then(setImage, () => setImage(null))
  }, [url])
  return (
    <div className="expo">
      {image && <img src={image} width={160} height={160} alt={`QR code of ${url}`} />}
      <div className="expo-text">
        <b>Open it on your phone</b>
        <span>Install Expo Go (Play Store or App Store), then scan this code: with Expo Go on Android, with the Camera app on iPhone.</span>
        <span>The phone must be on the same Wi-Fi as this computer. If nothing loads, allow TryMyDev's Node.js through the firewall for private networks.</span>
        <code>{url}</code>
      </div>
    </div>
  )
}

export interface Confirmation {
  title: string
  sub?: string
  message?: string
  /** What goes, measured: a footprint the dialog loads itself. */
  details?: React.ReactNode
  action: string
  run: () => Promise<void>
}

/** Asked before anything is deleted: shared data can weigh tens of gigabytes. */
export function ConfirmDialog({
  confirmation,
  onClose
}: {
  confirmation: Confirmation
  onClose: () => void
}): JSX.Element {
  const [busy, setBusy] = useState(false)

  return (
    <Modal
      title={confirmation.title}
      sub={confirmation.sub}
      width="narrow"
      onClose={busy ? () => undefined : onClose}
      actions={
        <>
          <button className="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary destructive"
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              try {
                await confirmation.run()
              } finally {
                onClose()
              }
            }}
          >
            {busy ? 'Deleting…' : confirmation.action}
          </button>
        </>
      }
    >
      {confirmation.message && <p className="message">{confirmation.message}</p>}
      {confirmation.details}
    </Modal>
  )
}

/** Usage entries, once measured. */
function useUsage(): UsageEntry[] | null {
  const [entries, setEntries] = useState<UsageEntry[] | null>(null)
  useEffect(() => {
    void window.trymydev.usage().then(setEntries)
  }, [])
  return entries
}

const total = (entries: UsageEntry[]): number => entries.reduce((sum, e) => sum + e.bytes, 0)

/** What removing an application deletes, measured. */
export function AppFootprint({ app, note }: { app: AppView; note: string }): JSX.Element {
  const entries = useUsage()?.filter((e) => e.appId === app.id)
  const branches = entries?.filter((e) => e.key)
  const shared = entries?.filter((e) => !e.key)
  const count = app.branches.length

  return (
    <>
      <p className="message">This deletes from this computer:</p>
      <ul className="rows">
        <li>
          <span>
            {count === 0 ? 'Its settings' : count === 1 ? 'Its branch and its build' : `Its ${count} branches and their builds`}
          </span>
          <span className="size">{branches ? size(total(branches)) : 'Measuring…'}</span>
        </li>
        {(!shared || total(shared) > 0) && (
          <li>
            <span>Models and data shared between branches</span>
            <span className="size">{shared ? size(total(shared)) : 'Measuring…'}</span>
          </li>
        )}
      </ul>
      <p className="note">{note}</p>
    </>
  )
}

/** What deleting one branch frees, measured. */
export function BranchFootprint({ branchKey }: { branchKey: string }): JSX.Element {
  const entry = useUsage()?.find((e) => e.key === branchKey)
  return (
    <p className="message">
      Its sources, build and data are deleted from this computer
      {entry && <span className="note"> ({size(entry.bytes)})</span>}. You can add it again later — it will simply be
      rebuilt.
    </p>
  )
}

const APPROVE_DELAY_MS = 1000
const MALICIOUS_DELAY_MS = 5000

/** Never "safe": new malware is in no list, and a project's own code is not checked. */
function dependencyNote(scan: NonNullable<Approval['dependencies']>): string {
  if (scan.unavailable) return `Not checked — ${scan.unavailable}.`
  if (scan.nothing) return 'Not checked — no lockfile to compare with osv.dev.'
  const vulnerable = scan.vulnerable > 0 ? ` ${scan.vulnerable} with known vulnerabilities, as old lockfiles often have.` : ''
  return `No known malicious package (osv.dev).${vulnerable} This does not make the code safe.`
}

const MANIFEST_LABEL: Record<string, string> = {
  repository: 'Committed in the repository',
  provided: 'Given by the developer, or edited by you',
  proposed: 'Proposed by your AI client',
  builtin: 'Shipped with TryMyDev',
  detected: 'Guessed from the project'
}

/**
 * A manifest is arbitrary commands, and the person running them is often not the
 * person who wrote them. Everything that will run is shown in full, once per
 * manifest — and again whenever it changes.
 */
export function ApprovalDialog({
  approval,
  branchKey,
  branch,
  replaced,
  onClose,
  onApproved
}: {
  approval: Approval
  branchKey: string
  branch?: BranchView
  /** A newer approval of the same branch took the place of the one shown. */
  replaced?: boolean
  onClose: () => void
  onApproved: () => void
}): JSX.Element {
  // A click already on its way when the dialog appears approves nothing.
  const [armed, setArmed] = useState(false)
  const malicious = approval.dependencies?.malicious ?? []
  const suspicious = approval.suspicious ?? []
  useEffect(() => {
    // A known malicious package is read before anything can be approved.
    const timer = setTimeout(() => setArmed(true), malicious.length > 0 ? MALICIOUS_DELAY_MS : APPROVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [malicious.length])
  const owner = approval.repo.split('/')[0]
  const changed = new Set(approval.changed ?? [])
  const lines = [...changed].map((i) => i + 1)
  const sourceNote = approval.local
    ? `a folder on this computer${approval.upstream ? `, cloned from ${approval.upstream}` : ''}`
    : approval.foreign
      ? `a fork, not the official ${approval.upstream}`
      : 'the official repository'
  const where = [approval.appName, branch?.name ?? approval.repo, branch?.kind === 'local' && branch.ref === 'working tree' ? undefined : branch?.ref]

  return (
    <Modal
      title="Review before running"
      sub={where.filter(Boolean).join(' · ')}
      width="wide"
      onClose={onClose}
      actions={
        <>
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={!armed}
            onClick={() => {
              // The run itself takes minutes; its progress shows on the branch card.
              void window.trymydev.approve(approval.appId, approval.manifestHash, branchKey)
              onApproved()
            }}
          >
            Approve and run
          </button>
        </>
      }
    >
      {replaced && (
        <div className="hint warn" role="alert">
          <b aria-hidden="true">!</b>
          <span>This branch asked again while you were reading, and something changed: read it again before approving.</span>
        </div>
      )}
      <dl className="facts">
        <dt>Source</dt>
        <dd>
          <strong>{approval.repo}</strong> — {sourceNote}
        </dd>
        <dt>Manifest</dt>
        <dd>{MANIFEST_LABEL[approval.source ?? 'detected']}</dd>
        <dt>Runs as</dt>
        <dd>Your {systemName()} account — this code can read your files.</dd>
        {approval.dependencies && malicious.length === 0 && (
          <>
            <dt>Dependencies</dt>
            <dd>{dependencyNote(approval.dependencies)}</dd>
          </>
        )}
      </dl>
      {malicious.length > 0 && (
        <div className="hint danger" role="alert">
          <b aria-hidden="true">!</b>
          <span>
            {malicious.length === 1 ? 'A package' : `${malicious.length} packages`} this code installs{' '}
            {malicious.length === 1 ? 'is' : 'are'} known to be malicious (OpenSSF, through osv.dev). Do not approve unless
            you know why {malicious.length === 1 ? 'it is' : 'they are'} there.
          </span>
        </div>
      )}
      {suspicious.length > 0 && (
        <div className="hint warn" role="note">
          <b aria-hidden="true">!</b>
          <span>
            What these commands run looks like what malware does in {suspicious.length === 1 ? 'one place' : `${suspicious.length} places`} —
            read it below. A project's own installer may do the same for good reasons.
          </span>
        </div>
      )}
      {approval.local && (
        <div className="hint" role="note">
          <b aria-hidden="true">i</b>
          <span>
            Approvals for GitHub and for local folders are separate: approving this folder doesn't approve
            {approval.upstream ? ` ${approval.upstream}` : ' its repository'} on GitHub, and the other way round.
          </span>
        </div>
      )}
      {approval.foreign && (
        <div className="hint warn" role="note">
          <b aria-hidden="true">!</b>
          <span>
            This code comes from someone other than the official project. Only approve if you trust {owner}.
          </span>
        </div>
      )}
      {lines.length > 0 && (
        <div className="hint warn" role="note">
          <b aria-hidden="true">!</b>
          <span>
            {lines.length === 1 ? 'A command' : `${lines.length} commands`} changed since you last approved this code — see
            line{lines.length > 1 ? 's' : ''} {lines.join(', ')}.
          </span>
        </div>
      )}
      {approval.installChanged && (
        <div className="hint warn" role="note">
          <b aria-hidden="true">!</b>
          <span>
            You approved these commands for this fork before, but its install files changed since: what npm, pip or
            Gradle run may be different now.
          </span>
        </div>
      )}
      {(approval.install?.changes.length ?? 0) > 0 && (
        <div className="hint warn" role="note">
          <b aria-hidden="true">!</b>
          <span>
            This fork changes what runs at install compared with {approval.install?.against} — read it below before
            approving.
          </span>
        </div>
      )}
      {approval.warnings.map((warning) => (
        <div className="hint warn" role="note" key={warning}>
          <b aria-hidden="true">!</b>
          <span>{warning}</span>
        </div>
      ))}
      {malicious.length > 0 && (
        <div className="block">
          <h3>Known malicious packages</h3>
          <pre className="log">
            {malicious.map((m) => `${m.name}@${m.version} (${m.ecosystem}) — ${m.id}, in ${m.file}${m.summary ? `\n  ${m.summary}` : ''}`).join('\n')}
          </pre>
        </div>
      )}
      {suspicious.length > 0 && (
        <div className="block">
          <h3>Install code to read</h3>
          <pre className="log">{suspicious.map((s) => `${s.file}:${s.line} — ${s.rule}\n  ${s.excerpt}`).join('\n')}</pre>
        </div>
      )}
      <div className="block">
        <h3>1 · Commands that will run</h3>
        {approval.fallbackFrom !== undefined && (
          <p className="note">
            From line {approval.fallbackFrom + 1}: other ways to start, tried in order only if the one before fails to
            build or to start.
          </p>
        )}
        <ol className="commands">
          {approval.commands.map((command, i) => (
            <li key={i} className={[changed.has(i) ? 'changed' : '', i === approval.fallbackFrom ? 'fallback' : ''].join(' ').trim() || undefined}>
              <span className="n" aria-hidden="true">
                {i + 1}
              </span>
              <span className="text">{command}</span>
              {changed.has(i) && <span className="tag">Changed</span>}
            </li>
          ))}
        </ol>
      </div>
      {approval.install && (
        <div className="block">
          <h3>What this fork changes at install</h3>
          {approval.install.unavailable ? (
            <p className="note">
              Not compared with {approval.install.against}: {approval.install.unavailable}
            </p>
          ) : approval.install.changes.length === 0 ? (
            <p className="note">
              Same install files as {approval.install.against}: the files npm, pip and Gradle read at install match the
              official project's.
            </p>
          ) : (
            approval.install.changes.map((change) => (
              <div className="install-change" key={change.file}>
                <code>{change.file}</code>
                {change.added && <span> — not in {approval.install?.against}</span>}
                <pre className="log">{change.lines.join('\n')}</pre>
              </div>
            ))
          )}
        </div>
      )}
      <div className={approval.settings.length > 0 ? 'columns' : undefined}>
        {approval.settings.length > 0 && (
          <div className="block">
            <h3>2 · Settings it changes</h3>
            <pre className="log">{approval.settings.join('\n')}</pre>
          </div>
        )}
        <div className="block">
          <h3>{approval.settings.length > 0 ? 3 : 2} · What it downloads</h3>
          <pre className="log">{approval.downloads.join('\n') || 'Nothing.'}</pre>
        </div>
      </div>
      <p className="note">
        {approval.local
          ? 'Approving trusts this folder: its future changes run without asking again, as long as these commands stay the same.'
          : `Approving trusts ${approval.repo}: its other branches and future commits run without asking again, as long as these commands stay the same.`}
      </p>
    </Modal>
  )
}

/** Lines of a log that say something failed, shown in red. */
const BAD_LINE = /\b(error|failed|fatal|exception|traceback)\b|ERR!/i

const FIX_LABEL: Record<NonNullable<JobError['fix']>, string> = {
  'build-tools': 'Install build tools',
  rust: 'Install Rust',
  'long-paths': 'Enable long paths'
}

export function ErrorDialog({
  error,
  app,
  branch,
  onClose,
  onEditManifest
}: {
  error: JobError
  app?: AppView
  branch?: BranchView
  onClose: () => void
  onEditManifest?: () => void
}): JSX.Element {
  const [copied, setCopied] = useState(false)
  const [saved, setSaved] = useState<string | null>(null)
  const [issue, setIssue] = useState<string | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [install, setInstall] = useState<{ state: 'busy' | 'done' | 'failed'; note?: string } | null>(null)
  const phase = error.phase ?? PHASES.length - 1
  const report = [
    `Step: ${error.step}`,
    `Branch: ${error.key}`,
    '',
    error.message,
    ...(error.hint ? ['', `Hint: ${error.hint}`] : []),
    '',
    '--- log ---',
    error.logTail
  ].join('\n')
  const sub = [app?.name, branch?.name, branch?.ref].filter(Boolean).join(' · ')

  return (
    <Modal
      title={error.step === 'manifest' ? 'Could not read the project' : `${PHASES[phase]} failed`}
      sub={sub || undefined}
      tone="error"
      width="wide"
      onClose={onClose}
      actions={
        <>
          {error.logPath && (
            <button className="ghost aside-action" onClick={() => void window.trymydev.showItem(error.logPath)}>
              Open full log
            </button>
          )}
          <button className="ghost" onClick={onClose}>
            Close
          </button>
          <button
            className={error.forDeveloper === false ? 'primary' : 'ghost'}
            onClick={() => {
              // The masked report — it goes into public issues; the raw text only for a failure TryMyDev no longer knows.
              void window.trymydev
                .failurePreview(error.key)
                .catch(() => report)
                .then((text) => {
                  void window.trymydev.copy(text || report)
                  setCopied(true)
                  setTimeout(() => setCopied(false), 1500)
                })
            }}
          >
            {copied ? '✓ Copied' : 'Copy report'}
          </button>
          <button
            className="ghost"
            onClick={() =>
              void window.trymydev.openIssue(error.key).then(
                ({ reported, copied }) =>
                  setIssue(
                    !reported
                      ? 'The issue opened in your browser without the report: click Copy report, paste it into the form and read it before posting — the issue is public.'
                      : copied
                        ? 'The report was too long for the link: the form holds its beginning and end, and the whole report is in your clipboard — paste it over the shortened one. Read it before posting: the issue is public.'
                        : 'The issue opened in your browser with the report filled in. It is masked by pattern — read it before posting: the issue is public.'
                  ),
                (err) => setIssue(clean(err))
              )
            }
          >
            Open an issue
          </button>
          {error.summary !== undefined && (
            <button
              className={error.forDeveloper === false ? 'ghost' : 'primary'}
              onClick={() => void window.trymydev.failureSave(error.key).then((name) => name && setSaved(name))}
            >
              {saved ? '✓ Report saved' : 'Save report for the developer'}
            </button>
          )}
        </>
      }
    >
      <ol className="pills" aria-label="Steps">
        {PHASES.map((label, i) => (
          <li key={label} className={i < phase ? 'done' : i === phase ? 'failed' : undefined}>
            <span aria-hidden="true">{i < phase ? '✓' : i === phase ? '✕' : i + 1}</span>
            {label}
          </li>
        ))}
      </ol>
      {error.summary ? (
        <p className="lead" role="alert">
          {error.summary}
        </p>
      ) : (
        <div className="block">
          <h3>What happened</h3>
          <p className="message">{error.message}</p>
        </div>
      )}
      {saved && (
        <p className="note">
          Saved as {saved}: send this file to the developer. It is masked — tokens, e-mail addresses, your user folder —
          but read it before sending.
        </p>
      )}
      {issue && (
        <p className="note" role="status">
          {issue}
        </p>
      )}
      {error.hint && (
        <div className="hint">
          <b aria-hidden="true">→</b>
          <div>
            <strong>What you can do</strong>
            <span>{error.hint}</span>
            {error.fix && (
              <div className="fix">
                {install?.state === 'done' ? (
                  <button
                    className="primary"
                    onClick={() => {
                      void window.trymydev.start(error.key)
                      onClose()
                    }}
                  >
                    Start again
                  </button>
                ) : (
                  <button
                    className="primary"
                    disabled={install?.state === 'busy'}
                    onClick={() => {
                      setInstall({ state: 'busy' })
                      window.trymydev.applyFix(error.key, error.fix!).then(
                        (note) => setInstall({ state: 'done', note }),
                        (err: Error) => setInstall({ state: 'failed', note: err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') })
                      )
                    }}
                  >
                    {install?.state === 'busy' ? 'Installing…' : FIX_LABEL[error.fix]}
                  </button>
                )}
                {install?.state === 'busy' && (
                  <span className="note">
                    {error.fix === 'long-paths'
                      ? "Accept Windows' prompt."
                      : error.fix === 'build-tools' && window.trymydev.platform === 'win32'
                        ? "Accept Windows' prompt; Microsoft's installer shows its progress (about 10 minutes)."
                        : 'Downloading and installing…'}
                  </span>
                )}
                {install?.note && <span className="note">{install.note}</span>}
              </div>
            )}
          </div>
        </div>
      )}
      {onEditManifest && error.step !== 'running' && (
        <div className="hint">
          <b aria-hidden="true">→</b>
          <div>
            <strong>Know how it should start?</strong>
            <span>Change the commands TryMyDev runs for {app?.name ?? 'this application'}, then start again.</span>
            <div className="fix">
              <button className="ghost" onClick={onEditManifest}>
                Edit how it runs
              </button>
            </div>
          </div>
        </div>
      )}
      {error.summary && (
        <details>
          <summary>The error, for the developer</summary>
          <p className="message">{error.message}</p>
        </details>
      )}
      {error.summary !== undefined && (
        <details
          onToggle={(e) => {
            if ((e.currentTarget as HTMLDetailsElement).open && preview === null) {
              void window.trymydev.failurePreview(error.key).then(setPreview, () => setPreview(''))
            }
          }}
        >
          <summary>What the report holds</summary>
          <pre className="log">{preview ?? 'Preparing…'}</pre>
        </details>
      )}
      <details open={!error.summary}>
        <summary>Last lines of the log</summary>
        <pre className="log">
          {error.logTail
            ? error.logTail.split('\n').map((line, i) => (
                <span key={i} className={BAD_LINE.test(line) ? 'bad' : undefined}>
                  {line}
                  {'\n'}
                </span>
              ))
            : 'No output.'}
        </pre>
      </details>
    </Modal>
  )
}

/**
 * How an application installs, builds and starts, as its manifest: edited here when TryMyDev guessed wrong —
 * the next start asks for approval again — and saved as trymydev.json for its developer to commit.
 */
export function ManifestDialog({
  app,
  branchKey,
  onClose,
  onSaved
}: {
  app: AppView
  branchKey?: string
  onClose: () => void
  onSaved: () => void
}): JSX.Element {
  const [text, setText] = useState<string | null>(null)
  const [source, setSource] = useState<Approval['source']>()
  const [edited, setEdited] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  useEffect(() => {
    window.trymydev.manifest(app.id, branchKey).then(
      (m) => {
        setText(m.text)
        setSource(m.source)
        setEdited(m.edited)
      },
      (err) => setError(clean(err))
    )
  }, [app.id, branchKey])

  const use = async (value: string | null): Promise<void> => {
    setError(null)
    try {
      await window.trymydev.setManifest(app.id, value)
      if (branchKey) void window.trymydev.start(branchKey)
      onSaved()
    } catch (err) {
      setError(clean(err))
    }
  }
  const repository = source === 'repository'

  return (
    <Modal
      title="How it runs"
      sub={app.name}
      width="wide"
      onClose={onClose}
      actions={
        <>
          {edited && (
            <button className="ghost aside-action" onClick={() => void use(null)}>
              Undo my changes
            </button>
          )}
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="ghost"
            disabled={text === null}
            onClick={() => {
              setError(null)
              window.trymydev.saveManifest(text ?? '').then(setSaved, (err) => setError(clean(err)))
            }}
          >
            {saved ? '✓ Saved' : 'Save as trymydev.json…'}
          </button>
          <button className="primary" disabled={text === null || repository} onClick={() => void use(text)}>
            {branchKey ? 'Use and start' : 'Use for this application'}
          </button>
        </>
      }
    >
      <p className="message">
        {repository
          ? 'The repository has its own trymydev.json: it is what runs, and an edit here would be ignored. Change it in the project.'
          : source === 'detected' || source === undefined
            ? 'TryMyDev guessed this from the project. Fix what it got wrong — every command is shown for approval before it runs.'
            : 'Change what it installs, builds or runs — every command is shown for approval before it runs.'}
      </p>
      <textarea
        aria-label="Manifest"
        className="manifest-editor"
        value={text ?? 'Reading…'}
        readOnly={text === null}
        spellCheck={false}
        rows={18}
        onChange={(e) => setText(e.target.value)}
      />
      <span className="small-help">
        Commit it at the root of the project as trymydev.json: every tester then gets it, and nothing is guessed.
        {saved && ` Saved as ${saved}.`}
      </span>
      {error && (
        <div className="alert" role="alert">
          <b aria-hidden="true">!</b>
          <span>{error}</span>
        </div>
      )}
    </Modal>
  )
}

/** The system's folder dialog; the path then goes in the address field, where it can be given a branch. */
export function LocalFolderButton({ onPicked }: { onPicked: (path: string) => void }): JSX.Element {
  return (
    <button
      className="ghost"
      onClick={() =>
        void window.trymydev.pickRepository().then((path) => {
          if (path) onPicked(path)
        })
      }
    >
      Choose folder…
    </button>
  )
}

export function AddAppDialog({
  initialUrl,
  onClose,
  onAdded
}: {
  /** From a `trymydev://` link: shown in the box, added only when the tester clicks. */
  initialUrl?: string
  onClose: () => void
  onAdded: () => void
}): JSX.Element {
  const [url, setUrl] = useState(initialUrl ?? '')
  const [manifest, setManifest] = useState('')
  const [showManifest, setShowManifest] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.trymydev.addApp(url, manifest)
      onAdded()
    } catch (err) {
      setError(clean(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Add an application"
      onClose={onClose}
      actions={
        <>
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy || url.trim() === ''} onClick={() => void submit()}>
            {busy ? 'Adding…' : 'Add application'}
          </button>
        </>
      }
    >
      <p className="message">
        TryMyDev downloads the project, installs what it needs and starts it. You'll review every command first.
      </p>
      <div className="block">
        <label className="label" htmlFor="app-url">
          Link or folder
        </label>
        <div className="field-row">
          <input
            id="app-url"
            autoFocus
            value={url}
            spellCheck={false}
            placeholder="https://github.com/owner/project/tree/branch"
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && url.trim() !== '') void submit()
            }}
          />
          <LocalFolderButton onPicked={setUrl} />
        </div>
      </div>
      <dl className="facts examples">
        <dt>A branch</dt>
        <dd className="mono">github.com/owner/project/tree/branch</dd>
        <dt>A pull request</dt>
        <dd className="mono">github.com/owner/project/pull/42</dd>
        <dt>A local folder</dt>
        <dd>Runs exactly as checked out, uncommitted changes included (minus .gitignore).</dd>
      </dl>
      <button className="toggle-link" aria-expanded={showManifest} onClick={() => setShowManifest(!showManifest)}>
        <span className="chevron" aria-hidden="true">
          ›
        </span>
        The developer gave me a manifest <span>(optional)</span>
      </button>
      {showManifest && (
        <div className="block">
          <label className="label" htmlFor="manifest">
            Manifest
          </label>
          <textarea
            id="manifest"
            value={manifest}
            spellCheck={false}
            rows={6}
            placeholder='{ "name": "…", "start": { "mode": "web", "run": "npm run dev" } }'
            onChange={(e) => setManifest(e.target.value)}
          />
          <span className="small-help">Without one, TryMyDev works it out from the project.</span>
        </div>
      )}
      {error && (
        <div className="alert" role="alert">
          <b aria-hidden="true">!</b>
          <span>{error}</span>
        </div>
      )}
    </Modal>
  )
}

/** The groups that are not an application, in the order they are listed after them. */
const FIXED_GROUPS = ['Tools', 'Environments', 'Download caches', 'Leftovers']
const GROUP_COLOR: Record<string, string> = {
  Tools: 'var(--violet)',
  Environments: 'var(--cyan)',
  'Download caches': 'var(--faint)',
  Leftovers: 'var(--warn)'
}
const APP_COLORS = ['var(--accent)', 'var(--ok)', '#e88fd0', '#f0a35e', '#8fd0e8']

export function StorageDialog({ onClose }: { onClose: () => void }): JSX.Element {
  const [entries, setEntries] = useState<UsageEntry[] | null>(null)
  const [freed, setFreed] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void window.trymydev.usage().then(setEntries)
  }, [])

  const used = total(entries ?? [])
  const unused = total((entries ?? []).filter((e) => e.orphan))
  const names = [...new Set((entries ?? []).map((e) => e.group))]
  const apps = names.filter((name) => !FIXED_GROUPS.includes(name))
  const groups = [...apps, ...FIXED_GROUPS.filter((name) => names.includes(name))].map((name) => {
    const rows = (entries ?? []).filter((e) => e.group === name)
    return { name, rows, bytes: total(rows), color: GROUP_COLOR[name] ?? APP_COLORS[apps.indexOf(name) % APP_COLORS.length] }
  })
  // An application's rows drop its name: the group heading already says it.
  const rowLabel = (entry: UsageEntry): string =>
    entry.label.startsWith(`${entry.group} · `) ? entry.label.slice(entry.group.length + 3) : entry.label

  return (
    <Modal
      title="Storage"
      onClose={onClose}
      actions={
        freed !== null && unused === 0 ? (
          <button className="primary" onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button className="ghost" onClick={onClose}>
              Close
            </button>
            <button
              className="primary"
              disabled={busy || entries === null || unused === 0}
              onClick={async () => {
                setBusy(true)
                try {
                  setFreed(await window.trymydev.prune())
                  setEntries(await window.trymydev.usage())
                } finally {
                  setBusy(false)
                }
              }}
            >
              {busy ? 'Removing…' : unused > 0 ? `Remove unused · ${size(unused)}` : 'Nothing unused'}
            </button>
          </>
        )
      }
    >
      {entries === null ? (
        <p className="message">Measuring…</p>
      ) : (
        <>
          <div className="total">
            <strong>{size(used)}</strong>
            <span>used by TryMyDev</span>
            {freed !== null && <span className="freed">✓ {size(freed)} freed</span>}
          </div>
          <div className="share" aria-hidden="true">
            {groups.map((group) => (
              <span key={group.name} style={{ width: `${used ? (group.bytes / used) * 100 : 0}%`, background: group.color }} />
            ))}
          </div>
          <div className="groups">
            {groups.map((group) => (
              <div key={group.name}>
                <div className="group-head">
                  <span className="swatch" aria-hidden="true" style={{ background: group.color }} />
                  {group.name}
                  <span className="size">{size(group.bytes)}</span>
                </div>
                <ul className="rows">
                  {group.rows.map((entry) => (
                    <li key={entry.path} className={entry.orphan ? 'orphan' : undefined}>
                      <span>{rowLabel(entry)}</span>
                      {entry.orphan && <span className="unused">Unused</span>}
                      <span className="size">{size(entry.bytes)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <p className="note">
            “Remove unused” only deletes leftovers no branch needs. Your branches, models, extensions and workspace stay.
          </p>
        </>
      )}
    </Modal>
  )
}

const THEME_LABEL: Record<Theme, string> = { system: `Match ${systemName()}`, dark: 'Dark', light: 'Light' }

const pick = (settings: Settings): Pick<Settings, 'autoCleanup' | 'overlay' | 'agent' | 'updates' | 'agentError' | 'theme'> => ({
  autoCleanup: settings.autoCleanup,
  overlay: settings.overlay,
  agent: settings.agent,
  updates: settings.updates,
  agentError: settings.agentError,
  theme: settings.theme
})

/** The GitHub token: checked with GitHub before it is kept, never shown again. */
export function SettingsDialog({ onClose }: { onClose: () => void }): JSX.Element {
  const [saved, setSaved] = useState<boolean | null>(null)
  const [rejected, setRejected] = useState(false)
  const [token, setToken] = useState('')
  const [status, setStatus] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [agentNote, setAgentNote] = useState<string | null>(null)
  const [prefs, setPrefs] = useState<ReturnType<typeof pick> | null>(null)
  const [version, setVersion] = useState<string | null>(null)
  const [infoCopied, setInfoCopied] = useState(false)

  useEffect(() => {
    void window.trymydev.version().then(setVersion, () => setVersion(null))
    void window.trymydev.getSettings().then((settings) => {
      setSaved(settings.githubToken)
      setRejected(settings.githubTokenRejected)
      setPrefs(pick(settings))
    })
  }, [])

  const toggle = async (name: 'autoCleanup' | 'overlay' | 'agent' | 'updates', value: boolean): Promise<void> => {
    setAgentNote(null)
    try {
      setPrefs(pick(await window.trymydev.setPreference(name, value)))
    } catch (err) {
      setStatus(clean(err))
    }
  }

  const apply = async (value: string | null): Promise<void> => {
    setBusy(true)
    setStatus(null)
    try {
      const result = await window.trymydev.setGithubToken(value)
      setSaved(result.githubToken)
      setRejected(result.githubTokenRejected)
      setToken('')
      setStatus(
        result.githubToken
          ? `Token saved — ${result.limit ?? '?'} GitHub requests an hour.`
          : 'Token removed — 60 GitHub requests an hour.'
      )
    } catch (err) {
      setStatus(clean(err))
    } finally {
      setBusy(false)
    }
  }

  const switches: { name: 'autoCleanup' | 'overlay' | 'agent' | 'updates'; section: string; label: string; desc: string }[] = [
    {
      name: 'autoCleanup',
      section: 'Storage',
      label: 'Clean up automatically at startup',
      desc: 'Removes environments no branch uses, leftovers from deleted branches, and download caches unused for two weeks. Never your branches, models, extensions, workspace or workflows.'
    },
    {
      name: 'overlay',
      section: 'Tested applications',
      label: 'Show the tools button in tested apps',
      desc: 'A small button in the corner of their window, with Report a bug. Turn it off if an app ever misbehaves with it. Applies the next time a branch starts.'
    },
    {
      name: 'agent',
      section: 'Agent access',
      label: 'Let an AI agent test the applications',
      desc: 'Claude Code, Codex, Claude Desktop, Cursor or another MCP client on this computer can start branches, click and type in them, read errors and write bug reports. It can never approve commands. Needs the tools button, and applies to branches started from now on.'
    },
    {
      name: 'updates',
      section: 'Updates',
      label: 'Tell me when a new version is out',
      desc: 'Asks GitHub once a day, when TryMyDev starts. Nothing is downloaded or installed until you do it.'
    }
  ]

  return (
    <Modal
      title="Settings"
      onClose={onClose}
      actions={
        <button className="primary" onClick={onClose}>
          Done
        </button>
      }
    >
      <section className="inline">
        <h3 id="appearance">Appearance</h3>
        <div className="segmented" role="radiogroup" aria-labelledby="appearance">
          {(['system', 'dark', 'light'] as const).map((theme) => (
            <button
              key={theme}
              role="radio"
              aria-checked={prefs?.theme === theme}
              disabled={!prefs}
              onClick={() =>
                void window.trymydev
                  .setTheme(theme)
                  .then((settings) => setPrefs(pick(settings)))
                  .catch((err) => setStatus(clean(err)))
              }
            >
              {THEME_LABEL[theme]}
            </button>
          ))}
        </div>
      </section>

      <section>
        <h3>GitHub access</h3>
        <div className={saved ? (rejected ? 'status warn' : 'status ok') : 'status'}>
          <b aria-hidden="true">{saved ? (rejected ? '!' : '✓') : '○'}</b>
          <span>
            {saved === null ? (
              'Checking…'
            ) : saved && rejected ? (
              <>
                <strong>Token rejected by GitHub</strong> · expired or revoked — public repositories still work, 60
                requests an hour. Replace it or remove it.
              </>
            ) : saved ? (
              <>
                <strong>Token saved</strong> · 5,000 requests an hour, private repositories
              </>
            ) : (
              <>
                <strong>No token</strong> · 60 requests an hour, public repositories only
              </>
            )}
          </span>
          {saved && (
            <button className="danger" disabled={busy} onClick={() => void apply(null)}>
              Remove token
            </button>
          )}
        </div>
        <label className="label" htmlFor="token">
          {saved ? 'Replace with a new token' : 'GitHub token'}
        </label>
        <div className="field-row">
          <input
            id="token"
            type="password"
            value={token}
            spellCheck={false}
            placeholder="github_pat_…"
            aria-describedby="token-help"
            onChange={(e) => setToken(e.target.value)}
          />
          <button className="primary" disabled={busy || token.trim() === ''} onClick={() => void apply(token)}>
            {busy ? 'Checking…' : 'Save token'}
          </button>
        </div>
        <span id="token-help" className="small-help">
          Optional — needed for private repositories and more than 60 requests an hour. Use a fine-grained token with
          read-only access to contents, and nothing more. It's stored encrypted for your account, which the applications
          you approve run under too.
        </span>
        <details className="token-guide">
          <summary>How do I create a token?</summary>
          <ol>
            <li>
              Sign in to GitHub, then{' '}
              <button
                className="link"
                onClick={() => void window.trymydev.openExternal('https://github.com/settings/personal-access-tokens/new')}
              >
                open the new fine-grained token page
              </button>{' '}
              (Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token).
            </li>
            <li>
              <strong>Token name</strong>: TryMyDev. <strong>Expiration</strong>: 90 days is fine — you'll paste a new
              one when it ends.
            </li>
            <li>
              <strong>Resource owner</strong>: your account, or the organization that owns the private repository.
            </li>
            <li>
              <strong>Repository access</strong>: <em>Public repositories</em> if you only test public ones — that alone
              raises the limit. For a private repository, choose <em>Only select repositories</em> and pick it.
            </li>
            <li>
              <strong>Permissions</strong> (private repositories only): Repository permissions → <em>Contents</em>:
              Read-only, and <em>Pull requests</em>: Read-only to test pull requests. Leave everything else at No access.
            </li>
            <li>
              Click <strong>Generate token</strong>, copy it (it starts with <code>github_pat_</code>, and GitHub shows
              it only once), paste it above and click <strong>Save token</strong>.
            </li>
          </ol>
          <p className="small-help">
            A private repository in an organization may need an owner to approve the token first: GitHub says so on the
            token's page.
          </p>
        </details>
        {status && (
          <p className="message" role="status">
            {status}
          </p>
        )}
      </section>

      {switches.map((item) => {
        const on = prefs?.[item.name] ?? item.name !== 'agent'
        return (
          <section key={item.name}>
            <h3>{item.section}</h3>
            <div className="switch-row">
              <div>
                <strong id={`switch-${item.name}`}>{item.label}</strong>
                <span>{item.desc}</span>
              </div>
              <button
                className="switch"
                role="switch"
                aria-checked={on}
                aria-labelledby={`switch-${item.name}`}
                disabled={!prefs}
                onClick={() => void toggle(item.name, !on)}
              />
            </div>
            {item.name === 'agent' && prefs?.agent && (
              <div className="panel">
                {prefs.agentError && <span>{prefs.agentError}</span>}
                <ExternalAIPanel />
                <div className="fix">
                  <button
                    className="ghost"
                    onClick={() =>
                      void window.trymydev
                        .renewAgentToken()
                        .then(() => setAgentNote('New token created — the old one no longer works. The Claude Code command is copied; copy the configuration of your other clients again.'))
                        .catch((err) => setAgentNote(clean(err)))
                    }
                  >
                    Revoke and make a new token
                  </button>
                </div>
                {agentNote && (
                  <span className="done" role="status">
                    {agentNote}
                  </span>
                )}
              </div>
            )}
          </section>
        )
      })}

      <section>
        <h3>About</h3>
        <div className="switch-row">
          <div>
            <strong>TryMyDev {version ?? '…'}</strong>
            <span>For an issue about TryMyDev: its version, your system and graphics card — no user or computer name.</span>
          </div>
          <button
            className="ghost"
            onClick={() =>
              void window.trymydev
                .copySystemInfo()
                .then(() => {
                  setInfoCopied(true)
                  setTimeout(() => setInfoCopied(false), 1500)
                })
                .catch((err) => setStatus(clean(err)))
            }
          >
            {infoCopied ? '✓ Copied' : 'Copy system info'}
          </button>
        </div>
      </section>
    </Modal>
  )
}

export function size(bytes: number): string {
  if (bytes > 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes > 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`
  return `${Math.round(bytes / 1024)} kB`
}

/** Electron prefixes IPC rejections with "Error invoking remote method …". */
export function clean(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}
