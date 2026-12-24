import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CellRect, DeviceProfile, DeviceSummary, ViewportSummary } from '../../../shared/types'
import { DeviceCell } from './DeviceCell'
import type { LayoutMode } from './Toolbar'

const api = window.shellApi

export interface Span {
  cols: number
  rows: number
}

interface Props {
  viewports: ViewportSummary[]
  /** Emulators and phones, shown after the viewports. */
  devices: DeviceSummary[]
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
  /** Grid cells each pane spans (missing = 1×1). */
  spans: Record<string, Span>
  onSpan: (id: string, span: Span | null) => void
  suspended: boolean
  onAdd: () => void
}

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
  const setOverEmptyRef = useRef<(v: boolean) => void>(() => {})
  // While resizing, headers must not be draggable or the browser turns the gesture into a move.
  const [resizing, setResizing] = useState(false)
  const endDrag = () => {
    setOverEmptyRef.current(false)
    setDragId(null)
    setOverId(null)
    p.onDragging(false)
  }
  const dropOn = (targetId: string) => {
    if (dragId && dragId !== targetId) {
      const ids = p.viewports.map((v) => v.id).filter((id) => id !== dragId)
      const from = p.viewports.findIndex((v) => v.id === dragId)
      const to = p.viewports.findIndex((v) => v.id === targetId)
      const at = ids.indexOf(targetId) + (from < to ? 1 : 0)
      ids.splice(at, 0, dragId)
      void api.reorder(ids)
    }
    endDrag()
  }
  // Drop on empty space in the grid: put the pane at the slot under the pointer
  // (after every pane that comes before that point in reading order).
  const [overEmpty, setOverEmpty] = useState(false)
  setOverEmptyRef.current = setOverEmpty
  const dropAtPoint = (x: number, y: number) => {
    if (dragId) {
      const ids = p.viewports.map((v) => v.id).filter((id) => id !== dragId)
      let at = 0
      ids.forEach((id, i) => {
        const cell = bodies.current.get(id)?.closest('.cell')
        if (!cell) return
        const r = cell.getBoundingClientRect()
        if (r.bottom <= y || (r.top <= y && r.left <= x)) at = i + 1
      })
      ids.splice(at, 0, dragId)
      void api.reorder(ids)
    }
    setOverEmpty(false)
    endDrag()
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

  useLayoutEffect(sync, [sync, p.viewports, p.devices, p.layout, p.columns, p.zoom, p.focusedId, p.maximizedId, p.spans])

  useEffect(() => {
    const ro = new ResizeObserver(sync)
    if (canvasRef.current) ro.observe(canvasRef.current)
    bodies.current.forEach((el) => ro.observe(el))
    window.addEventListener('resize', sync)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [sync, p.viewports, p.devices, p.layout, p.maximizedId])

  const n = p.viewports.length + p.devices.length
  const cols = p.layout === 'grid' ? p.columns || Math.min(5, Math.max(1, Math.ceil(Math.sqrt(n * 1.6)))) : 1
  const spanOf = (id: string): Span => {
    const s = p.layout === 'grid' && !p.maximizedId ? p.spans[id] : undefined
    return { cols: Math.min(cols, s?.cols ?? 1), rows: s?.rows ?? 1 }
  }
  const area = p.viewports.reduce((sum, v) => sum + spanOf(v.id).cols * spanOf(v.id).rows, p.devices.length)
  const rows = Math.max(1, Math.ceil(area / cols), ...p.viewports.map((v) => spanOf(v.id).rows))

  // Resize a pane by dragging the grip in its header: the pane snaps to whole grid cells
  // (the page inside keeps the device's aspect ratio via the fit scale).
  const startResize = (id: string, e: React.PointerEvent<HTMLElement>) => {
    const cell = (e.currentTarget as HTMLElement).closest('.cell') as HTMLElement | null
    if (!cell) return
    e.preventDefault()
    e.stopPropagation()
    const start = spanOf(id)
    const r = cell.getBoundingClientRect()
    const gap = 8
    const trackW = (r.width + gap) / start.cols
    const trackH = (r.height + gap) / start.rows
    const x0 = e.clientX
    const y0 = e.clientY
    const target = e.currentTarget
    // Switch the header's drag-to-move off right now (before React re-renders).
    const head = target.closest('.cell-head') as HTMLElement | null
    if (head) head.draggable = false
    setResizing(true)
    p.onDragging(true)
    // Listen on the window, not the grip: the gesture must end even if the pointer leaves
    // the grip, capture is lost, or the window loses focus mid-drag.
    const move = (ev: PointerEvent | MouseEvent) => {
      const c = Math.max(1, Math.min(cols, Math.round((r.width + gap + ev.clientX - x0) / trackW)))
      const rr = Math.max(1, Math.min(6, Math.round((r.height + gap + ev.clientY - y0) / trackH)))
      p.onSpan(id, c === 1 && rr === 1 ? null : { cols: c, rows: rr })
    }
    const up = (ev?: PointerEvent | MouseEvent) => {
      if (ev) move(ev)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('mouseup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', cancel)
      setResizing(false)
      p.onDragging(false)
    }
    const cancel = () => up()
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('mouseup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', cancel)
  }

  const maximized = p.maximizedId ? p.viewports.find((v) => v.id === p.maximizedId) : undefined
  const maximizedDevice = p.maximizedId ? p.devices.find((d) => d.id === p.maximizedId) : undefined
  const alone = !!maximized || !!maximizedDevice
  const visibleDevices = maximized ? [] : maximizedDevice ? [maximizedDevice] : p.layout === 'tabs' ? p.devices.filter((d) => d.id === p.focusedId) : p.devices
  const visibleList = maximizedDevice ? [] : maximized ? [maximized] : p.layout === 'tabs' ? p.viewports.filter((v) => v.id === p.focusedId) : p.viewports
  const style: React.CSSProperties = alone
    ? { gridTemplateColumns: '1fr', gridTemplateRows: '1fr', height: '100%' }
    : p.layout === 'grid'
      ? {
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gridAutoFlow: 'row dense',
          gridAutoRows: p.zoom ? `${p.zoom}px` : `calc((100% - ${(rows - 1) * 8}px) / ${rows})`,
          height: p.zoom ? 'auto' : '100%'
        }
      : p.layout === 'focus'
        ? { gridTemplateColumns: n > 1 ? 'minmax(0, 3fr) minmax(0, 1fr)' : '1fr', gridTemplateRows: `repeat(${Math.max(1, n - 1)}, minmax(0, 1fr))`, height: '100%' }
        : { gridTemplateColumns: '1fr', gridTemplateRows: '1fr', height: '100%' }

  return (
    <div className="canvas-wrap">
      {p.layout === 'tabs' && (
        <div className="tabs">
          {p.viewports.map((v) => (
            <button key={v.id} className={v.id === p.focusedId ? 'tab active' : 'tab'} onClick={() => p.onFocus(v.id)}>
              {v.settings.name}
            </button>
          ))}
          {p.devices.map((d) => (
            <button key={d.id} className={d.id === p.focusedId ? 'tab active' : 'tab'} onClick={() => p.onFocus(d.id)}>
              {d.name}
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
            className={`grid ${overEmpty ? 'drop-empty' : ''}`}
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
            {visibleList.map((v) => (
              <ViewportCell
                key={v.id}
                vp={v}
                presets={p.presets}
                focused={v.id === p.focusedId}
                big={!!maximized || (p.layout !== 'grid' && v.id === p.focusedId)}
                maximized={!!maximized}
                span={spanOf(v.id)}
                resizable={p.layout === 'grid' && !maximized}
                movable={!maximized && !resizing}
                onResizeStart={(e) => startResize(v.id, e)}
                onResetSpan={() => p.onSpan(v.id, null)}
                dragging={dragId === v.id}
                dropTarget={overId === v.id && dragId !== v.id}
                onDragStart={() => {
                  setDragId(v.id)
                  p.onDragging(true)
                }}
                onDragOver={() => setOverId(v.id)}
                onDrop={() => dropOn(v.id)}
                onDragEnd={endDrag}
                onToggleMaximize={() => p.onToggleMaximize(v.id)}
                onFocus={() => p.onFocus(v.id)}
                onToggleBroadcast={() => p.onToggleBroadcast(v.id)}
                bodyRef={(el) => {
                  if (el) bodies.current.set(v.id, el)
                  else bodies.current.delete(v.id)
                }}
              />
            ))}
            {visibleDevices.map((d) => (
              <DeviceCell
                key={d.id}
                device={d}
                focused={d.id === p.focusedId}
                big={!!maximizedDevice || (p.layout !== 'grid' && d.id === p.focusedId)}
                maximized={!!maximizedDevice}
                onFocus={() => p.onFocus(d.id)}
                onToggleMaximize={() => p.onToggleMaximize(d.id)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

interface CellProps {
  vp: ViewportSummary
  presets: DeviceProfile[]
  focused: boolean
  big: boolean
  maximized: boolean
  onToggleMaximize: () => void
  span: Span
  resizable: boolean
  movable: boolean
  onResizeStart: (e: React.PointerEvent<HTMLElement>) => void
  onResetSpan: () => void
  dragging: boolean
  dropTarget: boolean
  onDragStart: () => void
  onDragOver: () => void
  onDrop: () => void
  onDragEnd: () => void
  onFocus: () => void
  onToggleBroadcast: () => void
  bodyRef: (el: HTMLDivElement | null) => void
}

function ViewportCell({ vp, presets, focused, big, maximized, onToggleMaximize, span, resizable, movable, onResizeStart, onResetSpan, dragging, dropTarget, onDragStart, onDragOver, onDrop, onDragEnd, onFocus, onToggleBroadcast, bodyRef }: CellProps) {
  const [url, setUrl] = useState(vp.url)
  const [editing, setEditing] = useState(false)
  useEffect(() => {
    if (!editing) setUrl(vp.url)
  }, [vp.url, editing])

  const d = vp.settings.device
  return (
    <section
      className={`cell ${focused ? 'focused' : ''} ${big ? 'big' : ''} ${dragging ? 'dragging' : ''} ${dropTarget ? 'drop-target' : ''} status-${vp.status}`}
      onMouseDown={onFocus}
      style={span.cols > 1 || span.rows > 1 ? { gridColumn: `span ${span.cols}`, gridRow: `span ${span.rows}` } : undefined}
      onDragOver={(e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        onDragOver()
      }}
      onDrop={(e) => {
        e.preventDefault()
        onDrop()
      }}
    >
      <div
        className="cell-head"
        title="Drag to move · double-click to enlarge / restore"
        draggable={movable}
        onDragStart={(e) => {
          if ((e.target as HTMLElement).closest('button, select, input, .grip')) return e.preventDefault()
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', vp.id)
          onDragStart()
        }}
        onDragEnd={onDragEnd}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, select, input, .grip')) return
          onToggleMaximize()
        }}
      >
        <span className={`dot ${vp.status}`} title={vp.status} />
        <strong title={vp.partition}>{vp.settings.name}</strong>
        {vp.settings.role && <span className="tag">{vp.settings.role}</span>}
        {!vp.settings.persistent && <span className="tag warn" title="In-memory partition: wiped on close">ephemeral</span>}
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
        {resizable && (
          <span
            className={span.cols > 1 || span.rows > 1 ? 'icon grip on' : 'icon grip'}
            title={`Drag to resize (${span.cols}×${span.rows} cells) · double-click: 1×1`}
            onPointerDown={onResizeStart}
            onDoubleClick={(e) => {
              e.stopPropagation()
              onResetSpan()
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
          title="Close viewport (shift-click: also wipe its stored login)"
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
        <span className="muted small">{vp.memoryMB ? `${vp.memoryMB} MB` : ''}</span>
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
