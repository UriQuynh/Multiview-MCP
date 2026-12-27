import { nativeImage } from 'electron'
import { z } from 'zod'
import { DEVICE_KEYS } from '../../shared/types'
import type { DeviceManager } from '../devices/DeviceManager'
import type { Content, ToolRegistrar } from './tools'

const text = (v: unknown): Content => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }]

const deviceId = z.string().describe('Device id from list_devices, e.g. android:Pixel_9 or ios:<udid>')
const x = z.number().describe('X in device units, the same pixels as in device_screenshot and get_device_ui')
const y = z.number()

/** Real Android Emulators, iOS Simulators and connected phones (viewports only imitate them in Chromium). */
export function registerDeviceTools(tool: ToolRegistrar, devices: DeviceManager): void {
  tool('list_devices', 'List the Android Emulators, iOS Simulators and connected Android phones this computer can open, and which are open as panes. Use these for native apps or real mobile browsers; viewports only emulate devices in Chromium.', {}, async () => {
    const { targets, problems } = await devices.targets()
    return text({ devices: targets.map((t) => ({ ...t, ...devices.list().find((d) => d.id === t.id) })), problems })
  })

  tool('open_device', 'Open a device as a pane in the app window, starting it if needed (a cold start can take a minute or more), and wait until it is usable.', { device_id: deviceId, url: z.string().optional().describe('Open this URL on the device once it is ready') }, async (a) => {
    await devices.open(a.device_id)
    const summary = await devices.ready(a.device_id)
    if (a.url) await devices.withDevice(a.device_id, (d) => d.openUrl(a.url!))
    return text(summary)
  })

  tool('close_device', 'Close a device pane. The device is shut down if this app started it; one that was already running keeps running.', { device_id: deviceId }, async (a) => text(await devices.close(a.device_id)))

  tool('device_open_url', "Open a URL or deep link on the device. localhost URLs reach this computer's dev server.", { device_id: deviceId, url: z.string() }, async (a) => {
    await devices.withDevice(a.device_id, (d) => d.openUrl(a.url))
    return text(`opened ${a.url}`)
  })

  tool(
    'device_install_app',
    'Install an app file from this computer on an open device and start it (updates the app if it is already there). Android: .apk. iOS Simulator: a simulator build as .app, or packed in .zip, .tar.gz or .ipa; builds for real iPhones cannot run there.',
    { device_id: deviceId, path: z.string().describe('Absolute path of the app file') },
    async (a) => text(await devices.installApp(a.device_id, a.path))
  )

  tool('get_device_ui', "List what is on the device screen (type, label, id, position, state). Tap an element at its 'tap' point with device_tap.", { device_id: deviceId }, async (a) =>
    devices.withDevice(a.device_id, async (d) => {
      const s = await d.screenSize()
      const nodes = await d.uiNodes()
      const lines = nodes.map(
        (n) => `${n.type} ${JSON.stringify(n.label)}${n.id ? ` #${n.id}` : ''} tap=${Math.round(n.x + n.width / 2)},${Math.round(n.y + n.height / 2)} size=${n.width}x${n.height}${n.flags.length ? ` (${n.flags.join(', ')})` : ''}`
      )
      return text(`screen: ${s.width}x${s.height}\n\n${lines.join('\n') || '(nothing labelled or interactive)'}`)
    })
  )

  tool('device_screenshot', 'Screenshot of the device. By default one image pixel is one device unit, so positions can be used directly in device_tap.', { device_id: deviceId, full_resolution: z.boolean().optional() }, async (a) =>
    devices.withDevice(a.device_id, async (d) => {
      const png = await d.screenshot()
      const s = await d.screenSize()
      const data = a.full_resolution ? png : nativeImage.createFromBuffer(png).resize({ width: s.width, height: s.height, quality: 'best' }).toPNG()
      return [
        { type: 'text', text: `${a.device_id} ${s.width}x${s.height} units, ${s.scale}x` },
        { type: 'image', data: data.toString('base64'), mimeType: 'image/png' }
      ]
    })
  )

  tool('device_tap', 'Tap a point on the device screen; hold_ms makes it a long press.', { device_id: deviceId, x, y, hold_ms: z.number().int().min(0).max(10_000).optional() }, async (a) => {
    await devices.withDevice(a.device_id, (d) => d.tap(a.x, a.y, a.hold_ms ?? 0))
    return text(`tapped ${a.x},${a.y}`)
  })

  tool('device_swipe', 'Swipe or scroll on the device: drag a finger from one point to another (to scroll down, swipe up).', { device_id: deviceId, from_x: x, from_y: y, to_x: x, to_y: y, duration_ms: z.number().int().min(50).max(10_000).optional() }, async (a) => {
    await devices.withDevice(a.device_id, (d) => d.swipe([a.from_x, a.from_y], [a.to_x, a.to_y], a.duration_ms ?? 300))
    return text('swiped')
  })

  tool('device_type', 'Type into the focused field on the device (tap the field first). Accented text works on emulators and simulators; connected phones take unaccented text only. iOS may turn straight quotes into curly ones.', { device_id: deviceId, text: z.string() }, async (a) => {
    await devices.withDevice(a.device_id, (d) => d.type(a.text))
    return text('typed')
  })

  tool('device_press', 'Press a device button or key, or rotate it. iOS has no back or recents button.', { device_id: deviceId, key: z.enum(DEVICE_KEYS) }, async (a) => {
    await devices.withDevice(a.device_id, (d) => d.press(a.key))
    return text(`pressed ${a.key}`)
  })
}
