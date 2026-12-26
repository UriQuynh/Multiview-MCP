// Test location and test camera. Start the app as for fit.mjs, and site.mjs.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { call } from './client.mjs'

const connect = async (port, pick) => {
  const ws = new WebSocket((await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(pick).webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let n = 0
  const waiting = new Map()
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data)
    waiting.get(d.id)?.(d.result)
  }
  return (method, params) => new Promise((r) => (waiting.set(++n, r), ws.send(JSON.stringify({ id: n, method, params }))))
}
const send = await connect(9333, (t) => t.url.includes('renderer/index.html'))
const shell = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value
// Hidden pages get no position and play no video: show the window fully transparent, without focus.
const main = await connect(9334, () => true)
await main('Runtime.evaluate', {
  includeCommandLineAPI: true,
  expression: `(() => { const w = require('electron').BrowserWindow.getAllWindows()[0]; if (w.isVisible()) return; w.setOpacity(0); w.setIgnoreMouseEvents(true); w.showInactive() })()`
})

for (const v of (await call('list_viewports')).json) await call('destroy_viewport', { viewport_id: v.id })
const { id } = (await call('create_viewport', { name: 'media', preset_id: 'iphone-15-pro', persistent: false })).json
const site = 'http://127.0.0.1:5055/'
await call('navigate', { viewport_id: id, url: site })
const page = async (script) => {
  const r = await call('evaluate_script', { viewport_id: id, script })
  return r.json?.result ?? r.text
}
const where = () => page(`new Promise(r => navigator.geolocation.getCurrentPosition(p => r([p.coords.latitude, p.coords.longitude, p.coords.accuracy].join()), e => r('refused ' + e.code), { timeout: 4000 }))`)
const state = (name) => page(`navigator.permissions.query({ name: '${name}' }).then(s => s.state)`)
const camera = () =>
  page(`(async () => { try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'environment', width: { ideal: 960 }, height: { ideal: 1280 } } })
    const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.srcObject = s; await v.play()
    const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; const g = c.getContext('2d'); g.drawImage(v, 0, 0)
    const t = s.getVideoTracks()[0], out = { size: [c.width, c.height].join('x'), middle: [...g.getImageData(c.width / 2, c.height / 4, 1, 1).data].join(), facing: t.getSettings().facingMode, label: t.label }
    t.stop(); return { ...out, ended: t.readyState } } catch (e) { return e.name } })()`)

assert.equal(await where(), 'refused 1')
assert.equal(await camera(), 'NotAllowedError')
console.log('ok refused by default')

// From the side panel, as a user would.
const setField = `(el, v) => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, v); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })) }`
await shell(`document.querySelector('[data-pane="${id}"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
await new Promise((r) => setTimeout(r, 200))
await shell(`(async () => { const set = ${setField}, b = (t) => [...document.querySelectorAll('.settings button')].find(b => b.textContent.trim() === t), tick = () => new Promise(r => setTimeout(r, 60))
  b('Use a test location').click(); await tick(); set([...document.querySelectorAll('.settings select')].find(s => s.textContent.includes('Test picture')), 'test'); await tick(); b('Apply').click() })()`)
for (let i = 0; i < 40 && (await state('geolocation')) !== 'granted'; i++) await new Promise((r) => setTimeout(r, 100))
assert.equal(await where(), '10.7769,106.7009,20')
let c = await camera()
assert.equal(c.size, '960x1280')
assert.equal(c.facing, 'environment')
assert.equal(c.ended, 'ended')
assert.equal(await state('camera'), 'granted')
console.log('ok side panel: location and camera reach the open page', JSON.stringify(c))
if (process.env.SHOT) writeFileSync(process.env.SHOT, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))

const red = (await page(`(() => { const c = document.createElement('canvas'); c.width = 300; c.height = 400; const g = c.getContext('2d'); g.fillStyle = 'rgb(255,0,0)'; g.fillRect(0, 0, 300, 400); return c.toDataURL('image/png') })()`)).split(',')[1]
await call('configure_viewport', { viewport_id: id, location: { latitude: 21.0285, longitude: 105.8542 }, camera_image: { name: 'red.png', content_base64: red } })
await call('navigate', { viewport_id: id, url: site + '#again' })
await call('navigate', { viewport_id: id, action: 'reload' })
assert.equal(await where(), '21.0285,105.8542,20')
c = await camera()
const [r, g, b] = c.middle.split(',').map(Number)
assert.ok(r > 230 && g < 40 && b < 40, c.middle)
console.log('ok MCP: other place, own picture, still there after a reload')

console.log('(an error is expected next)')
const bad = await call('configure_viewport', { viewport_id: id, camera_image: { name: 'x.png', content_base64: 'AAAA' } })
assert.match(bad.text, /PNG or JPEG/)
await call('configure_viewport', { viewport_id: id, location: null, camera: 'off' })
assert.equal(await where(), 'refused 1')
assert.equal(await camera(), 'NotAllowedError')
console.log('ok bad picture refused; both can be turned off again')
await call('destroy_viewport', { viewport_id: id })
process.exit(0)
