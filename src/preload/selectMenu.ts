/**
 * Opens <select> lists through the main process instead of Chromium (macOS only).
 *
 * Chromium places its native list with the *emulated* deviceScaleFactor while the window
 * has the screen's: a 3x phone on a 2x display gets its list at 2/3 of the way, a 1x
 * desktop at twice the distance. Main knows the pane's real position, so it shows the
 * same kind of native menu in the right place.
 */
import { ipcRenderer } from 'electron'
import type { SelectMenuItem, SelectMenuRequest } from '../shared/types'

const SELECT_MENU = 'select:menu'

function items(select: HTMLSelectElement): SelectMenuItem[] {
  const out: SelectMenuItem[] = []
  const shown = (el: Element) => !(el as HTMLElement).hidden && getComputedStyle(el).display !== 'none'
  const add = (parent: Element, inGroup: boolean, groupDisabled: boolean) => {
    for (const el of parent.children) {
      if (el instanceof HTMLHRElement) out.push({ kind: 'separator' })
      else if (el instanceof HTMLOptGroupElement && shown(el)) {
        out.push({ kind: 'group', label: el.label })
        add(el, true, el.disabled)
      } else if (el instanceof HTMLOptionElement && shown(el)) {
        out.push({ kind: 'option', label: el.label, index: el.index, disabled: el.disabled || groupDisabled, indent: inGroup })
      }
    }
  }
  add(select, false, false)
  return out
}

async function open(select: HTMLSelectElement): Promise<void> {
  const r = select.getBoundingClientRect()
  // Page px -> what is on screen: differs after pinch-zoom or on pages wider than the device.
  const vv = window.visualViewport
  const k = vv?.scale ?? 1
  const req: SelectMenuRequest = {
    x: (r.left - (vv?.offsetLeft ?? 0)) * k,
    y: (r.top - (vv?.offsetTop ?? 0)) * k,
    height: r.height * k,
    selected: select.selectedIndex,
    items: items(select)
  }
  const options = [...select.options]
  const index: number | null = await ipcRenderer.invoke(SELECT_MENU, req)
  if (index === null || !select.isConnected || select.disabled) return
  // The page may have re-rendered its options while the menu was open.
  const option = options[index]
  if (!option || option.disabled || select.options[option.index] !== option || option.index === select.selectedIndex) return
  select.selectedIndex = option.index
  select.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

/** The drop-down list under this event, if Chromium would open one for it. */
function dropdown(e: Event): HTMLSelectElement | null {
  const el = e.composedPath()[0]
  return e.isTrusted && el instanceof HTMLSelectElement && !el.multiple && el.size <= 1 && !el.disabled && !el.matches(':disabled') ? el : null
}

export function installSelectMenu(): void {
  if (process.platform !== 'darwin') return
  const take = (type: 'mousedown' | 'keydown', wanted: (e: any) => boolean) =>
    window.addEventListener(
      type,
      (e) => {
        const select = dropdown(e)
        if (!select || !wanted(e)) return
        // Act on the element itself, so that a page handler above it can still cancel first.
        select.addEventListener(
          type,
          () => {
            if (e.defaultPrevented) return
            e.preventDefault()
            select.focus({ preventScroll: true })
            void open(select)
          },
          { once: true }
        )
      },
      { capture: true }
    )
  take('mousedown', (e: MouseEvent) => e.button === 0 && !e.ctrlKey)
  take('keydown', (e: KeyboardEvent) => [' ', 'ArrowDown', 'ArrowUp'].includes(e.key) && !e.metaKey && !e.ctrlKey)
}
