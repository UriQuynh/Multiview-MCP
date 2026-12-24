import { useEffect, useState } from 'react'
import type { DeviceTargets } from '../../../shared/types'
import { errorText } from '../errorText'

const api = window.shellApi

/** Pick an emulator, simulator or connected phone to open as a pane. */
export function AddDeviceDialog({ onCancel, onOpen }: { onCancel: () => void; onOpen: (id: string) => Promise<void> }) {
  const [found, setFound] = useState<DeviceTargets | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api.deviceTargets().then(setFound, (err) => setError(errorText(err)))
  }, [])

  const open = async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      await onOpen(id)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Open a device</h2>
        <p className="muted">Runs a real Android or iOS system inside a pane. The first start can take a minute or more.</p>
        {!found && !error && <p className="muted">Looking for devices…</p>}
        {(['android', 'ios'] as const).map((platform) => {
          const list = found?.targets.filter((t) => t.platform === platform) ?? []
          if (list.length === 0) return null
          return (
            <div key={platform} className="device-list">
              <h3>{platform === 'android' ? 'Android' : 'iOS Simulator'}</h3>
              {list.map((t) => (
                <button key={t.id} disabled={busy || t.open} onClick={() => void open(t.id)}>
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
