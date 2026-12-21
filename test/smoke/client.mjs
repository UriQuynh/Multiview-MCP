import { readFileSync, writeFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
const dir = process.env.MULTIVIEW_USER_DATA || '/tmp/mv-data'
const { url } = JSON.parse(readFileSync(dir + '/mcp-endpoint.json', 'utf8'))
const { token } = JSON.parse(readFileSync(dir + '/mcp-token.json', 'utf8'))
const client = new Client({ name: 'smoke', version: '1' })
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: 'Bearer ' + token } } }))
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 })
  const t = r.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
  const imgs = r.content.filter(c => c.type === 'image')
  if (r.isError) console.log(`!! ${name} ERROR: ${t}`)
  return { first: r.content[0]?.text, text: t, json: (() => { try { return JSON.parse(t) } catch { return null } })(), imgs }
}
export { client, call, url, token }
