import { readFileSync, renameSync, writeFileSync } from 'fs'

/**
 * An Electron application may relaunch itself (`app.relaunch()` then `exit`): mockoon's dev build does at
 * every hot reload. The process TryMyDev started then ends with code 0 while the application runs on. The
 * injected process notes the relaunch in a file of its branch, named by this variable; the process Electron
 * starts after it writes its PID there.
 */
export const RELAUNCH_FILE = 'TRYMYDEV_RELAUNCH'
/** Set by the process asking for a relaunch: Electron starts the next one with its environment. */
export const RELAUNCHED = 'TRYMYDEV_RELAUNCHED'

export interface RelaunchNote {
  /** The process that asked for a relaunch. */
  relaunching?: number
  /** The process Electron started after it. */
  pid?: number
}

const isPid = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0

export function readRelaunch(file: string): RelaunchNote | undefined {
  try {
    const note = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>
    return {
      ...(isPid(note.relaunching) ? { relaunching: note.relaunching } : {}),
      ...(isPid(note.pid) ? { pid: note.pid } : {})
    }
  } catch {
    return undefined
  }
}

/** Through a temporary file: TryMyDev polls the note and must never read half of it. */
export function writeRelaunch(file: string, note: RelaunchNote): void {
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(note))
  try {
    renameSync(temporary, file)
  } catch {
    writeFileSync(file, JSON.stringify(note)) // the file held open by a reader on Windows
  }
}
