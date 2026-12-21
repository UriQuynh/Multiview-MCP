import type { CellRect, DeviceProfile, McpActivity, McpStatus, ProxyConfig, ViewportSettings, ViewportSummary } from '../shared/types'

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
  updateViewport(id: string, patch: Partial<ViewportSettings> & { presetId?: string }): Promise<ViewportSummary>
  navigate(id: string, url: string): Promise<void>
  history(id: string, action: 'back' | 'forward' | 'reload'): Promise<void>
  setLayout(rects: CellRect[]): Promise<void>
  setFocus(id: string): Promise<void>
  /** New pane order (ids); unknown ids are ignored, missing ones keep their place at the end. */
  reorder(ids: string[]): Promise<void>
  setBroadcast(ids: string[], mirroring: boolean): Promise<void>
  setSleep(id: string, asleep: boolean): Promise<void>
  clearData(id: string): Promise<void>
  openDevTools(id: string): Promise<void>
  mcpStatus(): Promise<McpStatus>
  rotateToken(): Promise<McpStatus>
  copyToken(): Promise<void>
  onViewportsChanged(cb: (list: ViewportSummary[]) => void): () => void
  onMcpActivity(cb: (a: McpActivity) => void): () => void
}

declare global {
  interface Window {
    shellApi: ShellApi
  }
}
