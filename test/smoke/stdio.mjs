import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const [cmd, ...args] = process.argv.slice(2)
const client = new Client({ name: 'stdio-smoke', version: '1' })
await client.connect(new StdioClientTransport({ command: cmd, args, env: { ...process.env, MULTIVIEW_USER_DATA: '/tmp/mv-data' }, stderr: 'ignore', cwd: '/home/user/multiview-mcp' }))
const t = await client.listTools()
const r = await client.callTool({ name: 'list_viewports', arguments: {} })
console.log(cmd, args.join(' '), '-> tools', t.tools.length, '| viewports', JSON.parse(r.content[0].text).map(v => v.settings.name).join(','))
await client.close(); process.exit(0)
