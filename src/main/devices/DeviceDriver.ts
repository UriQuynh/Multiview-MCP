import type { DeviceFrame, DeviceKey, TouchPhase } from '../../shared/types'

/** On-screen element. Coordinates are in device units (dp on Android, points on iOS). */
export interface UiNode {
  type: string
  label: string
  id?: string
  x: number
  y: number
  width: number
  height: number
  flags: string[]
}

export interface ScreenSize {
  /** Device units (dp / points): the coordinate space of every tap, swipe and UI node. */
  width: number
  height: number
  /** Physical pixels per unit. */
  scale: number
}

/**
 * One real device or simulator. The manager owns ordering and lifecycle; a driver only
 * talks to the platform's tools.
 */
export interface DeviceDriver {
  /** Resolves once the device accepts input. Attaches if it is already running. */
  start(): Promise<{ bootedByUs: boolean }>
  /** Only called for devices this app booted. */
  shutdown(): Promise<void>
  /** Release sockets and helpers; the device itself keeps running. */
  dispose(): void
  screenSize(): Promise<ScreenSize>
  /** Live picture; the returned function stops it. */
  stream(onFrame: (f: DeviceFrame) => void, onError: (err: Error) => void): () => void
  /** Live finger from the UI. x / y are fractions (0..1) of the screen. */
  touch(phase: TouchPhase, x: number, y: number): Promise<void>
  tap(x: number, y: number, holdMs: number): Promise<void>
  swipe(from: [number, number], to: [number, number], durationMs: number): Promise<void>
  type(text: string): Promise<void>
  press(key: DeviceKey): Promise<void>
  openUrl(url: string): Promise<void>
  /** `path`: an .apk, or a simulator .app. Updates the app if it is already there. */
  install(path: string): Promise<void>
  /** Starts an installed app afresh, by package name / bundle id. */
  launch(appId: string): Promise<void>
  /** PNG at full resolution. */
  screenshot(): Promise<Buffer>
  uiNodes(): Promise<UiNode[]>
}
