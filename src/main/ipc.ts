import { clipboard, dialog, ipcMain, screen, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { IPC, type CellRect, type DeviceKey, type DevicePlatform, type DisplayInfo, type McpActivity, type TouchPhase, type ViewportSettings, type WindowAction } from '../shared/types'
import type { ViewportManager, CreateViewportInput } from './viewports/ViewportManager'
import type { DeviceManager } from './devices/DeviceManager'
import { APP_EXTENSIONS } from './devices/appFile'
import type { McpHost } from './mcp/McpHost'
import { loadOrCreateToken } from './config'

/**
 * Shell (React UI) <-> main IPC. Only the shell window's own WebContents may call these:
 * a page loaded inside a viewport can never reach the manager, even if it found a way
 * to send IPC (it has no preload API for it anyway).
 */
export function registerShellIpc(win: BrowserWindow, manager: ViewportManager, devices: DeviceManager, mcp: McpHost, tokenRef: { token: string }): (a: McpActivity) => void {
  const guard =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (e: IpcMainInvokeEvent, ...args: A): R => {
      if (e.sender !== win.webContents) throw new Error('IPC from unexpected sender')
      return fn(...args)
    }

  ipcMain.handle(IPC.listViewports, guard(() => manager.list()))
  ipcMain.handle(IPC.listPresets, guard(() => manager.presets))
  ipcMain.handle(IPC.createViewport, guard(async (input: CreateViewportInput) => (await manager.create(input)).summary()))
  ipcMain.handle(IPC.destroyViewport, guard((id: string, purge: boolean) => manager.destroy(id, purge)))
  ipcMain.handle(IPC.savedViewports, guard(() => manager.saved()))
  ipcMain.handle(IPC.reopenViewport, guard(async (id: string) => (await manager.reopen(id)).summary()))
  ipcMain.handle(IPC.forgetViewport, guard((id: string) => manager.forget(id)))
  ipcMain.handle(IPC.keepLogin, guard((id: string) => manager.keepLogin(id)))
  ipcMain.handle(
    IPC.updateViewport,
    guard(async (id: string, patch: Partial<ViewportSettings> & { presetId?: string }) => {
      const { presetId, ...rest } = patch
      if (presetId) rest.device = manager.resolveDevice(presetId)
      // The UI only ever sees a masked password; keep the stored one unless a new one is typed.
      if (rest.proxy?.password === '••••') rest.proxy = { ...rest.proxy, password: manager.get(id).settings.proxy?.password }
      return (await manager.update(id, rest)).summary()
    })
  )
  ipcMain.handle(
    IPC.navigate,
    guard((id: string, url: string) => {
      const normalised = /^[a-z]+:/i.test(url) ? url : `https://${url}`
      return manager.withViewport(id, (vp) => vp.navigate({ url: normalised }, 'none', 30_000))
    })
  )
  ipcMain.handle(IPC.history, guard((id: string, action: 'back' | 'forward' | 'reload') => manager.withViewport(id, (vp) => vp.navigate({ action }, 'none', 30_000))))
  ipcMain.handle(IPC.setLayout, guard((rects: CellRect[]) => manager.layout(rects)))
  ipcMain.handle(IPC.resizeWindow, guard((dw: number, dh: number) => resizeWindow(win, dw, dh)))
  ipcMain.handle(IPC.windowAction, guard((action: WindowAction) => windowAction(win, action)))
  ipcMain.handle(IPC.listDisplays, guard(() => listDisplays(win)))
  ipcMain.handle(IPC.setFocus, guard((id: string) => manager.focus(id)))
  ipcMain.handle(
    IPC.pickCameraImage,
    guard(async () => {
      const picked = await dialog.showOpenDialog(win, { title: 'Picture for the test camera', properties: ['openFile'], filters: [{ name: 'Picture', extensions: ['png', 'jpg', 'jpeg'] }] })
      return picked.canceled ? null : (picked.filePaths[0] ?? null)
    })
  )
  ipcMain.handle(IPC.reorder, guard((ids: string[]) => manager.reorder(ids)))
  ipcMain.handle(IPC.setBroadcast, guard((ids: string[], mirroring: boolean) => manager.setBroadcast(ids, mirroring)))
  ipcMain.handle(IPC.setSleep, guard((id: string, asleep: boolean) => (asleep ? manager.get(id).sleep() : manager.withViewport(id, async () => undefined))))
  ipcMain.handle(IPC.clearData, guard((id: string) => manager.withViewport(id, (vp) => vp.clearData())))
  ipcMain.handle(IPC.openDevTools, guard((id: string) => manager.get(id).wc.openDevTools({ mode: 'detach' })))
  ipcMain.handle(IPC.mcpStatus, guard(() => mcp.status(preview(tokenRef.token))))
  ipcMain.handle(
    IPC.mcpRotateToken,
    guard(async () => {
      tokenRef.token = await loadOrCreateToken(true)
      mcp.setToken(tokenRef.token)
      return mcp.status(preview(tokenRef.token))
    })
  )
  ipcMain.handle(IPC.mcpCopyToken, guard(() => clipboard.writeText(tokenRef.token)))

  ipcMain.handle(IPC.deviceTargets, guard(() => devices.targets()))
  ipcMain.handle(IPC.listDevices, guard(() => devices.list()))
  ipcMain.handle(IPC.openDevice, guard((id: string) => devices.open(id)))
  ipcMain.handle(IPC.closeDevice, guard((id: string) => devices.close(id)))
  ipcMain.handle(IPC.deviceStream, guard((id: string, on: boolean) => devices.setStreaming(id, on)))
  ipcMain.handle(IPC.deviceTouch, guard((id: string, phase: TouchPhase, x: number, y: number) => devices.live(id).touch(phase, x, y)))
  ipcMain.handle(IPC.deviceType, guard((id: string, text: string) => devices.withDevice(id, (d) => d.type(text))))
  ipcMain.handle(IPC.devicePress, guard((id: string, key: DeviceKey) => devices.withDevice(id, (d) => d.press(key))))
  ipcMain.handle(
    IPC.deviceOpenUrl,
    guard((id: string, url: string) => devices.withDevice(id, (d) => d.openUrl(/^[a-z][\w+.-]*:\/\//i.test(url) ? url : `${/^(localhost|127\.|10\.|192\.168\.)/.test(url) ? 'http' : 'https'}://${url}`)))
  )
  const pickApp = async (platforms: DevicePlatform[]): Promise<string | null> => {
    const picked = await dialog.showOpenDialog(win, {
      title: 'Open an app file',
      properties: ['openFile'],
      filters: [{ name: platforms.length > 1 ? 'Android and iOS apps' : platforms[0] === 'ios' ? 'iOS Simulator app' : 'Android app', extensions: [...platforms.flatMap((p) => APP_EXTENSIONS[p]), ...(platforms.includes('android') ? ['aab'] : [])] }]
    })
    return picked.canceled ? null : (picked.filePaths[0] ?? null)
  }
  ipcMain.handle(
    IPC.pickAppFile,
    guard(async () => {
      const path = await pickApp(['android', 'ios'])
      return path && devices.inspectApp(path)
    })
  )
  ipcMain.handle(
    IPC.deviceInstall,
    guard(async (id: string, given?: string) => {
      const path = given ?? (await pickApp([devices.list().find((d) => d.id === id)?.platform ?? 'android']))
      if (path) await devices.installApp(id, path)
    })
  )
  devices.on('changed', (list) => {
    if (!win.isDestroyed()) win.webContents.send(IPC.devicesChanged, list)
  })
  devices.on('frame', (id, frame) => {
    if (!win.isDestroyed()) win.webContents.send(IPC.deviceFrame, id, frame)
  })

  manager.on('changed', (list) => {
    if (!win.isDestroyed()) win.webContents.send(IPC.viewportsChanged, list)
  })
  return (a: McpActivity) => {
    if (!win.isDestroyed()) win.webContents.send(IPC.mcpActivity, a)
  }
}

const leaveFullScreen = (win: BrowserWindow) =>
  new Promise<void>((resolve) => {
    if (!win.isFullScreen()) return resolve()
    win.once('leave-full-screen', () => resolve())
    win.setFullScreen(false)
  })

function listDisplays(win: BrowserWindow): DisplayInfo[] {
  const current = screen.getDisplayMatching(win.getBounds()).id
  return screen.getAllDisplays().map((d, i) => ({ id: d.id, label: d.label || `display ${i + 1}`, current: d.id === current }))
}

async function windowAction(win: BrowserWindow, action: WindowAction): Promise<void> {
  if (action === 'fullscreen') return win.setFullScreen(!win.isFullScreen())
  await leaveFullScreen(win)
  if (action === 'fill') return win.setBounds(screen.getDisplayMatching(win.getBounds()).workArea)
  const target = screen.getAllDisplays().find((d) => d.id === action.display)
  if (!target) throw new Error('That display is no longer connected')
  // Same size, in the middle of the other display.
  const area = target.workArea
  const b = win.getBounds()
  const width = Math.min(b.width, area.width)
  const height = Math.min(b.height, area.height)
  win.setBounds({ x: Math.round(area.x + (area.width - width) / 2), y: Math.round(area.y + (area.height - height) / 2), width, height })
}

async function resizeWindow(win: BrowserWindow, dw: number, dh: number): Promise<void> {
  if (!Number.isFinite(dw) || !Number.isFinite(dh)) return
  // The sizes were measured in full screen: the caller measures again after this.
  if (win.isFullScreen()) return leaveFullScreen(win)
  const b = win.getBounds()
  const area = screen.getDisplayMatching(b).workArea
  const [minWidth = 0, minHeight = 0] = win.getMinimumSize()
  const width = Math.round(Math.min(area.width, Math.max(minWidth, b.width + dw)))
  const height = Math.round(Math.min(area.height, Math.max(minHeight, b.height + dh)))
  // Keep the top left corner, unless the window would then leave the screen.
  const x = Math.max(area.x, Math.min(b.x, area.x + area.width - width))
  const y = Math.max(area.y, Math.min(b.y, area.y + area.height - height))
  win.setBounds({ x, y, width, height })
}

const preview = (t: string) => `${t.slice(0, 4)}…${t.slice(-4)}`
