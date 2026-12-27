import { app, nativeImage, utilityProcess, type UtilityProcess } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DeviceFrame, DeviceKey, DeviceTarget, TouchPhase } from '../../shared/types'
import type { DeviceDriver, ScreenSize, UiNode } from './DeviceDriver'
import { run, runText, type RunOptions } from './exec'
import { COMMAND, KEY_USAGE, ownPasteButton, parseAxTree, strokesFor, toPanel, turnBitmap, turnsFor } from './iosInput'
import type { HelperEvent, HelperReply, HelperRequest, KeyStroke } from './iosHelperProtocol'
import { sleep } from '../util/serial'

const XCRUN = '/usr/bin/xcrun'
const simctl = (args: string[], opts?: RunOptions) => runText(XCRUN, ['simctl', ...args], opts)

interface SimctlDevice {
  udid: string
  name: string
  state: string
  isAvailable: boolean
  deviceTypeIdentifier?: string
}

const addonPath = () => join(app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'), 'node_modules/@expo/serve-sim/dist/native/serve-sim-native.node')

/** Why simulators cannot be opened here, or null if they can. */
export function iosProblem(): string | null {
  if (process.platform !== 'darwin') return 'iOS: simulators run on a Mac only.'
  if (process.arch !== 'arm64' || !existsSync(addonPath())) return 'iOS: simulator panes need a Mac with Apple silicon.'
  return null
}

export async function listIosTargets(): Promise<Omit<DeviceTarget, 'open'>[]> {
  const out = await simctl(['list', 'devices', '-j', 'available']).catch((err: Error) => {
    throw new Error(/unable to find utility|xcode-select|license/i.test(err.message) ? 'Xcode is not set up. Install it from the App Store and open it once.' : err.message)
  })
  const byRuntime = (JSON.parse(out) as { devices: Record<string, SimctlDevice[]> }).devices
  return Object.entries(byRuntime).flatMap(([runtime, devices]) => {
    const version = /SimRuntime\.iOS-([\d-]+)$/.exec(runtime)?.[1]
    if (!version) return []
    return devices
      .filter((d) => d.isAvailable)
      .map((d) => ({ id: `ios:${d.udid}`, platform: 'ios' as const, name: d.name, os: `iOS ${version.replace(/-/g, '.')}`, physical: false, running: d.state === 'Booted' }))
  })
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
type RequestBody = HelperRequest extends infer R ? (R extends HelperRequest ? Omit<R, 'id'> : never) : never

export class IosDriver implements DeviceDriver {
  private helper: UtilityProcess | null = null
  private pending = new Map<number, Pending>()
  private nextId = 1
  private scale = 3
  private panel = { width: 1, height: 1 }
  private turns = 0
  private finger = false
  private landscape = false
  private onFrame: ((jpeg: Uint8Array) => void) | null = null
  private onLost: ((err: Error) => void) | null = null

  constructor(private readonly udid: string) {}

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<{ bootedByUs: boolean }> {
    const running = (await listIosTargets()).find((t) => t.id === `ios:${this.udid}`)?.running ?? false
    // Boots without opening the Simulator app: the pane is the window.
    if (!running) {
      await simctl(['boot', this.udid], { timeoutMs: 120_000 }).catch((err: Error) => {
        if (!/current state: Boot(ed|ing)/.test(err.message)) throw err
      })
    }
    await simctl(['bootstatus', this.udid], { timeoutMs: 300_000 })
    this.scale = Number((await simctl(['getenv', this.udid, 'SIMULATOR_MAINSCREEN_SCALE'])).trim()) || 3
    this.startHelper()
    await this.ask({ op: 'start' }, 30_000)
    await this.readScreen()
    return { bootedByUs: !running }
  }

  async shutdown(): Promise<void> {
    await simctl(['shutdown', this.udid], { timeoutMs: 60_000 })
  }

  dispose(): void {
    const helper = this.helper
    this.helper = null
    helper?.kill()
    this.dropPending('The device was closed')
  }

  // ---------------------------------------------------------------- helper process

  private startHelper(): void {
    const child = utilityProcess.fork(join(app.getAppPath(), 'out/main/ios-helper.js'), [addonPath(), this.udid], { serviceName: 'iOS Simulator', stdio: 'ignore' })
    this.helper = child
    child.on('message', (m: HelperReply | HelperEvent) => {
      if ('frame' in m) return this.onFrame?.(m.frame)
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      clearTimeout(p.timer)
      if ('error' in m) p.reject(new Error(m.error))
      else p.resolve(m.result)
    })
    child.on('exit', () => {
      if (this.helper !== child) return
      this.helper = null
      this.dropPending('The connection to the simulator stopped')
      this.onLost?.(new Error('The connection to the simulator stopped'))
    })
  }

  private dropPending(why: string): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error(why))
    }
    this.pending.clear()
  }

  private ask<T>(body: RequestBody, timeoutMs = 15_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.helper) return reject(new Error('The simulator is not connected. Close the pane and open it again.'))
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('The simulator did not answer in time'))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.helper.postMessage({ id, ...body })
    })
  }

  // ---------------------------------------------------------------- picture

  private async readScreen(): Promise<void> {
    const s = await this.ask<{ width: number; height: number; orientation?: string }>({ op: 'screen' })
    this.panel = { width: s.width, height: s.height }
    this.turns = turnsFor(s.orientation)
  }

  async screenSize(): Promise<ScreenSize> {
    await this.readScreen()
    const w = Math.round(this.panel.width / this.scale)
    const h = Math.round(this.panel.height / this.scale)
    return this.turns % 2 ? { width: h, height: w, scale: this.scale } : { width: w, height: h, scale: this.scale }
  }

  stream(onFrame: (f: DeviceFrame) => void, onError: (err: Error) => void): () => void {
    let last: Uint8Array | null = null
    const show = (data: Uint8Array) => {
      last = data
      onFrame({ codec: 'image', data, rotation: this.turns })
    }
    this.onFrame = show
    this.onLost = onError
    void this.ask({ op: 'stream', on: true }).catch(onError)
    // The picture is always the bare panel, so ask which way up the content is.
    const watch = setInterval(() => {
      const before = this.turns
      void this.readScreen()
        .then(() => {
          if (last && this.onFrame === show && this.turns !== before) show(last)
        })
        .catch(() => undefined)
    }, 1000)
    return () => {
      clearInterval(watch)
      if (this.onFrame !== show) return
      this.onFrame = null
      this.onLost = null
      if (this.helper) void this.ask({ op: 'stream', on: false }).catch(() => undefined)
    }
  }

  async screenshot(): Promise<Buffer> {
    await this.readScreen()
    const png = Buffer.from(await this.ask<Uint8Array>({ op: 'screenshot' }))
    if (this.turns === 0) return png
    const image = nativeImage.createFromBuffer(png)
    const { width, height } = image.getSize()
    const turned = turnBitmap(image.toBitmap(), width, height, this.turns)
    return nativeImage.createFromBitmap(turned.data, { width: turned.width, height: turned.height }).toPNG()
  }

  async uiNodes(): Promise<UiNode[]> {
    const screen = await this.screenSize()
    return parseAxTree(await this.ask<string>({ op: 'ui' }), screen)
  }

  // ---------------------------------------------------------------- input

  async touch(phase: TouchPhase, fx: number, fy: number): Promise<void> {
    if (phase === 'move' && !this.finger) return
    this.finger = phase !== 'up'
    const [x, y] = toPanel(Math.min(0.999, Math.max(0, fx)), Math.min(0.999, Math.max(0, fy)), this.turns)
    await this.ask({ op: 'touch', phase: ({ down: 'begin', move: 'move', up: 'end' } as const)[phase], x, y })
  }

  async tap(x: number, y: number, holdMs: number): Promise<void> {
    await this.drag([x, y], [x, y], holdMs || 60)
  }

  async swipe(from: [number, number], to: [number, number], durationMs: number): Promise<void> {
    await this.drag(from, to, durationMs)
  }

  private async drag(from: [number, number], to: [number, number], durationMs: number): Promise<void> {
    const s = await this.screenSize()
    for (const [x, y] of [from, to]) {
      if (x < 0 || y < 0 || x >= s.width || y >= s.height) throw new Error(`(${x}, ${y}) is outside the ${s.width}x${s.height} screen`)
    }
    const at = (k: number): [number, number] => [(from[0] + (to[0] - from[0]) * k) / s.width, (from[1] + (to[1] - from[1]) * k) / s.height]
    const still = from[0] === to[0] && from[1] === to[1]
    const steps = still ? 1 : Math.max(1, Math.round(durationMs / 16))
    const t0 = Date.now()
    await this.touch('down', ...at(0))
    try {
      for (let i = 1; i <= steps; i++) {
        await sleep(Math.max(0, t0 + (durationMs * i) / steps - Date.now()))
        if (!still) await this.touch('move', ...at(i / steps))
      }
    } finally {
      // A finger left down would block every later touch.
      await this.touch('up', ...at(1))
    }
  }

  async type(text: string): Promise<void> {
    const strokes = strokesFor(text)
    if (strokes) return this.keys(strokes)
    // Accents and emoji: through the simulator's own clipboard (this computer's is not touched).
    await this.setClipboard(text)
    await this.keys([{ usage: 0x19, modifier: COMMAND }])
    await this.allowOwnPaste()
  }

  /** iOS asks before an app may read text that another process put on the clipboard. */
  private async allowOwnPaste(): Promise<void> {
    for (let i = 0; i < 6; i++) {
      await sleep(250)
      const spot = ownPasteButton(await this.uiNodes().catch(() => []))
      if (spot) return this.tap(...spot, 0)
    }
  }

  private async keys(strokes: KeyStroke[]): Promise<void> {
    await this.ask({ op: 'keys', strokes }, 15_000 + strokes.length * 50)
  }

  private setClipboard(text: string): Promise<void> {
    return new Promise((resolve, reject) => {
      // Without a UTF-8 locale pbcopy reads the bytes as Mac Roman.
      const child = execFile(XCRUN, ['simctl', 'pbcopy', this.udid], { timeout: 20_000, env: { ...process.env, LC_ALL: 'en_US.UTF-8' } }, (err) => (err ? reject(new Error(`Could not set the simulator's clipboard: ${err.message}`)) : resolve()))
      child.stdin!.on('error', () => undefined)
      child.stdin!.end(text)
    })
  }

  async press(key: DeviceKey): Promise<void> {
    const usage = KEY_USAGE[key]
    if (usage) return this.keys([{ usage }])
    if (key === 'home') await this.ask({ op: 'button', name: 'home' })
    else if (key === 'power') await this.ask({ op: 'hardware', page: 12, usage: 48 })
    else if (key === 'volume_up') await this.ask({ op: 'hardware', page: 12, usage: 233 })
    else if (key === 'volume_down') await this.ask({ op: 'hardware', page: 12, usage: 234 })
    else if (key === 'rotate') {
      this.landscape = !this.landscape
      await this.ask({ op: 'orient', value: this.landscape ? 3 : 1 })
    } else throw new Error(`iOS has no "${key}" button. Swipe from the left edge to go back.`)
  }

  async openUrl(url: string): Promise<void> {
    // The simulator shares this computer's network, so localhost needs no forwarding.
    await simctl(['openurl', this.udid, new URL(url).href], { timeoutMs: 90_000 })
  }

  async install(path: string): Promise<void> {
    await run(XCRUN, ['simctl', 'install', this.udid, path], { timeoutMs: 300_000 })
  }

  async launch(appId: string): Promise<void> {
    await simctl(['launch', '--terminate-running-process', this.udid, appId], { timeoutMs: 90_000 })
  }
}
