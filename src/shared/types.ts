// Types shared by main, preload and renderer. Keep this file free of Node/Electron imports.

export type DeviceClass = 'mobile' | 'tablet' | 'desktop'

export interface UserAgentBrand {
  brand: string
  version: string
}

/** Mirrors CDP Emulation.UserAgentMetadata (Client Hints). */
export interface ClientHints {
  platform: string
  platformVersion: string
  architecture: string
  model: string
  mobile: boolean
  brands?: UserAgentBrand[]
  fullVersionList?: UserAgentBrand[]
}

export interface DeviceProfile {
  /** Preset id, or "custom". */
  presetId: string
  label: string
  deviceClass: DeviceClass
  width: number
  height: number
  deviceScaleFactor: number
  mobile: boolean
  touch: boolean
  userAgent: string
  clientHints?: ClientHints
}

export interface ProxyConfig {
  /** e.g. "http://host:port", "socks5://host:port". Empty / undefined = direct. */
  url: string
  username?: string
  password?: string
  /** Comma separated bypass list, e.g. "localhost,127.0.0.1,*.internal". */
  bypass?: string
}

export interface ViewportSettings {
  name: string
  /** true => persist:session_<uuid> (survives restarts); false => in-memory partition. */
  persistent: boolean
  device: DeviceProfile
  proxy?: ProxyConfig | null
  extraHeaders?: Record<string, string>
  timezone?: string
  locale?: string
  /** CDP CPU throttling rate (1 = none, 4 = 4x slower). */
  cpuThrottle?: number
  startUrl?: string
  /** Role tag used by parallel flows, e.g. "admin", "staff", "customer". */
  role?: string
}

export type ViewportStatus = 'loading' | 'ready' | 'sleeping' | 'crashed'

export interface ViewportSummary {
  id: string
  partition: string
  settings: ViewportSettings
  url: string
  title: string
  status: ViewportStatus
  visible: boolean
  broadcastGroup: boolean
  lastActivityAt: number
  memoryMB?: number
}

/** Rectangle (in window DIP coordinates) of the area a viewport may occupy. */
export interface CellRect {
  id: string
  x: number
  y: number
  width: number
  height: number
  /** False if the cell is clipped by the canvas (scrolled out, modal open, ...). */
  visible: boolean
}

export interface McpStatus {
  httpUrl: string | null
  sseUrl: string | null
  tokenPreview: string | null
  stdio: boolean
  activeSessions: number
  bindHost: string
}

export type BroadcastEvent =
  | { kind: 'scroll'; xRatio: number; yRatio: number }
  | { kind: 'click'; selector: string; xRatio: number; yRatio: number }
  | { kind: 'navigate'; url: string }

/** IPC channel names, shared to avoid typos between processes. */
export const IPC = {
  listViewports: 'vp:list',
  createViewport: 'vp:create',
  destroyViewport: 'vp:destroy',
  updateViewport: 'vp:update',
  navigate: 'vp:navigate',
  history: 'vp:history',
  setLayout: 'vp:layout',
  setFocus: 'vp:focus',
  reorder: 'vp:reorder',
  setBroadcast: 'vp:broadcast',
  setSleep: 'vp:sleep',
  clearData: 'vp:clear-data',
  openDevTools: 'vp:devtools',
  listPresets: 'presets:list',
  mcpStatus: 'mcp:status',
  mcpRotateToken: 'mcp:rotate-token',
  mcpCopyToken: 'mcp:copy-token',
  // main -> shell
  viewportsChanged: 'vp:changed',
  mcpActivity: 'mcp:activity',
  // viewport preload -> main
  mirrorEvent: 'mirror:event',
  // main -> viewport preload
  mirrorEnable: 'mirror:enable'
} as const

export interface McpActivity {
  at: number
  tool: string
  viewportId?: string
  ok: boolean
  ms: number
  error?: string
}
