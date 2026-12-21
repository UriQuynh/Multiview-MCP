import { useState } from 'react'
import type { DeviceProfile } from '../../../shared/types'
import type { CreateViewportRequest } from '../../../preload/shell.d'

interface Props {
  presets: DeviceProfile[]
  onCancel: () => void
  onCreate: (req: CreateViewportRequest) => Promise<void>
}

export function AddViewportDialog({ presets, onCancel, onCreate }: Props) {
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [presetId, setPresetId] = useState(presets[0]?.presetId ?? 'iphone-15-pro')
  const [persistent, setPersistent] = useState(true)
  const [startUrl, setStartUrl] = useState('')
  const [proxy, setProxy] = useState('')
  const [proxyUser, setProxyUser] = useState('')
  const [proxyPass, setProxyPass] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await onCreate({
        name: name || undefined,
        role: role || undefined,
        presetId,
        persistent,
        startUrl: startUrl ? (/^[a-z]+:/i.test(startUrl) ? startUrl : `https://${startUrl}`) : undefined,
        proxy: proxy ? { url: proxy, username: proxyUser || undefined, password: proxyPass || undefined } : null
      })
    } catch (err) {
      setError(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err))
    } finally {
      setBusy(false)
    }
  }

  const groups = ['mobile', 'tablet', 'desktop'] as const
  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <form className="modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>New viewport</h2>
        <p className="muted">Gets its own storage partition: cookies, localStorage, IndexedDB, cache and service workers are never shared.</p>
        <div className="form-grid">
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Admin account" autoFocus />
          </label>
          <label>
            Role (for parallel flows)
            <input value={role} onChange={(e) => setRole(e.target.value)} placeholder="admin / staff / customer" />
          </label>
          <label>
            Device
            <select value={presetId} onChange={(e) => setPresetId(e.target.value)}>
              {groups.map((g) => (
                <optgroup key={g} label={g}>
                  {presets
                    .filter((p) => p.deviceClass === g)
                    .map((p) => (
                      <option key={p.presetId} value={p.presetId}>
                        {p.label} — {p.width}×{p.height} @{p.deviceScaleFactor}x
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </label>
          <label>
            Start URL
            <input value={startUrl} onChange={(e) => setStartUrl(e.target.value)} placeholder="https://app.example.com/login" />
          </label>
          <label>
            Proxy (optional)
            <input value={proxy} onChange={(e) => setProxy(e.target.value)} placeholder="socks5://10.0.0.2:1080 or http://host:3128" />
          </label>
          <div className="row">
            <label>
              Proxy user
              <input value={proxyUser} onChange={(e) => setProxyUser(e.target.value)} />
            </label>
            <label>
              Password
              <input type="password" value={proxyPass} onChange={(e) => setProxyPass(e.target.value)} />
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={persistent} onChange={(e) => setPersistent(e.target.checked)} />
            Keep login after restart (persistent partition)
          </label>
        </div>
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            {busy ? 'Creating…' : 'Create'}
          </button>
        </div>
      </form>
    </div>
  )
}
