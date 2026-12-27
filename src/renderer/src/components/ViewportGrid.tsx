import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { errorText } from '../errorText'
import type { CellRect, DeviceProfile, DeviceSummary, ViewportSummary } from '../../../shared/types'
import { arrange, CHROME_H, GAP, MIN_SCALE, type Arrangement, type FitPane } from '../fitLayout'
import { DeviceCell } from './DeviceCell'
import type { LayoutMode } from './Toolbar'
import { ZoomSelect } from './ZoomSelect'

const api = window.shellApi

export interface Span {
  cols: number
  rows: number
}

/** A pane of either kind, in the order the user arranged them. */
export type Pane = { id: string; vp: ViewportSummary; device?: undefined } | { id: string; device: DeviceSummary; vp?: undefined }

interface Props {
  panes: Pane[]
  presets: DeviceProfile[]
  layout: LayoutMode
  columns: number
  zoom: number
  focusedId: string | null
  onFocus: (id: string) => void
  onToggleBroadcast: (id: string) => void
  /** Pane shown alone over the whole canvas (null = normal layout). */
  maximizedId: string | null
  onToggleMaximize: (id: string) => void
  /** Called with true while a pane is being dragged (native views must hide so drops land on HTML). */
  onDragging: (dragging: boolean) => void
  /** Every pane id, in the new order. */
  onReorder: (ids: string[]) => void
  /** Grid cells each pane spans (missing = 1×1). */
  spans: Record<string, Span>
  onSpan: (id: string, span: Span | null) => void
  /** Auto-fit: where panes go. */
  arrangement: Arrangement
  /** Auto-fit: sizes the user chose (missing = as large as fits). */
  scales: Record<string, number>
  onScale: (id: string, scale: number | null) => void
  /** Filled in with "shrink the app window around the panes". */
  fitWindow: React.RefObject<(() => Promise<void>) | null>
  suspended: boolean
  onAdd: () => void
}

type ResizeAxis = 'x' | 'y' | 'both'

/**
 * The grid renders HTML placeholders only. Their on-screen rectangles are reported to
 * main, which moves the native WebContentsViews on top of them. A pane is reported
 * "visible" only when its placeholder is fully inside the canvas, because native views
 * cannot be clipped: a half-scrolled pane would otherwise paint over the toolbar.
 */
export function ViewportGrid(p: Props) {
  const canvasRef = useRef<HTMLDivElement>(null)
  const bodies = useRef(new Map<string, HTMLDivElement>())
  const frame = useRef(0)
  const [dragId, setDragId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)
  const [overEmpty, setOverEmpty] = useState(false)
  // While resizing, headers must not be draggable or the browser turns the gesture into a move.
  const [resizing, setResizing] = useState(false)
  const ids = p.panes.map((x) => x.id)

  const endDrag = () => {
    setOverEmpty(false)
    setDragId(null)
    setOverId(null)
    p.onDragging(false)
  }
  const dropOn = (targetId: string) => {
    if (dragId && dragId !== targetId) {
      const rest = ids.filter((id) => id !== dragId)
      rest.splice(rest.indexOf(targetId) + (ids.indexOf(dragId) < ids.indexOf(targetId) ? 1 : 0), 0, dragId)
      p.onReorder(rest)
    }
    endDrag()
  }
  // Drop on empty space: put the pane at the slot under the pointer
  // (after every pane that comes before that point in reading order).
  const dropAtPoint = (x: number, y: number) => {
    if (dragId) {
      const rest = ids.filter((id) => id !== dragId)
      let at = 0
      rest.forEach((id, i) => {
        const r = canvasRef.current?.querySelector(`[data-pane="${CSS.escape(id)}"]`)?.getBoundingClientRect()
        if (r && (r.bottom <= y || (r.top <= y && r.left <= x))) at = i + 1
      })
      rest.splice(at, 0, dragId)
      p.onReorder(rest)
    }
    endDrag()
  }

  // ---- auto-fit: panes take the shape of their device
  const [canvas, setCanvas] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = canvasRef.current!
    const measure = () => {
      const width = el.clientWidth - 2 * GAP
      const height = el.clientHeight - 2 * GAP
      setCanvas((c) => (c.width === width && c.height === height ? c : { width, height }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /** Size of the picture each real device sends: tells which way up it is. */
  const [pictures, setPictures] = useState<Record<string, { width: number; height: number }>>({})
  const onPicture = useCallback((id: string, width: number, height: number) => setPictures((prev) => ({ ...prev, [id]: { width, height } })), [])

  const n = p.panes.length
  const alone = !!p.maximizedId && ids.includes(p.maximizedId)
  const visible = alone ? p.panes.filter((x) => x.id === p.maximizedId) : p.layout === 'tabs' ? p.panes.filter((x) => x.id === p.focusedId) : p.panes
  const sizable = p.layout === 'fit' && !alone
  // A pane shown by itself takes its device's shape in every layout.
  const hug = alone || p.layout === 'fit' || p.layout === 'tabs'
  const fitPanes: FitPane[] = visible.map((x) => ({ id: x.id, ...screenOf(x, pictures[x.id]), scale: sizable ? p.scales[x.id] : undefined }))
  const fitKey = JSON.stringify(fitPanes)
  const how = sizable ? p.arrangement : 'auto'
  const fit = useMemo(() => (hug ? arrange(JSON.parse(fitKey) as FitPane[], canvas, how) : null), [hug, fitKey, canvas, how])
  const placed = new Map(fit?.rects.map((r) => [r.id, r]))

  const latest = useRef({ fit, canvas })
  latest.current = { fit, canvas }
  p.fitWindow.current = async () => {
    // A narrower window can wrap the toolbar and leave less height, so settle in a few steps.
    for (let i = 0; i < 4; i++) {
      const { fit, canvas } = latest.current
      if (!fit?.rects.length) return
      const dw = fit.width - canvas.width
      const dh = fit.height - canvas.height
      if (Math.abs(dw) < 2 && Math.abs(dh) < 2) return
      await api.resizeWindow(dw, dh)
      await new Promise((r) => setTimeout(r, 120))
    }
  }

  const sync = useCallback(() => {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      const canvas = canvasRef.current?.getBoundingClientRect()
      const rects: CellRect[] = []
      for (const [id, el] of bodies.current) {
        const r = el.getBoundingClientRect()
        const inside = !!canvas && r.top >= canvas.top - 1 && r.bottom <= canvas.bottom + 1 && r.left >= canvas.left - 1 && r.right <= canvas.right + 1
        rects.push({ id, x: r.left, y: r.top, width: r.width, height: r.height, visible: !p.suspended && inside && r.width > 20 && r.height > 20 })
      }
      void api.setLayout(rects)
    })
  }, [p.suspended])

  useLayoutEffect(sync, [sync, p.panes, p.layout, p.columns, p.zoom, p.focusedId, p.maximizedId, p.spans, fit])

  useEffect(() => {
    const ro = new ResizeObserver(sync)
    if (canvasRef.current) ro.observe(canvasRef.current)
    bodies.current.forEach((el) => ro.observe(el))
    window.addEventListener('resize', sync)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [sync, p.panes, p.layout, p.maximizedId, fit])

  const cols = p.layout === 'grid' ? p.columns || Math.min(5, Math.max(1, Math.ceil(Math.sqrt(n * 1.6)))) : 1
  const spanOf = (id: string): Span => {
    const s = p.layout === 'grid' && !alone ? p.spans[id] : undefined
    return { cols: Math.min(cols, s?.cols ?? 1), rows: s?.rows ?? 1 }
  }
  const area = ids.reduce((sum, id) => sum + spanOf(id).cols * spanOf(id).rows, 0)
  const rows = Math.max(1, Math.ceil(area / cols), ...ids.map((id) => spanOf(id).rows))

  /** Follow the pointer until it is released. `end(false)` = cancelled with Esc. */
  const trackResize = (e: React.PointerEvent<HTMLElement>, move: (dx: number, dy: number) => void, end: (keep: boolean) => void) => {
    e.preventDefault()
    e.stopPropagation()
    const x0 = e.clientX
    const y0 = e.clientY
    // Switch the header's drag-to-move off right now (before React re-renders).
    const head = e.currentTarget.closest('.cell-head') as HTMLElement | null
    if (head) head.draggable = false
    setResizing(true)
    p.onDragging(true)
    const onMove = (ev: PointerEvent | MouseEvent) => move(ev.clientX - x0, ev.clientY - y0)
    const finish = (keep: boolean) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('mouseup', up)
      window.removeEventListener('pointercancel', stop)
      window.removeEventListener('blur', stop)
      window.removeEventListener('keydown', key)
      setResizing(false)
      p.onDragging(false)
      end(keep)
    }
    const up = (ev: PointerEvent | MouseEvent) => {
      onMove(ev)
      finish(true)
    }
    const stop = () => finish(true)
    const key = (ev: KeyboardEvent) => ev.key === 'Escape' && finish(false)
    // Listen on the window, not the grip: the gesture must end even if the pointer leaves
    // the grip, capture is lost, or the window loses focus mid-drag.
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', up)
    window.addEventListener('mouseup', up)
    window.addEventListener('pointercancel', stop)
    window.addEventListener('blur', stop)
    window.addEventListener('keydown', key)
  }

  // Grid: the pane snaps to whole grid cells.
  const startSpan = (id: string, e: React.PointerEvent<HTMLElement>) => {
    const cell = e.currentTarget.closest('.cell')
    if (!cell) return
    const start = p.spans[id] ?? null
    const from = spanOf(id)
    const r = cell.getBoundingClientRect()
    const trackW = (r.width + GAP) / from.cols
    const trackH = (r.height + GAP) / from.rows
    trackResize(
      e,
      (dx, dy) => {
        const c = Math.max(1, Math.min(cols, Math.round((r.width + GAP + dx) / trackW)))
        const rr = Math.max(1, Math.min(6, Math.round((r.height + GAP + dy) / trackH)))
        p.onSpan(id, c === 1 && rr === 1 ? null : { cols: c, rows: rr })
      },
      (keep) => !keep && p.onSpan(id, start)
    )
  }

  // Auto-fit: any size, always in the device's shape. An outline follows the pointer and the
  // other panes move once, on release, so nothing jumps around under the pointer.
  const [ghost, setGhost] = useState<{ x: number; y: number; width: number; height: number; scale: number } | null>(null)
  const startScale = (id: string, axis: ResizeAxis, e: React.PointerEvent<HTMLElement>) => {
    const r = placed.get(id)
    const pane = fitPanes.find((x) => x.id === id)
    if (!r || !pane) return
    let scale: number | null = null
    trackResize(
      e,
      (dx, dy) => {
        if (scale === null && Math.hypot(dx, dy) < 3) return
        const sx = r.scale + dx / pane.width
        const sy = r.scale + dy / pane.height
        scale = Math.max(MIN_SCALE, Math.min(r.max, axis === 'x' ? sx : axis === 'y' ? sy : Math.max(sx, sy)))
        setGhost({ x: r.x, y: r.y, width: pane.width * scale + 2, height: pane.height * scale + CHROME_H, scale })
      },
      (keep) => {
        setGhost(null)
        if (keep && scale !== null) p.onScale(id, scale)
      }
    )
  }

  const style: React.CSSProperties = hug
    ? { position: 'relative', display: 'block', minHeight: '100%', height: fit?.height }
    : p.layout === 'grid'
      ? {
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gridAutoFlow: 'row dense',
          gridAutoRows: p.zoom ? `${p.zoom}px` : `calc((100% - ${(rows - 1) * GAP}px) / ${rows})`,
          height: p.zoom ? 'auto' : '100%'
        }
      : { gridTemplateColumns: n > 1 ? 'minmax(0, 3fr) minmax(0, 1fr)' : '1fr', gridTemplateRows: `repeat(${Math.max(1, n - 1)}, minmax(0, 1fr))`, height: '100%' }

  const cellStyle = (id: string): React.CSSProperties | undefined => {
    const r = placed.get(id)
    if (r) return { position: 'absolute', left: r.x, top: r.y, width: r.width, height: r.height }
    const s = spanOf(id)
    return s.cols > 1 || s.rows > 1 ? { gridColumn: `span ${s.cols}`, gridRow: `span ${s.rows}` } : undefined
  }

  const renderPane = (x: Pane) => {
    const { id } = x
    const r = placed.get(id)
    const focused = id === p.focusedId
    const span = spanOf(id)
    const frame: PaneFrame = {
      focused,
      big: alone || (p.layout !== 'grid' && p.layout !== 'fit' && focused),
      maximized: alone,
      style: cellStyle(id),
      movable: !alone && !resizing,
      dragging: dragId === id,
      dropTarget: overId === id && dragId !== id,
      onDragStart: () => {
        setDragId(id)
        p.onDragging(true)
      },
      onDragOver: () => dragId && setOverId(id),
      onDrop: () => dropOn(id),
      onDragEnd: endDrag,
      onToggleMaximize: () => p.onToggleMaximize(id),
      onFocus: () => p.onFocus(id),
      zoom: sizable && r && (
        <ZoomSelect scale={r.scale} chosen={p.scales[id]} max={r.max} onChange={(s) => p.onScale(id, s)} />
      )
    }
    if (x.device) return <DeviceCell key={id} device={x.device} frame={frame} onPicture={onPicture} />
    return (
      <ViewportCell
        key={id}
        vp={x.vp}
        presets={p.presets}
        frame={frame}
        grip={
          p.layout === 'grid' && !alone
            ? { on: span.cols > 1 || span.rows > 1, title: `Drag to resize (${span.cols}×${span.rows} cells) · double-click: 1×1`, start: (e) => startSpan(id, e), reset: () => p.onSpan(id, null) }
            : null
        }
        onToggleBroadcast={() => p.onToggleBroadcast(id)}
        bodyRef={(el) => {
          if (el) bodies.current.set(id, el)
          else bodies.current.delete(id)
        }}
      />
    )
  }

  return (
    <div className="canvas-wrap">
      {p.layout === 'tabs' && (
        <div className="tabs">
          {p.panes.map((x) => (
            <button key={x.id} className={x.id === p.focusedId ? 'tab active' : 'tab'} onClick={() => p.onFocus(x.id)}>
              {x.vp ? x.vp.settings.name : x.device.name}
            </button>
          ))}
        </div>
      )}
      <div className={`canvas layout-${p.layout}`} ref={canvasRef} onScroll={sync}>
        {n === 0 ? (
          <div className="empty">
            <p>No viewports yet.</p>
            <button className="primary" onClick={p.onAdd}>
              Create the first viewport
            </button>
            <p className="muted">Each viewport is a separate browser profile: log into a different account in each one.</p>
          </div>
        ) : (
          <div
            className={`grid ${hug ? 'fit' : ''} ${overEmpty ? 'drop-empty' : ''}`}
            style={style}
            onDragOver={(e) => {
              if (!dragId) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              const onCell = !!(e.target as HTMLElement).closest('.cell')
              setOverEmpty(!onCell)
              if (!onCell) setOverId(null)
            }}
            onDragLeave={(e) => {
              if (e.currentTarget === e.target) setOverEmpty(false)
            }}
            onDrop={(e) => {
              if ((e.target as HTMLElement).closest('.cell')) return
              e.preventDefault()
              dropAtPoint(e.clientX, e.clientY)
            }}
          >
            {(hug ? visible.filter((x) => placed.has(x.id)) : visible).map(renderPane)}
            {sizable &&
              fit?.rects.map((r) =>
                (['x', 'y', 'both'] as const).map((axis) => (
                  <div
                    key={`${r.id} ${axis}`}
                    className={`edge edge-${axis}`}
                    title="Drag to resize · double-click: automatic size"
                    style={{
                      left: axis === 'y' ? r.x : r.x + r.width,
                      top: axis === 'x' ? r.y : r.y + r.height,
                      width: axis === 'y' ? r.width : GAP,
                      height: axis === 'x' ? r.height : GAP
                    }}
                    onPointerDown={(e) => e.button === 0 && startScale(r.id, axis, e)}
                    onDoubleClick={() => p.onScale(r.id, null)}
                  />
                ))
              )}
            {ghost && (
              <div className="ghost" style={{ left: ghost.x, top: ghost.y, width: ghost.width, height: ghost.height }}>
                {Math.round(ghost.scale * 100)}%
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** Device screen size in its own units, the way up it is now. */
function screenOf(x: Pane, picture?: { width: number; height: number }): { width: number; height: number } {
  if (x.vp) return { width: x.vp.settings.device.width, height: x.vp.settings.device.height }
  const s = x.device.screen ?? { width: 400, height: 860 }
  if (!picture) return s
  const width = picture.width > picture.height ? Math.max(s.width, s.height) : Math.min(s.width, s.height)
  return { width, height: (width * picture.height) / picture.width }
}

/** What a pane needs to know about its place in the layout, whatever it shows. */
export interface PaneFrame {
  focused: boolean
  big: boolean
  maximized: boolean
  style: React.CSSProperties | undefined
  movable: boolean
  dragging: boolean
  dropTarget: boolean
  onDragStart: () => void
  onDragOver: () => void
  onDrop: () => void
  onDragEnd: () => void
  onToggleMaximize: () => void
  onFocus: () => void
  /** Size control, in the layouts that have one. */
  zoom: React.ReactNode
}

export const cellClass = (f: PaneFrame) => `cell ${f.focused ? 'focused' : ''} ${f.big ? 'big' : ''} ${f.dragging ? 'dragging' : ''} ${f.dropTarget ? 'drop-target' : ''}`

/** Drop target: the pane itself. */
export const cellProps = (id: string, f: PaneFrame) => ({
  'data-pane': id,
  style: f.style,
  onMouseDown: f.onFocus,
  onDragOver: (e: React.DragEvent) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move' as const
    f.onDragOver()
  },
  onDrop: (e: React.DragEvent) => {
    e.preventDefault()
    f.onDrop()
  }
})

const CONTROLS = 'button, select, input, .grip'

/** Drag handle: the pane's header. */
export const headProps = (id: string, f: PaneFrame) => ({
  className: 'cell-head',
  title: 'Drag to move · double-click to enlarge / restore',
  draggable: f.movable,
  onDragStart: (e: React.DragEvent) => {
    if ((e.target as HTMLElement).closest(CONTROLS)) return e.preventDefault()
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', id)
    f.onDragStart()
  },
  onDragEnd: f.onDragEnd,
  onDoubleClick: (e: React.MouseEvent) => {
    if (!(e.target as HTMLElement).closest(CONTROLS)) f.onToggleMaximize()
  }
})

interface CellProps {
  vp: ViewportSummary
  presets: DeviceProfile[]
  frame: PaneFrame
  grip: { on: boolean; title: string; start: (e: React.PointerEvent<HTMLElement>) => void; reset: () => void } | null
  onToggleBroadcast: () => void
  bodyRef: (el: HTMLDivElement | null) => void
}

function ViewportCell({ vp, presets, frame, grip, onToggleBroadcast, bodyRef }: CellProps) {
  const { maximized, onToggleMaximize } = frame
  const [url, setUrl] = useState(vp.url)
  const [editing, setEditing] = useState(false)
  useEffect(() => {
    if (!editing) setUrl(vp.url)
  }, [vp.url, editing])

  const d = vp.settings.device
  return (
    <section className={`${cellClass(frame)} status-${vp.status}`} {...cellProps(vp.id, frame)}>
      <div {...headProps(vp.id, frame)}>
        <span className={`dot ${vp.status}`} title={vp.status} />
        <strong title={vp.partition}>{vp.settings.name}</strong>
        {vp.settings.role && <span className="tag">{vp.settings.role}</span>}
        {!vp.settings.persistent && (
          <button className="keep-login" title="Temporary pane: its login is lost when it closes. Click to keep it (the page reloads)." onClick={() => void api.keepLogin(vp.id).catch((err) => window.alert(errorText(err)))}>
            Keep login
          </button>
        )}
        {vp.settings.proxy?.url && <span className="tag" title={vp.settings.proxy.url}>proxy</span>}
        <select
          value={d.presetId}
          onChange={(e) => void api.updateViewport(vp.id, { presetId: e.target.value })}
          title={`${d.width}×${d.height} @${d.deviceScaleFactor}x`}
        >
          {d.presetId === 'custom' && <option value="custom">Custom {d.width}×{d.height}</option>}
          {presets.map((pr) => (
            <option key={pr.presetId} value={pr.presetId}>
              {pr.label}
            </option>
          ))}
        </select>
        <div className="grow" />
        {grip && (
          <span
            className={grip.on ? 'icon grip on' : 'icon grip'}
            title={grip.title}
            onPointerDown={grip.start}
            onDoubleClick={(e) => {
              e.stopPropagation()
              grip.reset()
            }}
          >
            ⇲
          </span>
        )}
        <button className={maximized ? 'icon on' : 'icon'} title={maximized ? 'Restore grid (Esc)' : 'Enlarge this pane'} onClick={onToggleMaximize}>
          {maximized ? '⤡' : '⤢'}
        </button>
        <button className={vp.broadcastGroup ? 'icon on' : 'icon'} title="Include in sync group" onClick={onToggleBroadcast}>
          ⇄
        </button>
        <button className="icon" title={vp.status === 'sleeping' ? 'Wake' : 'Sleep (freeze page, free CPU)'} onClick={() => void api.setSleep(vp.id, vp.status !== 'sleeping')}>
          {vp.status === 'sleeping' ? '☀' : '☾'}
        </button>
        <button className="icon" title="DevTools" onClick={() => void api.openDevTools(vp.id)}>
          ⚙
        </button>
        <button
          className="icon danger"
          title={vp.settings.persistent ? 'Close. The login is kept: reopen it from + (shift-click: wipe the login too)' : 'Close. This temporary pane loses its login'}
          onClick={(e) => void api.destroyViewport(vp.id, e.shiftKey)}
        >
          ✕
        </button>
      </div>
      <form
        className="cell-nav"
        onSubmit={(e) => {
          e.preventDefault()
          setEditing(false)
          void api.navigate(vp.id, url)
        }}
      >
        <button type="button" className="icon" onClick={() => void api.history(vp.id, 'back')}>
          ←
        </button>
        <button type="button" className="icon" onClick={() => void api.history(vp.id, 'reload')}>
          ⟳
        </button>
        <input value={url} onFocus={() => setEditing(true)} onBlur={() => setEditing(false)} onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
        {frame.zoom}
        <span className="muted small memory">{vp.memoryMB ? `${vp.memoryMB} MB` : ''}</span>
      </form>
      <div className="cell-body" ref={bodyRef}>
        {vp.status === 'sleeping' && (
          <div className="placeholder">
            Sleeping — <button onClick={() => void api.setSleep(vp.id, false)}>wake</button>
          </div>
        )}
        {vp.status === 'crashed' && (
          <div className="placeholder">
            Page crashed — <button onClick={() => void api.history(vp.id, 'reload')}>reload</button>
          </div>
        )}
        {!vp.visible && vp.status !== 'sleeping' && vp.status !== 'crashed' && <div className="placeholder muted">Scroll into view to show</div>}
      </div>
    </section>
  )
}
