import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { checklist, parsePullText, type Checklist } from './pull-text'

/**
 * A pull request as the tester reads it, beside its branch (`pull.json`): its text from GitHub,
 * and the boxes the tester ticked. Written by TryMyDev and by the overlay inside a tested
 * application — Node only, nothing from main/.
 */
export interface PullText {
  number: number
  url: string
  title: string
  author?: string
  body: string
}

export interface PullFile extends PullText {
  /** The tester's ticks, by task key: they win over the text's own. */
  checks: Record<string, boolean>
  fetchedAt: string
}

const TITLE_CHARS = 500
const BODY_CHARS = 60_000

function valid(value: unknown): PullFile | undefined {
  const file = value as Partial<PullFile> | undefined
  if (!file || typeof file.number !== 'number' || typeof file.url !== 'string' || typeof file.title !== 'string') return undefined
  // Own keys only, whatever the box says: a task named "__proto__" or "toString" is a task like any other.
  const checks: Record<string, boolean> =
    file.checks && typeof file.checks === 'object'
      ? Object.fromEntries(Object.entries(file.checks).filter(([, done]) => typeof done === 'boolean'))
      : {}
  return {
    number: file.number,
    url: file.url,
    title: file.title,
    ...(typeof file.author === 'string' ? { author: file.author } : {}),
    body: typeof file.body === 'string' ? file.body : '',
    checks,
    fetchedAt: typeof file.fetchedAt === 'string' ? file.fetchedAt : ''
  }
}

export function readPull(path: string): PullFile | undefined {
  try {
    return valid(JSON.parse(readFileSync(path, 'utf-8')))
  } catch {
    return undefined
  }
}

/** Through a temporary file: TryMyDev and the overlay may read it at any moment. */
function write(path: string, file: PullFile): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(file, null, 2))
  renameSync(temp, path)
}

/** A fresh copy from GitHub: the text is replaced, the tester's ticks kept. */
export function rememberPull(path: string, pull: PullText): PullFile {
  const file: PullFile = {
    number: pull.number,
    url: pull.url,
    title: pull.title.slice(0, TITLE_CHARS),
    ...(pull.author ? { author: pull.author } : {}),
    body: pull.body.slice(0, BODY_CHARS),
    checks: readPull(path)?.checks ?? {},
    fetchedAt: new Date().toISOString()
  }
  write(path, file)
  return file
}

/** Ticks or unticks one box of the text; a key the text does not hold is refused. */
export function setCheck(path: string, key: unknown, done: unknown): PullFile {
  const file = readPull(path)
  if (!file) throw new Error('This branch has no pull request text.')
  if (typeof key !== 'string' || typeof done !== 'boolean') throw new Error('Refused: not a box.')
  if (!checklist(parsePullText(file.body)).some((task) => task.key === key)) {
    throw new Error('Refused: the pull request has no such box.')
  }
  file.checks = { ...file.checks, [key]: done }
  write(path, file)
  return file
}

/** The boxes, as the tester left them. */
export function pullChecklist(file: PullFile): Checklist[] {
  return checklist(parsePullText(file.body), file.checks)
}
