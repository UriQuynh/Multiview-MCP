import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { ipcMain, type BrowserWindow } from 'electron'
import { Viewport, isAllowedUrl } from './Viewport'
import { SessionPartitionStore } from './SessionPartitionStore'
import { ResourceGuard } from './ResourceGuard'
import { KeyedSerialQueue } from '../util/serial'
import { IPC, type BroadcastEvent, type CellRect, type DeviceProfile, type ViewportSettings, type ViewportSummary } from '../../shared/types'
import { buildPresets, DEFAULT_PRESET_ID } from '../../shared/devicePresets'
import type { AppConfig } from '../config'

export interface CreateViewportInput {
  name?: string
  presetId?: string
  device?: Partial<DeviceProfile>
  persistent?: boolean
  startUrl?: string
  role?: string
  proxy?: ViewportSettings['proxy']
  extraHeaders?: Record<string, string>
  timezone?: string
  locale?: string
  cpuThrottle?: number
  location?: ViewportSettings['location']
  camera?: ViewportSettings['camera']
  cameraImage?: ViewportSettings['cameraImage']
  /** Exact device profile (used when restoring saved profiles, incl. custom sizes). */
  deviceProfile?: DeviceProfile
}

/**
 * Owns every Viewport. All mutations of a given viewport go through `withViewport`,
 * which serialises them on a per-viewport queue, so concurrent agents can drive
 * different viewports in parallel without ever interleaving inside the same one.
 */
export class ViewportManager extends EventEmitter {
  private viewports = new Map<string, Viewport>()
  private order: string[] = []
  private queue = new KeyedSerialQueue()
  private focusedId: string | null = null
  private mirroring = false
  readonly presets: DeviceProfile[]
  readonly guard: ResourceGuard
  private changeTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly window: BrowserWindow,
    private readonly store: SessionPartitionStore,
    private readonly cfg: AppConfig,
    private readonly viewportPreload: string
  ) {
    super()
    this.presets = buildPresets(process.versions.chrome)
    this.guard = new ResourceGuard(cfg.limits, () => this.all(), () => this.focusedId, () => this.flushAll())
    this.guard.start()
    ipcMain.on(IPC.mirrorEvent, (e, ev: BroadcastEvent) => this.onMirrorEvent(e.sender.id, ev))
  }

  // ---------------------------------------------------------------- queries

  all(): Viewport[] {
    return this.order.map((id) => this.viewports.get(id)!).filter(Boolean)
  }

  list(): ViewportSummary[] {
    return this.all().map((v) => v.summary(this.guard.memoryMB(v)))
  }

  get(id: string): Viewport {
    const vp = this.viewports.get(id)
    if (!vp) {
      const known = this.all().map((v) => `${v.id} (${v.settings.name})`)
      throw new Error(`Unknown viewport_id "${id}". Known: ${known.length ? known.join(', ') : 'none — call create_viewport first'}`)
    }
    return vp
  }

  byRole(role: string): Viewport {
    const vp = this.all().find((v) => v.settings.role?.toLowerCase() === role.toLowerCase())
    if (!vp) throw new Error(`No viewport has role "${role}"`)
    return vp
  }

  resolveDevice(presetId?: string, override?: Partial<DeviceProfile>): DeviceProfile {
    const base = this.presets.find((p) => p.presetId === (presetId ?? DEFAULT_PRESET_ID))
    if (!base) throw new Error(`Unknown preset "${presetId}". Available: ${this.presets.map((p) => p.presetId).join(', ')}`)
    const clean = Object.fromEntries(Object.entries(override ?? {}).filter(([, v]) => v !== undefined)) as Partial<DeviceProfile>
    const d: DeviceProfile = { ...base, ...clean, presetId: base.presetId, label: base.label, clientHints: clean.clientHints ?? base.clientHints }
    if (d.width !== base.width || d.height !== base.height || d.deviceScaleFactor !== base.deviceScaleFactor) {
      d.presetId = 'custom'
      d.label = `Custom ${d.width}×${d.height}`
    }
    if (d.width < 200 || d.height < 200 || d.width > 4000 || d.height > 4000) throw new Error('width/height must be between 200 and 4000 CSS px')
    if (d.deviceScaleFactor <= 0 || d.deviceScaleFactor > 4) throw new Error('deviceScaleFactor must be in (0, 4]')
    return d
  }

  /** Serialise work per viewport; wake it first and mark it active. */
  withViewport<T>(id: string, fn: (vp: Viewport) => Promise<T>): Promise<T> {
    const vp = this.get(id)
    const dbg = (m: string) => process.env.MULTIVIEW_DEBUG && console.error(`[queue ${id.slice(0, 8)}] ${m}`)
    dbg('enqueue')
    return this.queue.run(id, async () => {
      dbg('start')
      vp.touch()
      await vp.wake()
      dbg('awake')
      try {
        return await fn(vp)
      } finally {
        dbg('done')
      }
    })
  }

  // ---------------------------------------------------------------- lifecycle

  async create(input: CreateViewportInput, existing?: { id: string; partition: string }): Promise<Viewport> {
    this.guard.admit(this.viewports.size)
    const id = existing?.id ?? randomUUID()
    const persistent = input.persistent ?? true
    const partition = existing?.partition ?? SessionPartitionStore.partitionFor(id, persistent)
    if (this.all().some((v) => v.partition === partition)) throw new Error(`Partition ${partition} is already in use`)
    if (input.startUrl && !isAllowedUrl(input.startUrl)) throw new Error(`Blocked start URL: ${input.startUrl}`)

    const settings: ViewportSettings = {
      name: input.name?.trim() || `Viewport ${this.viewports.size + 1}`,
      persistent,
      device: input.deviceProfile ?? this.resolveDevice(input.presetId, input.device),
      proxy: input.proxy ?? null,
      extraHeaders: input.extraHeaders,
      timezone: input.timezone,
      locale: input.locale,
      cpuThrottle: input.cpuThrottle,
      location: input.location,
      camera: input.camera,
      cameraImage: input.cameraImage,
      startUrl: input.startUrl,
      role: input.role
    }
    const vp = new Viewport(id, partition, settings, {
      window: this.window,
      viewportPreload: this.viewportPreload,
      consoleBufferSize: this.cfg.limits.consoleBufferSize,
      networkBufferSize: this.cfg.limits.networkBufferSize,
      onChange: () => this.changed()
    })
    this.viewports.set(id, vp)
    this.order.push(id)
    // A new document gets a fresh preload: re-arm mirroring, and mirror leader navigations.
    vp.wc.on('dom-ready', () => this.refreshMirror())
    vp.wc.on('did-navigate', (_e, url) => {
      // Persistent profiles reopen where they were left.
      if (vp.settings.persistent && /^https?:/.test(url)) {
        vp.settings.startUrl = url
        void this.store.upsert(vp.id, vp.partition, vp.settings)
      }
      if (this.mirroring && vp.broadcastGroup && vp.id === this.focusedId) this.onMirrorEvent(vp.wc.id, { kind: 'navigate', url })
    })
    try {
      await vp.init()
    } catch (err) {
      this.viewports.delete(id)
      this.order = this.order.filter((x) => x !== id)
      vp.dispose()
      throw err
    }
    await this.store.upsert(id, partition, settings)
    if (!this.focusedId) this.focus(id)
    this.guard.applyFrameRates()
    this.changed()
    return vp
  }

  async destroy(id: string, purge = false): Promise<void> {
    const vp = this.get(id)
    await this.queue.run(id, async () => {
      if (purge) await vp.clearData().catch(() => undefined)
      vp.dispose()
    })
    this.viewports.delete(id)
    this.order = this.order.filter((x) => x !== id)
    if (vp.settings.persistent) await this.store.remove(id, purge)
    if (this.focusedId === id) this.focusedId = this.order[0] ?? null
    this.guard.applyFrameRates()
    this.changed()
  }

  async update(id: string, patch: Partial<ViewportSettings>): Promise<Viewport> {
    return this.withViewport(id, async (vp) => {
      await vp.update(patch)
      await this.store.upsert(vp.id, vp.partition, vp.settings)
      return vp
    })
  }

  async restorePersisted(): Promise<void> {
    for (const p of await this.store.load()) {
      try {
        await this.create({ ...p.settings, deviceProfile: p.settings.device }, { id: p.id, partition: p.partition })
      } catch (err) {
        console.error(`[viewports] could not restore ${p.id}:`, err)
      }
    }
  }

  async flushAll(): Promise<void> {
    await Promise.all(this.all().map((v) => v.flush()))
  }

  disposeAll(): void {
    this.guard.stop()
    for (const vp of this.all()) vp.dispose()
    this.viewports.clear()
    this.order = []
  }

  // ---------------------------------------------------------------- layout / focus

  layout(rects: CellRect[]): void {
    const seen = new Set<string>()
    let changed = false
    // One failing pane must not leave the others at stale positions.
    const place = (vp: Viewport, r: CellRect) => {
      try {
        changed = vp.layout(r) || changed
      } catch (err) {
        console.error(`[layout] ${vp.id} failed:`, err)
      }
    }
    for (const r of rects) {
      const vp = this.viewports.get(r.id)
      if (!vp) continue
      seen.add(r.id)
      place(vp, r)
    }
    // Panes the UI did not place (e.g. hidden tab) must not float over the shell.
    for (const vp of this.all()) if (!seen.has(vp.id)) place(vp, { id: vp.id, x: 0, y: 0, width: 1, height: 1, visible: false })
    if (changed) this.repaintAfterLayout()
  }

  /**
   * On macOS a WebContentsView that shrinks or moves can leave its old pixels (its white
   * background) on screen over other panes' headers until something repaints the shell.
   * After any bounds change, force the shell and every pane to repaint once the native
   * views have settled.
   */
  private repaintTimer: NodeJS.Timeout | null = null
  private repaintAfterLayout(): void {
    if (this.repaintTimer) clearTimeout(this.repaintTimer)
    const repaint = () => {
      if (this.window.isDestroyed()) return
      this.window.webContents.invalidate()
      for (const vp of this.all()) vp.invalidate()
    }
    this.repaintTimer = setTimeout(() => {
      repaint()
      this.repaintTimer = setTimeout(repaint, 250)
    }, 60)
  }

  /** Reorder panes (drag and drop in the grid). */
  reorder(ids: string[]): void {
    if (!Array.isArray(ids)) return
    const known = ids.filter((id, i) => typeof id === 'string' && this.viewports.has(id) && ids.indexOf(id) === i)
    this.order = [...known, ...this.order.filter((id) => !known.includes(id))]
    this.changed()
  }

  focus(id: string): void {
    if (!this.viewports.has(id)) return
    this.focusedId = id
    this.guard.applyFrameRates()
    this.refreshMirror()
    this.changed()
  }

  getFocused(): string | null {
    return this.focusedId
  }

  // ---------------------------------------------------------------- broadcast (sync mode)

  setBroadcast(ids: string[], mirroring: boolean): void {
    this.mirroring = mirroring
    for (const vp of this.all()) vp.broadcastGroup = ids.includes(vp.id)
    this.refreshMirror()
    this.changed()
  }

  /** Only the focused pane's preload captures events; re-evaluated whenever focus changes. */
  private refreshMirror(): void {
    for (const vp of this.all()) {
      if (!vp.wc.isDestroyed()) vp.wc.send(IPC.mirrorEnable, this.mirroring && vp.broadcastGroup && vp.id === this.focusedId)
    }
  }

  /** Leader-only replay: only the focused pane emits, so replays can't echo back into loops. */
  private onMirrorEvent(senderWcId: number, ev: BroadcastEvent): void {
    if (!this.mirroring) return
    const leader = this.all().find((v) => !v.wc.isDestroyed() && v.wc.id === senderWcId)
    if (!leader || leader.id !== this.focusedId || !leader.broadcastGroup) return
    for (const f of this.all()) {
      if (f === leader || !f.broadcastGroup) continue
      void this.queue
        .run(f.id, async () => {
          if (ev.kind === 'navigate') {
            if (f.wc.getURL() !== ev.url) await f.wc.loadURL(ev.url).catch(() => undefined)
          } else if (ev.kind === 'scroll') {
            await f.cdp.send('Runtime.evaluate', {
              expression: `window.scrollTo(${ev.xRatio} * (document.scrollingElement.scrollWidth - innerWidth), ${ev.yRatio} * (document.scrollingElement.scrollHeight - innerHeight))`
            })
          } else if (ev.kind === 'click') {
            await f.cdp.send('Runtime.evaluate', {
              expression: `(() => { let el = null; try { el = document.querySelector(${JSON.stringify(ev.selector)}) } catch {}
                el = el || document.elementFromPoint(${ev.xRatio} * innerWidth, ${ev.yRatio} * innerHeight);
                el && el.click(); })()`
            })
          }
        })
        .catch(() => undefined)
    }
  }

  // ---------------------------------------------------------------- events

  private changed(): void {
    if (this.changeTimer) return
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null
      this.emit('changed', this.list())
    }, 50)
  }
}
