import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ViewportManager } from '../viewports/ViewportManager'
import type { DeviceManager } from '../devices/DeviceManager'
import { registerDeviceTools } from './deviceTools'
import type { Viewport } from '../viewports/Viewport'
import type { ParallelFlowRunner, FlowLane } from '../viewports/ParallelFlowRunner'
import * as auto from '../viewports/automation'
import type { AppConfig } from '../config'
import type { Credential, CredentialStore } from '../credentials/CredentialStore'
import { autoLogin } from '../viewports/login'
import type { McpActivity } from '../../shared/types'

export interface ToolContext {
  manager: ViewportManager
  devices: DeviceManager
  flows: ParallelFlowRunner
  credentials: CredentialStore
  config: AppConfig
  uploadsDir: string
  onActivity: (a: McpActivity) => void
}

export type Content = CallToolResult['content']
export type ToolRegistrar = <S extends z.ZodRawShape>(name: string, description: string, shape: S, handler: (args: z.objectOutputType<S, z.ZodTypeAny>) => Promise<Content>) => void

const text = (value: unknown): Content => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]

// Optional page state after an action, so the agent does not need a second call just to look.
const snapshotShape = {
  snapshot: z
    .boolean()
    .optional()
    .describe('Also return the page state after the action: url, title and the accessibility tree with [ref=N] (saves a separate get_accessibility_tree call)'),
  snapshot_max_nodes: z.number().int().optional().describe('Node limit for snapshot (default 300)')
}

async function settle(vp: Viewport, ms = 2000): Promise<void> {
  // Give a click/keypress a moment to start a navigation or re-render, then wait for loading to stop.
  await new Promise((r) => setTimeout(r, 120))
  if (!vp.wc.isLoading()) return
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(t)
      vp.wc.off('did-stop-loading', done)
      resolve()
    }
    const t = setTimeout(done, ms)
    vp.wc.on('did-stop-loading', done)
  })
}

async function withSnapshot(vp: Viewport, a: { snapshot?: boolean; snapshot_max_nodes?: number }, result: Content): Promise<Content> {
  if (!a.snapshot) return result
  await settle(vp)
  const tree = await auto.accessibilityTree(vp, { maxNodes: a.snapshot_max_nodes ?? 300 })
  return [...result, { type: 'text', text: `--- page after action ---\nurl: ${vp.wc.getURL()}\ntitle: ${vp.wc.getTitle()}\n\n${tree}` }]
}

const viewportId = z.string().describe('Target viewport id (from list_viewports / create_viewport). Every action is scoped to this one viewport.')
const targetShape = {
  selector: z.string().optional().describe('CSS selector, "text=Sign in" (substring, case-insensitive; quote for exact) or "xpath=//button"'),
  ref: z.number().int().optional().describe('Element ref from get_accessibility_tree / query_dom (preferred: stable, unambiguous)')
}
const deviceShape = {
  preset_id: z.string().optional().describe('Device preset id (see list_device_presets), e.g. iphone-15-pro, pixel-8, ipad-air, desktop-1920'),
  width: z.number().int().optional().describe('Custom CSS width (overrides preset)'),
  height: z.number().int().optional().describe('Custom CSS height (overrides preset)'),
  device_scale_factor: z.number().optional(),
  mobile: z.boolean().optional(),
  touch: z.boolean().optional(),
  user_agent: z.string().optional()
}
const proxyShape = z
  .object({
    url: z.string().describe('http://host:port, https://host:port, socks5://host:port or socks4://host:port'),
    username: z.string().optional().describe('HTTP(S) proxy auth only — Chromium has no SOCKS5 auth'),
    password: z.string().optional(),
    bypass: z.string().optional()
  })
  .nullable()

const mediaShape = {
  location: z
    .object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().positive().optional().describe('Metres, default 20') })
    .nullable()
    .optional()
    .describe('Test position the page gets from navigator.geolocation. null = refuse location (the default). The site under test may store it as real data'),
  camera: z.enum(['off', 'test']).optional().describe('test = the page gets a test picture as its camera. off = refuse (the default). Only the user can choose the computer\'s own camera, in the app')
}
const geo = (l: { latitude: number; longitude: number; accuracy?: number } | null | undefined) => (l ? { ...l, accuracy: l.accuracy ?? 20 } : l)

function deviceOverride(a: { width?: number; height?: number; device_scale_factor?: number; mobile?: boolean; touch?: boolean; user_agent?: string }) {
  const o: Record<string, unknown> = {}
  if (a.width !== undefined) o.width = a.width
  if (a.height !== undefined) o.height = a.height
  if (a.device_scale_factor !== undefined) o.deviceScaleFactor = a.device_scale_factor
  if (a.mobile !== undefined) o.mobile = a.mobile
  if (a.touch !== undefined) o.touch = a.touch
  if (a.user_agent !== undefined) o.userAgent = a.user_agent
  return Object.keys(o).length ? o : undefined
}

/**
 * Registers every tool on one McpServer instance. One McpServer is created per MCP
 * client session (stdio, each Streamable HTTP session, each legacy SSE stream); all of
 * them share the same ViewportManager, whose per-viewport queue arbitrates concurrency.
 */
export function registerTools(server: McpServer, ctx: ToolContext): void {
  const { manager } = ctx

  const tool: ToolRegistrar = (name, description, shape, handler) => {
    server.registerTool(name, { description, inputSchema: shape }, (async (args: Parameters<typeof handler>[0]) => {
      const t0 = Date.now()
      const vid = (args as { viewport_id?: string }).viewport_id ?? (args as { device_id?: string }).device_id
      try {
        const content = await handler(args)
        ctx.onActivity({ at: t0, tool: name, viewportId: vid, ok: true, ms: Date.now() - t0 })
        return { content }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        ctx.onActivity({ at: t0, tool: name, viewportId: vid, ok: false, ms: Date.now() - t0, error: message })
        return { isError: true, content: text(`${name} failed: ${message}`) }
      }
    }) as never)
  }

  // ------------------------------------------------------------ session management

  tool(
    'create_viewport',
    'Create an isolated browser viewport with its own storage partition (cookies, localStorage, IndexedDB, cache, service workers). Use one viewport per account. First check list_saved_viewports: a closed pane may still be signed in to the account you need.',
    {
      name: z.string().optional(),
      role: z.string().optional().describe('Role tag for parallel flows, e.g. admin / staff / customer'),
      persistent: z.boolean().optional().describe('Leave this out for any account someone may want to use again: the login then survives closing and restarts (default true). false = temporary, the login is lost on close; only for throwaway checks'),
      start_url: z.string().optional(),
      ...deviceShape,
      proxy: proxyShape.optional(),
      extra_headers: z.record(z.string()).optional(),
      timezone: z.string().optional().describe('IANA zone, e.g. Asia/Ho_Chi_Minh'),
      locale: z.string().optional().describe('e.g. vi-VN'),
      cpu_throttle: z.number().min(1).max(20).optional(),
      ...mediaShape,
      credential: z.string().optional().describe('Name of a saved credential (save_credential). The new viewport logs in with it right away; its role and login_url fill in role / start_url when those are omitted.')
    },
    async (a) => {
      const cred = a.credential ? await ctx.credentials.get(a.credential) : null
      const vp = await manager.create({
        name: a.name ?? cred?.name,
        role: a.role ?? cred?.role,
        persistent: a.persistent,
        startUrl: cred ? undefined : a.start_url,
        presetId: a.preset_id,
        device: deviceOverride(a),
        proxy: a.proxy ?? null,
        extraHeaders: a.extra_headers,
        timezone: a.timezone,
        locale: a.locale,
        cpuThrottle: a.cpu_throttle,
        location: geo(a.location),
        camera: a.camera
      })
      if (!cred) return text(vp.summary())
      const login = await manager.withViewport(vp.id, (v) => autoLogin(v, { ...cred, loginUrl: a.start_url ?? cred.loginUrl }))
      return text({ ...vp.summary(), login })
    }
  )

  // ------------------------------------------------------------ credentials / auto-login

  const credentialShape = {
    role: z.string().optional().describe('Role tag copied to viewports created with this credential, e.g. admin / staff / customer'),
    login_url: z.string().optional().describe('Login page; opened before filling. Omit to log in on the page the viewport is already on'),
    username: z.string().optional(),
    password: z.string().optional(),
    username_selector: z.string().optional().describe('Only if auto-detection picks the wrong field'),
    password_selector: z.string().optional(),
    submit_selector: z.string().optional().describe('Default: the form\'s submit button, else Enter'),
    success_url_contains: z.string().optional().describe('Login counts as done once the URL contains this (default: password field gone or URL changed)'),
    success_text: z.string().optional().describe('…or once this text is on the page')
  }
  type CredArgs = { [K in keyof typeof credentialShape]?: string }
  const fromArgs = (name: string, a: CredArgs): Credential => ({
    name,
    role: a.role,
    loginUrl: a.login_url,
    username: a.username ?? '',
    password: a.password ?? '',
    usernameSelector: a.username_selector,
    passwordSelector: a.password_selector,
    submitSelector: a.submit_selector,
    successUrlContains: a.success_url_contains,
    successText: a.success_text
  })
  const overlay = (base: Credential, a: CredArgs): Credential => {
    const o = fromArgs(base.name, a)
    const out: Credential = { ...base }
    for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== '') (out as unknown as Record<string, unknown>)[k] = v
    return out
  }

  tool(
    'save_credential',
    'Save (or update) a named login, e.g. "admin" or "staff-1", so viewports can log in with login_viewport / create_viewport(credential) without typing. The password is stored encrypted in the OS keychain-backed store and is never returned.',
    { name: z.string(), ...credentialShape, username: z.string(), password: z.string() },
    async (a) => text({ saved: await ctx.credentials.save(fromArgs(a.name, a)) })
  )

  tool('list_credentials', 'List saved logins (name, role, username, login_url). Passwords are never shown.', {}, async () => text(await ctx.credentials.list()))

  tool('delete_credential', 'Delete a saved login.', { name: z.string() }, async (a) => text({ deleted: await ctx.credentials.delete(a.name) }))

  tool(
    'login_viewport',
    'Log a viewport in: opens the login page, finds the username/password fields (also two-step username → Next → password forms), fills them, submits and waits until the login completes. Use a saved credential by name, or pass username/password inline (add save_as to keep them). Inline fields override the saved ones.',
    {
      viewport_id: viewportId,
      credential: z.string().optional().describe('Saved credential name (list_credentials)'),
      ...credentialShape,
      save_as: z.string().optional().describe('Also save the inline login under this name'),
      timeout_ms: z.number().int().optional()
    },
    async (a) => {
      let cred = a.credential ? await ctx.credentials.get(a.credential) : fromArgs(a.save_as ?? 'inline', a)
      if (a.credential) cred = overlay(cred, a)
      if (!cred.username || !cred.password) throw new Error('Give credential (a saved name) or username + password.')
      if (a.save_as) await ctx.credentials.save({ ...cred, name: a.save_as })
      const result = await manager.withViewport(a.viewport_id, (vp) => autoLogin(vp, cred, a.timeout_ms ?? 30_000))
      return text({ credential: cred.name, username: cred.username, ...result })
    }
  )

  tool(
    'destroy_viewport',
    'Close a viewport. Its login is kept and reopen_viewport brings it back, unless it is temporary (persistent: false). purge=true wipes the login for good: only for accounts you created the pane for and nobody needs again.',
    { viewport_id: viewportId, purge: z.boolean().optional() },
    async (a) => {
      await manager.destroy(a.viewport_id, a.purge ?? false)
      return text(`destroyed ${a.viewport_id}`)
    }
  )

  tool('list_saved_viewports', 'List closed viewports whose login is still kept (id, name, role, url). Reopen one instead of logging in again.', {}, async () => text(await manager.saved()))

  tool('reopen_viewport', 'Reopen a closed viewport from list_saved_viewports, still signed in, on the page it was last on.', { viewport_id: viewportId }, async (a) => text((await manager.reopen(a.viewport_id)).summary()))

  tool(
    'keep_login',
    'Turn a temporary viewport (persistent: false) into a saved one, so its login survives closing and restarts. The page reloads; the viewport id stays the same.',
    { viewport_id: viewportId },
    async (a) => {
      const { complete } = await manager.keepLogin(a.viewport_id)
      return text({ ...manager.get(a.viewport_id).summary(), ...(complete ? {} : { note: 'The site also uses IndexedDB, which was not copied. Check that it is still signed in.' }) })
    }
  )

  tool('list_viewports', 'List all viewports with id, name, role, device, URL, status and memory.', {}, async () => text(manager.list()))

  tool('list_device_presets', 'List device presets usable with create_viewport / set_device_preset.', {}, async () =>
    text(manager.presets.map((p) => ({ id: p.presetId, label: p.label, class: p.deviceClass, size: `${p.width}x${p.height}@${p.deviceScaleFactor}x`, touch: p.touch })))
  )

  tool('set_device_preset', 'Change a viewport\'s emulated device (preset and/or custom size, DPR, touch, UA). Page keeps its session.', { viewport_id: viewportId, ...deviceShape }, async (a) => {
    const vp = manager.get(a.viewport_id)
    // New preset: start from it. No preset: keep the current device and apply the overrides.
    const base = a.preset_id ?? (vp.device.presetId === 'custom' ? undefined : vp.device.presetId)
    const device = manager.resolveDevice(base, a.preset_id ? deviceOverride(a) : { ...vp.device, presetId: undefined, label: vp.device.label, ...deviceOverride(a) } as never)
    await manager.update(a.viewport_id, { device })
    return text({ viewport_id: a.viewport_id, device })
  })

  tool(
    'assign_proxy',
    'Route one viewport through its own HTTP/HTTPS/SOCKS proxy (null = direct). Existing connections are closed so no request leaks through the old route.',
    { viewport_id: viewportId, proxy: proxyShape },
    async (a) => {
      await manager.update(a.viewport_id, { proxy: a.proxy })
      return text(`proxy for ${a.viewport_id}: ${a.proxy?.url ?? 'direct'}`)
    }
  )

  tool(
    'configure_viewport',
    'Update fingerprint/network settings of a viewport: extra headers, timezone, locale, CPU throttling, name, role, test location and test camera (with a picture, e.g. a QR code or portrait).',
    {
      viewport_id: viewportId,
      name: z.string().optional(),
      role: z.string().optional(),
      extra_headers: z.record(z.string()).optional(),
      timezone: z.string().optional(),
      locale: z.string().optional(),
      cpu_throttle: z.number().min(1).max(20).optional(),
      ...mediaShape,
      camera_image: z
        .object({ path: z.string().optional(), name: z.string().optional(), content_base64: z.string().optional() })
        .nullable()
        .optional()
        .describe('PNG / JPEG the test camera shows: a path inside allowed upload roots, or content_base64 + name. null = test pattern')
    },
    async (a) => {
      const patch: Record<string, unknown> = {}
      if (a.name !== undefined) patch.name = a.name
      if (a.role !== undefined) patch.role = a.role
      if (a.extra_headers !== undefined) patch.extraHeaders = a.extra_headers
      if (a.timezone !== undefined) patch.timezone = a.timezone
      if (a.locale !== undefined) patch.locale = a.locale
      if (a.cpu_throttle !== undefined) patch.cpuThrottle = a.cpu_throttle
      if (a.location !== undefined) patch.location = geo(a.location)
      if (a.camera !== undefined) patch.camera = a.camera
      if (a.camera_image !== undefined) {
        const f = a.camera_image
        patch.cameraImage = f ? (await auto.localFiles([{ path: f.path, name: f.name, contentBase64: f.content_base64 }], ctx.config.mcp.uploadRoots, ctx.uploadsDir))[0] : null
      }
      const vp = await manager.update(a.viewport_id, patch)
      return text(vp.summary())
    }
  )

  tool('clear_session_data', 'Delete cookies, storage, cache and auth cache of ONE viewport (logs that account out).', { viewport_id: viewportId }, async (a) => {
    await manager.withViewport(a.viewport_id, (vp) => vp.clearData())
    return text(`cleared ${a.viewport_id}`)
  })

  // ------------------------------------------------------------ navigation & interaction

  tool(
    'navigate',
    'Navigate a viewport to a URL (http/https only), or go back / forward / reload.',
    {
      viewport_id: viewportId,
      url: z.string().optional(),
      action: z.enum(['back', 'forward', 'reload']).optional(),
      wait_until: z.enum(['none', 'domcontentloaded', 'load', 'networkidle']).optional().describe('default: load'),
      timeout_ms: z.number().int().optional(),
      ...snapshotShape
    },
    async (a) => {
      if (!a.url && !a.action) throw new Error('Give url or action')
      return manager.withViewport(a.viewport_id, async (vp) => {
        await vp.navigate({ url: a.url, action: a.action }, a.wait_until ?? 'load', a.timeout_ms ?? 30_000)
        if (a.snapshot) return withSnapshot(vp, a, [])
        return text({ url: vp.wc.getURL(), title: vp.wc.getTitle() })
      })
    }
  )

  tool(
    'click',
    'Click an element (auto-waits until it exists, is visible, enabled and not covered).',
    { viewport_id: viewportId, ...targetShape, button: z.enum(['left', 'right', 'middle']).optional(), double: z.boolean().optional(), force: z.boolean().optional(), timeout_ms: z.number().int().optional(), ...snapshotShape },
    async (a) =>
      manager.withViewport(a.viewport_id, async (vp) => {
        const at = await auto.click(vp, a, { button: a.button, clickCount: a.double ? 2 : 1, force: a.force, timeoutMs: a.timeout_ms })
        return withSnapshot(vp, a, text({ clicked: a.selector ?? `ref=${a.ref}`, at }))
      })
  )

  tool(
    'fill',
    'Type into an input / textarea / contenteditable (replaces current value by default) or choose a <select> option by value or label.',
    { viewport_id: viewportId, ...targetShape, value: z.string(), clear: z.boolean().optional(), timeout_ms: z.number().int().optional(), ...snapshotShape },
    async (a) =>
      manager.withViewport(a.viewport_id, async (vp) => {
        const value = await auto.fill(vp, a, a.value, { clear: a.clear, timeoutMs: a.timeout_ms })
        return withSnapshot(vp, a, text({ value }))
      })
  )

  tool(
    'press_key',
    'Press a key or combo in the focused element: "Enter", "Tab", "Escape", "ArrowDown", "a", "Shift+Tab", "Control+A".',
    { viewport_id: viewportId, key: z.string(), repeat: z.number().int().min(1).max(50).optional(), ...snapshotShape },
    async (a) =>
      manager.withViewport(a.viewport_id, async (vp) => {
        await auto.pressKey(vp, a.key, a.repeat ?? 1)
        return withSnapshot(vp, a, text(`pressed ${a.key}`))
      })
  )

  tool(
    'scroll',
    'Scroll the page: by wheel delta, to top/bottom, or until an element is centred.',
    { viewport_id: viewportId, ...targetShape, delta_x: z.number().optional(), delta_y: z.number().optional(), to: z.enum(['top', 'bottom']).optional() },
    async (a) =>
      manager.withViewport(a.viewport_id, async (vp) =>
        text(await auto.scroll(vp, { target: a.selector || a.ref !== undefined ? a : undefined, deltaX: a.delta_x, deltaY: a.delta_y ?? (a.to ? undefined : 600), to: a.to }))
      )
  )

  tool(
    'upload_file',
    'Set files on an <input type=file>. Use local paths inside allowed upload roots, or send content_base64 + name.',
    {
      viewport_id: viewportId,
      ...targetShape,
      files: z.array(z.object({ path: z.string().optional(), name: z.string().optional(), content_base64: z.string().optional() })).min(1)
    },
    async (a) =>
      manager.withViewport(a.viewport_id, async (vp) => {
        const set = await auto.uploadFile(
          vp,
          a,
          a.files.map((f) => ({ path: f.path, name: f.name, contentBase64: f.content_base64 })),
          ctx.config.mcp.uploadRoots,
          ctx.uploadsDir
        )
        return text({ files: set })
      })
  )

  tool(
    'wait_for',
    'Wait until an element reaches a state, text appears, or the URL contains a string.',
    {
      viewport_id: viewportId,
      selector: z.string().optional(),
      state: z.enum(['attached', 'visible', 'hidden', 'detached']).optional(),
      text: z.string().optional(),
      url_contains: z.string().optional(),
      timeout_ms: z.number().int().optional()
    },
    async (a) =>
      manager.withViewport(a.viewport_id, async (vp) => {
        await auto.waitFor(vp, { selector: a.selector, state: a.state, text: a.text, urlContains: a.url_contains, timeoutMs: a.timeout_ms })
        return text('ok')
      })
  )

  if (ctx.config.mcp.allowEvaluate) {
    tool(
      'evaluate_script',
      'Run a JavaScript expression in the page of ONE viewport and return its JSON value (promises are awaited).',
      { viewport_id: viewportId, script: z.string(), timeout_ms: z.number().int().optional() },
      async (a) => manager.withViewport(a.viewport_id, async (vp) => text({ result: await auto.evaluate(vp, a.script, a.timeout_ms) }))
    )
  }

  // ------------------------------------------------------------ inspection

  tool(
    'capture_screenshot',
    'Screenshot one viewport, several, or all (grid comparison). Images are returned at CSS resolution unless resolution="device".',
    {
      viewport_id: z.string().optional(),
      viewport_ids: z.array(z.string()).optional().describe('Several viewports for side-by-side comparison; omit both to capture every viewport'),
      full_page: z.boolean().optional(),
      format: z.enum(['png', 'jpeg']).optional(),
      quality: z.number().int().min(1).max(100).optional(),
      resolution: z.enum(['css', 'device']).optional()
    },
    async (a) => {
      const ids = a.viewport_id ? [a.viewport_id] : (a.viewport_ids ?? manager.all().map((v) => v.id))
      if (ids.length === 0) throw new Error('No viewports')
      const format = a.format ?? (ids.length > 1 ? 'jpeg' : 'png')
      const shots = await Promise.all(
        ids.map((id) =>
          manager.withViewport(id, async (vp) => ({
            vp: vp.summary(),
            shot: await auto.screenshot(vp, { fullPage: a.full_page, format, quality: a.quality, resolution: a.resolution })
          }))
        )
      )
      const content: Content = []
      for (const { vp, shot } of shots) {
        content.push({ type: 'text', text: `${vp.settings.name} [${vp.id}] ${vp.settings.device.label} ${shot.width}x${shot.height} — ${vp.url}` })
        content.push({ type: 'image', data: shot.data, mimeType: shot.mimeType })
      }
      return content
    }
  )

  tool(
    'get_accessibility_tree',
    'Accessibility snapshot of the page as an indented outline. Interactive nodes carry [ref=N] for click/fill. Best way to find targets deterministically.',
    { viewport_id: viewportId, root_selector: z.string().optional(), max_nodes: z.number().int().optional(), interesting_only: z.boolean().optional() },
    async (a) =>
      manager.withViewport(a.viewport_id, async (vp) =>
        text(`url: ${vp.wc.getURL()}\ntitle: ${vp.wc.getTitle()}\n\n` + (await auto.accessibilityTree(vp, { rootSelector: a.root_selector, maxNodes: a.max_nodes, interestingOnly: a.interesting_only })))
      )
  )

  tool(
    'query_dom',
    'Return elements matching a CSS selector with tag, text, attributes, bounding box, visibility and ref.',
    { viewport_id: viewportId, selector: z.string(), limit: z.number().int().optional(), include_html: z.boolean().optional() },
    async (a) => manager.withViewport(a.viewport_id, async (vp) => text(await auto.queryDom(vp, a.selector, a.limit ?? 20, a.include_html ?? false)))
  )

  tool(
    'get_console_logs',
    'Console messages, uncaught exceptions and browser log entries of one viewport (ring buffer).',
    { viewport_id: viewportId, level: z.enum(['all', 'error', 'warning']).optional(), since_ms: z.number().optional().describe('Only entries newer than this epoch ms'), limit: z.number().int().optional(), clear: z.boolean().optional() },
    async (a) => {
      const vp = manager.get(a.viewport_id)
      const level = a.level ?? 'all'
      const items = vp.console.list(
        (e) => (a.since_ms === undefined || e.at > a.since_ms) && (level === 'all' || (level === 'error' ? e.level === 'error' : e.level === 'error' || e.level === 'warning' || e.level === 'warn')),
        a.limit ?? 100
      )
      if (a.clear) vp.console.clear()
      return text({ dropped: vp.console.droppedCount, entries: items })
    }
  )

  tool(
    'get_network_errors',
    'Failed requests (DNS, CORS, blocked, aborted) and HTTP responses with status >= 400 for one viewport.',
    { viewport_id: viewportId, since_ms: z.number().optional(), limit: z.number().int().optional(), clear: z.boolean().optional() },
    async (a) => {
      const vp = manager.get(a.viewport_id)
      const items = vp.network.list((e) => a.since_ms === undefined || e.at > a.since_ms, a.limit ?? 100)
      if (a.clear) vp.network.clear()
      return text({ dropped: vp.network.droppedCount, entries: items })
    }
  )

  registerDeviceTools(tool, ctx.devices)

  // ------------------------------------------------------------ parallel flows

  const stepSchema = z
    .object({
      action: z.enum(['navigate', 'click', 'fill', 'press_key', 'scroll', 'wait_for', 'assert', 'screenshot', 'sleep', 'barrier', 'evaluate']),
      url: z.string().optional(),
      wait_until: z.enum(['none', 'domcontentloaded', 'load', 'networkidle']).optional(),
      selector: z.string().optional(),
      ref: z.number().int().optional(),
      value: z.string().optional(),
      key: z.string().optional(),
      delta_y: z.number().optional(),
      to: z.enum(['top', 'bottom']).optional(),
      text: z.string().optional(),
      state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional(),
      timeout_ms: z.number().int().optional(),
      text_contains: z.string().optional(),
      url_contains: z.string().optional(),
      title_contains: z.string().optional(),
      not: z.boolean().optional(),
      label: z.string().optional(),
      full_page: z.boolean().optional(),
      ms: z.number().optional(),
      name: z.string().optional().describe('barrier name: lanes that share a barrier name wait for each other there'),
      script: z.string().optional(),
      force: z.boolean().optional()
    })
    .passthrough()

  tool(
    'execute_parallel_flow',
    'Run test lanes concurrently, one lane per viewport/account (e.g. admin, staff, customer). Steps in a lane run in order; lanes run in parallel and can sync with "barrier" steps. Returns per-step results and any screenshots.',
    {
      lanes: z
        .array(z.object({ viewport_id: z.string().optional(), role: z.string().optional(), label: z.string().optional(), steps: z.array(stepSchema).min(1) }))
        .min(1),
      stop_on_failure: z.boolean().optional(),
      timeout_ms: z.number().int().optional()
    },
    async (a) => {
      const results = await ctx.flows.run(a.lanes as unknown as FlowLane[], { stop_on_failure: a.stop_on_failure, timeout_ms: a.timeout_ms })
      const summary = results.map((r) => ({ lane: r.label, viewport_id: r.viewport_id, ok: r.ok, steps: r.steps }))
      const content: Content = [{ type: 'text', text: JSON.stringify({ ok: results.every((r) => r.ok), lanes: summary }, null, 2) }]
      for (const r of results)
        for (const s of r.screenshots) {
          content.push({ type: 'text', text: s.label })
          content.push({ type: 'image', data: s.data, mimeType: s.mimeType })
        }
      return content
    }
  )
}
