import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'
import { IPC, type CellRect, type DeviceFrame, type DeviceSummary, type McpActivity, type McpStatus, type ViewportSummary } from '../shared/types'
import type { ShellApi } from './shell.d'

// Narrow, typed API. No raw ipcRenderer is exposed to the shell renderer.
const api: ShellApi = {
  listViewports: () => ipcRenderer.invoke(IPC.listViewports),
  listPresets: () => ipcRenderer.invoke(IPC.listPresets),
  createViewport: (input) => ipcRenderer.invoke(IPC.createViewport, input),
  destroyViewport: (id, purge) => ipcRenderer.invoke(IPC.destroyViewport, id, purge),
  savedViewports: () => ipcRenderer.invoke(IPC.savedViewports),
  reopenViewport: (id) => ipcRenderer.invoke(IPC.reopenViewport, id),
  forgetViewport: (id) => ipcRenderer.invoke(IPC.forgetViewport, id),
  keepLogin: (id) => ipcRenderer.invoke(IPC.keepLogin, id),
  updateViewport: (id, patch) => ipcRenderer.invoke(IPC.updateViewport, id, patch),
  navigate: (id, url) => ipcRenderer.invoke(IPC.navigate, id, url),
  history: (id, action) => ipcRenderer.invoke(IPC.history, id, action),
  setLayout: (rects: CellRect[]) => {
    // getBoundingClientRect is in CSS px; views are positioned in DIPs.
    const z = webFrame.getZoomFactor()
    const scaled = z === 1 ? rects : rects.map((r) => ({ ...r, x: r.x * z, y: r.y * z, width: r.width * z, height: r.height * z }))
    return ipcRenderer.invoke(IPC.setLayout, scaled)
  },
  resizeWindow: (dw, dh) => ipcRenderer.invoke(IPC.resizeWindow, dw * webFrame.getZoomFactor(), dh * webFrame.getZoomFactor()),
  windowAction: (action) => ipcRenderer.invoke(IPC.windowAction, action),
  listDisplays: () => ipcRenderer.invoke(IPC.listDisplays),
  setFocus: (id) => ipcRenderer.invoke(IPC.setFocus, id),
  pickCameraImage: () => ipcRenderer.invoke(IPC.pickCameraImage),
  reorder: (ids) => ipcRenderer.invoke(IPC.reorder, ids),
  setBroadcast: (ids, mirroring) => ipcRenderer.invoke(IPC.setBroadcast, ids, mirroring),
  setSleep: (id, asleep) => ipcRenderer.invoke(IPC.setSleep, id, asleep),
  clearData: (id) => ipcRenderer.invoke(IPC.clearData, id),
  openDevTools: (id) => ipcRenderer.invoke(IPC.openDevTools, id),
  mcpStatus: () => ipcRenderer.invoke(IPC.mcpStatus),
  rotateToken: () => ipcRenderer.invoke(IPC.mcpRotateToken),
  copyToken: () => ipcRenderer.invoke(IPC.mcpCopyToken),
  deviceTargets: () => ipcRenderer.invoke(IPC.deviceTargets),
  listDevices: () => ipcRenderer.invoke(IPC.listDevices),
  openDevice: (id) => ipcRenderer.invoke(IPC.openDevice, id),
  closeDevice: (id) => ipcRenderer.invoke(IPC.closeDevice, id),
  deviceStream: (id, on) => ipcRenderer.invoke(IPC.deviceStream, id, on),
  deviceTouch: (id, phase, x, y) => ipcRenderer.invoke(IPC.deviceTouch, id, phase, x, y),
  deviceType: (id, text) => ipcRenderer.invoke(IPC.deviceType, id, text),
  devicePress: (id, key) => ipcRenderer.invoke(IPC.devicePress, id, key),
  deviceOpenUrl: (id, url) => ipcRenderer.invoke(IPC.deviceOpenUrl, id, url),
  pickAppFile: () => ipcRenderer.invoke(IPC.pickAppFile),
  deviceInstall: (id, file) => ipcRenderer.invoke(IPC.deviceInstall, id, typeof file === 'string' || !file ? file : webUtils.getPathForFile(file)),
  onDevicesChanged: (cb: (list: DeviceSummary[]) => void) => {
    const l = (_e: unknown, list: DeviceSummary[]) => cb(list)
    ipcRenderer.on(IPC.devicesChanged, l)
    return () => void ipcRenderer.off(IPC.devicesChanged, l)
  },
  onDeviceFrame: (cb: (id: string, frame: DeviceFrame) => void) => {
    const l = (_e: unknown, id: string, frame: DeviceFrame) => cb(id, frame)
    ipcRenderer.on(IPC.deviceFrame, l)
    return () => void ipcRenderer.off(IPC.deviceFrame, l)
  },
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
