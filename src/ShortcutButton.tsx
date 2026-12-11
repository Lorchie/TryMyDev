import { useEffect, useState } from 'react'

/** A desktop shortcut that opens this branch directly — for the tester who follows one. */
export function ShortcutButton({ branchKey }: { branchKey: string }): JSX.Element {
  const [exists, setExists] = useState(false)

  useEffect(() => {
    let live = true
    void window.trymydev.hasShortcut(branchKey).then((found) => live && setExists(found))
    return () => {
      live = false
    }
  }, [branchKey])

  return (
    <button
      className="ghost"
      title={exists ? 'Remove the desktop shortcut of this branch' : 'Create a desktop shortcut that opens this branch directly'}
      onClick={async () => {
        if (exists) await window.trymydev.removeShortcut(branchKey)
        else await window.trymydev.shortcut(branchKey)
        setExists(await window.trymydev.hasShortcut(branchKey))
      }}
    >
      {exists ? 'Remove desktop shortcut' : 'Desktop shortcut'}
    </button>
  )
}
