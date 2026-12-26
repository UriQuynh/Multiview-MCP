import { useEffect, useState } from 'react'
import type { CameraMode, GeoPoint, McpActivity, McpStatus, ViewportSummary } from '../../../shared/types'

const api = window.shellApi

/** Centre of Ho Chi Minh City. */
const TEST_LOCATION = '10.776900, 106.700900'

/** "lat, lng", as copied from a map. Empty = no location. */
function parseLocation(s: string, accuracy: number): GeoPoint | null {
  if (!s.trim()) return null
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(s)
  if (!m) throw new Error(`Location must look like ${TEST_LOCATION}`)
  return { latitude: Number(m[1]), longitude: Number(m[2]), accuracy }
}

interface Props {
  viewport: ViewportSummary | null
  activity: McpActivity[]
  mcp: McpStatus | null
}

export function SidePanel({ viewport, activity, mcp }: Props) {
  return (
    <aside className="panel">
      {viewport ? <ViewportSettingsForm key={viewport.id} vp={viewport} /> : <p className="muted">Select a viewport.</p>}
      <h3>MCP activity</h3>
      <ul className="activity">
        {activity.length === 0 && <li className="muted">No tool calls yet.</li>}
        {activity.map((a, i) => (
          <li key={i} className={a.ok ? '' : 'fail'} title={a.error}>
            <span className="time">{new Date(a.at).toLocaleTimeString()}</span>
            <code>{a.tool}</code>
            <span className="muted small">{a.viewportId?.split(':').pop()!.slice(0, 8)}</span>
            <span className="small">{a.ms} ms</span>
          </li>
        ))}
      </ul>
      <h3>Connect an agent</h3>
      <pre className="snippet">{`// Remote / HTTP (Bearer: "Copy token")
{ "url": "${mcp?.httpUrl ?? 'http://127.0.0.1:7801/mcp'}",
  "headers": { "Authorization": "Bearer <token>" } }

// Local stdio (app already running)
{ "command": "node",
  "args": ["<app>/out/main/stdio-bridge.js"] }`}</pre>
    </aside>
  )
}

function ViewportSettingsForm({ vp }: { vp: ViewportSummary }) {
  const s = vp.settings
  const [name, setName] = useState(s.name)
  const [role, setRole] = useState(s.role ?? '')
  const [timezone, setTimezone] = useState(s.timezone ?? '')
  const [locale, setLocale] = useState(s.locale ?? '')
  const [cpu, setCpu] = useState(s.cpuThrottle ?? 1)
  const [proxy, setProxy] = useState(s.proxy?.url ?? '')
  const [headers, setHeaders] = useState(Object.entries(s.extraHeaders ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n'))
  const [location, setLocation] = useState(s.location ? `${s.location.latitude}, ${s.location.longitude}` : '')
  const [camera, setCamera] = useState<CameraMode>(s.camera ?? 'off')
  const [cameraImage, setCameraImage] = useState(s.cameraImage ?? null)
  const [msg, setMsg] = useState<string | null>(null)
  useEffect(() => setMsg(null), [vp.id])

  const save = async () => {
    const extraHeaders: Record<string, string> = {}
    for (const line of headers.split('\n')) {
      const i = line.indexOf(':')
      if (i > 0) extraHeaders[line.slice(0, i).trim()] = line.slice(i + 1).trim()
    }
    try {
      await api.updateViewport(vp.id, {
        name,
        role: role || undefined,
        timezone: timezone || undefined,
        locale: locale || undefined,
        cpuThrottle: cpu,
        extraHeaders,
        location: parseLocation(location, s.location?.accuracy ?? 20),
        camera,
        cameraImage,
        proxy: proxy ? { ...(s.proxy ?? {}), url: proxy } : null
      })
      setMsg('Saved')
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="settings">
      <h3>{s.name}</h3>
      <div className="kv">
        <span>Partition</span>
        <code title={vp.partition}>{vp.partition}</code>
        <span>Device</span>
        <span>
          {s.device.label} {s.device.width}×{s.device.height} @{s.device.deviceScaleFactor}x {s.device.touch ? '· touch' : ''}
        </span>
        <span>UA</span>
        <span className="small ellipsis" title={s.device.userAgent}>
          {s.device.userAgent}
        </span>
      </div>
      <label>
        Name <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Role <input value={role} onChange={(e) => setRole(e.target.value)} placeholder="admin" />
      </label>
      <div className="row">
        <label>
          Timezone <input value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="Asia/Ho_Chi_Minh" />
        </label>
        <label>
          Locale <input value={locale} onChange={(e) => setLocale(e.target.value)} placeholder="vi-VN" />
        </label>
      </div>
      <label>
        Proxy <input value={proxy} onChange={(e) => setProxy(e.target.value)} placeholder="direct" />
      </label>
      <label>
        Location given to the page
        <span className="row">
          <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="refused" title="Latitude, longitude, as copied from Google Maps. Empty = the page is refused." />
          {!location && (
            <button type="button" className="fixed" onClick={() => setLocation(TEST_LOCATION)}>
              Use a test location
            </button>
          )}
        </span>
      </label>
      <label>
        Camera given to the page
        <select value={camera} onChange={(e) => setCamera(e.target.value as CameraMode)}>
          <option value="off">Refused</option>
          <option value="test">Test picture</option>
          <option value="computer">This computer's camera</option>
        </select>
      </label>
      {camera === 'test' && (
        <div className="row">
          <span className="ellipsis muted" title={cameraImage ?? undefined}>
            {cameraImage?.split(/[\\/]/).pop() ?? 'Test pattern'}
          </span>
          {cameraImage && (
            <button className="fixed" onClick={() => setCameraImage(null)}>
              Remove
            </button>
          )}
          <button className="fixed" title="For example a QR code to scan, or a portrait" onClick={() => void api.pickCameraImage().then((f) => f && setCameraImage(f))}>
            Choose picture…
          </button>
        </div>
      )}
      {(location || camera === 'test') && <div className="muted small">The site under test may save this location or picture as real data.</div>}
      <label>
        CPU throttle ×{cpu}
        <input type="range" min={1} max={8} value={cpu} onChange={(e) => setCpu(Number(e.target.value))} />
      </label>
      <label>
        Extra headers (one per line)
        <textarea rows={3} value={headers} onChange={(e) => setHeaders(e.target.value)} placeholder="X-Test-Tenant: acme" />
      </label>
      <div className="actions">
        <button onClick={() => void api.clearData(vp.id).then(() => setMsg('Session data cleared'))}>Clear session data</button>
        <button className="primary" onClick={() => void save()}>
          Apply
        </button>
      </div>
      {msg && <div className="muted small">{msg}</div>}
    </div>
  )
}
