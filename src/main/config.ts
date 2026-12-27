import { app } from 'electron'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { AtomicJsonFile } from './util/atomicJson'

export interface AppConfig {
  mcp: {
    http: {
      enabled: boolean
      /** 127.0.0.1 by default. Set 0.0.0.0 only behind a firewall / tunnel: Bearer auth is always on. */
      host: string
      /** Preferred port; if busy, the next free port in [port, port+portSearchRange] is used. */
      port: number
      portSearchRange: number
      /** Extra Host header values allowed (DNS-rebinding protection), e.g. a tunnel hostname. */
      allowedHosts: string[]
      /** Also expose the deprecated HTTP+SSE transport at /sse + /messages for older clients. */
      legacySse: boolean
    }
    /** Allow the `evaluate_script` tool (arbitrary JS in the page). */
    allowEvaluate: boolean
    /** Absolute directories upload_file may read from (plus <userData>/uploads). */
    uploadRoots: string[]
  }
  limits: {
    maxViewports: number
    /** Refuse new viewports when system free memory falls under this (MB). */
    minFreeMemoryMB: number
    /** Panes not shown and idle for this long are frozen (0 = never). */
    autoSleepAfterSec: number
    /** Frame rate for panes that are not focused (focused pane runs at 60). */
    backgroundFrameRate: number
    consoleBufferSize: number
    networkBufferSize: number
  }
}

const DEFAULTS: AppConfig = {
  mcp: {
    http: {
      enabled: true,
      host: '127.0.0.1',
      port: 7801,
      portSearchRange: 20,
      allowedHosts: [],
      legacySse: true
    },
    allowEvaluate: true,
    uploadRoots: []
  },
  limits: {
    maxViewports: 16,
    minFreeMemoryMB: 768,
    autoSleepAfterSec: 600,
    backgroundFrameRate: 30,
    consoleBufferSize: 500,
    networkBufferSize: 500
  }
}

export const paths = {
  get userData() {
    return app.getPath('userData')
  },
  get config() {
    return join(app.getPath('userData'), 'config.json')
  },
  get profiles() {
    return join(app.getPath('userData'), 'profiles.json')
  },
  /** Saved login profiles for auto-login (passwords encrypted via safeStorage). */
  get credentials() {
    return join(app.getPath('userData'), 'credentials.json')
  },
  /** Session-only cookies and sessionStorage of persistent panes (encrypted via safeStorage). */
  get logins() {
    return join(app.getPath('userData'), 'logins.json')
  },
  get token() {
    return join(app.getPath('userData'), 'mcp-token.json')
  },
  /** Written at startup so the stdio bridge can find the running app. */
  get endpoint() {
    return join(app.getPath('userData'), 'mcp-endpoint.json')
  },
  get uploads() {
    return join(app.getPath('userData'), 'uploads')
  },
  downloads(viewportId: string) {
    return join(app.getPath('userData'), 'downloads', viewportId)
  }
}

function merge<T>(base: T, over: unknown): T {
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return (over ?? base) as T
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  if (over && typeof over === 'object') {
    for (const [k, v] of Object.entries(over)) out[k] = k in out ? merge(out[k], v) : v
  }
  return out as T
}

export async function loadConfig(): Promise<AppConfig> {
  const file = new AtomicJsonFile<Partial<AppConfig>>(paths.config, {})
  const raw = await file.read()
  const cfg = merge(DEFAULTS, raw)
  // CLI / env overrides (useful for CI and for running several app instances side by side).
  const portArg = process.argv.find((a) => a.startsWith('--mcp-port='))
  if (portArg) cfg.mcp.http.port = Number(portArg.split('=')[1])
  if (process.env.MULTIVIEW_MCP_PORT) cfg.mcp.http.port = Number(process.env.MULTIVIEW_MCP_PORT)
  if (process.env.MULTIVIEW_MCP_HOST) cfg.mcp.http.host = process.env.MULTIVIEW_MCP_HOST
  await file.write(cfg) // materialise defaults so users can discover/edit them
  return cfg
}

interface TokenFile {
  token: string
  createdAt: string
}

export async function loadOrCreateToken(rotate = false): Promise<string> {
  if (process.env.MULTIVIEW_MCP_TOKEN) return process.env.MULTIVIEW_MCP_TOKEN
  const file = new AtomicJsonFile<TokenFile | null>(paths.token, null, 0o600)
  const existing = rotate ? null : await file.read()
  if (existing?.token) return existing.token
  const token = randomBytes(32).toString('base64url')
  await file.write({ token, createdAt: new Date().toISOString() })
  return token
}
