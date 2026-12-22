/**
 * stdio <-> Streamable HTTP bridge.
 *
 * Lets a local agent that can only spawn a stdio MCP server (Antigravity, Cursor,
 * Claude Desktop, ...) talk to the ALREADY RUNNING desktop app, without starting a
 * second Electron instance (which would fight over the same profile directory).
 *
 *   node out/main/stdio-bridge.js   (entry: src/bridge/stdio-bridge.ts)
 *
 * Discovery: MULTIVIEW_MCP_URL / MULTIVIEW_MCP_TOKEN env vars, otherwise the
 * mcp-endpoint.json + mcp-token.json files the app writes to its userData folder.
 * Nothing is ever written to stdout except MCP frames.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const APP_DIR_NAME = 'multiview-mcp'

export function defaultUserDataDir(): string {
  if (process.env.MULTIVIEW_USER_DATA) return process.env.MULTIVIEW_USER_DATA
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), APP_DIR_NAME)
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', APP_DIR_NAME)
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), APP_DIR_NAME)
}

export function discoverEndpoint(userDataDir = defaultUserDataDir()): { url: string; token: string } {
  const url = process.env.MULTIVIEW_MCP_URL ?? (JSON.parse(readFileSync(join(userDataDir, 'mcp-endpoint.json'), 'utf8')) as { url: string }).url
  const token = process.env.MULTIVIEW_MCP_TOKEN ?? (JSON.parse(readFileSync(join(userDataDir, 'mcp-token.json'), 'utf8')) as { token: string }).token
  return { url, token }
}

async function connectUpstream(endpoint: { url: string; token: string }): Promise<Client> {
  const client = new Client({ name: 'multiview-stdio-bridge', version: '0.1.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(endpoint.url), {
      requestInit: { headers: { Authorization: `Bearer ${endpoint.token}` } }
    })
  )
  return client
}

/**
 * `rediscover` is called when the app no longer knows our session (it drops idle sessions, and forgets all of them on
 * restart), so the bridge can open a new one without the agent having to restart it.
 */
export async function runStdioBridge(
  endpoint: { url: string; token: string },
  rediscover: () => { url: string; token: string } = () => endpoint
): Promise<void> {
  let client = await connectUpstream(endpoint)
  let reconnecting: Promise<void> | null = null

  async function withSession<T>(request: (c: Client) => Promise<T>): Promise<T> {
    const used = client
    try {
      return await request(used)
    } catch (err) {
      // 404 means the app rejected the session before running anything, so sending the request again is safe.
      if (!(err instanceof StreamableHTTPError && err.code === 404)) throw err
      if (client === used) {
        // concurrent requests share one reconnect
        reconnecting ??= connectUpstream(rediscover())
          .then((fresh) => {
            client = fresh
            void used.close().catch(() => undefined)
          })
          .finally(() => {
            reconnecting = null
          })
        await reconnecting
      }
      return request(client)
    }
  }

  const upstream = client.getServerVersion()
  const server = new Server(
    { name: upstream?.name ?? 'multiview-mcp', version: upstream?.version ?? '0.1.0' },
    { capabilities: { tools: {} }, instructions: client.getInstructions() }
  )
  server.setRequestHandler(ListToolsRequestSchema, (req) => withSession((c) => c.listTools(req.params)))
  // Long parallel flows can exceed the SDK's 60 s default request timeout.
  server.setRequestHandler(
    CallToolRequestSchema,
    (req) => withSession((c) => c.callTool(req.params, undefined, { timeout: 15 * 60_000 })) as never
  )
  server.onclose = () => void client.close()
  await server.connect(new StdioServerTransport())
}

