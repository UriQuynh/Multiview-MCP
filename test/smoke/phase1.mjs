import { writeFileSync } from 'node:fs'
import { client, call } from './client.mjs'
const tools = await client.listTools()
console.log('TOOLS', tools.tools.length, tools.tools.map(t => t.name).join(','))
const site = 'http://127.0.0.1:5055/'
const a = (await call('create_viewport', { name: 'Admin', role: 'admin', preset_id: 'iphone-15-pro', timezone: 'Asia/Ho_Chi_Minh' })).json
const b = (await call('create_viewport', { name: 'Staff', role: 'staff', preset_id: 'pixel-8', extra_headers: { 'X-Tenant': 'acme' } })).json
const c = (await call('create_viewport', { name: 'Customer', role: 'customer', preset_id: 'desktop-1920' })).json
const d = (await call('create_viewport', { name: 'Guest', preset_id: 'ipad-air', persistent: false })).json
console.log('created', [a, b, c, d].map(v => v.id + ' ' + v.partition).join('\n'))
const flow = await call('execute_parallel_flow', { lanes: ['admin', 'staff', 'customer'].map(role => ({ role, steps: [
  { action: 'navigate', url: site },
  { action: 'fill', selector: '#u', value: role + '-user' },
  { action: 'click', selector: 'text=Sign in' },
  { action: 'wait_for', selector: '#who', text: 'Logged in as' },
  { action: 'barrier', name: 'all-logged-in' },
  { action: 'navigate', url: site },
  { action: 'assert', selector: '#who', text_contains: role + '-user' },
  { action: 'screenshot', label: 'after login' }
]})) })
const fj = JSON.parse(flow.first); console.log('FLOW ok=', fj.ok, 'images', flow.imgs.length); for (const l of fj.lanes) console.log(' lane', l.lane, l.ok, l.steps.map(s => s.action + (s.ok ? ':ok' : ':FAIL ' + s.error) + '(' + s.ms + 'ms)').join(' '))

await call('navigate', { viewport_id: d.id, url: site })
for (const v of [a, b, c, d]) {
  const env = await call('evaluate_script', { viewport_id: v.id, script: `({cookie: document.cookie, env: JSON.parse(document.getElementById('env').textContent), who: document.getElementById('who').textContent})` })
  console.log(v.settings.name, JSON.stringify(env.json?.result))
}
const hdr = await call('evaluate_script', { viewport_id: b.id, script: `fetch('/headers').then(r=>r.json())` })
console.log('staff headers x-tenant=', hdr.json?.result?.['x-tenant'], 'sec-ch-ua-mobile=', hdr.json?.result?.['sec-ch-ua-mobile'], 'sec-ch-ua-platform=', hdr.json?.result?.['sec-ch-ua-platform'])
const hdrA = await call('evaluate_script', { viewport_id: a.id, script: `fetch('/headers').then(r=>r.json())` })
console.log('admin x-tenant=', hdrA.json?.result?.['x-tenant'])
const ax = await call('get_accessibility_tree', { viewport_id: d.id })
console.log('AX\n' + ax.text.slice(0, 700))
const ref = Number(/button "Count 0" \[ref=(\d+)\]/.exec(ax.text)?.[1])
const clk = await call('click', { viewport_id: d.id, ref })
console.log('click by ref', ref, clk.text)
console.log('after click:', (await call('query_dom', { viewport_id: d.id, selector: '#inc' })).json?.[0]?.text)
await call('fill', { viewport_id: d.id, selector: '#u', value: 'typed' })
await call('press_key', { viewport_id: d.id, key: 'Control+A' })
await call('press_key', { viewport_id: d.id, key: 'Backspace' })
console.log('after ctrl+a backspace value=', (await call('query_dom', { viewport_id: d.id, selector: '#u' })).json?.[0]?.attributes['(value)'])
console.log('console', (await call('get_console_logs', { viewport_id: a.id })).text.slice(0, 400))
console.log('neterr', (await call('get_network_errors', { viewport_id: a.id })).text.slice(0, 400))
console.log('scroll', (await call('scroll', { viewport_id: c.id, delta_y: 300 })).text)
const shots = await call('capture_screenshot', {})
console.log('grid shots', shots.imgs.length, shots.text)
shots.imgs.forEach((im, i) => writeFileSync(`/home/user/smoke/shot-${i}.${im.mimeType.split('/')[1]}`, Buffer.from(im.data, 'base64')))
const blocked = await call('navigate', { viewport_id: a.id, url: 'file:///etc/passwd' })
console.log('file url blocked:', blocked.text)
console.log('list', (await call('list_viewports')).json.map(v => `${v.settings.name} ${v.status} ${v.visible} ${v.url}`).join(' | '))
await client.close()
process.exit(0)
