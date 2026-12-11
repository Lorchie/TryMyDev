import { useCallback, useEffect, useRef, useState } from 'react'
import type { BranchView, PullView } from './env'
import { renderPullText } from './pull-view'
import { checklist, parsePullText } from '../electron/overlay/pull-text'

const messageOf = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/**
 * A pull request's title and text on its branch card, with boxes the tester ticks. The overlay
 * on the tested application writes the same file: it is read again when the window gets focus.
 */
export function PullPanel({ branch }: { branch: BranchView }): JSX.Element {
  const [pull, setPull] = useState<PullView | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const text = useRef<HTMLDivElement>(null)

  const load = useCallback(() => {
    void window.trymydev
      .pull(branch.key)
      .then(setPull)
      .catch(() => undefined)
  }, [branch.key])

  useEffect(() => {
    load()
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [load])

  useEffect(() => {
    if (!pull || !text.current) return
    renderPullText(text.current, pull.body, pull.checks, {
      check: (key, done) => {
        setError('')
        window.trymydev
          .pullCheck(branch.key, key, done)
          .then(setPull)
          .catch((err: unknown) => setError(`Not saved: ${messageOf(err)}`))
      },
      open: (url) => void window.trymydev.openExternal(url)
    })
  }, [pull, branch.key])

  const refresh = (): void => {
    setLoading(true)
    setError('')
    window.trymydev
      .pullRefresh(branch.key)
      .then(setPull)
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setLoading(false))
  }

  if (!pull) {
    return (
      <div className="pull pull-missing">
        <span>Pull request #{branch.pr}</span>
        <button className="ghost" disabled={loading} onClick={refresh}>
          {loading ? 'Loading…' : 'Show its description'}
        </button>
        {error && <span className="pull-error">{error}</span>}
      </div>
    )
  }

  const tasks = checklist(parsePullText(pull.body), pull.checks)
  const done = tasks.filter((task) => task.done).length
  return (
    <details className="pull">
      <summary>
        <span className="pull-title">{pull.title}</span>
        <span className="pull-meta">
          #{pull.number}
          {pull.author ? ` · by ${pull.author}` : ''}
          {tasks.length > 0 ? ` · ${done}/${tasks.length} checked` : ''}
        </span>
      </summary>
      <div className="pull-text" ref={text} />
      {error && <p className="pull-error">{error}</p>}
      <div className="pull-actions">
        <button className="ghost" onClick={() => void window.trymydev.openExternal(pull.url)}>
          Open on GitHub ↗
        </button>
        <button className="ghost" disabled={loading} onClick={refresh} title="Reads the description from GitHub again">
          {loading ? 'Loading…' : '↻ Reload'}
        </button>
      </div>
    </details>
  )
}
