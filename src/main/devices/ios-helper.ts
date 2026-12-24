/**
 * Runs in its own process, one per open simulator. The native addon talks to Apple's private
 * simulator frameworks: if one of them crashes, this process ends and the app keeps running.
 */
import type { HelperEvent, HelperReply, HelperRequest } from './iosHelperProtocol'

interface Hid {
  setScreen(id: number): Promise<boolean | void>
  touch(type: 'begin' | 'move' | 'end', x: number, y: number, w: number, h: number, edge: number): Promise<void>
  button(name: string): Promise<void>
  orientation(value: number): Promise<boolean>
  buttonHid(page: number, usage: number, phase: 'press'): Promise<void>
  key(type: 'down' | 'up', usage: number): Promise<void>
}
interface Capture {
  start(): Promise<void>
  activeScreenId(): Promise<number>
  screenSize(): Promise<{ width: number; height: number; orientation?: string }>
  screenshot(screenId: number, maxWidth: number): Promise<Uint8Array>
  subscribe(codec: 0, onFrame: (data: Uint8Array) => Promise<void>): Promise<() => Promise<void>>
}
interface Addon {
  SimHID: new (udid: string) => Hid
  SimCapture: new (udid: string, jpegFps: number, jpegQuality: number, maxSide: number, h264Fps: number, h264Bitrate: number, screenId: number) => Capture
  axDescribe(udid: string): Promise<string>
}

const [addonPath, udid] = process.argv.slice(2) as [string, string]
const send = (m: HelperReply | HelperEvent) => process.parentPort.postMessage(m)

const addon = require(addonPath) as Addon
const capture = new addon.SimCapture(udid, 30, 0.75, 1000, 30, 4_000_000, 0)
const hid = new addon.SimHID(udid)
let panel = { width: 1, height: 1 }
let screenId = 0
let stop: (() => Promise<void>) | null = null

const ops: { [K in HelperRequest['op']]: (r: Extract<HelperRequest, { op: K }>) => Promise<unknown> } = {
  async start() {
    await capture.start()
    screenId = await capture.activeScreenId()
    panel = await capture.screenSize()
    if ((await hid.setScreen(screenId)) === false) throw new Error('The simulator does not accept input')
  },
  screen: () => capture.screenSize(),
  async stream({ on }) {
    await stop?.()
    stop = null
    if (!on) return
    let last: Uint8Array | null = null
    stop = await capture.subscribe(0, async (data) => {
      // A still screen repeats the same picture several times a second.
      if (last && Buffer.compare(last, data) === 0) return
      last = data
      send({ frame: data })
    })
  },
  touch: ({ phase, x, y }) => hid.touch(phase, x, y, panel.width, panel.height, 0),
  async keys({ strokes }) {
    for (const { usage, modifier } of strokes) {
      if (modifier) await hid.key('down', modifier)
      await hid.key('down', usage)
      await hid.key('up', usage)
      if (modifier) await hid.key('up', modifier)
    }
  },
  button: ({ name }) => hid.button(name),
  hardware: ({ page, usage }) => hid.buttonHid(page, usage, 'press'),
  orient: ({ value }) => hid.orientation(value),
  screenshot: () => capture.screenshot(screenId, 0),
  ui: () => addon.axDescribe(udid)
}

process.parentPort.on('message', ({ data }: { data: HelperRequest }) => {
  const run = ops[data.op] as (r: HelperRequest) => Promise<unknown>
  // The addon throws synchronously on arguments it cannot convert.
  void (async () => run(data))().then(
    (result) => send({ id: data.id, result }),
    (err: unknown) => send({ id: data.id, error: err instanceof Error ? err.message : String(err) })
  )
})
