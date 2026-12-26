import { useEffect, useRef, useState } from 'react'
import type { DisplayInfo } from '../../../shared/types'
import type { Arrangement, Side, Template } from '../fitLayout'

const api = window.shellApi

type Box = [x: number, y: number, w: number, h: number, dim?: boolean]
const SIDES: { side: Side; label: string; boxes: Box[] }[] = [
  { side: 'left', label: 'Left half', boxes: [[4, 4, 9, 14]] },
  { side: 'right', label: 'Right half', boxes: [[15, 4, 9, 14]] },
  { side: 'top', label: 'Top half', boxes: [[4, 4, 20, 6]] },
  { side: 'bottom', label: 'Bottom half', boxes: [[4, 12, 20, 6]] }
]
const TEMPLATES: { how: 'auto' | Template; label: string; boxes: Box[] }[] = [
  { how: 'auto', label: 'Automatic: least empty space', boxes: [[4, 4, 5, 14], [10.5, 4, 13.5, 14, true]] },
  { how: 'cols2', label: 'Two columns', boxes: [[4, 4, 9, 14], [15, 4, 9, 14, true]] },
  { how: 'cols3', label: 'Three columns', boxes: [[4, 4, 5.6, 14], [11.2, 4, 5.6, 14, true], [18.4, 4, 5.6, 14]] },
  { how: 'main2', label: 'One large, two small', boxes: [[4, 4, 9, 14], [15, 4, 9, 6, true], [15, 12, 9, 6, true]] },
  { how: 'quad', label: 'Four quarters', boxes: [[4, 4, 9, 6], [15, 4, 9, 6], [4, 12, 9, 6], [15, 12, 9, 6]] }
]

function Tile({ label, boxes, on, disabled, onClick }: { label: string; boxes: Box[]; on: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button className={on ? 'icon tile on' : 'icon tile'} title={label} aria-label={label} aria-pressed={on} disabled={disabled} onClick={onClick}>
      <svg width="28" height="22" viewBox="0 0 28 22" aria-hidden="true">
        <rect x="1" y="1" width="26" height="20" rx="3.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        {boxes.map(([x, y, w, h, dim], i) => (
          <rect key={i} x={x} y={y} width={w} height={h} rx="1" fill="currentColor" opacity={dim ? 0.5 : 1} />
        ))}
      </svg>
    </button>
  )
}

interface Props {
  /** null = another layout than Auto-fit is in use. */
  value: Arrangement | null
  focused: { id: string; name: string } | null
  maximized: boolean
  onArrange: (a: Arrangement) => void
  onMaximize: () => void
  /** The menu covers the panes, so they hide while it is open. */
  onOpenChange: (open: boolean) => void
}

/** Where panes go in the app window, and where the window goes on the desk. */
export function ArrangeMenu({ value, focused, maximized, onArrange, onMaximize, onOpenChange }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [displays, setDisplays] = useState<DisplayInfo[]>([])

  useEffect(() => {
    onOpenChange(open)
    if (!open) return
    void api.listDisplays().then(setDisplays)
    const close = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false)
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    const blur = () => setOpen(false)
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', key)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', key)
      window.removeEventListener('blur', blur)
    }
  }, [open, onOpenChange])

  const pick = (fn: () => void) => () => {
    fn()
    setOpen(false)
  }
  const side = value && typeof value === 'object' && value.id === focused?.id ? value.side : null

  return (
    <div className="arrange" ref={root}>
      <button aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        Arrange ▾
      </button>
      {open && (
        <div className="popover">
          <h3 className="ellipsis">Move {focused ? `“${focused.name}”` : 'the selected pane'}</h3>
          <div className="tiles">
            {SIDES.map((s) => (
              <Tile key={s.side} label={s.label} boxes={s.boxes} on={!maximized && side === s.side} disabled={!focused} onClick={pick(() => onArrange({ side: s.side, id: focused!.id }))} />
            ))}
            <Tile label="Only this pane" boxes={[[4, 4, 20, 14]]} on={maximized} disabled={!focused} onClick={pick(onMaximize)} />
          </div>
          <h3>All panes</h3>
          <div className="tiles">
            {TEMPLATES.map((t) => (
              <Tile key={t.how} label={t.label} boxes={t.boxes} on={!maximized && value === t.how} onClick={pick(() => onArrange(t.how))} />
            ))}
          </div>
          <h3>App window</h3>
          <button className="item" onClick={pick(() => void api.windowAction('fullscreen'))}>
            Full screen on / off
          </button>
          <button className="item" onClick={pick(() => void api.windowAction('fill'))}>
            Fill the screen
          </button>
          {displays
            .filter((d) => !d.current)
            .map((d) => (
              <button key={d.id} className="item ellipsis" onClick={pick(() => void api.windowAction({ display: d.id }))}>
                Move to {d.label}
              </button>
            ))}
        </div>
      )}
    </div>
  )
}
