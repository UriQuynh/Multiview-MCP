import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DeviceFrame, DeviceKey, DeviceTarget, TouchPhase } from '../../shared/types'
import type { DeviceDriver, ScreenSize, UiNode } from './DeviceDriver'
import { parseUiDump, toNatural } from './androidUi'
import { findEmulatorGrpc, type EmulatorGrpc } from './EmulatorGrpc'
import { run, runText } from './exec'
import { AccessUnitSplitter } from './h264'
import { sleep } from '../util/serial'

const exe = process.platform === 'win32' ? '.exe' : ''

/** Apps opened from Finder have no shell PATH, so look in the SDK's usual places. */
export function findAndroidSdk(): string | null {
  const roots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), 'Library/Android/sdk'),
    join(homedir(), 'Android/Sdk'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android/Sdk')
  ]
  return roots.find((r): r is string => !!r && existsSync(join(r, 'platform-tools', `adb${exe}`))) ?? null
}

const adbPath = (sdk: string) => join(sdk, 'platform-tools', `adb${exe}`)
const emulatorPath = (sdk: string) => join(sdk, 'emulator', `emulator${exe}`)

async function serials(sdk: string): Promise<string[]> {
  const out = await runText(adbPath(sdk), ['devices'])
  return [...out.matchAll(/^(\S+)\tdevice$/gm)].map((m) => m[1]!)
}

async function avdOf(sdk: string, serial: string): Promise<string | null> {
  const out = await runText(adbPath(sdk), ['-s', serial, 'emu', 'avd', 'name'], { timeoutMs: 5000 }).catch(() => '')
  return out.split(/\r?\n/)[0]?.trim() || null
}

/** Running emulators as AVD name -> adb serial. */
async function runningAvds(sdk: string): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  await Promise.all(
    (await serials(sdk))
      .filter((s) => s.startsWith('emulator-'))
      .map(async (s) => {
        const avd = await avdOf(sdk, s)
        if (avd) found.set(avd, s)
      })
  )
  return found
}

export async function listAndroidTargets(sdk: string): Promise<Omit<DeviceTarget, 'open'>[]> {
  const [avds, running, all] = await Promise.all([
    existsSync(emulatorPath(sdk)) ? runText(emulatorPath(sdk), ['-list-avds']) : '',
    runningAvds(sdk),
    serials(sdk)
  ])
  // The emulator prints notices on stdout too; AVD names never contain spaces.
  const names = avds.split(/\r?\n/).filter((l) => /^[\w.-]+$/.test(l))
  const phones = await Promise.all(
    all
      .filter((s) => !s.startsWith('emulator-'))
      .map(async (s) => {
        const [model, version] = (await runText(adbPath(sdk), ['-s', s, 'shell', 'getprop ro.product.model; getprop ro.build.version.release'], { timeoutMs: 5000 }).catch(() => '')).split(/\r?\n/)
        return { id: `android-usb:${s}`, platform: 'android' as const, name: model || s, os: version ? `Android ${version}` : 'Android', physical: true, running: true }
      })
  )
  return [
    ...names.map((n) => ({ id: `android:${n}`, platform: 'android' as const, name: n.replace(/_/g, ' '), os: 'Android', physical: false, running: running.has(n) })),
    ...phones
  ]
}

const KEYCODES: Record<Exclude<DeviceKey, 'rotate'>, string> = {
  home: 'HOME',
  back: 'BACK',
  recents: 'APP_SWITCH',
  enter: 'ENTER',
  backspace: 'DEL',
  tab: 'TAB',
  escape: 'ESCAPE',
  up: 'DPAD_UP',
  down: 'DPAD_DOWN',
  left: 'DPAD_LEFT',
  right: 'DPAD_RIGHT',
  power: 'POWER',
  volume_up: 'VOLUME_UP',
  volume_down: 'VOLUME_DOWN'
}

/** The emulator's names for the keys worth sending through its faster channel. */
const GRPC_KEYS: Partial<Record<DeviceKey, string>> = {
  home: 'GoHome',
  back: 'GoBack',
  enter: 'Enter',
  backspace: 'Backspace',
  tab: 'Tab',
  escape: 'Escape',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight'
}

/** Quote for the device's shell (adb joins its arguments into one command line). */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

interface Display {
  /** Current logical size in pixels (swapped in landscape). */
  width: number
  height: number
  density: number
  /** Quarter turns from the natural orientation. */
  rotation: number
}

export class AndroidDriver implements DeviceDriver {
  private serial: string | null
  private display: Display | null = null
  /** Emulators only, and only if they advertise a token. Preferred for picture and touch. */
  private grpc: EmulatorGrpc | null = null
  private console: Promise<Socket> | null = null
  private shell: ChildProcess | null = null
  private emulator: ChildProcess | null = null
  private finger = false
  private readonly adbExe: string

  /** `avd` for emulators, `serial` for hardware. */
  constructor(
    private readonly sdk: string,
    private readonly target: { avd: string } | { serial: string }
  ) {
    this.adbExe = adbPath(sdk)
    this.serial = 'serial' in target ? target.serial : null
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<{ bootedByUs: boolean }> {
    let bootedByUs = false
    if ('avd' in this.target) {
      this.serial = (await runningAvds(this.sdk)).get(this.target.avd) ?? null
      if (!this.serial) {
        this.serial = await this.boot(this.target.avd)
        bootedByUs = true
      }
    }
    await this.waitBooted()
    // A device that sleeps or shows its lock screen gives a black pane. A PIN lock stays.
    await this.sh('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
    if ('avd' in this.target) this.grpc = await findEmulatorGrpc(this.serial!)
    await this.readDisplay()
    return { bootedByUs }
  }

  private async boot(avd: string): Promise<string> {
    const port = await freeEmulatorPort()
    // -no-window: the pane is the window. Snapshots stay at the emulator's defaults so the
    // device keeps one history whether it is started from here or from Android Studio.
    const child = spawn(emulatorPath(this.sdk), ['-avd', avd, '-port', String(port), '-grpc', String(port + 3000), '-grpc-use-token', '-no-window', '-no-audio', '-no-boot-anim'], { stdio: ['ignore', 'pipe', 'pipe'] })
    this.emulator = child
    let log = ''
    const keep = (d: Buffer) => (log = (log + d.toString()).slice(-4000))
    child.stdout!.on('data', keep)
    child.stderr!.on('data', keep)
    child.on('error', (err) => keep(Buffer.from(String(err))))
    child.on('exit', () => {
      if (this.emulator === child) this.emulator = null
      const reason = /(?:FATAL|ERROR|PANIC)\s*[|:]\s*(.+)/.exec(log)?.[1]
      this.exitReason = reason ?? 'the emulator stopped'
    })
    return `emulator-${port}`
  }
  private exitReason: string | null = null

  private async waitBooted(timeoutMs = 240_000): Promise<void> {
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      if (this.exitReason) throw new Error(`Could not start the emulator: ${this.exitReason}`)
      const done = await runText(this.adbExe, ['-s', this.serial!, 'shell', 'getprop sys.boot_completed'], { timeoutMs: 5000 }).catch(() => '')
      if (done.trim() === '1') return
      await sleep(1000)
    }
    throw new Error(`The device did not finish booting in ${timeoutMs / 1000} s`)
  }

  async shutdown(): Promise<void> {
    const child = this.emulator
    await this.adb(['emu', 'kill'], 5000).catch(() => undefined)
    // Quitting mid-save would corrupt the emulator's snapshot: give it time to exit by itself.
    for (let i = 0; i < 100 && child && child.exitCode === null && child.signalCode === null; i++) await sleep(200)
  }

  dispose(): void {
    this.grpc?.close()
    this.grpc = null
    void this.console?.then((s) => s.destroy()).catch(() => undefined)
    this.console = null
    this.shell?.kill()
    this.shell = null
  }

  // ---------------------------------------------------------------- adb

  private async adb(args: string[], timeoutMs = 20_000): Promise<Buffer> {
    if (!this.serial) throw new Error('Device is not running')
    for (let attempt = 0; ; attempt++) {
      try {
        return await run(this.adbExe, ['-s', this.serial, ...args], { timeoutMs })
      } catch (err) {
        // The link drops for a few seconds when an emulator resumes from a snapshot. The
        // command never reached the device in that case, so it is safe to send again.
        if (attempt >= 8 || !/device offline|device '[^']*' not found/.test((err as Error).message)) throw err
        await sleep(1000)
      }
    }
  }

  private async sh(command: string, timeoutMs?: number): Promise<string> {
    return (await this.adb(['shell', command], timeoutMs)).toString('utf8')
  }

  private async readDisplay(): Promise<Display> {
    const out = await this.sh("dumpsys window displays | grep -m1 -E 'cur=[0-9]+x[0-9]+'; dumpsys window displays | grep -m1 -oE 'mCurrentRotation=[A-Z_0-9]+'; wm density")
    const size = /cur=(\d+)x(\d+)/.exec(out)
    // "Override density" (set by the user) wins over "Physical density".
    const density = /Override density: (\d+)/.exec(out)?.[1] ?? /density: (\d+)/.exec(out)?.[1]
    if (!size || !density) throw new Error('Could not read the device screen size')
    const turn = /mCurrentRotation=(?:ROTATION_)?(\d+)/.exec(out)?.[1] ?? '0'
    this.display = { width: Number(size[1]), height: Number(size[2]), density: Number(density), rotation: Number(turn) >= 90 ? Number(turn) / 90 : Number(turn) }
    return this.display
  }

  async screenSize(): Promise<ScreenSize> {
    const d = await this.readDisplay()
    const scale = d.density / 160
    return { width: Math.round(d.width / scale), height: Math.round(d.height / scale), scale }
  }

  // ---------------------------------------------------------------- picture

  stream(onFrame: (f: DeviceFrame) => void, onError: (err: Error) => void): () => void {
    return this.grpc ? this.streamEmulator(this.grpc, onFrame, onError) : this.streamRecording(onFrame, onError)
  }

  /** Raw pictures straight from the emulator: no encoder, so no delay. At most 30 per second. */
  private streamEmulator(grpc: EmulatorGrpc, onFrame: (f: DeviceFrame) => void, onError: (err: Error) => void): () => void {
    let last: { width: number; height: number; data: Buffer } | null = null
    let latest: DeviceFrame | null = null
    let timer: NodeJS.Timeout | null = null
    let rotation = this.display?.rotation ?? 0
    const send = () => {
      timer = null
      if (!latest) return
      onFrame(latest)
      latest = null
      timer = setTimeout(send, 33)
    }
    const stop = grpc.streamScreen(
      1000,
      1000,
      (img) => {
        last = img
        latest = { codec: 'rgba', rotation, ...img }
        if (!timer) send()
      },
      onError
    )
    // The emulator sends the bare panel, so ask Android which way up the content is.
    const watch = setInterval(() => {
      void this.readDisplay()
        .then((d) => {
          if (d.rotation === rotation) return
          rotation = d.rotation
          if (last) latest = { codec: 'rgba', rotation, ...last }
          if (!timer) send()
        })
        .catch(() => undefined)
    }, 2000)
    return () => {
      stop()
      clearInterval(watch)
      latest = null
      if (timer) clearTimeout(timer)
    }
  }

  private streamRecording(onFrame: (f: DeviceFrame) => void, onError: (err: Error) => void): () => void {
    let stopped = false
    // Encoders keep the last pictures back until the screen changes again, so the pane would
    // stay behind on a screen that has gone still. Then show a screenshot instead.
    let still: NodeJS.Timeout | null = null
    const settle = (ms: number) => {
      if (still) clearTimeout(still)
      still = setTimeout(async () => {
        const png = await this.screenshot().catch(() => null)
        if (stopped) return
        if (png) onFrame({ codec: 'image', data: png, rotation: 0 })
        settle(3000)
      }, ms)
    }
    let child: ChildProcess | null = null
    let shape = ''
    let quickExits = 0

    const record = async () => {
      if (stopped) return
      const d = await this.readDisplay()
      if (stopped) return
      shape = `${d.width}x${d.height}`
      // Panes are small: half resolution keeps the encoder and decoder cheap. Sizes must be even.
      const k = Math.min(1, 1280 / Math.max(d.width, d.height))
      const even = (n: number) => Math.round((n * k) / 2) * 2
      const splitter = new AccessUnitSplitter((u) => {
        if (stopped) return
        onFrame({ codec: 'h264', ...u })
        settle(400)
      })
      const startedAt = Date.now()
      let err = ''
      child = spawn(this.adbExe, ['-s', this.serial!, 'exec-out', `screenrecord --output-format=h264 --size ${even(d.width)}x${even(d.height)} --bit-rate 6000000 -`], { stdio: ['ignore', 'pipe', 'pipe'] })
      child.stdout!.on('data', (b: Buffer) => splitter.push(b))
      child.stderr!.on('data', (b: Buffer) => (err = (err + b.toString()).slice(-500)))
      child.on('error', onError)
      child.on('close', () => {
        splitter.dispose()
        if (stopped) return
        // screenrecord ends by itself after 3 minutes: carry on with a new one.
        quickExits = Date.now() - startedAt < 2000 ? quickExits + 1 : 0
        if (quickExits > 5) return onError(new Error(`Screen stream stopped: ${err.trim() || 'the device disconnected'}`))
        setTimeout(() => void record().catch(onError), quickExits * 300)
      })
    }
    void record().catch(onError)
    // The very first picture can be held back too.
    settle(400)

    // A recording keeps the size it began with, so start over when the device rotates.
    const watch = setInterval(() => {
      void this.readDisplay()
        .then((d) => {
          if (shape && `${d.width}x${d.height}` !== shape) child?.kill()
        })
        .catch(() => undefined)
    }, 3000)

    return () => {
      stopped = true
      clearInterval(watch)
      if (still) clearTimeout(still)
      child?.kill()
    }
  }

  async screenshot(): Promise<Buffer> {
    return this.adb(['exec-out', 'screencap', '-p'])
  }

  async uiNodes(): Promise<UiNode[]> {
    const d = await this.readDisplay()
    const file = '/data/local/tmp/multiview-ui.xml'
    const out = await this.sh(`uiautomator dump ${file} 2>&1; cat ${file} 2>/dev/null; rm -f ${file}`, 30_000)
    const xml = out.indexOf('<hierarchy')
    if (xml < 0) throw new Error(`Android could not read the screen (${out.trim().split('\n')[0]}). It may still be loading, or asleep: take a screenshot, then try again.`)
    return parseUiDump(out.slice(xml), d.density / 160)
  }

  // ---------------------------------------------------------------- input

  async touch(phase: TouchPhase, fx: number, fy: number): Promise<void> {
    if (phase === 'move' && !this.finger) return
    this.finger = phase !== 'up'
    const d = this.display ?? (await this.readDisplay())
    const x = Math.round(Math.min(0.999, Math.max(0, fx)) * d.width)
    const y = Math.round(Math.min(0.999, Math.max(0, fy)) * d.height)
    if (this.grpc) {
      await this.grpc.touch(...toNatural(x, y, d), phase !== 'up')
    } else if (this.serial?.startsWith('emulator-')) {
      const [nx, ny] = toNatural(x, y, d)
      const socket = await this.emulatorConsole()
      socket.write(`event mouse ${nx} ${ny} 0 ${phase === 'up' ? 0 : 1}\n`)
    } else {
      this.deviceShell().stdin!.write(`input motionevent ${phase.toUpperCase()} ${x} ${y}\n`)
    }
  }

  /** The emulator console takes pointer events at once; `adb shell input` needs ~0.3 s for each. */
  private emulatorConsole(): Promise<Socket> {
    this.console ??= (async () => {
      const token = (await readFile(join(homedir(), '.emulator_console_auth_token'), 'utf8')).trim()
      const socket = connect(Number(this.serial!.slice('emulator-'.length)), '127.0.0.1')
      socket.setNoDelay(true)
      await new Promise<void>((resolve, reject) => {
        let seen = ''
        let authed = false
        const timer = setTimeout(() => reject(new Error('Emulator console did not answer')), 5000)
        socket.once('error', reject)
        socket.on('data', (b) => {
          if (seen === 'done') return
          seen += b.toString()
          if (/^KO/m.test(seen)) reject(new Error('Emulator console refused the login'))
          if (!/^OK\r?\n/m.test(seen)) return
          seen = ''
          if (!authed) {
            authed = true
            socket.write(`auth ${token}\n`)
          } else {
            seen = 'done'
            clearTimeout(timer)
            resolve()
          }
        })
      })
      socket.on('error', () => undefined)
      socket.on('close', () => (this.console = null))
      return socket
    })()
    this.console.catch(() => (this.console = null))
    return this.console
  }

  /** One long-lived shell keeps the events of a gesture in order on real devices. */
  private deviceShell(): ChildProcess {
    if (!this.shell) {
      const child = spawn(this.adbExe, ['-s', this.serial!, 'shell'], { stdio: ['pipe', 'ignore', 'ignore'] })
      child.stdin!.on('error', () => undefined)
      child.on('error', () => undefined)
      child.on('close', () => {
        if (this.shell === child) this.shell = null
      })
      this.shell = child
    }
    return this.shell
  }

  /** Finger down, along the line and up again, through the emulator's fast touch channel. */
  private async drag(grpc: EmulatorGrpc, from: [number, number], to: [number, number], durationMs: number): Promise<void> {
    const d = this.display!
    const steps = Math.max(1, Math.round(durationMs / 16))
    const t0 = Date.now()
    await grpc.touch(...toNatural(...from, d), true)
    for (let i = 1; i <= steps; i++) {
      await sleep(Math.max(0, t0 + (durationMs * i) / steps - Date.now()))
      const at = (k: 0 | 1) => Math.round(from[k] + ((to[k] - from[k]) * i) / steps)
      await grpc.touch(...toNatural(at(0), at(1), d), true)
    }
    await grpc.touch(...toNatural(...to, d), false)
  }

  async tap(x: number, y: number, holdMs: number): Promise<void> {
    if (this.grpc) {
      const p = await this.pixels(x, y)
      return this.drag(this.grpc, p, p, holdMs || 50)
    }
    if (holdMs > 0) return this.swipe([x, y], [x, y], holdMs)
    const [px, py] = await this.pixels(x, y)
    await this.sh(`input tap ${px} ${py}`)
  }

  async swipe(from: [number, number], to: [number, number], durationMs: number): Promise<void> {
    const [x1, y1] = await this.pixels(...from)
    const [x2, y2] = await this.pixels(...to)
    if (this.grpc) return this.drag(this.grpc, [x1, y1], [x2, y2], durationMs)
    await this.sh(`input swipe ${x1} ${y1} ${x2} ${y2} ${Math.round(durationMs)}`, 20_000 + durationMs)
  }

  private async pixels(x: number, y: number): Promise<[number, number]> {
    const d = await this.readDisplay()
    const scale = d.density / 160
    const p: [number, number] = [Math.round(x * scale), Math.round(y * scale)]
    if (p[0] < 0 || p[1] < 0 || p[0] >= d.width || p[1] >= d.height) throw new Error(`(${x}, ${y}) is outside the ${Math.round(d.width / scale)}x${Math.round(d.height / scale)} screen`)
    return p
  }

  async type(text: string): Promise<void> {
    if (/[^\x20-\x7e\n\t]/.test(text)) {
      // `input text` cannot produce accents, but the emulator's clipboard can hold them.
      if (!this.grpc) throw new Error('This device accepts unaccented text only. Accents work on emulators started from Multiview.')
      await this.grpc.setClipboard(text)
      await sleep(150)
      await this.sh('input keyevent KEYCODE_PASTE')
      return
    }
    if (this.grpc && !/[\n\t]/.test(text)) return this.grpc.typeText(text)
    for (const [i, line] of text.split('\n').entries()) {
      if (i > 0) await this.press('enter')
      // `input text` reads %s as a space and has no way to escape a literal "%s".
      for (const part of line.split(/(?<=%)(?=s)/)) if (part) await this.sh(`input text ${q(part.replace(/ /g, '%s').replace(/\t/g, '%s'))}`)
    }
  }

  async press(key: DeviceKey): Promise<void> {
    if (key === 'rotate') {
      if (!('avd' in this.target)) throw new Error('Turn the phone itself to rotate it.')
      await this.adb(['emu', 'rotate'])
      return
    }
    const name = GRPC_KEYS[key]
    if (this.grpc && name) return this.grpc.pressKey(name)
    await this.sh(`input keyevent KEYCODE_${KEYCODES[key]}`)
  }

  async openUrl(url: string): Promise<void> {
    const u = new URL(url)
    // On the device "localhost" is the device itself: forward the port to this computer.
    if (['localhost', '127.0.0.1'].includes(u.hostname)) {
      const port = u.port || (u.protocol === 'https:' ? '443' : '80')
      if (Number(port) < 1024) throw new Error(`Android cannot forward port ${port}; use a dev server on port 1024 or higher`)
      await this.adb(['reverse', `tcp:${port}`, `tcp:${port}`])
    }
    const out = await this.sh(`am start -a android.intent.action.VIEW -d ${q(url)}`)
    if (/^Error/m.test(out)) throw new Error(out.trim().split('\n').pop())
  }

  async install(path: string): Promise<void> {
    // -t: debug builds straight from Android Studio are marked "test only".
    await this.adb(['install', '-r', '-t', path], 300_000)
  }

  async launch(appId: string): Promise<void> {
    const found = await this.sh(`cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${q(appId)}`)
    const activity = found.trim().split(/\r?\n/).pop()!
    if (!activity.startsWith(`${appId}/`)) throw new Error('the app has no screen to open')
    const out = await this.sh(`am start -S -n ${q(activity)}`, 60_000)
    if (/^Error/m.test(out)) throw new Error(out.trim().split('\n').pop())
  }
}

/** Emulators use an even console port and the next odd one for adb. */
async function freeEmulatorPort(): Promise<number> {
  const busy = (port: number) =>
    new Promise<boolean>((resolve) => {
      const s = connect(port, '127.0.0.1')
      s.once('connect', () => (s.destroy(), resolve(true)))
      s.once('error', () => resolve(false))
    })
  for (let port = 5554; port <= 5680; port += 2) if (!(await busy(port)) && !(await busy(port + 1))) return port
  throw new Error('No free port for another emulator')
}
