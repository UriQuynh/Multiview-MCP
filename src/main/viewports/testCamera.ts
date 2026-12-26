import { nativeImage } from 'electron'

/** Longest side of the test picture. */
const MAX_SIDE = 1280

/** Reads a PNG or JPEG for the test camera, as base64 JPEG. */
export function loadCameraImage(path: string): string {
  let img = nativeImage.createFromPath(path)
  if (img.isEmpty()) throw new Error(`Cannot read the camera picture ${path}. Use a PNG or JPEG file.`)
  const { width, height } = img.getSize()
  if (Math.max(width, height) > MAX_SIDE) img = img.resize(width > height ? { width: MAX_SIDE } : { height: MAX_SIDE })
  return img.toJPEG(88).toString('base64')
}

/**
 * Page script that swaps the camera for a picture (or a test pattern with a running clock),
 * drawn on a canvas. Per pane, and without touching this computer's camera. Running it again
 * replaces the picture for the next getUserMedia call; `null` gives the real API back.
 */
export function cameraScript(on: { jpeg: string | null } | null): string {
  return `(() => {
  const md = navigator.mediaDevices
  if (!md) return
  const KEY = Symbol.for('multiview.camera')
  const real = md[KEY] || { getUserMedia: md.getUserMedia, enumerateDevices: md.enumerateDevices }
  Object.defineProperty(md, KEY, { value: real, configurable: true })
  if (!${on ? 'true' : 'false'}) {
    delete md.getUserMedia
    delete md.enumerateDevices
    return
  }
  const jpeg = ${JSON.stringify(on?.jpeg ?? null)}
  const LABEL = 'Multiview test camera'
  const picture = jpeg && createImageBitmap(new Blob([Uint8Array.from(atob(jpeg), (c) => c.charCodeAt(0))], { type: 'image/jpeg' }))
  const size = (c, fallback) => {
    const v = typeof c === 'number' ? c : c && (c.exact || c.ideal || c.min || c.max)
    return Math.round(Math.min(1920, Math.max(160, v || fallback)))
  }
  const put = (name, value) => Object.defineProperty(md, name, { value, configurable: true, writable: true })
  put('getUserMedia', async function getUserMedia(constraints) {
    const want = constraints && constraints.video
    if (!want) return real.getUserMedia.call(md, constraints)
    const c = typeof want === 'object' ? want : {}
    const canvas = document.createElement('canvas')
    canvas.width = size(c.width, 640)
    canvas.height = size(c.height, 480)
    const g = canvas.getContext('2d')
    const img = await picture
    const draw = () => {
      const { width: w, height: h } = canvas
      if (img) {
        const k = Math.min(w / img.width, h / img.height)
        g.fillStyle = '#808080'
        g.fillRect(0, 0, w, h)
        g.drawImage(img, (w - img.width * k) / 2, (h - img.height * k) / 2, img.width * k, img.height * k)
        return
      }
      ;['#c0c0c0', '#c0c000', '#00c0c0', '#00c000', '#c000c0', '#c00000', '#0000c0'].forEach((color, i) => {
        g.fillStyle = color
        g.fillRect(Math.floor((i * w) / 7), 0, Math.ceil(w / 7), h)
      })
      g.fillStyle = '#000'
      g.fillRect(0, h * 0.4, w, h * 0.2)
      g.fillStyle = '#fff'
      g.textAlign = 'center'
      g.textBaseline = 'middle'
      g.font = Math.round(Math.min(w, h) / 12) + 'px sans-serif'
      g.fillText('TEST CAMERA ' + new Date().toLocaleTimeString(), w / 2, h / 2)
    }
    draw()
    const stream = canvas.captureStream(15)
    const track = stream.getVideoTracks()[0]
    const facing = c.facingMode && (typeof c.facingMode === 'string' ? c.facingMode : c.facingMode.exact || c.facingMode.ideal)
    const settings = track.getSettings.bind(track)
    Object.defineProperty(track, 'label', { value: LABEL })
    track.getSettings = () => ({ ...settings(), width: canvas.width, height: canvas.height, frameRate: 15, deviceId: 'multiview-test', facingMode: [].concat(facing || 'user')[0] })
    const timer = setInterval(() => (track.readyState === 'ended' ? clearInterval(timer) : draw()), 66)
    if (constraints.audio) {
      const audio = new AudioContext().createMediaStreamDestination()
      stream.addTrack(audio.stream.getAudioTracks()[0])
    }
    return stream
  })
  put('enumerateDevices', async function enumerateDevices() {
    const device = { deviceId: 'multiview-test', groupId: 'multiview-test', kind: 'videoinput', label: LABEL }
    return [{ ...device, toJSON: () => device }]
  })
})()`
}
