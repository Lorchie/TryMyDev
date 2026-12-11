import { mkdirSync, readdirSync, unlinkSync } from 'fs'
import { appendFile, open, readdir, stat } from 'fs/promises'
import { join } from 'path'
import { logsDir } from './paths'

const TAIL_LINES = 200
const ERROR_LINES = 50
const KEEP_LOGS = 20
/** How much of the end of the file is read back for an error report. */
const FILE_TAIL_BYTES = 64 * 1024
/** Colour and cursor codes: noise in a file or a pop-up. */
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '')
}

/** The newest log of a branch: the one its running application writes into. */
export async function latestLog(appId: string, key: string): Promise<string | undefined> {
  const dir = logsDir(appId, key)
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith('.log')).sort()
  const last = names[names.length - 1]
  return last ? join(dir, last) : undefined
}

/**
 * One log file per run of one branch. The tail is kept in memory so an error
 * pop-up can show what happened without the user opening anything, and it is
 * where a full session recording would plug in later.
 */
export class BranchLog {
  private readonly file: string
  private readonly tail: string[] = []
  /** The last error lines, wherever they fell: a compiler's real error may come thousands of warnings before the end. */
  private readonly errors: string[] = []
  private readonly pending: string[] = []
  private flushing = false
  private count = 0
  private sink: ((line: string) => void) | null = null

  constructor(appId: string, key: string) {
    const dir = logsDir(appId, key)
    mkdirSync(dir, { recursive: true })
    this.file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
    this.prune(dir)
  }

  get path(): string {
    return this.file
  }

  onLine(sink: (line: string) => void): void {
    this.sink = sink
  }

  write(chunk: string): void {
    for (const line of stripAnsi(chunk).split(/\r?\n/)) {
      if (line.trim() !== '') this.line(line)
    }
  }

  line(text: string): void {
    const clean = stripAnsi(text)
    this.count++
    this.tail.push(clean)
    if (this.tail.length > TAIL_LINES) this.tail.shift()
    if (/\berror\b/i.test(clean) && !/\bwarning\b/i.test(clean)) {
      this.errors.push(clean.slice(0, 2_000))
      if (this.errors.length > ERROR_LINES) this.errors.shift()
    }
    this.pending.push(`[${new Date().toISOString()}] ${clean}\n`)
    if (!this.flushing) void this.flush()
    this.sink?.(clean)
  }

  /** How many lines were written so far: a mark for `linesSince`. */
  get lineCount(): number {
    return this.count
  }

  /** The lines written since a mark, as far as the tail still holds them. */
  linesSince(mark: number): string[] {
    const n = Math.min(this.count - mark, this.tail.length)
    return n > 0 ? this.tail.slice(-n) : []
  }

  getErrors(): string {
    return this.errors.join('\n')
  }

  getTail(lines = 40): string {
    return this.tail.slice(-lines).join('\n')
  }

  /** The file's size now: a mark for `fileLinesSince`. Electron and command starts write into the file, not through `line`. */
  async fileMark(): Promise<number> {
    return (await stat(this.file).catch(() => undefined))?.size ?? 0
  }

  /** The file's lines since a mark (its last 64 KB at most), without TryMyDev's timestamps. */
  async fileLinesSince(mark: number): Promise<string[]> {
    try {
      const handle = await open(this.file, 'r')
      try {
        const { size } = await handle.stat()
        const from = Math.max(mark, size - FILE_TAIL_BYTES)
        if (size <= from) return []
        const buffer = Buffer.alloc(size - from)
        await handle.read(buffer, 0, buffer.length, from)
        return stripAnsi(buffer.toString('utf-8'))
          .split(/\r?\n/)
          .map((l) => l.replace(/^\[\d{4}-\d\d-\d\dT[\d:.]+Z\] /, ''))
          .filter((l) => l.trim() !== '')
      } finally {
        await handle.close()
      }
    } catch {
      return []
    }
  }

  /** End of the file itself — where a detached application writes directly. */
  async fileTail(lines = 40): Promise<string> {
    try {
      const handle = await open(this.file, 'r')
      try {
        const { size } = await handle.stat()
        const length = Math.min(size, FILE_TAIL_BYTES)
        const buffer = Buffer.alloc(length)
        await handle.read(buffer, 0, length, size - length)
        return stripAnsi(buffer.toString('utf-8'))
          .split(/\r?\n/)
          .filter((l) => l.trim() !== '')
          .slice(-lines)
          .join('\n')
      } finally {
        await handle.close()
      }
    } catch {
      return this.getTail(lines)
    }
  }

  /** Written in batches, off the thread that draws the UI; logging never breaks a job. */
  private async flush(): Promise<void> {
    this.flushing = true
    while (this.pending.length > 0) {
      const chunk = this.pending.splice(0).join('')
      await appendFile(this.file, chunk, 'utf-8').catch(() => undefined)
    }
    this.flushing = false
  }

  private prune(dir: string): void {
    try {
      const files = readdirSync(dir)
        .filter((f) => f.endsWith('.log'))
        .sort()
      for (const f of files.slice(0, Math.max(0, files.length - KEEP_LOGS))) {
        unlinkSync(join(dir, f))
      }
    } catch {
      /* nothing to prune */
    }
  }
}

/** An exception or error line a program printed: Python's last traceback line, Node's `Error: …`. */
const CAUSE = /^\s*(?:[A-Za-z_][\w.]{0,80}(?:Error|Exception)|Error|error|fatal|FATAL)\b(?: \[[\w-]{1,40}\])?:\s*\S/
/** TryMyDev's own lines start with their step: `[launch] …`. */
const OWN_LINE = /^\[[\w-]+\] /

/** The last error a program printed among these lines, TryMyDev's own left out: what a failed way died of. */
export function causeOf(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].slice(0, 1_000)
    if (!OWN_LINE.test(line) && CAUSE.test(line)) return line.trim().slice(0, 300)
  }
  return undefined
}
