import { BrowserWindow, Menu, systemPreferences, WebContentsView, session as electronSession, type Session, type WebContents } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { CellRect, DeviceProfile, SelectMenuRequest, ViewportSettings, ViewportStatus, ViewportSummary } from '../../shared/types'
import { Cdp } from './Cdp'
import { RingBuffer } from '../util/ringBuffer'
import { sleep, withTimeout } from '../util/serial'
import { paths } from '../config'
import { pageStorageScript, READ_PAGE_STORAGE, restoreCookies, type LoginState } from './loginState'
import { cameraScript, loadCameraImage } from './testCamera'

export interface ConsoleEntry {
  at: number
  level: string
  source: string
  text: string
  url?: string
  line?: number
}

export interface NetworkErrorEntry {
  at: number
  url: string
  method: string
  type?: string
  status?: number
  statusText?: string
  errorText?: string
  blockedReason?: string
  canceled?: boolean
}

export type WaitUntil = 'none' | 'domcontentloaded' | 'load' | 'networkidle'

const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen', 'pointerLock'])
/** Height of one row in a macOS menu. */
const MENU_ITEM_HEIGHT = 24
const ALLOWED_NAV_SCHEMES = new Set(['http:', 'https:', 'about:'])

export interface ViewportDeps {
  window: BrowserWindow
  viewportPreload: string
  consoleBufferSize: number
  networkBufferSize: number
  onChange: () => void
}

/**
 * One isolated browser pane.
 *
 * Isolation model: every Viewport owns exactly one Electron Session created from a
 * partition name that contains its UUID. A Session is Chromium's BrowserContext, so
 * cookies, localStorage/sessionStorage, IndexedDB, Cache Storage, Service Workers,
 * HTTP cache, auth cache, socket pools (incl. WebSockets) and proxy settings are all
 * per-viewport. Nothing here ever touches session.defaultSession.
 */
export class Viewport {
  readonly view: WebContentsView
  readonly session: Session
  readonly cdp: Cdp
  readonly console: RingBuffer<ConsoleEntry>
  readonly network: RingBuffer<NetworkErrorEntry>

  status: ViewportStatus = 'loading'
  visible = false
  broadcastGroup = false
  lastActivityAt = Date.now()

  private appliedScale = -1
  private lastRect: CellRect | null = null
  private inflight = new Map<string, { url: string; method: string; type?: string }>()
  private lastNetworkActivity = Date.now()
  private disposed = false

  constructor(
    readonly id: string,
    readonly partition: string,
    public settings: ViewportSettings,
    private readonly deps: ViewportDeps
  ) {
    this.session = electronSession.fromPartition(partition, { cache: true })
    this.hardenSession()

    this.view = new WebContentsView({
      webPreferences: {
        session: this.session,
        preload: deps.viewportPreload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        webSecurity: true,
        backgroundThrottling: true,
        spellcheck: false,
        safeDialogs: true
      }
    })
    this.view.setBackgroundColor('#ffffff')
    this.view.setVisible(false)
    deps.window.contentView.addChildView(this.view)

    this.console = new RingBuffer(deps.consoleBufferSize)
    this.network = new RingBuffer(deps.networkBufferSize)
    this.cdp = new Cdp(this.wc)
    this.wireWebContents()
  }

  get wc(): WebContents {
    return this.view.webContents
  }

  get device(): DeviceProfile {
    return this.settings.device
  }

  // ---------------------------------------------------------------- setup

  /** Session-level policy. Runs once per partition. */
  private hardenSession(): void {
    const s = this.session
    s.setPermissionRequestHandler((_wc, permission, cb, details) => {
      if (permission === 'geolocation') return cb(!!this.settings.location)
      if (permission === 'media') {
        // Only the computer's own camera comes through here; the test camera never leaves the page.
        const types = 'mediaTypes' in details ? (details.mediaTypes ?? []) : []
        if (this.settings.camera !== 'computer' || types.length !== 1 || types[0] !== 'video') return cb(false)
        if (process.platform !== 'darwin') return cb(true)
        return void systemPreferences.askForMediaAccess('camera').then(cb, () => cb(false))
      }
      cb(ALLOWED_PERMISSIONS.has(permission))
    })
    s.setPermissionCheckHandler((_wc, permission, _origin, details) => {
      if (permission === 'geolocation') return !!this.settings.location
      if (permission === 'media') return details.mediaType === 'video' && (this.settings.camera ?? 'off') !== 'off'
      return ALLOWED_PERMISSIONS.has(permission)
    })

    // Per-viewport download folder: two accounts downloading "report.pdf" never collide.
    s.on('will-download', (_e, item) => {
      const dir = paths.downloads(this.id)
      mkdirSync(dir, { recursive: true })
      const safe = item.getFilename().replace(/[\\/:*?"<>|]/g, '_') || 'download'
      const target = join(dir, `${Date.now()}-${safe}`)
      item.setSavePath(target)
      this.console.push({ at: Date.now(), level: 'info', source: 'download', text: `download -> ${target}`, url: item.getURL() })
    })

    // Custom headers are applied at the session layer so they also cover service-worker
    // and worker fetches, which a page-level CDP override would miss.
    s.webRequest.onBeforeSendHeaders((details, cb) => {
      const extra = this.settings.extraHeaders
      if (!extra || Object.keys(extra).length === 0) return cb({ requestHeaders: details.requestHeaders })
      cb({ requestHeaders: { ...details.requestHeaders, ...extra } })
    })
  }

  private wireWebContents(): void {
    const wc = this.wc

    // WebRTC must not reveal the host's real IP when a proxy is assigned.
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')

    wc.on('login', (event, _details, authInfo, callback) => {
      const p = this.settings.proxy
      if (authInfo.isProxy && p?.username) {
        event.preventDefault()
        callback(p.username, p.password ?? '')
      }
    })

    // Popups (OAuth etc.) stay in the SAME session as their opener, never the default one.
    wc.setWindowOpenHandler(({ url }) => {
      if (!isAllowedUrl(url)) return { action: 'deny' }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: Math.min(this.device.width + 40, 1200),
          height: Math.min(this.device.height + 80, 900),
          webPreferences: { session: this.session, sandbox: true, contextIsolation: true, nodeIntegration: false }
        }
      }
    })
    wc.on('did-create-window', (child) => {
      child.webContents.on('login', (event, _d, authInfo, cb) => {
        const p = this.settings.proxy
        if (authInfo.isProxy && p?.username) {
          event.preventDefault()
          cb(p.username, p.password ?? '')
        }
      })
    })

    wc.on('will-navigate', (e, url) => {
      if (!isAllowedUrl(url)) e.preventDefault()
    })
    wc.on('did-start-loading', () => this.setStatus(this.status === 'sleeping' ? 'sleeping' : 'loading'))
    wc.on('did-stop-loading', () => this.setStatus(this.status === 'sleeping' ? 'sleeping' : 'ready'))
    wc.on('page-title-updated', () => this.deps.onChange())
    wc.on('did-navigate', () => {
      this.closeSelectMenu()
      void this.applyRuntimeOverrides()
      this.refit()
      this.deps.onChange()
    })
    wc.on('did-navigate-in-page', () => this.deps.onChange())
    wc.on('did-finish-load', () => this.refit())
    wc.on('render-process-gone', (_e, details) => {
      this.console.push({ at: Date.now(), level: 'error', source: 'crash', text: `renderer gone: ${details.reason} (exit ${details.exitCode})` })
      this.setStatus('crashed')
    })
    wc.on('unresponsive', () => {
      this.console.push({ at: Date.now(), level: 'warning', source: 'crash', text: 'renderer unresponsive' })
    })

    this.cdp.attach()
    this.wireCdp()
  }

  private wireCdp(): void {
    const c = this.cdp
    c.on('Runtime.consoleAPICalled', (p) => {
      const text = (p.args ?? [])
        .map((a: any) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : (a.description ?? a.type)))
        .join(' ')
      const frame = p.stackTrace?.callFrames?.[0]
      this.console.push({ at: Date.now(), level: p.type, source: 'console', text, url: frame?.url, line: frame?.lineNumber })
    })
    c.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails
      this.console.push({
        at: Date.now(),
        level: 'error',
        source: 'exception',
        text: d?.exception?.description ?? d?.text ?? 'Uncaught exception',
        url: d?.url,
        line: d?.lineNumber
      })
    })
    c.on('Log.entryAdded', (p) => {
      const e = p.entry
      this.console.push({ at: Date.now(), level: e.level, source: e.source, text: e.text, url: e.url, line: e.lineNumber })
    })
    c.on('Network.requestWillBeSent', (p) => {
      this.lastNetworkActivity = Date.now()
      this.inflight.set(p.requestId, { url: p.request.url, method: p.request.method, type: p.type })
      if (this.inflight.size > 2000) this.inflight.delete(this.inflight.keys().next().value as string)
    })
    c.on('Network.responseReceived', (p) => {
      this.lastNetworkActivity = Date.now()
      const r = p.response
      if (r.status >= 400) {
        const req = this.inflight.get(p.requestId)
        this.network.push({ at: Date.now(), url: r.url, method: req?.method ?? 'GET', type: p.type, status: r.status, statusText: r.statusText })
      }
    })
    c.on('Network.loadingFinished', (p) => {
      this.lastNetworkActivity = Date.now()
      this.inflight.delete(p.requestId)
    })
    c.on('Network.loadingFailed', (p) => {
      this.lastNetworkActivity = Date.now()
      const req = this.inflight.get(p.requestId)
      this.inflight.delete(p.requestId)
      this.network.push({
        at: Date.now(),
        url: req?.url ?? '(unknown)',
        method: req?.method ?? 'GET',
        type: p.type,
        errorText: p.errorText,
        blockedReason: p.blockedReason,
        canceled: p.canceled
      })
    })
  }

  /** Called once after construction (async part of setup). */
  async init(login: LoginState | null = null): Promise<void> {
    const dbg = (m: string) => process.env.MULTIVIEW_DEBUG && console.error(`[vp ${this.id.slice(0, 8)}] ${m}`)
    // CDP commands block until a renderer exists, so commit a blank document first.
    // Overrides are applied before the real start URL loads, so the page never sees defaults.
    dbg('blank')
    await this.wc.loadURL('about:blank').catch(() => undefined)
    dbg('cdp enable')
    await Promise.all([
      this.cdp.send('Runtime.enable'),
      this.cdp.send('Log.enable'),
      this.cdp.send('Network.enable', { maxTotalBufferSize: 10_000_000 }),
      this.cdp.send('Page.enable'),
      this.cdp.send('DOM.enable'),
      this.cdp.send('Accessibility.enable')
    ])
    dbg('network settings')
    await this.applyNetworkSettings()
    dbg('runtime overrides')
    await this.applyRuntimeOverrides()
    // A picture that was moved or deleted must not keep the pane from opening.
    await this.applyCamera().catch((err: Error) => {
      this.console.push({ at: Date.now(), level: 'warning', source: 'camera', text: err.message })
      this.settings.cameraImage = null
      return this.applyCamera()
    })
    dbg('emulation')
    this.applyEmulation(true)
    if (login) await this.restoreLogin(login)
    dbg('load start url')
    const start = this.settings.startUrl
    if (start && isAllowedUrl(start)) void this.wc.loadURL(start).catch(() => undefined)
  }

  // ---------------------------------------------------------------- settings

  /** Proxy + UA + Accept-Language at the network layer (session scoped). */
  async applyNetworkSettings(): Promise<void> {
    const p = this.settings.proxy
    if (p?.url) {
      await this.session.setProxy({ proxyRules: p.url, proxyBypassRules: p.bypass ?? '<local>' })
    } else {
      await this.session.setProxy({ mode: 'direct' })
    }
    // Drop sockets opened through the previous route so no request is sent over a stale proxy.
    await this.session.closeAllConnections()
    this.session.setUserAgent(this.device.userAgent, this.settings.locale ?? undefined)
  }

  /** CDP-level overrides: UA + Client Hints, touch, timezone, locale, CPU throttling. */
  async applyRuntimeOverrides(): Promise<void> {
    if (this.disposed || this.wc.isDestroyed()) return
    const d = this.device
    const tasks: Promise<unknown>[] = [
      this.cdp.send('Emulation.setUserAgentOverride', {
        userAgent: d.userAgent,
        acceptLanguage: this.settings.locale,
        platform: d.clientHints?.platform === 'Android' ? 'Linux armv8l' : undefined,
        userAgentMetadata: d.clientHints
          ? {
              ...d.clientHints,
              brands: d.clientHints.brands ?? [],
              fullVersionList: d.clientHints.fullVersionList ?? []
            }
          : undefined
      }),
      this.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: d.touch, maxTouchPoints: d.touch ? 5 : 0 }),
      this.cdp.send('Emulation.setEmitTouchEventsForMouse', { enabled: d.touch, configuration: d.mobile ? 'mobile' : 'desktop' }),
      this.cdp.send('Emulation.setCPUThrottlingRate', { rate: Math.max(1, this.settings.cpuThrottle ?? 1) })
    ]
    const at = this.settings.location
    tasks.push(at ? this.cdp.send('Emulation.setGeolocationOverride', { ...at }) : this.cdp.send('Emulation.clearGeolocationOverride'))
    // Timezone/locale: send only when set. Clearing uses an empty string per CDP spec.
    tasks.push(this.cdp.send('Emulation.setTimezoneOverride', { timezoneId: this.settings.timezone ?? '' }).catch(() => undefined))
    tasks.push(
      this.settings.locale
        ? this.cdp.send('Emulation.setLocaleOverride', { locale: this.settings.locale }).catch(() => undefined)
        : this.cdp.send('Emulation.setLocaleOverride', {}).catch(() => undefined)
    )
    await Promise.allSettled(tasks)
  }

  /** Installs (or removes) the test camera, for this page and the next ones. */
  private cameraScriptId: string | null = null
  private async applyCamera(): Promise<void> {
    const { camera, cameraImage } = this.settings
    const on = camera === 'test' ? { jpeg: cameraImage ? loadCameraImage(cameraImage) : null } : null
    if (!on && !this.cameraScriptId) return
    if (this.cameraScriptId) await this.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: this.cameraScriptId })
    this.cameraScriptId = null
    const source = cameraScript(on)
    if (on) this.cameraScriptId = (await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source })).identifier
    await this.cdp.send('Runtime.evaluate', { expression: source })
  }

  async update(patch: Partial<ViewportSettings>): Promise<void> {
    const g = patch.location
    if (g && !(Math.abs(g.latitude) <= 90 && Math.abs(g.longitude) <= 180 && g.accuracy > 0)) throw new Error('Location must be latitude -90..90, longitude -180..180 and accuracy above 0')
    if (patch.cameraImage) loadCameraImage(patch.cameraImage) // refuse a bad file before anything changes
    const deviceChanged = patch.device && patch.device !== this.settings.device
    this.settings = { ...this.settings, ...patch }
    if ('proxy' in patch || 'locale' in patch || deviceChanged) await this.applyNetworkSettings()
    await this.applyRuntimeOverrides()
    if ('camera' in patch || 'cameraImage' in patch) await this.applyCamera()
    if (deviceChanged) {
      this.appliedScale = -1
      if (this.lastRect) this.layout(this.lastRect)
      else this.applyEmulation(true)
    }
    this.deps.onChange()
  }

  // ---------------------------------------------------------------- layout & emulation

  /**
   * Fit the emulated device into the cell. The page always sees the device's CSS
   * viewport (e.g. 393x852 @3x); only the on-screen rendering is scaled, the same way
   * DevTools device mode "fit to window" works.
   */
  /** Returns true when the native view moved, resized or changed visibility. */
  layout(rect: CellRect): boolean {
    this.lastRect = rect
    if (this.disposed) return false
    const d = this.device
    const scale = Viewport.fitScale(d, rect)
    const w = Math.max(1, Math.floor(d.width * scale))
    const h = Math.max(1, Math.floor(d.height * scale))
    const bounds = { x: Math.round(rect.x + (rect.width - w) / 2), y: Math.round(rect.y), width: w, height: h }
    const prev = this.view.getBounds()
    let changed = prev.x !== bounds.x || prev.y !== bounds.y || prev.width !== bounds.width || prev.height !== bounds.height
    if (changed) this.view.setBounds(bounds)
    if (Math.abs(scale - this.appliedScale) > 0.001) {
      this.appliedScale = scale
      this.applyEmulation()
    }
    const shouldShow = rect.visible && this.status !== 'sleeping'
    if (shouldShow !== this.visible) {
      changed = true
      this.visible = shouldShow
      this.view.setVisible(shouldShow)
      this.deps.onChange()
    }
    return changed
  }

  /**
   * A cross-process navigation gives the page a new render widget. On macOS that widget can
   * come up at the full device size (ignoring the fit scale) and paint over neighbouring
   * panes until the view is resized. Re-apply the scale and nudge the bounds so the new
   * widget is sized to the cell.
   */
  private refitTimer: NodeJS.Timeout | null = null
  refit(): void {
    if (this.refitTimer) clearTimeout(this.refitTimer)
    this.refitTimer = setTimeout(() => {
      this.refitTimer = null
      if (this.disposed || this.wc.isDestroyed() || !this.lastRect) return
      this.applyEmulation()
      const b = this.view.getBounds()
      this.view.setBounds({ ...b, width: Math.max(1, b.width - 1) })
      this.view.setBounds(b)
      this.wc.invalidate()
    }, 50)
  }

  /** Force a repaint of this pane (see ViewportManager.repaintAfterLayout). */
  invalidate(): void {
    if (!this.disposed && !this.wc.isDestroyed()) this.wc.invalidate()
  }

  /**
   * Device metrics via CDP (same mechanism as DevTools device mode): the page gets the
   * device's CSS viewport + DPR + mobile viewport semantics, and `scale` only shrinks
   * the rendered output to fit the on-screen cell. (webContents.enableDeviceEmulation's
   * `scale` shrinks the *layout viewport* instead, so innerWidth would be wrong.)
   */
  /**
   * Fit the device into the cell, scaling up as well as down so the page fills a large
   * (e.g. enlarged) pane. Capped at 3x so a phone in a huge cell stays readable.
   */
  static fitScale(d: { width: number; height: number }, rect: { width: number; height: number }): number {
    return Math.max(0.05, Math.min(rect.width / d.width, rect.height / d.height, 3))
  }

  private applyEmulation(_force = false): void {
    if (this.wc.isDestroyed()) return
    const d = this.device
    // Never emulate at 1x before the pane has been placed: a 1x surface larger than the
    // view paints outside it on macOS. Use the last cell (or a tiny scale) until layout.
    const scale = this.appliedScale > 0 ? this.appliedScale : this.lastRect ? Viewport.fitScale(d, this.lastRect) : 0.1
    void this.cdp
      .send('Emulation.setDeviceMetricsOverride', {
        width: d.width,
        height: d.height,
        deviceScaleFactor: d.deviceScaleFactor,
        mobile: d.mobile,
        scale,
        screenWidth: d.width,
        screenHeight: d.height,
        positionX: 0,
        positionY: 0,
        screenOrientation: d.width > d.height ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 }
      })
      .catch((err) => console.error(`[vp ${this.id}] device metrics failed:`, err))
  }

  /**
   * CDP Input.* coordinates are interpreted in the *scaled* widget space while device
   * metrics carry a fit `scale`, so automation multiplies page CSS px by this factor.
   */
  get inputScale(): number {
    return this.appliedScale > 0 ? this.appliedScale : 1
  }

  // ---------------------------------------------------------------- <select> lists

  private selectMenu: Menu | null = null

  /** Shows a page's <select> options over the control; resolves with the chosen index or null. */
  openSelectMenu(req: SelectMenuRequest): Promise<number | null> {
    this.closeSelectMenu()
    if (this.disposed || !this.visible || !req.items.length) return Promise.resolve(null)
    return new Promise((resolve) => {
      let chosen: number | null = null
      const text = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/&/g, '&&')
      const menu = Menu.buildFromTemplate(
        req.items.map((it) => {
          if (it.kind === 'separator') return { type: 'separator' as const }
          if (it.kind === 'group') return { label: text(it.label), enabled: false }
          return {
            label: (it.indent ? '    ' : '') + text(it.label),
            type: 'checkbox' as const,
            checked: it.index === req.selected,
            enabled: !it.disabled,
            click: () => (chosen = it.index)
          }
        })
      )
      this.selectMenu = menu
      const b = this.view.getBounds()
      const k = this.inputScale
      const current = req.items.findIndex((it) => it.kind === 'option' && it.index === req.selected)
      menu.popup({
        window: this.deps.window,
        x: Math.round(b.x + req.x * k),
        y: Math.round(b.y + (req.y + req.height / 2) * k) - MENU_ITEM_HEIGHT / 2,
        // Like Chrome on macOS: the current option lies over the control.
        positioningItem: Math.max(0, current),
        callback: () => {
          if (this.selectMenu === menu) this.selectMenu = null
          // `click` arrives after the menu has closed.
          setTimeout(() => resolve(chosen), 50)
        }
      })
    })
  }

  private closeSelectMenu(): void {
    this.selectMenu?.closePopup(this.deps.window)
    this.selectMenu = null
  }

  setFrameRate(fps: number): void {
    if (!this.wc.isDestroyed()) this.wc.setFrameRate(fps)
  }

  // ---------------------------------------------------------------- lifecycle

  touch(): void {
    this.lastActivityAt = Date.now()
  }

  async sleep(): Promise<void> {
    if (this.status === 'sleeping') return
    await this.cdp.send('Page.setWebLifecycleState', { state: 'frozen' }).catch(() => undefined)
    this.wc.setAudioMuted(true)
    this.view.setVisible(false)
    this.visible = false
    this.setStatus('sleeping')
  }

  async wake(): Promise<void> {
    if (this.status === 'crashed') {
      this.wc.reload()
      this.setStatus('loading')
      return
    }
    if (this.status !== 'sleeping') return
    await this.cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => undefined)
    this.wc.setAudioMuted(false)
    this.setStatus(this.wc.isLoading() ? 'loading' : 'ready')
    this.applyEmulation()
    if (this.lastRect) this.layout(this.lastRect)
  }

  private setStatus(s: ViewportStatus): void {
    if (this.status === s) return
    this.status = s
    this.deps.onChange()
  }

  // ---------------------------------------------------------------- navigation

  async navigate(target: { url?: string; action?: 'back' | 'forward' | 'reload' }, waitUntil: WaitUntil, timeoutMs: number): Promise<void> {
    const wc = this.wc
    if (process.env.MULTIVIEW_DEBUG) console.error(`[nav ${this.id.slice(0, 8)}] ${JSON.stringify(target)} ${waitUntil}`)
    const loaded = waitUntil === 'none' ? Promise.resolve() : this.waitForLoadEvent(waitUntil === 'domcontentloaded' ? 'dom-ready' : 'did-stop-loading', timeoutMs)
    if (target.url) {
      if (!isAllowedUrl(target.url)) throw new Error(`Blocked URL scheme: ${target.url}. Only http(s) and about: are allowed.`)
      wc.loadURL(target.url).catch(() => undefined) // failures surface via did-fail-load below
    } else if (target.action === 'back') wc.navigationHistory.goBack()
    else if (target.action === 'forward') wc.navigationHistory.goForward()
    else wc.reload()
    await loaded
    if (waitUntil === 'networkidle') await this.waitForNetworkIdle(500, timeoutMs)
  }

  private waitForLoadEvent(event: 'dom-ready' | 'did-stop-loading', timeoutMs: number): Promise<void> {
    const wc = this.wc
    return withTimeout(
      new Promise<void>((resolve, reject) => {
        const onFail = (_e: unknown, code: number, desc: string, url: string, isMainFrame: boolean) => {
          if (!isMainFrame || code === -3 /* ERR_ABORTED: superseded by redirect/new nav */) return
          cleanup()
          reject(new Error(`Navigation failed: ${desc} (${code}) ${url}`))
        }
        const onDone = () => {
          cleanup()
          resolve()
        }
        const cleanup = () => {
          wc.off(event as 'dom-ready', onDone)
          wc.off('did-fail-load', onFail)
        }
        wc.on(event as 'dom-ready', onDone)
        wc.on('did-fail-load', onFail)
      }),
      timeoutMs,
      'navigation'
    )
  }

  async waitForNetworkIdle(idleMs: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.inflight.size === 0 && Date.now() - this.lastNetworkActivity >= idleMs) return
      // Long-polling / websockets keep a request open forever: treat "only old requests" as idle.
      if (Date.now() - this.lastNetworkActivity >= idleMs * 4) return
      await sleep(100)
    }
    throw new Error(`Network did not go idle within ${timeoutMs} ms (${this.inflight.size} requests in flight)`)
  }

  // ---------------------------------------------------------------- data

  async clearData(): Promise<void> {
    await this.session.clearStorageData()
    await this.session.clearCache()
    await this.session.clearAuthCache()
    await this.session.clearHostResolverCache()
    this.console.clear()
    this.network.clear()
  }

  private async restoreLogin(login: LoginState): Promise<void> {
    await restoreCookies(this.session, login.cookies)
    if (!login.page) return
    const { origin } = login.page
    const { identifier } = await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: pageStorageScript(login.page) })
    // Once only: signing out later must not bring the old login back.
    const loaded = () => {
      if (!this.wc.getURL().startsWith(`${origin}/`)) return
      this.wc.off('dom-ready', loaded)
      void this.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => undefined)
    }
    this.wc.on('dom-ready', loaded)
  }

  /** `everything` = for a move to another partition; otherwise only what Chromium drops at exit. */
  async readLogin(everything = false): Promise<{ state: LoginState; databases: number }> {
    const cookies = await this.session.cookies.get(everything ? {} : { session: true })
    let state: LoginState = { cookies }
    let databases = 0
    // Only a loaded page can answer: not a frozen, crashed or blank one.
    if (/^https?:/.test(this.wc.getURL())) {
      const page = this.status !== 'ready' ? null : await withTimeout(this.wc.executeJavaScript(READ_PAGE_STORAGE), 2000, 'Reading page storage').catch(() => null)
      if (page) {
        state = { cookies, page: { origin: page.origin, session: page.session, ...(everything ? { local: page.local } : {}) } }
        databases = page.databases
      } else if (everything) throw new Error('The page did not answer, so its login could not be copied. Wait until it has loaded and try again.')
    }
    return { state, databases }
  }

  /** Force cookies + DOM storage to disk (Chromium otherwise flushes lazily, ~30 s). */
  async flush(): Promise<void> {
    if (!this.settings.persistent) return
    this.session.flushStorageData()
    await this.session.cookies.flushStore().catch(() => undefined)
  }

  summary(memoryMB?: number): ViewportSummary {
    const destroyed = this.wc.isDestroyed()
    return {
      id: this.id,
      partition: this.partition,
      settings: { ...this.settings, proxy: this.settings.proxy ? { ...this.settings.proxy, password: this.settings.proxy.password ? '••••' : undefined } : null },
      url: destroyed ? '' : this.wc.getURL(),
      title: destroyed ? '' : this.wc.getTitle(),
      status: this.status,
      visible: this.visible,
      broadcastGroup: this.broadcastGroup,
      lastActivityAt: this.lastActivityAt,
      memoryMB
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.closeSelectMenu()
    this.cdp.detach()
    try {
      this.deps.window.contentView.removeChildView(this.view)
    } catch {
      /* window already gone */
    }
    if (!this.wc.isDestroyed()) this.wc.close()
  }
}

export function isAllowedUrl(url: string): boolean {
  try {
    return ALLOWED_NAV_SCHEMES.has(new URL(url).protocol)
  } catch {
    return false
  }
}
