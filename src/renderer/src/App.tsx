import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DeviceProfile, DeviceSummary, McpActivity, McpStatus, ViewportSummary } from '../../shared/types'
import '../../preload/shell.d'
import { Toolbar, type LayoutMode } from './components/Toolbar'
import type { Arrangement } from './fitLayout'
import { ArrangeMenu } from './components/ArrangeMenu'
import { ViewportGrid, type Pane, type Span } from './components/ViewportGrid'
import { AddViewportDialog } from './components/AddViewportDialog'
import { AddDeviceDialog } from './components/AddDeviceDialog'
import { SidePanel } from './components/SidePanel'

const api = window.shellApi

/** State that survives a restart of the app. */
function useStored<T>(key: string, initial: T): [T, React.Dispatch<React.SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => {
    try {
      return (JSON.parse(localStorage.getItem(key) ?? 'null') as T | null) ?? initial
    } catch {
      return initial
    }
  })
  useEffect(() => localStorage.setItem(key, JSON.stringify(value)), [key, value])
  return [value, setValue]
}

/** Copy of `map` with one entry set, or removed when the value is null. */
function withEntry<T>(map: Record<string, T>, id: string, value: T | null): Record<string, T> {
  const next = { ...map }
  if (value === null) delete next[id]
  else next[id] = value
  return next
}

export function App() {
  const [viewports, setViewports] = useState<ViewportSummary[]>([])
  const [devices, setDevices] = useState<DeviceSummary[]>([])
  const [presets, setPresets] = useState<DeviceProfile[]>([])
  const [mcp, setMcp] = useState<McpStatus | null>(null)
  const [activity, setActivity] = useState<McpActivity[]>([])
  const [layout, setLayout] = useStored<LayoutMode>('multiview.layout', 'fit')
  const [columns, setColumns] = useState(0) // 0 = auto
  const [zoom, setZoom] = useState(0) // 0 = fit to canvas, else cell height in px
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [mirroring, setMirroring] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [deviceDialogOpen, setDeviceDialogOpen] = useState(false)
  const [panelOpen, setPanelOpen] = useState(true)
  const [maximizedId, setMaximizedId] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  // Safety net: a drag (move or resize) must never leave the panes hidden. Any button
  // release, drop, Esc or focus loss ends it, even if the drag's own events were lost.
  useEffect(() => {
    if (!dragging) return
    const end = () => setTimeout(() => setDragging(false), 0)
    const key = (e: KeyboardEvent) => e.key === 'Escape' && end()
    const evs = ['mouseup', 'pointerup', 'drop', 'dragend', 'blur'] as const
    evs.forEach((ev) => window.addEventListener(ev, end, true))
    window.addEventListener('keydown', key)
    return () => {
      evs.forEach((ev) => window.removeEventListener(ev, end, true))
      window.removeEventListener('keydown', key)
    }
  }, [dragging])
  // Per-pane grid span, kept across restarts (panes keep their ids when persistent).
  const [spans, setSpans] = useStored<Record<string, Span>>('multiview.spans', {})
  const setSpan = useCallback(
    (id: string, span: Span | null) =>
      setSpans((prev) => {
        const cur = prev[id]
        return (span ? cur && cur.cols === span.cols && cur.rows === span.rows : !cur) ? prev : withEntry(prev, id, span)
      }),
    [setSpans]
  )
  /** Auto-fit: pane sizes chosen by the user. */
  const [scales, setScales] = useStored<Record<string, number>>('multiview.scales', {})
  const [arrangement, setArrangement] = useStored<Arrangement>('multiview.arrangement', 'auto')
  const [menuOpen, setMenuOpen] = useState(false)
  const [order, setOrder] = useStored<string[]>('multiview.order', [])
  const fitWindow = useRef<(() => Promise<void>) | null>(null)

  useEffect(() => {
    void api.listViewports().then(setViewports)
    void api.listDevices().then(setDevices)
    void api.listPresets().then(setPresets)
    void api.mcpStatus().then(setMcp)
    const offV = api.onViewportsChanged(setViewports)
    const offD = api.onDevicesChanged(setDevices)
    const offA = api.onMcpActivity((a) => setActivity((prev) => [a, ...prev].slice(0, 200)))
    const t = setInterval(() => void api.mcpStatus().then(setMcp), 5000)
    return () => {
      offV()
      offD()
      offA()
      clearInterval(t)
    }
  }, [])

  useEffect(() => {
    const ids = [...viewports, ...devices].map((x) => x.id)
    if (focusedId ? !ids.includes(focusedId) : ids.length > 0) setFocusedId(ids[0] ?? null)
    if (maximizedId && !ids.includes(maximizedId)) setMaximizedId(null)
  }, [viewports, devices, focusedId, maximizedId])

  // Esc leaves the enlarged pane.
  useEffect(() => {
    if (!maximizedId) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMaximizedId(null)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [maximizedId])

  const focus = useCallback((id: string) => {
    setFocusedId(id)
    void api.setFocus(id)
  }, [])

  const broadcastIds = useMemo(() => viewports.filter((v) => v.broadcastGroup).map((v) => v.id), [viewports])
  const toggleBroadcast = (id: string) => {
    const next = broadcastIds.includes(id) ? broadcastIds.filter((x) => x !== id) : [...broadcastIds, id]
    void api.setBroadcast(next, mirroring)
  }
  const setMirror = (on: boolean) => {
    setMirroring(on)
    void api.setBroadcast(broadcastIds, on)
  }

  // Viewports and devices share one order. Panes that were never moved come last.
  const panes = useMemo<Pane[]>(() => {
    const at = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length)
    return [...viewports.map((vp) => ({ id: vp.id, vp })), ...devices.map((device) => ({ id: device.id, device }))].sort((a, b) => at(a.id) - at(b.id))
  }, [viewports, devices, order])
  const reorder = (ids: string[]) => {
    setOrder(ids)
    void api.reorder(ids)
  }

  const focusedPane = panes.find((x) => x.id === focusedId)
  const focused = viewports.find((v) => v.id === focusedId) ?? null

  return (
    <div className="app">
      <Toolbar
        mcp={mcp}
        layout={layout}
        onLayout={setLayout}
        columns={columns}
        onColumns={setColumns}
        zoom={zoom}
        onZoom={setZoom}
        mirroring={mirroring}
        onMirroring={setMirror}
        broadcastCount={broadcastIds.length}
        onAdd={() => setDialogOpen(true)}
        onAddDevice={() => setDeviceDialogOpen(true)}
        onCopyToken={() => void api.copyToken()}
        onRotateToken={() => void api.rotateToken().then(setMcp)}
        panelOpen={panelOpen}
        onTogglePanel={() => setPanelOpen((p) => !p)}
        count={panes.length}
        arrange={
          <ArrangeMenu
            value={layout === 'fit' ? arrangement : null}
            focused={focusedPane ? { id: focusedPane.id, name: focusedPane.vp?.settings.name ?? focusedPane.device!.name } : null}
            maximized={!!maximizedId}
            onArrange={(a) => {
              setLayout('fit')
              setMaximizedId(null)
              setArrangement(a)
            }}
            onMaximize={() => setMaximizedId((cur) => (cur ? null : focusedId))}
            onOpenChange={setMenuOpen}
          />
        }
        canFitWindow={panes.length > 0 && (!!maximizedId || layout === 'tabs' || (layout === 'fit' && arrangement === 'auto'))}
        customSizes={panes.some((x) => scales[x.id])}
        onResetSizes={() => setScales({})}
        onFitWindow={() => void fitWindow.current?.()}
      />
      <div className="body">
        <ViewportGrid
          panes={panes}
          presets={presets}
          layout={layout}
          columns={columns}
          zoom={zoom}
          focusedId={focusedId}
          onFocus={focus}
          onToggleBroadcast={toggleBroadcast}
          maximizedId={maximizedId}
          onToggleMaximize={(id) => {
            focus(id)
            setMaximizedId((cur) => (cur === id ? null : id))
          }}
          // Native views are drawn above HTML: hide them while any HTML overlay is open.
          suspended={menuOpen || dialogOpen || deviceDialogOpen || dragging}
          onDragging={setDragging}
          spans={spans}
          onSpan={setSpan}
          arrangement={arrangement}
          scales={scales}
          onScale={(id, scale) => setScales((prev) => withEntry(prev, id, scale))}
          onReorder={reorder}
          fitWindow={fitWindow}
          onAdd={() => setDialogOpen(true)}
        />
        {panelOpen && <SidePanel viewport={focused} activity={activity} mcp={mcp} />}
      </div>
      {deviceDialogOpen && (
        <AddDeviceDialog
          onCancel={() => setDeviceDialogOpen(false)}
          onOpen={async (id, app) => {
            await api.openDevice(id)
            // Runs on once the device is ready; its pane shows the progress.
            if (app) void api.deviceInstall(id, app.path).catch(() => undefined)
            setDeviceDialogOpen(false)
            focus(id)
          }}
        />
      )}
      {dialogOpen && (
        <AddViewportDialog
          presets={presets}
          onCancel={() => setDialogOpen(false)}
          onCreate={async (req) => {
            const vp = await api.createViewport(req)
            setDialogOpen(false)
            focus(vp.id)
          }}
          onReopen={async (id) => {
            await api.reopenViewport(id)
            setDialogOpen(false)
            focus(id)
          }}
        />
      )}
    </div>
  )
}
