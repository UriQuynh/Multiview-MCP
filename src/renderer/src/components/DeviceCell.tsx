import { useEffect, useRef, useState } from 'react'
import type { DeviceKey, DeviceSummary, TouchPhase } from '../../../shared/types'
import { DeviceScreen } from '../deviceScreen'
import { errorText } from '../errorText'
import { cellClass, cellProps, headProps, type PaneFrame } from './ViewportGrid'

const api = window.shellApi

const KEYS: Record<string, DeviceKey> = {
  Enter: 'enter',
  Backspace: 'backspace',
  Tab: 'tab',
  Escape: 'escape',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right'
}

interface Props {
  device: DeviceSummary
  frame: PaneFrame
  /** The size of the picture is known, or changed because the device was turned. */
  onPicture: (id: string, width: number, height: number) => void
}

/** A real emulator / simulator / phone: its live picture, with mouse and keyboard sent back to it. */
export function DeviceCell({ device, frame, onPicture }: Props) {
  const { maximized, onToggleMaximize } = frame
  const canvas = useRef<HTMLCanvasElement>(null)
  const [live, setLive] = useState(false)
  const [url, setUrl] = useState('')
  const [note, setNote] = useState<string | null>(null)
  const { id, status } = device

  const attempt = (p: Promise<unknown>) => void p.catch((err) => setNote(errorText(err)))

  // The picture runs only while this pane is mounted, i.e. on screen.
  useEffect(() => {
    if (status !== 'ready' || !canvas.current) return
    const screen = new DeviceScreen(canvas.current, () => setLive(true), (w, h) => onPicture(id, w, h))
    const off = api.onDeviceFrame((from, frame) => from === id && screen.push(frame))
    void api.deviceStream(id, true)
    return () => {
      off()
      screen.close()
      setLive(false)
      void api.deviceStream(id, false)
    }
  }, [id, status, onPicture])

  // ---- finger
  const down = useRef(false)
  const lastMove = useRef(0)
  const touch = (phase: TouchPhase, clientX: number, clientY: number) => {
    const r = canvas.current!.getBoundingClientRect()
    attempt(api.deviceTouch(id, phase, (clientX - r.left) / r.width, (clientY - r.top) / r.height))
  }

  // ---- wheel: becomes a short drag, which is what scrolling is on a touch screen
  const wheel = useRef<{ x: number; y: number; timer: number } | null>(null)
  const onWheel = (e: React.WheelEvent) => {
    if (down.current) return
    const r = canvas.current!.getBoundingClientRect()
    const end = () => {
      if (wheel.current) touch('up', wheel.current.x, wheel.current.y)
      wheel.current = null
    }
    if (!wheel.current) {
      wheel.current = { x: e.clientX, y: e.clientY, timer: 0 }
      touch('down', e.clientX, e.clientY)
    }
    const w = wheel.current
    clearTimeout(w.timer)
    w.x -= e.deltaX
    w.y -= e.deltaY
    const inside = w.y > r.top + r.height * 0.08 && w.y < r.bottom - r.height * 0.08 && w.x > r.left + 4 && w.x < r.right - 4
    if (!inside) return end()
    touch('move', w.x, w.y)
    w.timer = window.setTimeout(end, 120)
  }

  // ---- keyboard: keystrokes are collected briefly, because each call to the device is slow
  const typed = useRef('')
  const typeTimer = useRef(0)
  const flushTyped = () => {
    clearTimeout(typeTimer.current)
    if (typed.current) attempt(api.deviceType(id, typed.current))
    typed.current = ''
  }
  const type = (s: string) => {
    typed.current += s
    clearTimeout(typeTimer.current)
    typeTimer.current = window.setTimeout(flushTyped, 60)
  }
  const press = (key: DeviceKey) => {
    flushTyped()
    attempt(api.devicePress(id, key))
  }

  return (
    <section className={`${cellClass(frame)} device`} {...cellProps(id, frame)}>
      <div {...headProps(id, frame)}>
        <span className={`dot ${status === 'booting' ? 'loading' : status === 'error' ? 'crashed' : 'ready'}`} title={status} />
        <strong title={id}>{device.name}</strong>
        <span className="tag">{device.platform === 'ios' ? device.os : device.physical ? `${device.os} · USB` : 'Android Emulator'}</span>
        <div className="grow" />
        <button className="icon" title="Install an app (.apk / .app)" disabled={status !== 'ready'} onClick={() => {
          setNote('Installing…')
          api.deviceInstall(id).then((name) => setNote(name ? `Installed ${name}` : null), (err) => setNote(errorText(err)))
        }}>
          ⇩
        </button>
        <button className={maximized ? 'icon on' : 'icon'} title={maximized ? 'Restore grid (Esc)' : 'Enlarge this pane'} onClick={onToggleMaximize}>
          {maximized ? '⤡' : '⤢'}
        </button>
        <button className="icon danger" title={device.bootedByUs ? 'Close and shut the device down' : 'Close the pane (the device keeps running)'} onClick={() => attempt(api.closeDevice(id))}>
          ✕
        </button>
      </div>
      <form
        className="cell-nav"
        onSubmit={(e) => {
          e.preventDefault()
          setNote(null)
          if (url.trim()) attempt(api.deviceOpenUrl(id, url.trim()))
        }}
      >
        {device.platform === 'android' && (
          <button type="button" className="icon" title="Back" onClick={() => press('back')}>
            ←
          </button>
        )}
        <button type="button" className="icon" title="Home" onClick={() => press('home')}>
          ○
        </button>
        {device.platform === 'android' && (
          <button type="button" className="icon" title="Recent apps" onClick={() => press('recents')}>
            ▢
          </button>
        )}
        {!device.physical && (
          <button type="button" className="icon" title="Rotate" onClick={() => press('rotate')}>
            ⟳
          </button>
        )}
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Open a URL or deep link on the device" spellCheck={false} />
        {frame.zoom}
      </form>
      {note && (
        <button className="device-note" title="Dismiss" onClick={() => setNote(null)}>
          {note}
        </button>
      )}
      <div className="cell-body device-body">
        {status === 'ready' && (
          <canvas
            ref={canvas}
            tabIndex={0}
            onPointerDown={(e) => {
              if (e.button !== 0) return
              e.currentTarget.focus()
              e.currentTarget.setPointerCapture(e.pointerId)
              down.current = true
              touch('down', e.clientX, e.clientY)
            }}
            onPointerMove={(e) => {
              if (!down.current || e.timeStamp - lastMove.current < 16) return
              lastMove.current = e.timeStamp
              touch('move', e.clientX, e.clientY)
            }}
            onPointerUp={(e) => {
              if (!down.current) return
              down.current = false
              touch('up', e.clientX, e.clientY)
            }}
            onPointerCancel={(e) => {
              if (!down.current) return
              down.current = false
              touch('up', e.clientX, e.clientY)
            }}
            onWheel={onWheel}
            onKeyDown={(e) => {
              // Shortcuts stay with the app; Cmd/Ctrl+V arrives as a paste event below.
              if (e.metaKey || e.ctrlKey) return
              const key = KEYS[e.key]
              if (key) press(key)
              else if (e.key.length === 1) type(e.key)
              else return
              e.preventDefault()
              e.stopPropagation()
            }}
            onPaste={(e) => type(e.clipboardData.getData('text/plain'))}
          />
        )}
        {status === 'booting' && <div className="placeholder muted">Starting {device.name}…</div>}
        {status === 'ready' && !live && <div className="placeholder muted">Waiting for the picture…</div>}
        {status === 'error' && (
          <div className="placeholder">
            <div className="device-error">
              {device.error}
              <button onClick={() => attempt(api.openDevice(id))}>Try again</button>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
