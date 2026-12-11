/** What the README and CONTRIBUTING say to run, read as data and never as commands. */
import { existsSync } from 'fs'
import { join } from 'path'
import { readText, INSIDE } from './files'

/** What a project's own instructions run, beyond what its files say. */
export interface ReadmeHints {
  /** Requirement files pip installs, besides the usual ones. */
  requirements: string[]
  /** Top-level Python scripts run as they are. */
  python: string[]
  /** package.json scripts that start the application (Beekeeper: `pnpm run bks:dev`). */
  scripts: string[]
}

const README_FILES = ['README.md', 'CONTRIBUTING.md']

// One `[ \t]*` per position: two in a row, around an optional word, took seconds on a fence followed by spaces.
const SHELL_BLOCK = /^(?:```|~~~)[ \t]*(?:(bash|sh|shell|console|zsh|powershell|ps1|pwsh|cmd|bat|batch)[ \t]*)?\r?\n([\s\S]*?)^(?:```|~~~)/gm

/** Requirement files for one machine or for developers: one of several to choose from, never all. */
const NOT_FOR_ALL = /(?:^|[-_./])(?:dev|test|tests|lint|docs?|cuda|cu\d+|rocm|amd|nvidia|cpu|gpu|mac|macos|apple|intel|win|windows|linux|portable|full)(?:[-_./]|$)/i

const STARTS_APP = /(?:^|[:_-])(?:dev|start|serve|app|desktop|electron)(?:[:_-]|$)/i

/**
 * Commands read from the shell blocks of the README and CONTRIBUTING, kept only in shapes TryMyDev
 * already runs, naming files the checkout has: never a command as written. The rest — downloads,
 * `sudo`, a script with arguments to choose from — is what a manifest is for.
 */
export function readmeHints(checkout: string, scripts: Record<string, string> = {}): ReadmeHints {
  const hints: ReadmeHints = { requirements: [], python: [], scripts: [] }
  const exists = (file: string): boolean => INSIDE.test(file) && existsSync(join(checkout, file))
  for (const readme of README_FILES) {
    for (const block of (readText(checkout, readme) ?? '').matchAll(SHELL_BLOCK)) {
      for (const line of block[2].split(/\r?\n/)) {
        // `[ \t]#`, not `\s+#`: a long run of spaces before no `#` was tried from every one of its positions.
        for (const part of line.replace(/^\s*(?:\$|>|PS>)\s+/, '').replace(/(?:^|[ \t])#.*$/, '').split(/&&|;/)) {
          const words = part.trim().split(/\s+/)
          if (/^(?:(?:python3?|py)\s+-m\s+)?(?:uv\s+)?pip3?\s+install\b/.test(part.trim())) {
            words.forEach((word, i) => {
              const file = /^(?:-r|--requirement)$/.test(words[i - 1] ?? '') ? word.replace(/^\.\//, '') : undefined
              if (file && exists(file) && !NOT_FOR_ALL.test(file)) hints.requirements.push(file)
            })
          } else if (/^python3?$/.test(words[0]) && words.length === 2 && /^[\w-]+\.py$/.test(words[1]) && exists(words[1])) {
            hints.python.push(words[1])
          } else if (/^(?:npm|pnpm|yarn)$/.test(words[0])) {
            const name = words[1] === 'run' ? words[2] : words[1]
            // A plain name only: one shaped like an option (`--userconfig=…`) would reach npm as one.
            const plain = name !== undefined && /^\w[\w:.-]*$/.test(name)
            if (words.length === (words[1] === 'run' ? 3 : 2) && plain && Object.hasOwn(scripts, name) && STARTS_APP.test(name)) hints.scripts.push(name)
          }
        }
      }
    }
  }
  return { requirements: [...new Set(hints.requirements)], python: [...new Set(hints.python)], scripts: [...new Set(hints.scripts)] }
}
