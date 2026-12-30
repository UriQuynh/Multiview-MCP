// <select> lists open over their control, whatever the device's pixel ratio (macOS).
// Start the app as for fit.mjs. Real menus appear on screen for a moment.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { call } from './client.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const finder = join(mkdtempSync(join(tmpdir(), 'mv-')), 'menu-window')
execFileSync('swiftc', [new URL('./menu-window.swift', import.meta.url).pathname, '-o', finder])
const ws = new WebSocket((await (await fetch('http://127.0.0.1:9334/json')).json())[0].webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))
let n = 0
const waiting = new Map()
ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d) }
const main = async (expression) => {
  const { result } = await new Promise((r) => (waiting.set(++n, r), ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true } }))))
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description)
  return result.result.value
}
const WIN = `require('electron').BrowserWindow.getAllWindows()[0]`
const PANE = `${WIN}.contentView.children.find((v) => v.webContents?.getURL().includes('5055/select'))`
const pid = await main('process.pid')
const menuWindow = async (secs = 3) => {
  const out = (await promisify(execFile)(finder, [String(pid), String(secs)])).stdout.trim()
  return out === 'none' ? null : out.split(' ').map(Number)
}
await main(`(() => { const w = ${WIN}; if (!w.isVisible()) { w.setOpacity(0); w.setIgnoreMouseEvents(true); w.showInactive() }
  const { Menu } = require('electron'); if (!globalThis.realPopup) { globalThis.realPopup = Menu.prototype.popup; Menu.prototype.popup = function (o) { globalThis.menu = this; return realPopup.call(this, o) } } })()`)
const close = () => main(`menu.closePopup(${WIN})`)
/** What a mouse does on a menu row, without taking over the real mouse. */
const choose = (i) => main(`(() => { menu.items[${i}].click(); menu.closePopup(${WIN}) })()`)
for (const v of (await call('list_viewports')).json) await call('destroy_viewport', { viewport_id: v.id })

let id
const page = async (script) => (await call('evaluate_script', { viewport_id: id, script })).json.result
const press = async (sel) => {
  const r = await page(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, iw: innerWidth } })()`)
  const v = await main(`({ c: ${WIN}.getContentBounds(), b: ${PANE}.getBounds() })`)
  const k = v.b.width / r.iw
  const at = JSON.stringify({ x: Math.round((r.x + r.w / 2) * k), y: Math.round((r.y + r.h / 2) * k), button: 'left', clickCount: 1 })
  // "require" only exists while the expression runs, so look the pane up before the timeout.
  await main(`(() => { const wc = ${PANE}.webContents; setTimeout(() => { for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...${at} }) }, 0) })()`)
  return { k, left: v.c.x + v.b.x + r.x * k, middle: v.c.y + v.b.y + (r.y + r.h / 2) * k }
}
for (const preset of ['desktop-1920', 'iphone-15-pro', 'ipad-air']) {
  id = (await call('create_viewport', { name: preset, preset_id: preset, persistent: false })).json.id
  await call('navigate', { viewport_id: id, url: 'http://127.0.0.1:5055/select' })
  for (const [width, height] of [[1500, 950], [900, 700]]) {
    await main(`${WIN}.setBounds({ x: 60, y: 60, width: ${width}, height: ${height} })`)
    await sleep(700)
    for (const picked of [0, 2]) {
      await page(`document.querySelector('#s').selectedIndex = ${picked}`)
      const want = await press('#s')
      const m = await menuWindow()
      assert.ok(m, `${preset}: a menu opens`)
      const row = m[1] + 5 + (picked + 0.5) * 24
      assert.ok(Math.abs(m[0] - want.left) <= 3 && Math.abs(row - want.middle) <= 8, `${preset} at ${want.k.toFixed(2)}, option ${picked}: menu ${m}, control ${JSON.stringify(want)}`)
      await close()
      await sleep(250)
    }
  }
  console.log('ok', preset, 'list lies over its control')
  if (preset !== 'ipad-air') await call('destroy_viewport', { viewport_id: id })
}

await page(`document.querySelector('#s').selectedIndex = 0; ev.length = 0`)
await press('#s'); assert.ok(await menuWindow()); await choose(1); await sleep(300)
assert.deepEqual(await page('ev'), ['input:100 / trang', 'change:100 / trang'])
await press('#s'); assert.ok(await menuWindow()); await choose(1); await sleep(300)
assert.equal((await page('ev')).length, 2, 'the same option again is no change')
await press('#s'); assert.ok(await menuWindow()); await close(); await sleep(300)
assert.equal((await page('ev')).length, 2, 'dismissing changes nothing')
console.log('ok choosing fires input and change once')

await press('#g'); assert.ok(await menuWindow())
assert.deepEqual(await main('menu.items.map((i) => [i.type, i.label.trim(), i.enabled, i.checked])'), [['normal', 'A && B', false, false], ['checkbox', 'a', true, true], ['checkbox', 'b', false, false], ['separator', '', true, false], ['checkbox', 'c', true, false]])
await choose(4); await sleep(300)
assert.equal(await page(`document.querySelector('#g').value`), 'c')
console.log('ok groups, disabled options, separators')

for (const sel of ['#own', '#off']) { await press(sel); assert.equal(await menuWindow(0.7), null, `${sel} opens nothing`) }
await page(`document.querySelector('#s').focus()`)
await main(`${PANE}.webContents.focus(), 1`)
await main(`(() => { const wc = ${PANE}.webContents; setTimeout(() => wc.sendInputEvent({ type: 'keyDown', keyCode: 'Space' }), 0) })()`)
assert.ok(await menuWindow(), 'Space opens the list'); await close(); await sleep(300)
console.log('ok page cancel, disabled control, keyboard')

const t = Date.now()
await call('click', { viewport_id: id, selector: '#s' })
assert.ok(await menuWindow(), 'MCP click opens the list')
await call('navigate', { viewport_id: id, url: 'http://127.0.0.1:5055/select?2' })
await sleep(300)
assert.equal(await menuWindow(0.3), null, 'navigation closes the list')
assert.ok(Date.now() - t < 10_000)
await call('fill', { viewport_id: id, selector: '#s', value: '200 / trang' })
assert.equal(await page(`document.querySelector('#s').value`), '200 / trang')
console.log('ok MCP click, navigate, fill')
await call('destroy_viewport', { viewport_id: id })
process.exit(0)
