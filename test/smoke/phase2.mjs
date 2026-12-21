import { client, call } from './client.mjs'
const list = (await call('list_viewports')).json
console.log('restored:', list.map(v => `${v.settings.name}(${v.settings.persistent ? 'persist' : 'ephemeral'}) ${v.url}`).join(' | '))
for (const v of list) {
  await call('navigate', { viewport_id: v.id, url: 'http://127.0.0.1:5055/' })
  const r = await call('evaluate_script', { viewport_id: v.id, script: `document.getElementById('who').textContent + ' | ls=' + localStorage.getItem('k')` })
  console.log(' ', v.settings.name, '->', r.json?.result)
}
const s = await call('set_device_preset', { viewport_id: list[0].id, preset_id: 'galaxy-s23' })
const w = await call('evaluate_script', { viewport_id: list[0].id, script: 'innerWidth + "x" + innerHeight + "@" + devicePixelRatio' })
console.log('after preset change:', w.json?.result, '| still', (await call('evaluate_script', { viewport_id: list[0].id, script: `document.cookie` })).json?.result)
const custom = await call('set_device_preset', { viewport_id: list[1].id, width: 600, height: 900, device_scale_factor: 1.5 })
console.log('custom:', (await call('evaluate_script', { viewport_id: list[1].id, script: 'innerWidth + "x" + innerHeight + "@" + devicePixelRatio' })).json?.result)
// proxy to a dead port -> request should fail in that viewport only
await call('assign_proxy', { viewport_id: list[2].id, proxy: { url: 'http://127.0.0.1:9', bypass: '' } })
const nav = await call('navigate', { viewport_id: list[2].id, url: 'http://example.invalid/', timeout_ms: 8000 })
console.log('proxied viewport nav:', nav.text.slice(0, 120))
const other = await call('navigate', { viewport_id: list[1].id, url: 'http://127.0.0.1:5055/', timeout_ms: 8000 })
console.log('non-proxied viewport nav:', other.text.slice(0, 80).replace(/\s+/g, ' '))
await call('assign_proxy', { viewport_id: list[2].id, proxy: null })
// unauthorized request
const res = await fetch(new URL('/mcp', 'http://127.0.0.1:7801'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
console.log('no-token status', res.status)
const res2 = await fetch('http://127.0.0.1:7801/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer x', host: 'evil.com' }, body: '{}' })
console.log('rebinding host status', res2.status)
// destroy + purge
await call('destroy_viewport', { viewport_id: list[2].id, purge: true })
console.log('after destroy:', (await call('list_viewports')).json.map(v => v.settings.name).join(','))
await client.close(); process.exit(0)
