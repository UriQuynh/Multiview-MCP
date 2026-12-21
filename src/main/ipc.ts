import { clipboard, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { IPC, type CellRect, type McpActivity, type ViewportSettings } from '../shared/types'
import type { ViewportManager, CreateViewportInput } from './viewports/ViewportManager'
import type { McpHost } from './mcp/McpHost'
import { loadOrCreateToken } from './config'

/**
 * Shell (React UI) <-> main IPC. Only the shell window's own WebContents may call these:
 * a page loaded inside a viewport can never reach the manager, even if it found a way
 * to send IPC (it has no preload API for it anyway).
 */
export function registerShellIpc(win: BrowserWindow, manager: ViewportManager, mcp: McpHost, tokenRef: { token: string }): (a: McpActivity) => void {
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
  ipcMain.handle(IPC.setFocus, guard((id: string) => manager.focus(id)))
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

  manager.on('changed', (list) => {
    if (!win.isDestroyed()) win.webContents.send(IPC.viewportsChanged, list)
  })
  return (a: McpActivity) => {
    if (!win.isDestroyed()) win.webContents.send(IPC.mcpActivity, a)
  }
}

const preview = (t: string) => `${t.slice(0, 4)}…${t.slice(-4)}`
