/**
 * Preload injected into every viewport (isolated world: the page cannot see or
 * tamper with it, and it adds no globals to the page's fingerprint).
 *
 * It opens <select> lists in the right place (see selectMenu.ts), and it serves sync mode:
 * when main marks this pane as the broadcast LEADER, it
 * reports trusted user scrolls/clicks so main can replay them on follower panes.
 * Sync mode is inert otherwise.
 */
import { ipcRenderer } from 'electron'
import type { BroadcastEvent } from '../shared/types'
import { installSelectMenu } from './selectMenu'

installSelectMenu()

const MIRROR_EVENT = 'mirror:event'
const MIRROR_ENABLE = 'mirror:enable'

let enabled = false
let scrollPending = false

function cssPath(el: Element): string {
  if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) return `#${CSS.escape(el.id)}`
  const testId = el.getAttribute('data-testid') ?? el.getAttribute('data-test')
  if (testId) return `[data-testid="${CSS.escape(testId)}"]`
  const parts: string[] = []
  let node: Element | null = el
  while (node && node !== document.documentElement && parts.length < 8) {
    const parent: Element | null = node.parentElement
    let part = node.tagName.toLowerCase()
    if (parent) {
      const same = Array.from(parent.children).filter((c) => c.tagName === node!.tagName)
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`
    }
    parts.unshift(part)
    if (node.id) {
      parts[0] = `#${CSS.escape(node.id)}`
      break
    }
    node = parent
  }
  return parts.join(' > ')
}

function send(ev: BroadcastEvent): void {
  ipcRenderer.send(MIRROR_EVENT, ev)
}

window.addEventListener(
  'scroll',
  () => {
    if (!enabled || scrollPending) return
    scrollPending = true
    requestAnimationFrame(() => {
      scrollPending = false
      const se = document.scrollingElement ?? document.documentElement
      const maxX = Math.max(1, se.scrollWidth - innerWidth)
      const maxY = Math.max(1, se.scrollHeight - innerHeight)
      send({ kind: 'scroll', xRatio: scrollX / maxX, yRatio: scrollY / maxY })
    })
  },
  { passive: true, capture: true }
)

window.addEventListener(
  'click',
  (e) => {
    if (!enabled || !e.isTrusted || !(e.target instanceof Element)) return
    send({ kind: 'click', selector: cssPath(e.target), xRatio: e.clientX / innerWidth, yRatio: e.clientY / innerHeight })
  },
  { capture: true }
)

ipcRenderer.on(MIRROR_ENABLE, (_e, on: boolean) => {
  enabled = !!on
})
