import { githubImage, parsePullText, type Block, type Inline } from '../electron/overlay/pull-text'

/**
 * A pull request's text, drawn element by element — never through innerHTML: it is a
 * stranger's. Shared by TryMyDev's window and the overlay page.
 */
export interface PullHandlers {
  check: (key: string, done: boolean) => void
  open: (url: string) => void
}

function inline(parts: Inline[], handlers: PullHandlers): Node[] {
  return parts.map((part) => {
    switch (part.kind) {
      case 'text': {
        const fragment = document.createDocumentFragment()
        part.text.split('\n').forEach((line, i) => {
          if (i > 0) fragment.append(document.createElement('br'))
          fragment.append(line)
        })
        return fragment
      }
      case 'code': {
        const code = document.createElement('code')
        code.textContent = part.text
        return code
      }
      case 'link': {
        const link = document.createElement('a')
        link.href = part.href
        link.title = part.href
        link.append(...inline(part.children, handlers))
        link.addEventListener('click', (event) => {
          event.preventDefault()
          handlers.open(part.href)
        })
        return link
      }
      case 'image': {
        const link = document.createElement('a')
        link.href = part.src
        link.title = part.alt
        link.addEventListener('click', (event) => {
          event.preventDefault()
          handlers.open(part.src)
        })
        const label = () => link.replaceChildren(`🖼 ${part.alt}`)
        if (!githubImage(part.src)) {
          label()
          return link
        }
        const img = document.createElement('img')
        img.className = 'pull-image'
        img.alt = part.alt
        img.referrerPolicy = 'no-referrer'
        img.src = part.src
        img.addEventListener('error', label, { once: true })
        link.append(img)
        return link
      }
      default: {
        const el = document.createElement(part.kind === 'strong' ? 'strong' : part.kind === 'em' ? 'em' : 'del')
        el.append(...inline(part.children, handlers))
        return el
      }
    }
  })
}

function block(item: Block, checks: Record<string, boolean>, handlers: PullHandlers): HTMLElement {
  switch (item.kind) {
    case 'heading': {
      const el = document.createElement('div')
      el.className = `pull-h pull-h${Math.min(item.level, 3)}`
      el.append(...inline(item.content, handlers))
      return el
    }
    case 'paragraph':
    case 'quote': {
      const el = document.createElement(item.kind === 'quote' ? 'blockquote' : 'p')
      el.append(...inline(item.content, handlers))
      return el
    }
    case 'code': {
      const pre = document.createElement('pre')
      pre.textContent = item.text
      return pre
    }
    case 'rule':
      return document.createElement('hr')
    case 'item': {
      const el = document.createElement(item.task ? 'label' : 'div')
      el.className = item.task ? 'pull-item pull-task' : 'pull-item'
      el.style.marginLeft = `${Math.min(item.depth, 6) * 18}px`
      if (item.task) {
        const task = item.task
        const box = document.createElement('input')
        box.type = 'checkbox'
        box.checked = Object.hasOwn(checks, task.key) ? checks[task.key] : task.done
        box.addEventListener('change', () => handlers.check(task.key, box.checked))
        el.append(box)
      } else {
        const marker = document.createElement('span')
        marker.className = 'pull-marker'
        marker.textContent = item.ordered ?? '•'
        el.append(marker)
      }
      const words = document.createElement('span')
      words.append(...inline(item.content, handlers))
      el.append(words)
      return el
    }
  }
}

export function renderPullText(
  container: HTMLElement,
  body: string,
  checks: Record<string, boolean>,
  handlers: PullHandlers
): void {
  const blocks = parsePullText(body)
  if (blocks.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'pull-empty'
    empty.textContent = 'No description provided.'
    container.replaceChildren(empty)
    return
  }
  container.replaceChildren(...blocks.map((item) => block(item, checks, handlers)))
}
