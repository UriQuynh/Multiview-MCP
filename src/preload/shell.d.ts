import type { AppFileInfo, CellRect, DeviceFrame, DeviceKey, DeviceProfile, DeviceSummary, DeviceTargets, DisplayInfo, McpActivity, McpStatus, ProxyConfig, SavedViewport, TouchPhase, ViewportSettings, ViewportSummary, WindowAction } from '../shared/types'

export interface CreateViewportRequest {
  name?: string
  presetId?: string
  persistent?: boolean
  startUrl?: string
  role?: string
  proxy?: ProxyConfig | null
}

export interface ShellApi {
  listViewports(): Promise<ViewportSummary[]>
  listPresets(): Promise<DeviceProfile[]>
  createViewport(input: CreateViewportRequest): Promise<ViewportSummary>
  destroyViewport(id: string, purge: boolean): Promise<void>
  /** Closed panes that can be reopened still signed in, newest first. */
  savedViewports(): Promise<SavedViewport[]>
  reopenViewport(id: string): Promise<ViewportSummary>
  /** Wipes a closed pane's login for good. */
  forgetViewport(id: string): Promise<void>
  /** Turns a temporary pane into a saved one, still signed in. `complete` is false if the site keeps data that could not be moved. */
  keepLogin(id: string): Promise<{ complete: boolean }>
  updateViewport(id: string, patch: Partial<ViewportSettings> & { presetId?: string }): Promise<ViewportSummary>
  navigate(id: string, url: string): Promise<void>
  history(id: string, action: 'back' | 'forward' | 'reload'): Promise<void>
  setLayout(rects: CellRect[]): Promise<void>
  /** Make the app window larger or smaller by this much, within its screen. */
  resizeWindow(dw: number, dh: number): Promise<void>
  windowAction(action: WindowAction): Promise<void>
  listDisplays(): Promise<DisplayInfo[]>
  setFocus(id: string): Promise<void>
  /** Asks for a PNG / JPEG; null if cancelled. */
  pickCameraImage(): Promise<string | null>
  /** New pane order (ids); unknown ids are ignored, missing ones keep their place at the end. */
  reorder(ids: string[]): Promise<void>
  setBroadcast(ids: string[], mirroring: boolean): Promise<void>
  setSleep(id: string, asleep: boolean): Promise<void>
  clearData(id: string): Promise<void>
  openDevTools(id: string): Promise<void>
  mcpStatus(): Promise<McpStatus>
  rotateToken(): Promise<McpStatus>
  copyToken(): Promise<void>
  deviceTargets(): Promise<DeviceTargets>
  listDevices(): Promise<DeviceSummary[]>
  openDevice(id: string): Promise<DeviceSummary>
  closeDevice(id: string): Promise<{ shutDown: boolean }>
  /** Turn a device's picture on while its pane is on screen. */
  deviceStream(id: string, on: boolean): Promise<void>
  /** x / y are fractions (0..1) of the device screen. */
  deviceTouch(id: string, phase: TouchPhase, x: number, y: number): Promise<void>
  deviceType(id: string, text: string): Promise<void>
  devicePress(id: string, key: DeviceKey): Promise<void>
  deviceOpenUrl(id: string, url: string): Promise<void>
  /** Asks for an app file; null if cancelled, an error if no device could run it. */
  pickAppFile(): Promise<AppFileInfo | null>
  /** Installs and starts an app: from a path, a dropped file, or (without `file`) one the person picks. Progress is in the device's `install`. */
  deviceInstall(id: string, file?: string | File): Promise<void>
  onDevicesChanged(cb: (list: DeviceSummary[]) => void): () => void
  onDeviceFrame(cb: (id: string, frame: DeviceFrame) => void): () => void
  onViewportsChanged(cb: (list: ViewportSummary[]) => void): () => void
  onMcpActivity(cb: (a: McpActivity) => void): () => void
}

declare global {
  interface Window {
    shellApi: ShellApi
  }
}
