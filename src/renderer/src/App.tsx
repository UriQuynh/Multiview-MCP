import { useCallback, useEffect, useMemo, useState } from 'react'
import type { DeviceProfile, DeviceSummary, McpActivity, McpStatus, ViewportSummary } from '../../shared/types'
import '../../preload/shell.d'
import { Toolbar, type LayoutMode } from './components/Toolbar'
import { ViewportGrid, type Span } from './components/ViewportGrid'
import { AddViewportDialog } from './components/AddViewportDialog'
import { AddDeviceDialog } from './components/AddDeviceDialog'
import { SidePanel } from './components/SidePanel'

const api = window.shellApi

export function App() {
  const [viewports, setViewports] = useState<ViewportSummary[]>([])
  const [devices, setDevices] = useState<DeviceSummary[]>([])
  const [presets, setPresets] = useState<DeviceProfile[]>([])
  const [mcp, setMcp] = useState<McpStatus | null>(null)
  const [activity, setActivity] = useState<McpActivity[]>([])
  const [layout, setLayout] = useState<LayoutMode>('grid')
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
  const [spans, setSpans] = useState<Record<string, Span>>(() => {
    try {
      return JSON.parse(localStorage.getItem('multiview.spans') ?? '{}') as Record<string, Span>
    } catch {
      return {}
    }
  })
  const setSpan = useCallback((id: string, span: Span | null) => {
    setSpans((prev) => {
      const cur = prev[id]
      if (span ? cur && cur.cols === span.cols && cur.rows === span.rows : !cur) return prev
      const next = { ...prev }
      if (span) next[id] = span
      else delete next[id]
      localStorage.setItem('multiview.spans', JSON.stringify(next))
      return next
    })
  }, [])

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
        count={viewports.length + devices.length}
      />
      <div className="body">
        <ViewportGrid
          viewports={viewports}
          devices={devices}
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
          suspended={dialogOpen || deviceDialogOpen || dragging}
          onDragging={setDragging}
          spans={spans}
          onSpan={setSpan}
          onAdd={() => setDialogOpen(true)}
        />
        {panelOpen && <SidePanel viewport={focused} activity={activity} mcp={mcp} />}
      </div>
      {deviceDialogOpen && (
        <AddDeviceDialog
          onCancel={() => setDeviceDialogOpen(false)}
          onOpen={async (id) => {
            await api.openDevice(id)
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
        />
      )}
    </div>
  )
}
