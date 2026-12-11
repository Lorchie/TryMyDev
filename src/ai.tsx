import { useEffect, useState } from 'react'
import { clean } from './dialogs'
import type { ExternalClient } from './env'

/** Agent access → External AI: each client's configuration, copied with the token. */
export function ExternalAIPanel(): JSX.Element {
  const [clients, setClients] = useState<ExternalClient[]>([])
  const [copied, setCopied] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)

  useEffect(() => {
    void window.trymydev.externalClients().then(setClients)
  }, [])

  const copy = (client: ExternalClient): void => {
    setNote(null)
    window.trymydev
      .copyClientConfig(client.id)
      .then(() => {
        setCopied(client.id)
        setNote(`Copied for ${client.label}. ${client.where}`)
      })
      .catch((err) => setNote(clean(err)))
  }

  return (
    <>
      <span>Connect your AI — the configuration holds the access token: keep it to yourself.</span>
      <div className="fix clients">
        {clients.map((client) => (
          <button key={client.id} className="ghost" onClick={() => copy(client)}>
            {copied === client.id ? '✓ ' : ''}
            {client.label}
          </button>
        ))}
      </div>
      <span className="small-help">
        Pick your AI: its setup is copied to the clipboard. Paste it right away — copying anything else, a screenshot
        included, replaces it. Restart the AI, then ask it: "Use TryMyDev to test" followed by a branch or pull request
        link.
      </span>
      {note && (
        <span className="done" role="status">
          {note}
        </span>
      )}
    </>
  )
}
