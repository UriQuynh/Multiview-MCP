import { contextBridge, ipcRenderer, webFrame } from 'electron'
import { IPC, type CellRect, type McpActivity, type McpStatus, type ViewportSummary } from '../shared/types'
import type { ShellApi } from './shell.d'

// Narrow, typed API. No raw ipcRenderer is exposed to the shell renderer.
const api: ShellApi = {
  listViewports: () => ipcRenderer.invoke(IPC.listViewports),
  listPresets: () => ipcRenderer.invoke(IPC.listPresets),
  createViewport: (input) => ipcRenderer.invoke(IPC.createViewport, input),
  destroyViewport: (id, purge) => ipcRenderer.invoke(IPC.destroyViewport, id, purge),
  updateViewport: (id, patch) => ipcRenderer.invoke(IPC.updateViewport, id, patch),
  navigate: (id, url) => ipcRenderer.invoke(IPC.navigate, id, url),
  history: (id, action) => ipcRenderer.invoke(IPC.history, id, action),
  setLayout: (rects: CellRect[]) => {
    // getBoundingClientRect is in CSS px; views are positioned in DIPs.
    const z = webFrame.getZoomFactor()
    const scaled = z === 1 ? rects : rects.map((r) => ({ ...r, x: r.x * z, y: r.y * z, width: r.width * z, height: r.height * z }))
    return ipcRenderer.invoke(IPC.setLayout, scaled)
  },
  setFocus: (id) => ipcRenderer.invoke(IPC.setFocus, id),
  reorder: (ids) => ipcRenderer.invoke(IPC.reorder, ids),
  setBroadcast: (ids, mirroring) => ipcRenderer.invoke(IPC.setBroadcast, ids, mirroring),
  setSleep: (id, asleep) => ipcRenderer.invoke(IPC.setSleep, id, asleep),
  clearData: (id) => ipcRenderer.invoke(IPC.clearData, id),
  openDevTools: (id) => ipcRenderer.invoke(IPC.openDevTools, id),
  mcpStatus: () => ipcRenderer.invoke(IPC.mcpStatus),
  rotateToken: () => ipcRenderer.invoke(IPC.mcpRotateToken),
  copyToken: () => ipcRenderer.invoke(IPC.mcpCopyToken),
  onViewportsChanged: (cb: (list: ViewportSummary[]) => void) => {
    const l = (_e: unknown, list: ViewportSummary[]) => cb(list)
    ipcRenderer.on(IPC.viewportsChanged, l)
    return () => void ipcRenderer.off(IPC.viewportsChanged, l)
  },
  onMcpActivity: (cb: (a: McpActivity) => void) => {
    const l = (_e: unknown, a: McpActivity) => cb(a)
    ipcRenderer.on(IPC.mcpActivity, l)
    return () => void ipcRenderer.off(IPC.mcpActivity, l)
  }
}
export type { McpStatus }

contextBridge.exposeInMainWorld('shellApi', api)
