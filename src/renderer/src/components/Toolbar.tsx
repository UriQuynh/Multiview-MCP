import type { McpStatus } from '../../../shared/types'

export type LayoutMode = 'fit' | 'grid' | 'focus' | 'tabs'

interface Props {
  mcp: McpStatus | null
  layout: LayoutMode
  onLayout: (m: LayoutMode) => void
  columns: number
  onColumns: (n: number) => void
  zoom: number
  onZoom: (n: number) => void
  mirroring: boolean
  onMirroring: (on: boolean) => void
  broadcastCount: number
  onAdd: () => void
  onAddDevice: () => void
  onCopyToken: () => void
  onRotateToken: () => void
  panelOpen: boolean
  onTogglePanel: () => void
  count: number
  arrange: React.ReactNode
  /** Empty space can be cut off by shrinking the window. */
  canFitWindow: boolean
  /** Some pane has a size the user chose. */
  customSizes: boolean
  onResetSizes: () => void
  onFitWindow: () => void
}

export function Toolbar(p: Props) {
  return (
    <header className="toolbar">
      <div className="brand">Multiview</div>
      <button className="primary" onClick={p.onAdd}>
        + Viewport
      </button>
      <button onClick={p.onAddDevice} title="Open a real Android Emulator, iOS Simulator or connected phone">
        + Device
      </button>
      <span className="muted">{p.count} open</span>

      <div className="sep" />
      <label>
        Layout
        <select value={p.layout} onChange={(e) => p.onLayout(e.target.value as LayoutMode)}>
          <option value="fit">Auto-fit</option>
          <option value="grid">Grid</option>
          <option value="focus">Focus + strip</option>
          <option value="tabs">Tabs</option>
        </select>
      </label>
      {p.count > 0 && p.arrange}
      {p.layout === 'fit' && p.customSizes && (
        <button onClick={p.onResetSizes} title="Give every pane its automatic size again">
          Reset sizes
        </button>
      )}
      {p.canFitWindow && (
        <button onClick={p.onFitWindow} title="Shrink the app window so it wraps the panes without empty space">
          Fit window
        </button>
      )}
      {p.layout === 'grid' && (
        <>
          <label>
            Columns
            <select value={p.columns} onChange={(e) => p.onColumns(Number(e.target.value))}>
              <option value={0}>Auto</option>
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label title="Fit = every pane fits the canvas. Otherwise panes get a fixed height and the canvas scrolls (pan).">
            Zoom
            <select value={p.zoom} onChange={(e) => p.onZoom(Number(e.target.value))}>
              <option value={0}>Fit</option>
              <option value={420}>S</option>
              <option value={640}>M</option>
              <option value={900}>L</option>
            </select>
          </label>
        </>
      )}

      <div className="sep" />
      <label className={p.mirroring ? 'pill on' : 'pill'} title="Replays scroll, click and navigation from the focused pane to every pane marked ⇄">
        <input type="checkbox" checked={p.mirroring} onChange={(e) => p.onMirroring(e.target.checked)} />
        Sync ({p.broadcastCount})
      </label>

      <div className="grow" />
      <div className="mcp">
        <span className={p.mcp?.httpUrl ? 'dot ok' : 'dot'} />
        <span title="Streamable HTTP endpoint">{p.mcp?.httpUrl ?? 'MCP HTTP off'}</span>
        {p.mcp?.stdio && <span className="tag">stdio</span>}
        <span className="muted">{p.mcp?.activeSessions ?? 0} sessions</span>
        <button onClick={p.onCopyToken} title={`Bearer token ${p.mcp?.tokenPreview ?? ''}`}>
          Copy token
        </button>
        <button onClick={p.onRotateToken} title="Issue a new token and disconnect current HTTP clients">
          Rotate
        </button>
      </div>
      <button onClick={p.onTogglePanel}>{p.panelOpen ? 'Hide panel' : 'Panel'}</button>
    </header>
  )
}
