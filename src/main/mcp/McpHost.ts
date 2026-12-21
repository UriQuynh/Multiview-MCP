import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { registerTools, type ToolContext } from './tools'
import type { AppConfig } from '../config'
import type { McpStatus } from '../../shared/types'

const MAX_BODY_BYTES = 25 * 1024 * 1024 // base64 uploads
const SESSION_IDLE_MS = 30 * 60 * 1000

interface HttpSession {
  transport: StreamableHTTPServerTransport | SSEServerTransport
  server: McpServer
  lastSeen: number
}

/**
 * Hosts the MCP server over:
 *   - stdio                (app launched by a local agent with --mcp-stdio)
 *   - Streamable HTTP      POST/GET/DELETE /mcp         (current spec, SSE streaming inside)
 *   - legacy HTTP+SSE      GET /sse + POST /messages    (older clients; optional)
 * Every MCP session gets its own McpServer instance; all share one ViewportManager.
 */
export class McpHost {
  private http: Server | null = null
  private sessions = new Map<string, HttpSession>()
  private tokenDigest: Buffer
  private port: number | null = null
  private stdioActive = false
  private sweeper: NodeJS.Timeout | null = null

  constructor(
    private readonly cfg: AppConfig,
    private readonly ctx: ToolContext,
    token: string,
    private readonly endpointFile: string
  ) {
    this.tokenDigest = sha256(token)
  }

  private newServer(): McpServer {
    const server = new McpServer(
      { name: 'multiview-mcp', version: '0.1.0' },
      {
        capabilities: { tools: {} },
        instructions:
          'Multi-viewport browser testing workspace. Each viewport is an isolated browser profile (own cookies/storage/proxy) emulating a device. ' +
          'Typical loop: list_viewports or create_viewport (one per account) -> navigate -> get_accessibility_tree -> click/fill by ref -> capture_screenshot / get_console_logs. ' +
          'Use execute_parallel_flow to drive several accounts at once.'
      }
    )
    registerTools(server, this.ctx)
    return server
  }

  setToken(token: string): void {
    this.tokenDigest = sha256(token)
    // Existing sessions were authorised with the old token: drop them.
    for (const [id, s] of this.sessions) {
      void s.transport.close()
      this.sessions.delete(id)
    }
  }

  // ---------------------------------------------------------------- stdio

  async startStdio(): Promise<void> {
    const server = this.newServer()
    await server.connect(new StdioServerTransport())
    this.stdioActive = true
  }

  // ---------------------------------------------------------------- HTTP

  async startHttp(): Promise<void> {
    const h = this.cfg.mcp.http
    if (!h.enabled) return
    this.http = createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        console.error('[mcp] request error', err)
        if (!res.headersSent) json(res, 500, { error: 'internal_error' })
        else res.end()
      })
    })
    this.http.requestTimeout = 0 // SSE streams are long-lived
    this.http.headersTimeout = 30_000

    // Port conflict handling: walk forward from the preferred port.
    for (let p = h.port; p <= h.port + h.portSearchRange; p++) {
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (e: Error) => {
            this.http!.off('listening', onListening)
            reject(e)
          }
          const onListening = () => {
            this.http!.off('error', onError)
            resolve()
          }
          this.http!.once('error', onError)
          this.http!.once('listening', onListening)
          this.http!.listen(p, h.host)
        })
        this.port = p
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
      }
    }
    if (this.port === null) throw new Error(`No free port in ${h.port}-${h.port + h.portSearchRange}`)

    await fs.writeFile(
      this.endpointFile,
      JSON.stringify({ url: this.httpUrl, pid: process.pid, startedAt: new Date().toISOString() }, null, 2),
      { mode: 0o600 }
    )
    this.sweeper = setInterval(() => this.sweep(), 60_000)
    console.error(`[mcp] Streamable HTTP on ${this.httpUrl}${h.legacySse ? ` (legacy SSE on ${this.sseUrl})` : ''}`)
  }

  get httpUrl(): string | null {
    if (this.port === null) return null
    const host = this.cfg.mcp.http.host === '0.0.0.0' ? '127.0.0.1' : this.cfg.mcp.http.host
    return `http://${host}:${this.port}/mcp`
  }

  get sseUrl(): string | null {
    return this.httpUrl && this.cfg.mcp.http.legacySse ? this.httpUrl.replace(/\/mcp$/, '/sse') : null
  }

  status(tokenPreview: string): McpStatus {
    return {
      httpUrl: this.httpUrl,
      sseUrl: this.sseUrl,
      tokenPreview,
      stdio: this.stdioActive,
      activeSessions: this.sessions.size + (this.stdioActive ? 1 : 0),
      bindHost: this.cfg.mcp.http.host
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')

    if (url.pathname === '/health') return json(res, 200, { ok: true })

    // DNS-rebinding protection: a loopback-bound server must only answer to loopback Host names.
    if (!this.hostAllowed(req)) return json(res, 403, { error: 'host_not_allowed' })
    // Browsers send Origin; agents don't. Refuse cross-site browser calls outright.
    const origin = req.headers.origin
    if (origin && !this.originAllowed(origin)) return json(res, 403, { error: 'origin_not_allowed' })

    if (!this.authorised(req)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="multiview-mcp"')
      return json(res, 401, { error: 'unauthorized', hint: 'Send Authorization: Bearer <token> (see the app toolbar or mcp-token.json)' })
    }

    if (url.pathname === '/mcp') return this.handleStreamable(req, res)
    if (this.cfg.mcp.http.legacySse && url.pathname === '/sse' && req.method === 'GET') return this.handleLegacySse(res)
    if (this.cfg.mcp.http.legacySse && url.pathname === '/messages' && req.method === 'POST') return this.handleLegacyPost(req, res, url)
    json(res, 404, { error: 'not_found' })
  }

  private async handleStreamable(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sid = req.headers['mcp-session-id']
    const sessionId = Array.isArray(sid) ? sid[0] : sid
    const body = req.method === 'POST' ? await readJson(req) : undefined

    if (sessionId) {
      const s = this.sessions.get(sessionId)
      if (!s || !(s.transport instanceof StreamableHTTPServerTransport)) {
        return json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null })
      }
      s.lastSeen = Date.now()
      return s.transport.handleRequest(req, res, body)
    }

    if (req.method !== 'POST' || !isInitializeRequest(body)) {
      return json(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Missing mcp-session-id (send initialize first)' }, id: null })
    }

    const server = this.newServer()
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        this.sessions.set(id, { transport, server, lastSeen: Date.now() })
      }
    })
    transport.onclose = () => {
      if (transport.sessionId) this.sessions.delete(transport.sessionId)
      void server.close()
    }
    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  }

  private async handleLegacySse(res: ServerResponse): Promise<void> {
    const transport = new SSEServerTransport('/messages', res)
    const server = this.newServer()
    this.sessions.set(transport.sessionId, { transport, server, lastSeen: Date.now() })
    res.on('close', () => {
      this.sessions.delete(transport.sessionId)
      void server.close()
    })
    await server.connect(transport)
  }

  private async handleLegacyPost(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const id = url.searchParams.get('sessionId') ?? ''
    const s = this.sessions.get(id)
    if (!s || !(s.transport instanceof SSEServerTransport)) return json(res, 404, { error: 'unknown sessionId' })
    s.lastSeen = Date.now()
    const body = await readJson(req)
    await s.transport.handlePostMessage(req, res, body)
  }

  // ---------------------------------------------------------------- security helpers

  private authorised(req: IncomingMessage): boolean {
    const h = req.headers.authorization ?? ''
    const m = /^Bearer\s+(.+)$/i.exec(h)
    if (!m) return false
    return timingSafeEqual(sha256(m[1].trim()), this.tokenDigest)
  }

  private hostAllowed(req: IncomingMessage): boolean {
    const bind = this.cfg.mcp.http.host
    const loopbackBind = bind === '127.0.0.1' || bind === 'localhost' || bind === '::1'
    const extra = this.cfg.mcp.http.allowedHosts
    if (!loopbackBind && extra.length === 0) return true // explicit LAN/tunnel exposure; Bearer still required
    const host = (req.headers.host ?? '').toLowerCase()
    const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
    return ['127.0.0.1', 'localhost', '[::1]'].includes(name) || extra.map((x) => x.toLowerCase()).includes(name) || extra.includes(host)
  }

  private originAllowed(origin: string): boolean {
    try {
      const o = new URL(origin)
      return ['127.0.0.1', 'localhost', '[::1]'].includes(o.hostname) || this.cfg.mcp.http.allowedHosts.includes(o.hostname)
    } catch {
      return false
    }
  }

  private sweep(): void {
    const cutoff = Date.now() - SESSION_IDLE_MS
    for (const [id, s] of this.sessions) {
      if (s.lastSeen < cutoff && s.transport instanceof StreamableHTTPServerTransport) {
        void s.transport.close()
        this.sessions.delete(id)
      }
    }
  }

  async stop(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper)
    for (const s of this.sessions.values()) await s.transport.close().catch(() => undefined)
    this.sessions.clear()
    await new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()))
    // Only remove the discovery file if it is still ours: a newer instance may already own it.
    const current = await fs.readFile(this.endpointFile, 'utf8').then((t) => JSON.parse(t) as { pid?: number }).catch(() => null)
    if (current?.pid === process.pid) await fs.rm(this.endpointFile, { force: true })
  }
}

function sha256(s: string): Buffer {
  return createHash('sha256').update(s).digest()
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Payload too large'), { status: 413 })
    chunks.push(chunk as Buffer)
  }
  if (size === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
