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

export interface GeoPoint {
  latitude: number
  longitude: number
  /** Metres. */
  accuracy: number
}

/** 'test' = a picture or test pattern, 'computer' = this computer's own camera. */
export type CameraMode = 'off' | 'test' | 'computer'

export interface ViewportSettings {
  name: string
  /** true => persist:session_<uuid> (survives restarts); false => in-memory partition. */
  persistent: boolean
  device: DeviceProfile
  proxy?: ProxyConfig | null
  extraHeaders?: Record<string, string>
  timezone?: string
  locale?: string
  /** Position the page gets when it asks for one. Missing = the page is refused. */
  location?: GeoPoint | null
  /** Missing = 'off': the page is refused. */
  camera?: CameraMode
  /** PNG / JPEG file the test camera shows. Missing = a test pattern. */
  cameraImage?: string | null
  /** CDP CPU throttling rate (1 = none, 4 = 4x slower). */
  cpuThrottle?: number
  startUrl?: string
  /** Role tag used by parallel flows, e.g. "admin", "staff", "customer". */
  role?: string
}

/** A closed pane whose login is still on this computer. */
export interface SavedViewport {
  id: string
  name: string
  role?: string
  /** Page it reopens on. */
  url: string
  device: string
  closedAt: string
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

export interface DisplayInfo {
  id: number
  label: string
  /** The app window is on this one. */
  current: boolean
}

export type WindowAction = 'fullscreen' | 'fill' | { display: number }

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

export type SelectMenuItem =
  | { kind: 'separator' }
  | { kind: 'group'; label: string }
  | { kind: 'option'; label: string; index: number; disabled: boolean; indent: boolean }

/** A <select> to open: its place in the pane's device px (before the fit scale) and its options. */
export interface SelectMenuRequest {
  x: number
  y: number
  height: number
  selected: number
  items: SelectMenuItem[]
}

// ---------------------------------------------------------------- devices (emulators, simulators)

export type DevicePlatform = 'android' | 'ios'

/** A device this computer can open: an AVD, a connected Android device or an iOS Simulator. */
export interface DeviceTarget {
  /** Stable id, also the pane id: "android:<avd>", "android-usb:<serial>" or "ios:<udid>". */
  id: string
  platform: DevicePlatform
  name: string
  /** e.g. "Android 16" or "iOS 26.5". */
  os: string
  /** Real hardware rather than an emulator / simulator. */
  physical: boolean
  running: boolean
  open: boolean
}

/** An .apk or iOS app the person picked, already checked to be one a device can run. */
export interface AppFileInfo {
  platform: DevicePlatform
  path: string
  /** The app's own name, e.g. "Notes". */
  name: string
}

export interface DeviceTargets {
  targets: DeviceTarget[]
  /** Why a platform has nothing to offer, e.g. "Xcode is not installed". */
  problems: string[]
}

export type DeviceStatus = 'booting' | 'ready' | 'error'

export interface DeviceSummary {
  id: string
  platform: DevicePlatform
  name: string
  os: string
  physical: boolean
  status: DeviceStatus
  error?: string
  /** Started by this app, so closing the pane shuts it down. */
  bootedByUs: boolean
  /** Progress or outcome of the latest app installation. */
  install?: { state: 'busy' | 'done' | 'failed'; text: string }
  /** Screen size in dp / points, once known. */
  screen?: { width: number; height: number }
}

export type DeviceFrame =
  | { codec: 'h264'; key: boolean; data: Uint8Array }
  /** `rotation`: quarter turns counterclockwise that put the picture upright. Image is a PNG or JPEG, rgba is raw. */
  | { codec: 'image'; data: Uint8Array; rotation: number }
  | { codec: 'rgba'; width: number; height: number; rotation: number; data: Uint8Array }

export type TouchPhase = 'down' | 'move' | 'up'

export const DEVICE_KEYS = ['home', 'back', 'recents', 'enter', 'backspace', 'tab', 'escape', 'up', 'down', 'left', 'right', 'power', 'volume_up', 'volume_down', 'rotate'] as const
export type DeviceKey = (typeof DEVICE_KEYS)[number]

/** IPC channel names, shared to avoid typos between processes. */
export const IPC = {
  listViewports: 'vp:list',
  createViewport: 'vp:create',
  destroyViewport: 'vp:destroy',
  savedViewports: 'vp:saved',
  reopenViewport: 'vp:reopen',
  forgetViewport: 'vp:forget',
  keepLogin: 'vp:keep-login',
  updateViewport: 'vp:update',
  navigate: 'vp:navigate',
  history: 'vp:history',
  setLayout: 'vp:layout',
  resizeWindow: 'win:resize',
  windowAction: 'win:action',
  listDisplays: 'win:displays',
  setFocus: 'vp:focus',
  pickCameraImage: 'vp:pick-camera-image',
  reorder: 'vp:reorder',
  setBroadcast: 'vp:broadcast',
  setSleep: 'vp:sleep',
  clearData: 'vp:clear-data',
  openDevTools: 'vp:devtools',
  listPresets: 'presets:list',
  mcpStatus: 'mcp:status',
  mcpRotateToken: 'mcp:rotate-token',
  mcpCopyToken: 'mcp:copy-token',
  deviceTargets: 'dev:targets',
  listDevices: 'dev:list',
  openDevice: 'dev:open',
  closeDevice: 'dev:close',
  deviceStream: 'dev:stream',
  deviceTouch: 'dev:touch',
  deviceType: 'dev:type',
  devicePress: 'dev:press',
  deviceOpenUrl: 'dev:open-url',
  pickAppFile: 'dev:pick-app',
  deviceInstall: 'dev:install',
  // main -> shell
  devicesChanged: 'dev:changed',
  deviceFrame: 'dev:frame',
  viewportsChanged: 'vp:changed',
  mcpActivity: 'mcp:activity',
  // viewport preload -> main
  mirrorEvent: 'mirror:event',
  // main -> viewport preload
  mirrorEnable: 'mirror:enable',
  /** viewport preload -> main: show a <select>'s options, answer the chosen index or null */
  selectMenu: 'select:menu'
} as const

export interface McpActivity {
  at: number
  tool: string
  viewportId?: string
  ok: boolean
  ms: number
  error?: string
}
