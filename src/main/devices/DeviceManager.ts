import { EventEmitter } from 'node:events'
import type { AppFileInfo, DeviceFrame, DeviceSummary, DeviceTarget, DeviceTargets } from '../../shared/types'
import { KeyedSerialQueue } from '../util/serial'
import { availableMemoryMB } from '../viewports/ResourceGuard'
import { AndroidDriver, findAndroidSdk, listAndroidTargets } from './AndroidDriver'
import { installProblem, openAppFile } from './appFile'
import { IosDriver, iosProblem, listIosTargets } from './IosDriver'
import type { DeviceDriver } from './DeviceDriver'

/** An emulator needs about 2 GB; starting one without it makes the whole computer swap. */
const MIN_FREE_MB_TO_BOOT = 2500

interface OpenDevice {
  target: DeviceTarget
  driver: DeviceDriver
  summary: DeviceSummary
  started: Promise<void>
  stopStream: (() => void) | null
}

/**
 * Emulators, simulators and connected phones opened as panes. Unlike viewports these are
 * drawn by the shell itself (on a canvas), from frames this class forwards to it.
 */
export class DeviceManager extends EventEmitter {
  private devices = new Map<string, OpenDevice>()
  private queue = new KeyedSerialQueue()

  // ---------------------------------------------------------------- discovery

  async targets(): Promise<DeviceTargets> {
    const problems: string[] = []
    const sdk = findAndroidSdk()
    if (!sdk) problems.push('Android: the Android SDK was not found. Install Android Studio, or set ANDROID_HOME.')
    const found = sdk
      ? await listAndroidTargets(sdk).catch((err: Error) => {
          problems.push(`Android: ${err.message}`)
          return []
        })
      : []
    if (sdk && found.length === 0) problems.push('Android: no virtual device yet. Create one in Android Studio > Device Manager.')
    const noIos = iosProblem()
    const ios = noIos
      ? []
      : await listIosTargets().catch((err: Error) => {
          problems.push(`iOS: ${err.message}`)
          return null
        })
    if (noIos) problems.push(noIos)
    if (!noIos && ios?.length === 0) problems.push('iOS: no simulator yet. Add one in Xcode > Settings > Components.')
    return { targets: [...found, ...(ios ?? [])].map((t) => ({ ...t, open: this.devices.has(t.id) })), problems }
  }

  private driverFor(target: DeviceTarget): DeviceDriver {
    const ref = target.id.slice(target.id.indexOf(':') + 1)
    if (target.platform === 'ios') return new IosDriver(ref)
    return new AndroidDriver(findAndroidSdk()!, target.physical ? { serial: ref } : { avd: ref })
  }

  // ---------------------------------------------------------------- lifecycle

  list(): DeviceSummary[] {
    return [...this.devices.values()].map((d) => ({ ...d.summary }))
  }

  /** Shows the pane at once and boots in the background; await `ready(id)` to use it. */
  async open(id: string): Promise<DeviceSummary> {
    const existing = this.devices.get(id)
    if (existing && existing.summary.status !== 'error') return { ...existing.summary }
    const { targets } = await this.targets()
    const target = targets.find((t) => t.id === id)
    if (!target) throw new Error(`Unknown device_id "${id}". Known: ${targets.map((t) => t.id).join(', ') || 'none'}`)
    const free = availableMemoryMB()
    if (!target.running && free < MIN_FREE_MB_TO_BOOT) {
      throw new Error(`Only ${free} MB of memory free; starting ${target.name} needs about ${MIN_FREE_MB_TO_BOOT} MB. Close other apps or viewports first.`)
    }
    if (this.devices.get(id) && this.devices.get(id) !== existing) return { ...this.devices.get(id)!.summary }
    existing?.driver.dispose()

    const driver = this.driverFor(target)
    const { platform, name, os, physical } = target
    const dev: OpenDevice = { target, driver, summary: { id, platform, name, os, physical, status: 'booting', bootedByUs: false }, started: Promise.resolve(), stopStream: null }
    dev.started = driver.start().then(async ({ bootedByUs }) => {
      dev.summary.bootedByUs = bootedByUs
      const { width, height } = await driver.screenSize()
      dev.summary.screen = { width, height }
      dev.summary.status = 'ready'
      this.changed()
    })
    dev.started.catch((err: Error) => this.fail(dev, err))
    this.devices.set(id, dev)
    this.changed()
    return { ...dev.summary }
  }

  private fail(dev: OpenDevice, err: Error): void {
    dev.summary.status = 'error'
    dev.summary.error = err.message
    this.changed()
  }

  private get(id: string): OpenDevice {
    const dev = this.devices.get(id)
    if (!dev) throw new Error(`Device "${id}" is not open. Open: ${[...this.devices.keys()].join(', ') || 'none — call open_device first'}`)
    return dev
  }

  async ready(id: string): Promise<DeviceSummary> {
    const dev = this.get(id)
    await dev.started
    return { ...dev.summary }
  }

  /** Closes the pane. A device this app booted is shut down; one that was already running is left alone. */
  async close(id: string): Promise<{ shutDown: boolean }> {
    const dev = this.get(id)
    dev.stopStream?.()
    this.devices.delete(id)
    this.changed()
    // Closing during boot: wait for it, or the emulator would be left running with no pane.
    await dev.started.catch(() => undefined)
    const shutDown = dev.summary.bootedByUs || (dev.summary.status === 'error' && !dev.target.running)
    if (shutDown) await dev.driver.shutdown().catch(() => undefined)
    dev.driver.dispose()
    return { shutDown }
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.devices.keys()].map((id) => this.close(id).catch(() => undefined)))
  }

  // ---------------------------------------------------------------- use

  /** Agent actions on one device run one at a time, like actions on one viewport. */
  async withDevice<T>(id: string, fn: (d: DeviceDriver) => Promise<T>): Promise<T> {
    const dev = this.get(id)
    await dev.started
    return this.queue.run(id, () => fn(dev.driver))
  }

  /** Checks an app file without installing it, so the person can pick a device for it. */
  async inspectApp(path: string): Promise<AppFileInfo> {
    const app = await openAppFile(path, findAndroidSdk())
    await app.cleanup()
    return { platform: app.platform, path, name: app.name }
  }

  /** Installs an app file and starts the app. The pane shows how it goes, whoever asked for it. */
  async installApp(id: string, path: string): Promise<{ name: string; app_id?: string; opened: boolean; note?: string }> {
    const dev = this.get(id)
    const tell = (state: NonNullable<DeviceSummary['install']>['state'], text: string) => {
      dev.summary.install = { state, text }
      if (this.devices.get(id) === dev) this.changed()
    }
    try {
      tell('busy', dev.summary.status === 'ready' ? 'Checking the app file…' : 'The app will be installed when the device is ready…')
      const app = await openAppFile(path, findAndroidSdk())
      try {
        if (app.platform !== dev.target.platform) {
          throw new Error(app.platform === 'ios' ? `"${app.name}" is an iOS app. Open an iPhone or iPad simulator for it.` : `"${app.name}" is an Android app. Open an Android device for it.`)
        }
        return await this.withDevice(id, async (d) => {
          tell('busy', `Installing ${app.name}…`)
          await d.install(app.installPath).catch((err: Error) => {
            throw new Error(installProblem(err.message))
          })
          const failure = app.appId ? await d.launch(app.appId).then(() => null, (err: Error) => err.message) : 'its id could not be read (Android build-tools are missing)'
          const note = failure ? `Installed ${app.name}, but could not start it: ${failure}. Open it from the device's app list.` : undefined
          tell(note ? 'failed' : 'done', note ?? `Installed and opened ${app.name}`)
          return { name: app.name, app_id: app.appId, opened: !failure, note }
        })
      } finally {
        await app.cleanup()
      }
    } catch (err) {
      tell('failed', (err as Error).message)
      throw err
    }
  }

  /** Live finger and keys from the pane: no queue, so a drag is never held up by an agent. */
  live(id: string): DeviceDriver {
    const dev = this.get(id)
    if (dev.summary.status !== 'ready') throw new Error('Device is not ready')
    return dev.driver
  }

  /** Frames flow only while the pane is on screen. */
  setStreaming(id: string, on: boolean): void {
    const dev = this.devices.get(id)
    if (!dev) return
    dev.stopStream?.()
    dev.stopStream = null
    if (!on || dev.summary.status !== 'ready') return
    dev.stopStream = dev.driver.stream(
      (frame: DeviceFrame) => this.emit('frame', id, frame),
      (err) => {
        dev.stopStream?.()
        dev.stopStream = null
        this.fail(dev, err)
      }
    )
  }

  private changed(): void {
    this.emit('changed', this.list())
  }
}
