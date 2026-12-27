import { useEffect, useState } from 'react'
import type { AppFileInfo, DeviceTargets } from '../../../shared/types'
import { errorText } from '../errorText'

const api = window.shellApi

/** Pick an emulator, simulator or connected phone to open as a pane. */
export function AddDeviceDialog({ onCancel, onOpen }: { onCancel: () => void; onOpen: (id: string, app?: AppFileInfo) => Promise<void> }) {
  const [found, setFound] = useState<DeviceTargets | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [app, setApp] = useState<AppFileInfo | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api.deviceTargets().then(setFound, (err) => setError(errorText(err)))
  }, [])

  const pick = async () => {
    setBusy(true)
    setError(null)
    try {
      const picked = await api.pickAppFile()
      if (picked) setApp(picked)
    } catch (err) {
      setError(errorText(err))
    }
    setBusy(false)
  }

  const open = async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      await onOpen(id, app ?? undefined)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <h2>{app ? `Open ${app.name}` : 'Open a device'}</h2>
        <p className="muted">{app ? 'Choose a device: the app is installed on it and started.' : 'Runs a real Android or iOS system inside a pane. The first start can take a minute or more.'}</p>
        <div className="app-file">
          <button disabled={busy} onClick={() => void pick()} title={app?.path}>
            {app ? 'Choose another file…' : 'Open an app file…'}
          </button>
          <span className="muted small">{app ? app.path.split(/[\\/]/).pop() : 'Android: .apk · iOS Simulator: .app, .zip, .tar.gz, .ipa'}</span>
        </div>
        {!found && !error && <p className="muted">Looking for devices…</p>}
        {(app ? [app.platform] : (['android', 'ios'] as const)).map((platform) => {
          const list = found?.targets.filter((t) => t.platform === platform) ?? []
          if (list.length === 0) return null
          return (
            <div key={platform} className="device-list">
              <h3>{platform === 'android' ? 'Android' : 'iOS Simulator'}</h3>
              {list.map((t) => (
                <button key={t.id} disabled={busy || (t.open && !app)} onClick={() => void open(t.id)}>
                  <span className={t.running ? 'dot ok' : 'dot'} />
                  <strong>{t.name}</strong>
                  <span className="muted">{t.os}</span>
                  {t.physical && <span className="tag">USB</span>}
                  <span className="grow" />
                  <span className="muted small">{t.open ? 'open' : t.running ? 'running' : 'off'}</span>
                </button>
              ))}
            </div>
          )
        })}
        {found?.problems.map((p) => (
          <p key={p} className="muted small">
            {p}
          </p>
        ))}
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </div>
  )
}
