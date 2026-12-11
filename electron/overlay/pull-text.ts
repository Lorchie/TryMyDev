/**
 * A pull request's description, read as the safe subset of GitHub Markdown a tester needs:
 * headings, paragraphs, lists and their check boxes, quotes, code, emphasis and links.
 * The text is a stranger's: it becomes data — never HTML — and the pages build their elements
 * from it one by one. HTML in the text stays text; HTML comments (PR templates) are dropped.
 * No DOM and no Node here: TryMyDev's window, the overlay page and the report all read it.
 */

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong' | 'em' | 'del'; children: Inline[] }
  | { kind: 'link'; href: string; children: Inline[] }
  | { kind: 'image'; src: string; alt: string }

export type Block =
  | { kind: 'heading'; level: number; content: Inline[] }
  | { kind: 'paragraph'; content: Inline[] }
  | { kind: 'quote'; content: Inline[] }
  | { kind: 'code'; text: string }
  | { kind: 'rule' }
  | { kind: 'item'; depth: number; ordered?: string; task?: Task; content: Inline[] }

export interface Task {
  /** What identifies the box between two versions of the text: its words, numbered when repeated. */
  key: string
  /** Checked in the text itself, by its author. */
  done: boolean
}

/** Longer descriptions are cut: nothing a tester reads is that long, and a page must stay responsive. */
const MAX_CHARS = 60_000

const FENCE = /^ {0,3}(`{3,}|~{3,})/
/** Its closing `#`s are cut by `headingText`: a pattern doing both backtracked cubically on a line of spaces. */
const HEADING = /^ {0,3}(#{1,6})\s+([\s\S]*)$/
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const TASK = /^\[([ xX])\]\s+(.*)$/
const QUOTE = /^ {0,3}>\s?(.*)$/

/** Only addresses a browser opens as a page; anything else is shown as its text. */
export function safeHref(href: string): string | undefined {
  try {
    const url = new URL(href.trim())
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch {
    return undefined
  }
}

/**
 * Images are drawn only from GitHub's own hosts — where pasted screenshots live, and which
 * already served the text. Any other address would tell a stranger's server who reads it.
 */
export function githubImage(src: string): boolean {
  try {
    const url = new URL(src)
    if (url.protocol !== 'https:') return false
    if (url.hostname === 'github.com') return /^\/(user-attachments\/assets|[^/]+\/[^/]+\/assets)\//.test(url.pathname)
    return url.hostname.endsWith('.githubusercontent.com')
  } catch {
    return false
  }
}

/** A heading's words without its closing `#`s, which count only after a space: `C#` keeps its own. */
function headingText(text: string): string {
  const words = text.trimEnd()
  let end = words.length
  while (end > 0 && words[end - 1] === '#') end--
  if (end === words.length || (end > 0 && !/\s/.test(words[end - 1]))) return words
  return words.slice(0, end).trimEnd()
}

/** Tasks share a key when their words do: the second becomes "words (2)". */
function keyer(): (text: string) => string {
  const seen = new Map<string, number>()
  return (text) => {
    const words = plain(parseInline(text)).replace(/\s+/g, ' ').trim()
    const count = (seen.get(words) ?? 0) + 1
    seen.set(words, count)
    return count === 1 ? words : `${words} (${count})`
  }
}

export function parsePullText(body: string): Block[] {
  const text = body.slice(0, MAX_CHARS).replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?(-->|$)/g, '')
  const lines = text.split('\n')
  const blocks: Block[] = []
  const keyOf = keyer()
  let paragraph: string[] = []
  let quote: string[] = []

  // A paragraph of nothing but dropped tags (`<details>`, `<p align="center">`) is no paragraph.
  const push = (kind: 'paragraph' | 'quote', lines: string[]): void => {
    const content = parseInline(lines.join('\n'))
    if (content.some((part) => part.kind !== 'text' || part.text.trim() !== '')) blocks.push({ kind, content })
  }
  const flush = (): void => {
    if (paragraph.length > 0) push('paragraph', paragraph)
    if (quote.length > 0) push('quote', quote)
    paragraph = []
    quote = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = line.match(FENCE)
    if (fence) {
      flush()
      const code: string[] = []
      i++
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) code.push(lines[i++])
      blocks.push({ kind: 'code', text: code.join('\n') })
      continue
    }
    if (line.trim() === '') {
      flush()
      continue
    }
    const heading = line.match(HEADING)
    if (heading) {
      flush()
      blocks.push({ kind: 'heading', level: heading[1].length, content: parseInline(headingText(heading[2])) })
      continue
    }
    if (RULE.test(line)) {
      flush()
      blocks.push({ kind: 'rule' })
      continue
    }
    const item = line.match(ITEM)
    if (item) {
      flush()
      const depth = Math.floor(item[1].replace(/\t/g, '    ').length / 2)
      const ordered = /\d/.test(item[2]) ? item[2] : undefined
      const task = item[3].match(TASK)
      const words = task ? task[2] : item[3]
      blocks.push({
        kind: 'item',
        depth,
        ...(ordered ? { ordered } : {}),
        ...(task ? { task: { key: keyOf(words), done: task[1] !== ' ' } } : {}),
        content: parseInline(words)
      })
      continue
    }
    const quoted = line.match(QUOTE)
    if (quoted) {
      if (paragraph.length > 0) flush()
      quote.push(quoted[1])
      continue
    }
    // A line under a list item, indented, carries on that item.
    const last = blocks[blocks.length - 1]
    if (paragraph.length === 0 && quote.length === 0 && last?.kind === 'item' && /^\s/.test(line)) {
      last.content.push({ kind: 'text', text: ' ' }, ...parseInline(line.trim()))
      continue
    }
    if (quote.length > 0) flush()
    paragraph.push(line)
  }
  flush()
  return blocks
}

/** HTML a pull request's author may write; anything else between `<` and `>` stays as written (`Array<string>`). */
const HTML_TAGS =
  'a|b|i|u|s|em|strong|code|kbd|sub|sup|small|mark|span|div|p|br|hr|img|video|source|picture|details|summary|center|' +
  'table|thead|tbody|tr|td|th|ul|ol|li|h[1-6]|blockquote|pre'

/**
 * How far a mark looks for its end. Unbounded, a text full of unclosed marks (`_a _a _a…`) took
 * a second to read — the time grows with the square of its length — in the window and inside
 * the tested application.
 */
const SPAN = '[\\s\\S]{0,1000}?'
/** A link's label, address and title are bounded the same way: `[[[[…` scanned to the end at every `[`. */
const label = (least: number): string => `\\[([^\\]]{${least},1000})\\]`
const TARGET = '\\(([^)\\s]{1,2048})(?:\\s{1,100}"[^"]{0,1000}")?\\)'

const INLINE = new RegExp(
  [
    '(`+)(' + SPAN + '[^`])\\1(?!`)', // code
    '!' + label(0) + TARGET, // image: a link to it
    label(1) + TARGET, // link
    '(\\*\\*|__)(?=\\S)(' + SPAN + '\\S)\\7', // strong
    '(\\*|_)(?=\\S)(' + SPAN + '\\S)\\9(?![*_\\w])', // em
    '~~(?=\\S)(' + SPAN + '\\S)~~', // strikethrough
    '(https?://[^\\s<>()]+[^\\s<>().,;:!?\'"])', // bare address
    `<(/?)(${HTML_TAGS})\\b([^<>]*)>` // HTML: never drawn
  ].join('|'),
  'gi'
)

/** An attribute of an HTML tag, as written. */
function attribute(attributes: string, name: string): string | undefined {
  const m = attributes.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'))
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined
}

export function parseInline(text: string): Inline[] {
  const out: Inline[] = []
  const pushText = (value: string): void => {
    if (value === '') return
    const last = out[out.length - 1]
    if (last?.kind === 'text') last.text += value
    else out.push({ kind: 'text', text: value })
  }
  let at = 0
  for (const m of text.matchAll(INLINE)) {
    const index = m.index ?? 0
    // A `_` inside a word is no emphasis: snake_case_names stay as they are.
    if (m[9] === '_' && index > 0 && /\w/.test(text[index - 1])) continue
    if (index < at) continue
    pushText(text.slice(at, index))
    at = index + m[0].length
    if (m[1] !== undefined) {
      out.push({ kind: 'code', text: m[2].replace(/\n/g, ' ').replace(/^ (.+) $/, '$1') })
    } else if (m[4] !== undefined) {
      const href = safeHref(m[4])
      const label = m[3].trim() || 'image'
      out.push(href ? { kind: 'image', src: href, alt: label } : { kind: 'text', text: label })
    } else if (m[6] !== undefined) {
      const href = safeHref(m[6])
      const children = parseInline(m[5])
      if (href) out.push({ kind: 'link', href, children })
      else out.push(...children)
    } else if (m[8] !== undefined) {
      out.push({ kind: 'strong', children: parseInline(m[8]) })
    } else if (m[10] !== undefined) {
      out.push({ kind: 'em', children: parseInline(m[10]) })
    } else if (m[11] !== undefined) {
      out.push({ kind: 'del', children: parseInline(m[11]) })
    } else if (m[12] !== undefined) {
      const href = safeHref(m[12])
      if (href) out.push({ kind: 'link', href, children: [{ kind: 'text', text: m[12] }] })
      else pushText(m[12])
    } else if (m[14] !== undefined) {
      // GitHub writes pasted screenshots as <img>; a video stays a link to it.
      // Other tags are dropped and their text kept; `<br>` is a line break.
      const tag = m[14].toLowerCase()
      if (tag === 'br') pushText('\n')
      else if (tag === 'img' || tag === 'video') {
        const href = safeHref(attribute(m[15], 'src') ?? '')
        const label = attribute(m[15], 'alt')?.trim() || (tag === 'video' ? 'video' : 'image')
        if (href && tag === 'img') out.push({ kind: 'image', src: href, alt: label })
        else if (href) out.push({ kind: 'link', href, children: [{ kind: 'text', text: `🎞 ${label}` }] })
      }
    }
  }
  pushText(text.slice(at))
  return out
}

/** The words of inline content, without its marks. */
export function plain(content: Inline[]): string {
  return content.map((part) => ('children' in part ? plain(part.children) : part.kind === 'image' ? part.alt : part.text)).join('')
}

export interface Checklist {
  key: string
  text: string
  done: boolean
}

/**
 * Every box of the text, as the tester left it: their own choice where they made one,
 * the author's otherwise.
 */
export function checklist(blocks: Block[], checks: Record<string, boolean> = {}): Checklist[] {
  return blocks.flatMap((block) =>
    block.kind === 'item' && block.task
      ? [{ key: block.task.key, text: plain(block.content).replace(/\s+/g, ' ').trim(), done: Object.hasOwn(checks, block.task.key) ? checks[block.task.key] : block.task.done }]
      : []
  )
}
