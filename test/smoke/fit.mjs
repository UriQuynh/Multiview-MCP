// Auto-fit layout in the real app. Start the app with
//   --remote-debugging-port=9333 --inspect=9334
// and an empty MULTIVIEW_USER_DATA first, and test/smoke/site.mjs for the page.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { client, call } from './client.mjs'

const connect = async (port, pick) => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
  const ws = new WebSocket(list.find(pick).webSocketDebuggerUrl)
  await new Promise((r) => (ws.onopen = r))
  let n = 0
  const waiting = new Map()
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data)
    waiting.get(d.id)?.(d)
  }
  const send = (method, params = {}) => new Promise((r) => (waiting.set(++n, r), ws.send(JSON.stringify({ id: n, method, params }))))
  const run = async (expression) => {
    const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description)
    return result.result.value
  }
  return { send, run }
}
const shell = await connect(9333, (t) => t.url.includes('renderer/index.html'))
const main = await connect(9334, () => true)
// Pages in a window that was never shown take no input: show it fully transparent, without focus.
await main.run(`(() => { const w = require('electron').BrowserWindow.getAllWindows()[0]; if (w.isVisible()) return; w.setOpacity(0); w.setIgnoreMouseEvents(true); w.showInactive() })()`)
const until = async (what, fn) => {
  let last
  for (let i = 0; i < 80; i++) {
    last = await fn()
    if (last === true) return
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.fail(`${what}: ${JSON.stringify(last)}`)
}

const rects = () =>
  shell.run(`[...document.querySelectorAll('.cell')].map(c => { const r = x => { const b = x.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height } }
    const head = c.querySelector('.cell-head'); return { id: c.dataset.pane, cell: r(c), body: r(c.querySelector('.cell-body')), cut: head.scrollWidth - head.clientWidth, zoom: c.querySelector('.zoom')?.value && c.querySelector('.zoom option').textContent } })`)
const views = () => main.run(`require('electron').BrowserWindow.getAllWindows()[0].contentView.children.filter(v => v.webContents && v.getVisible()).map(v => v.getBounds())`)
/** Every native view covers its pane's body up to rounding: no empty bars. */
const snug = async () => {
  const [cells, native] = [await rects(), await views()]
  if (!cells.length || cells.length !== native.length) return { cells: cells.length, native: native.length }
  // A very small pane stays 200 px wide, because its header buttons need that.
  const bad = cells.filter(({ body: b, cell }) => !native.some((v) => (cell.w <= 200 ? v.x >= b.x : Math.abs(v.x - b.x) <= 1.5 && b.w - v.width <= 2) && Math.abs(v.y - b.y) <= 1.5 && b.h - v.height <= 2 && v.width <= b.w + 1 && v.height <= b.h + 1))
  return bad.length ? { bad, native } : true
}
const mouse = (type, x, y, clickCount = 1) => shell.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount })

/** MCP click, then a real mouse click at the button's place on screen. */
const clicks = async (id, label) => {
  const count = async () => Number((await call('evaluate_script', { viewport_id: id, script: 'window.c || 0' })).json.result)
  const before = await count()
  await call('click', { viewport_id: id, selector: '#inc' })
  await until(`${label}: MCP click`, async () => (await count()) === before + 1)
  const at = (await call('evaluate_script', { viewport_id: id, script: `(() => { const r = document.querySelector('#inc').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: document.documentElement.clientWidth } })()` })).json.result
  assert.ok(at.w > 0)
  await main.run(`(async () => { const { webContents } = require('electron'); for (const wc of webContents.getAllWebContents()) {
    if (!wc.getURL().includes('5055/#${label.split(' ')[0]}')) continue
    const v = require('electron').BrowserWindow.getAllWindows()[0].contentView.children.find(v => v.webContents === wc)
    const k = v.getBounds().width / ${at.w}, x = Math.round(${at.x} * k), y = Math.round(${at.y} * k)
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 }) } })()`)
  await until(`${label}: mouse click`, async () => (await count()) === before + 2)
}

const open = async (name, preset_id) => {
  const { id } = (await call('create_viewport', { name, preset_id, persistent: false })).json
  await call('navigate', { viewport_id: id, url: `http://127.0.0.1:5055/#${name}` })
  return id
}
const step = (m) => console.log('ok', m)

for (const v of (await call('list_viewports')).json) await call('destroy_viewport', { viewport_id: v.id })
await shell.run('localStorage.clear()')
await shell.send('Page.reload')
await until('the shell is up', () => shell.run(`!!document.querySelector('.empty')`))
const phone = await open('phone', 'iphone-15-pro')
await until('one phone is snug', snug)
let [r] = await rects()
assert.equal(r.cut, 0, 'header is not cut off')
await clicks(phone, 'phone automatic')
step(`one phone: ${Math.round(r.body.w)}x${Math.round(r.body.h)}, ${r.zoom}`)

await shell.run(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Fit window').click()`)
await until('window wraps the phone', async () => {
  const c = await shell.run(`(() => { const c = document.querySelector('.canvas'); return [c.clientWidth, c.clientHeight] })()`)
  const [p] = await rects()
  return (c[0] - 16 - p.cell.w <= 3 && c[1] - 16 - p.cell.h <= 3) || { c, p }
})
await until('snug after Fit window', snug)
step('Fit window: ' + JSON.stringify(await main.run(`require('electron').BrowserWindow.getAllWindows()[0].getBounds()`)))
await main.run(`require('electron').BrowserWindow.getAllWindows()[0].setBounds({ width: 1680, height: 1000 })`)
await until('snug in the large window', snug)

for (const pct of [0.33, 0.67]) {
  await shell.run(`(() => { const s = document.querySelector('.zoom'); s.value = '${pct}'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await until(`zoom ${pct}`, async () => { const [p] = await rects(); return p.zoom === `${Math.round(pct * 100)}%` || p })
  await until(`snug at ${pct}`, snug)
  await clicks(phone, `phone ${pct}`)
  step(`zoom ${pct}: MCP and mouse clicks land`)
}

;[r] = await rects()
const edge = { x: r.cell.x + r.cell.w + 4, y: r.cell.y + r.cell.h / 2 }
await mouse('mousePressed', edge.x, edge.y)
await mouse('mouseMoved', edge.x + 40, edge.y)
await until('outline while dragging', () => shell.run(`!!document.querySelector('.ghost')`))
await mouse('mouseReleased', edge.x + 40, edge.y)
await until('dragging the edge widens the pane', async () => { const [p] = await rects(); return Math.abs(p.cell.w - r.cell.w - 40) <= 2 || p })
await until('snug after drag', snug)
await clicks(phone, 'phone dragged')
step('drag edge: ' + (await rects())[0].zoom)

const wide = await open('desktop', 'desktop-1920')
const pixel = await open('pixel', 'pixel-8')
await until('three panes are snug', snug)
await shell.run(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Reset sizes').click()`)
await until('snug after reset', snug)
for (const [id, name] of [[phone, 'phone'], [wide, 'desktop'], [pixel, 'pixel']]) await clicks(id, `${name} of three`)
const three = await rects()
assert.deepEqual(three.filter((x) => x.cut > 0), [], 'no header is cut off')
step('three panes: ' + three.map((x) => `${Math.round(x.cell.w)}x${Math.round(x.cell.h)} ${x.zoom}`).join(', '))

const order = () => shell.run(`[...document.querySelectorAll('.cell')].map(c => c.dataset.pane).join()`)
await shell.run(`(async () => { const cell = id => document.querySelector('[data-pane="' + id + '"]'), dt = new DataTransfer(), tick = () => new Promise(r => setTimeout(r, 50))
  const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }))
  const head = cell('${pixel}').querySelector('.cell-head'); fire(head, 'dragstart'); await tick(); fire(cell('${phone}'), 'dragover'); await tick(); fire(cell('${phone}'), 'drop'); await tick(); fire(head, 'dragend') })()`)
await until('drag moves a pane', async () => (await order()) === [pixel, phone, wide].join() || (await order()))
await until('snug after move', snug)
step('drag to move')

for (const layout of ['grid', 'focus', 'tabs', 'fit']) {
  await shell.run(`(() => { const s = [...document.querySelectorAll('.toolbar select')][0]; s.value = '${layout}'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await until(`${layout} shows its panes`, async () => { const v = (await views()).length; return v === (layout === 'tabs' ? 1 : 3) || v })
}
await until('snug again', snug)
step('other layouts still work')

const arrange = async (label) => {
  await shell.run(`document.querySelector('.arrange > button').click()`)
  await until('panes hide behind the menu', async () => (await views()).length === 0)
  await shell.run(`document.querySelector('.tile[aria-label^="${label}"]').click()`)
}
const names = { [phone]: 'phone', [wide]: 'desktop', [pixel]: 'pixel' }
for (const label of ['Two columns', 'Three columns', 'One large', 'Four quarters', 'Left half', 'Right half', 'Top half', 'Bottom half', 'Automatic']) {
  await arrange(label)
  // Two columns: the third pane is one screen further down, so it is not shown.
  if (label === 'Two columns') await until(label, async () => (await views()).length === 2 || (await views()))
  else {
    await until(label, snug)
    const v = (await rects())[0]
    await clicks(v.id, `${names[v.id]} ${label}`)
  }
}
await arrange('Only this pane')
await until('only one pane', async () => (await views()).length === 1 && (await snug()))
await arrange('Only this pane')
await until('all panes again', async () => (await views()).length === 3 && (await snug()))
step('arrange menu: every choice, clicks land')

const displays = await shell.run('shellApi.listDisplays()')
const other = displays.find((d) => !d.current)
if (other) {
  await shell.run(`shellApi.windowAction({ display: ${other.id} })`)
  await until('moved to the other display', async () => (await shell.run('shellApi.listDisplays()')).find((d) => d.current).id === other.id)
  await until('snug on the other display', snug)
  await shell.run(`shellApi.windowAction({ display: ${displays.find((d) => d.current).id} })`)
  await until('snug back on the first display', snug)
  step('move to another display and back')
}

if (process.env.SHOT) {
  await arrange(process.env.ARRANGE ?? 'Automatic')
  await until('snug for the picture', snug)
  await new Promise((r) => setTimeout(r, 600)) // a picture taken while a pane changes size can be garbled
  if (process.env.MENU) await shell.run(`document.querySelector('.arrange > button').click()`)
  // The shell's own screenshot has no native views: paint each pane's picture in its place.
  for (const id of [phone, wide, pixel]) {
    const { imgs } = await call('capture_screenshot', { viewport_id: id })
    await shell.run(`(async () => { const i = new Image(); i.className = 'shot'; i.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;z-index:3'; i.src = 'data:${imgs[0].mimeType};base64,${imgs[0].data}'; await i.decode(); document.querySelector('[data-pane="${id}"] .cell-body').append(i) })()`)
  }
  const { result } = await shell.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(process.env.SHOT, Buffer.from(result.data, 'base64'))
  await shell.run(`document.querySelectorAll('.shot').forEach(i => i.remove())`)
}
await client.close()
process.exit(0)
