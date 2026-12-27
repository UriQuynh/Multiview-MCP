# Multiview MCP Workspace: architecture

A desktop app (Electron 45 + React 19 + TypeScript) that shows many isolated browser
viewports in one window, each emulating its own device and logged into its own
account, and exposes them to AI agents through a built-in MCP server.

## 1. High-level diagram

```mermaid
flowchart LR
  subgraph Agents
    A1["Local agent<br/>(Antigravity, Cursor, Claude Desktop)"]
    A2["Remote / cloud agent"]
  end

  subgraph App["Electron app (one process tree per userData dir)"]
    direction LR
    subgraph Main["Main process (Node)"]
      MCP["McpHost<br/>stdio · Streamable HTTP · legacy SSE<br/>Bearer auth · Host/Origin checks"]
      TOOLS["Tool layer (36 tools)<br/>zod-validated, viewport_id scoped"]
      FLOW["ParallelFlowRunner<br/>lanes · barriers"]
      VM["ViewportManager<br/>per-viewport serial queue"]
      RG["ResourceGuard<br/>admission · fps · auto-sleep · flush"]
      STORE["SessionPartitionStore<br/>profiles.json (atomic, safeStorage)"]
      IPC["Shell IPC<br/>(sender-checked)"]
    end
    subgraph Shell["Shell renderer (React)"]
      UI["Toolbar · Grid (placeholders) · Side panel"]
    end
    subgraph Views["WebContentsViews (one renderer process each)"]
      V1["Viewport 1<br/>persist:session_uuid1<br/>CDP: emulation + input"]
      V2["Viewport 2<br/>persist:session_uuid2"]
      VN["Viewport N<br/>session_uuidN (ephemeral)"]
    end
  end

  A1 -- "stdio (spawns app or bridge)" --> MCP
  A2 -- "HTTPS tunnel → http://127.0.0.1:7801/mcp" --> MCP
  MCP --> TOOLS --> VM
  TOOLS --> FLOW --> VM
  VM --> V1 & V2 & VN
  VM <--> STORE
  RG --> VM
  UI -- "cell rects, commands" --> IPC --> VM
  VM -- "viewport list events" --> UI
```

## 2. Components

| Component | File | Responsibility |
|---|---|---|
| Bootstrap | `src/main/index.ts` | Single-instance lock, config + token, shell window, wiring, graceful quit (flush cookies, close sessions, remove endpoint file). |
| ViewportManager | `src/main/viewports/ViewportManager.ts` | Create/destroy/update viewports, layout, focus, sync (broadcast) mode, restore persisted profiles. Every action on a viewport goes through `withViewport(id, fn)`: a per-viewport FIFO, so two agents never interleave inside the same page, while different viewports run fully in parallel. |
| Viewport | `src/main/viewports/Viewport.ts` | One `WebContentsView` + one `Session` (partition) + one CDP client. Applies proxy/UA/headers at the session layer, device metrics, touch, Client Hints, timezone, locale, CPU throttling via CDP. Collects console + network errors into ring buffers. Sleep/wake. |
| Cdp | `src/main/viewports/Cdp.ts` | Wrapper over `webContents.debugger` with a hard timeout on every command. No remote-debugging port is opened. |
| automation | `src/main/viewports/automation.ts` | click / fill / press_key / scroll / upload / query_dom / accessibility tree / wait_for / screenshots. Auto-waits for elements and actionability (visible, enabled, not covered). Taps on touch devices, mouse on desktop. |
| SessionPartitionStore | `src/main/viewports/SessionPartitionStore.ts` | Persists persistent profiles (id, partition, settings, `closedAt` once the pane is closed) atomically; proxy passwords are encrypted with the OS keychain (`safeStorage`). |
| LoginStateStore | `src/main/viewports/loginState.ts` | Session-only cookies and sessionStorage of persistent panes, which Chromium drops at exit. In `logins.json`, encrypted with `safeStorage` (not written at all without it). |
| ResourceGuard | `src/main/viewports/ResourceGuard.ts` | Admission control (max viewports, minimum free RAM), 60 fps only for the focused pane, auto-freeze of hidden idle panes, per-process memory metrics, periodic cookie flush. |
| ParallelFlowRunner | `src/main/viewports/ParallelFlowRunner.ts` | `execute_parallel_flow`: one lane per account, steps in order, lanes in parallel, named barriers between lanes, fail-fast barrier breaking. |
| McpHost | `src/main/mcp/McpHost.ts` | Transports, auth, DNS-rebinding protection, port fallback, session sweeping, discovery file. One `McpServer` per MCP session, all sharing the manager. |
| Tools | `src/main/mcp/tools.ts` | Tool definitions (zod schemas) and error mapping. |
| stdio bridge | `src/bridge/bridge.ts`, `stdio-bridge.ts` | stdio ⇄ Streamable HTTP proxy for agents that can only spawn a process while the app is already running. |
| Shell preload | `src/preload/shell.ts` | Typed, minimal `window.shellApi`. Corrects rects for shell zoom. |
| Viewport preload | `src/preload/viewport.ts` | Isolated-world listener used only by sync mode (leader pane reports trusted scroll/click). Inert otherwise. |
| React UI | `src/renderer/src/**` | Toolbar, auto-fit (`fitLayout.ts`, pure geometry) / grid / focus / tabs layouts, per-pane device picker and URL bar, add-viewport dialog, settings + MCP activity panel. |

### How native views are placed in a React grid

The React grid renders placeholders only. A `ResizeObserver` (plus window resize and
canvas scroll) reports every placeholder's rectangle to main, which calls
`view.setBounds()`. Native views cannot be clipped or put under HTML, so:

* a pane is shown only if its placeholder is **fully** inside the canvas (scrolling/panning
  hides partially visible panes, which show a placeholder instead);
* while any HTML overlay is open (the Add dialog), all rects are sent as hidden;
* panes the UI did not place (other tabs in tab mode) are hidden by main.

### Device panes (real emulators and phones)

`src/main/devices` opens Android Emulators, iOS Simulators and USB Android phones next to the viewports.
`DeviceManager` owns the panes, `DeviceDriver` is the interface each platform implements, and
`AndroidDriver` implements it with the SDK's own tools, `IosDriver` with `simctl` and the native
addon of [`@expo/serve-sim`](https://github.com/expo/expo-device-hub) (Apache-2.0). Unlike viewports, these panes are plain
HTML: main forwards frames over IPC and the shell draws them on a canvas, only while the pane
is mounted.

| | Emulator | USB phone, or an emulator started without a gRPC token |
|---|---|---|
| Picture | gRPC `streamScreenshot`, raw RGBA, at most 30 fps | `screenrecord` H.264, decoded with WebCodecs |
| Touch | gRPC `sendTouch` | emulator console, or `input motionevent` on phones |
| Text | gRPC `sendKey`; accents through the clipboard | `input text`, ASCII only |

* `EmulatorGrpc` is a small hand-written client on `node:http2`; the token comes from the file
  the emulator advertises itself in (`avd/running/pid_*.ini`).
* The encoder behind `screenrecord` holds back the last pictures until the screen changes
  again. That path therefore shows a screenshot once the picture has been still for 400 ms.
* gRPC pictures and touches use the unrotated panel; `toNatural` and `DeviceScreen` turn them.
* MCP coordinates are dp, the same as one pixel of `device_screenshot`.
* **iOS**: `simctl` boots, installs and opens URLs. Picture (JPEG, at most 30 fps), touch, keys and
  the accessibility tree come from the addon, which uses Apple's private simulator frameworks. It
  runs in its own process per simulator (`ios-helper.ts`), so a crash there only ends that pane,
  and a new Xcode may need a newer version of the package. Its picture and touches use the
  unrotated panel (`turnsFor`, `toPanel`).
* Text a US keyboard cannot type goes through the simulator's clipboard. iOS then asks whether the
  app may paste; `ownPasteButton` answers that question only when the text came from this app.
* The package is an optional dependency (Apple silicon only). Only its addon and WebRTC framework
  are packed, outside the asar.
* App files are checked before a device is touched (`appFile.ts`): `aapt2` reads an `.apk`'s name and id,
  `CFBundleSupportedPlatforms` tells a simulator build from one for real iPhones. Archives are unpacked to a
  temporary folder that is removed afterwards. `DeviceManager.installApp` installs, starts the app and reports
  through `DeviceSummary.install`, so the pane shows the same for a person and an agent. An app is never
  uninstalled automatically, because that would delete its data.
* An emulator needs about 2 GB, so starting one is refused when less than 2.5 GB is available.

### How device emulation is done

`Emulation.setDeviceMetricsOverride` (the DevTools device-mode mechanism) gives the page
the device's CSS viewport, DPR, `mobile` viewport semantics, screen size and orientation.
Its `scale` field only shrinks the rendered output so a 1920×1080 desktop or a
393×852 @3x phone fits in whatever cell it gets. Verified in the smoke test: an iPhone
15 Pro pane reports `393×852 @3` and a desktop pane `1920×1080 @1` while both are
drawn at a fraction of that size.

`webContents.enableDeviceEmulation()` was tried first and rejected: its `scale` shrinks
the layout viewport itself (the page saw `innerWidth = 182` instead of 393).

Because `scale` also applies to CDP input, automation multiplies page CSS coordinates by
the pane's fit scale and converts from layout to visual-viewport space (needed when a
mobile page pans to keep a focused input visible). See `Viewport.inputScale` and
`ACTIONABLE_FN` in `automation.ts`.

## 3. Project structure

```
multiview-mcp/
├─ electron.vite.config.ts      main (index + stdio-bridge), preload (shell + viewport), renderer
├─ package.json / tsconfig*.json
├─ docs/ARCHITECTURE.md, docs/EDGE_CASES.md
└─ src/
   ├─ shared/        types.ts (IPC names, DTOs) · devicePresets.ts
   ├─ main/
   │  ├─ index.ts · ipc.ts · config.ts
   │  ├─ util/       serial.ts (KeyedSerialQueue, withTimeout) · ringBuffer.ts · atomicJson.ts
   │  ├─ viewports/  ViewportManager · Viewport · Cdp · automation · SessionPartitionStore
   │  │              ResourceGuard · ParallelFlowRunner
   │  └─ mcp/        McpHost.ts · tools.ts
   ├─ bridge/        bridge.ts (library) · stdio-bridge.ts (entry)
   ├─ preload/       shell.ts · shell.d.ts · viewport.ts
   └─ renderer/      index.html · src/{main.tsx, App.tsx, styles.css, components/*}
```

## 4. Tech stack

| Package | Version tested | Why |
|---|---|---|
| electron | 45.8.2 | `WebContentsView`, `session.fromPartition`, built-in CDP (`webContents.debugger`). |
| @modelcontextprotocol/sdk | 1.32.3 | `McpServer.registerTool`, `StdioServerTransport`, `StreamableHTTPServerTransport`, `SSEServerTransport` (legacy), client transports for the bridge. |
| zod | 3.25.x | Tool input schemas (SDK accepts zod 3.25+ or 4). |
| electron-vite + vite 8 + @vitejs/plugin-react | 6.0 / 8.4 / 6.3 | Separate builds for main, two sandboxed preloads and the renderer. |
| react / react-dom | 19.3 | Shell UI. |
| typescript | 6.0 | Strict mode, two projects (node + web). |

Playwright is **not** required. Electron's own CDP client covers emulation, input,
accessibility, DOM, network and screenshots, without opening a debugging port (no
extra TCP port to collide with, and no endpoint another process could attach to). If you
later want Playwright's locator engine, start Electron with
`--remote-debugging-port=<port>` bound to localhost and use `chromium.connectOverCDP`,
mapping pages to viewports by `targetId`. That trade-off is listed in EDGE_CASES.md.

## 5. MCP transports and agent setup

| Transport | Endpoint | Auth | Use |
|---|---|---|---|
| Streamable HTTP | `POST/GET/DELETE http://127.0.0.1:7801/mcp` | `Authorization: Bearer <token>` | Remote/cloud agents (put an HTTPS tunnel or reverse proxy in front), modern local clients. |
| Legacy HTTP+SSE | `GET /sse`, `POST /messages?sessionId=` | Bearer | Older clients. Disable with `mcp.http.legacySse=false`. |
| stdio, app spawned by agent | `electron . --mcp-stdio` (or the packaged binary) | process ownership | If the app is not running it starts with the UI and serves MCP on stdio. If it is already running, the second process becomes a bridge to it. |
| stdio bridge | `node out/main/stdio-bridge.js` | reads token file | Recommended on Windows (GUI apps have no usable stdout there) and for agents that should not own the app's lifetime. |

The token lives in `<userData>/mcp-token.json` (mode 600); the bound URL is written to
`<userData>/mcp-endpoint.json`. `MULTIVIEW_MCP_TOKEN`, `MULTIVIEW_MCP_PORT`,
`MULTIVIEW_MCP_HOST`, `MULTIVIEW_USER_DATA` override them.

Example client configs:

```jsonc
// Remote / HTTP
{ "mcpServers": { "multiview": {
    "url": "http://127.0.0.1:7801/mcp",
    "headers": { "Authorization": "Bearer <token from the toolbar>" } } } }

// Local stdio
{ "mcpServers": { "multiview": {
    "command": "node", "args": ["/path/to/multiview-mcp/out/main/stdio-bridge.js"] } } }
```

## 6. Tool catalogue

| Group | Tools |
|---|---|
| Sessions | `create_viewport`, `destroy_viewport` (keeps the login unless `purge`), `list_saved_viewports`, `reopen_viewport`, `keep_login` (temporary pane to saved pane, same id), `list_viewports`, `list_device_presets`, `set_device_preset` (preset or custom W×H/DPR/touch/UA), `assign_proxy`, `configure_viewport` (headers, timezone, locale, CPU throttle, name, role), `clear_session_data` |
| Navigation & input | `navigate` (url / back / forward / reload, wait for none, domcontentloaded, load, networkidle), `click`, `fill`, `press_key`, `scroll`, `upload_file`, `wait_for`, `evaluate_script` (can be disabled). `navigate`, `click`, `fill` and `press_key` take `snapshot: true` to return url, title and the accessibility tree after the action (one call instead of two) |
| Logins | `save_credential`, `list_credentials`, `delete_credential` (named logins in `credentials.json`, passwords encrypted with Electron safeStorage and never returned), `login_viewport` (auto-detects username/password/submit, handles two-step forms, waits for success), `create_viewport(credential=...)` logs the new pane in right away |
| Inspection | `capture_screenshot` (one, several, or all panes for grid comparison), `get_accessibility_tree` (with `[ref=N]` handles), `query_dom`, `get_console_logs`, `get_network_errors` |
| Devices | `list_devices`, `open_device`, `close_device`, `device_open_url`, `get_device_ui`, `device_screenshot`, `device_tap`, `device_swipe`, `device_type`, `device_press` |
| Parallel | `execute_parallel_flow` (lanes by `viewport_id` or `role`, steps: navigate, click, fill, press_key, scroll, wait_for, assert, screenshot, sleep, barrier, evaluate) |

Example parallel flow (admin approves what the customer submits):

```json
{ "lanes": [
  { "role": "customer", "steps": [
    { "action": "navigate", "url": "https://shop.test/checkout" },
    { "action": "click", "selector": "text=Place order" },
    { "action": "wait_for", "text": "Order received" },
    { "action": "barrier", "name": "order-placed" },
    { "action": "barrier", "name": "order-approved" },
    { "action": "navigate", "url": "https://shop.test/orders" },
    { "action": "assert", "selector": ".status", "text_contains": "Approved" } ] },
  { "role": "admin", "steps": [
    { "action": "navigate", "url": "https://shop.test/admin/orders" },
    { "action": "barrier", "name": "order-placed" },
    { "action": "navigate", "url": "https://shop.test/admin/orders" },
    { "action": "click", "selector": "text=Approve" },
    { "action": "barrier", "name": "order-approved" },
    { "action": "screenshot", "label": "admin after approve" } ] }
] }
```

## 7. Configuration (`<userData>/config.json`)

Created with defaults on first start: `mcp.http.{enabled, host, port, portSearchRange,
allowedHosts, legacySse}`, `mcp.allowEvaluate`, `mcp.uploadRoots`,
`limits.{maxViewports, minFreeMemoryMB, autoSleepAfterSec, backgroundFrameRate,
consoleBufferSize, networkBufferSize}`.

## 8. What was verified

Smoke test on Linux under Xvfb (Electron 45.8.2), driven over Streamable HTTP and stdio:

* 22 tools listed; 8 panes with 8 different device presets rendered in one window.
* 3 accounts logged into the same origin in parallel via `execute_parallel_flow` with a
  barrier; each pane kept only its own cookie and localStorage value; an ephemeral pane
  saw neither.
* Per-pane `X-Tenant` header reached the server only from the pane it was set on;
  Client Hints headers (`Sec-CH-UA-Mobile: ?1`, `Sec-CH-UA-Platform: "Android"`) matched the preset;
  timezone override applied to one pane only.
* Viewport metrics: iPhone 15 Pro 393×852 @3, Pixel 8 412×915 @2.625, desktop 1920×1080 @1.
* Click by selector and by accessibility `ref`, tap on touch presets, fill, Ctrl+A/Backspace,
  console and 404 capture, grid screenshots, `file://` navigation refused.
* After a graceful restart, the 3 persistent panes came back still logged in; the ephemeral one was gone.
* A dead proxy on one pane failed only that pane (`ERR_PROXY_CONNECTION_FAILED`).
* No token → 401. Foreign `Host` header → 403.
* `electron . --mcp-stdio` works both as the primary instance and as a bridge to a running one;
  `node out/main/stdio-bridge.js` works.

Not exercised end-to-end yet: sync (broadcast) mode, auto-sleep, real SOCKS5/HTTP proxies
with credentials, macOS/Windows packaging.
