import { client, call } from './client.mjs'
const presets = ['iphone-15-pro','pixel-8','galaxy-s23','iphone-se','ipad-air','galaxy-tab-s9','laptop-1366','desktop-1920']
const have = (await call('list_viewports')).json.length
for (let i = have; i < 8; i++) await call('create_viewport', { name: 'Account ' + (i+1), preset_id: presets[i], persistent: false, start_url: 'http://127.0.0.1:5055/' })
await new Promise(r => setTimeout(r, 2500))
console.log((await call('list_viewports')).json.map(v => v.settings.name + ':' + v.settings.device.label + ':' + v.visible).join(' | '))
await client.close(); process.exit(0)
