import { app, BrowserWindow, shell } from 'electron'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { loadConfig, loadOrCreateToken, paths } from './config'
import { CredentialStore } from './credentials/CredentialStore'
import { LoginStateStore } from './viewports/loginState'
import { SessionPartitionStore } from './viewports/SessionPartitionStore'
import { ViewportManager } from './viewports/ViewportManager'
import { ParallelFlowRunner } from './viewports/ParallelFlowRunner'
import { DeviceManager } from './devices/DeviceManager'
import { McpHost } from './mcp/McpHost'
import { registerShellIpc } from './ipc'
import { discoverEndpoint, runStdioBridge } from '../bridge/bridge'
import type { McpActivity } from '../shared/types'

const STDIO_MODE = process.argv.includes('--mcp-stdio')

// In stdio mode stdout carries MCP frames only: route all logging to stderr.
if (STDIO_MODE) {
  console.log = console.error
  console.info = console.error
  console.warn = console.error
}

// For automated tests: run the whole app without showing a window or Dock icon.
const HIDDEN = process.env.MULTIVIEW_HIDDEN === '1'
if (HIDDEN) app.dock?.hide()

// Allow side-by-side instances (CI, multiple workspaces) with separate profile roots.
if (process.env.MULTIVIEW_USER_DATA) app.setPath('userData', process.env.MULTIVIEW_USER_DATA)

/**
 * One app instance per userData directory. A second instance would open the same
 * persist: partitions and corrupt LevelDB / SQLite stores, so it either exits or, in
 * stdio mode, becomes a thin bridge to the instance that is already running.
 */
const gotLock = app.requestSingleInstanceLock()

if (!gotLock) {
  if (STDIO_MODE) {
    app.dock?.hide()
    app
      .whenReady()
      .then(() => runStdioBridge(discoverEndpoint(app.getPath('userData'))))
      .catch((err) => {
        console.error('[stdio] bridge failed:', err)
        app.exit(1)
      })
    process.stdin.on('close', () => app.exit(0))
  } else {
    app.quit()
  }
} else {
  void main()
}

async function main(): Promise<void> {
  let win: BrowserWindow | null = null
  let manager: ViewportManager | null = null
  let mcp: McpHost | null = null

  app.on('second-instance', () => {
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })

  await app.whenReady()
  mkdirSync(paths.uploads, { recursive: true })
  const cfg = await loadConfig()
  const tokenRef = { token: await loadOrCreateToken() }

  win = new BrowserWindow({
    width: 1680,
    height: 1020,
    // Narrow enough to wrap a single phone; the toolbar then takes several lines.
    minWidth: 420,
    minHeight: 480,
    title: 'Multiview MCP Workspace',
    show: !HIDDEN,
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: join(__dirname, '../preload/shell.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: !HIDDEN
    }
  })
  // The shell never navigates away or opens windows; external links go to the OS browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())

  const store = new SessionPartitionStore(paths.profiles)
  manager = new ViewportManager(win, store, new LoginStateStore(paths.logins), cfg, join(__dirname, '../preload/viewport.js'))
  const flows = new ParallelFlowRunner(manager, { allowEvaluate: cfg.mcp.allowEvaluate })

  const devices = new DeviceManager()

  let pushActivity: (a: McpActivity) => void = () => undefined
  mcp = new McpHost(
    cfg,
    { manager, devices, flows, credentials: new CredentialStore(paths.credentials), config: cfg, uploadsDir: paths.uploads, onActivity: (a) => pushActivity(a) },
    tokenRef.token,
    paths.endpoint
  )
  pushActivity = registerShellIpc(win, manager, devices, mcp, tokenRef)

  if (process.env.ELECTRON_RENDERER_URL) await win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else await win.loadFile(join(__dirname, '../renderer/index.html'))

  await manager.restorePersisted()
  try {
    await mcp.startHttp()
  } catch (err) {
    console.error('[mcp] HTTP server failed to start:', err)
  }
  if (STDIO_MODE) {
    await mcp.startStdio()
    // Agent went away: shut down cleanly so partitions are flushed.
    process.stdin.on('close', () => app.quit())
  }

  let quitting = false
  app.on('before-quit', (e) => {
    if (quitting) return
    quitting = true
    e.preventDefault()
    void (async () => {
      await mcp?.stop().catch(() => undefined)
      // Logins first: an emulator can take a while to shut down.
      await manager?.flushAll().catch(() => undefined)
      await devices.disposeAll()
      manager?.disposeAll()
      app.quit()
    })()
  })
  app.on('window-all-closed', () => app.quit())
  // `kill` / Ctrl+C / service managers: go through the same graceful path.
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => app.quit())
}
