# Conflict and edge-case checklist

Status key: ✅ handled in code and checked in the smoke test · ☑️ handled in code, not yet exercised end-to-end · ⚠️ known limit, with mitigation.

## A. Cookie leakage and session bleeding

| # | Risk | How it is prevented | Status |
|---|---|---|---|
| A1 | Two viewports share cookies / localStorage / IndexedDB | Each viewport gets its own `Session` from partition `persist:session_<uuid>` (or `session_<uuid>` in memory). A Session is a Chromium BrowserContext, so cookie jar, DOM storage, IndexedDB, Cache Storage, service workers, HTTP cache, auth cache and socket pools (including WebSockets) are all separate. | ✅ 3 accounts on one origin, each saw only its own cookie + localStorage |
| A2 | Something falls back to `session.defaultSession` | No viewport code path uses the default session; the shell window uses it but never loads remote content. | ✅ |
| A3 | Popups (OAuth, payment) open in another session | `setWindowOpenHandler` gives child windows the opener's exact `session`. Non-http(s) popups are denied. | ☑️ |
| A4 | Two profiles map to the same on-disk partition | Partition name embeds a UUID generated once per profile; the manager refuses to create a viewport whose partition is already open. | ✅ |
| A5 | Headers or UA set for one account leak to others | Extra headers are added in that Session's `webRequest.onBeforeSendHeaders` (covers workers and service workers too); UA via `session.setUserAgent` + CDP override on that WebContents only. | ✅ `X-Tenant` seen only from its pane |
| A6 | A proxy change leaves old keep-alive sockets on the previous route | `session.closeAllConnections()` after every `setProxy`. | ☑️ |
| A7 | Logging out one account | `clear_session_data` / "Clear session data" wipes storage, cache, auth cache and host cache of that one Session. `destroy_viewport purge=true` also deletes the stored profile. | ☑️ |
| A8 | Persistent login lost when the app is killed | Cookies + DOM storage are flushed every 15 s and on quit; SIGINT/SIGTERM go through graceful quit. A `kill -9` can lose at most ~15 s of cookie writes. | ✅ logins survived a restart |
| A9 | Two app instances open the same profiles (LevelDB/SQLite lock corruption) | `app.requestSingleInstanceLock()` per userData dir. A second `--mcp-stdio` launch becomes a bridge instead of opening the profiles. Use `MULTIVIEW_USER_DATA` for truly separate workspaces. | ✅ |
| A10 | Downloads from different accounts overwrite each other | Each viewport downloads into `<userData>/downloads/<viewportId>/` with a timestamp prefix. | ☑️ |
| A11 | Page in a viewport reaches the app's IPC | Viewports run sandboxed, `contextIsolation`, no Node. Their preload exposes nothing to the page. Shell IPC handlers reject any sender other than the shell window. | ✅ by design |

## B. Fingerprint and network boundaries

| # | Risk | Handling | Status |
|---|---|---|---|
| B1 | WebRTC reveals the real IP behind a proxy | `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')` on every viewport. | ☑️ |
| B2 | UA string and Client Hints disagree | Presets build UA and `userAgentMetadata` from the embedded Chromium version; `Sec-CH-UA-*` headers follow the preset. iOS presets send a Safari UA, but the engine is still Blink and `navigator.userAgentData` still exists, so this tests server-side sniffing only, not WebKit rendering. | ✅ / ⚠️ |
| B3 | Timezone / locale | CDP `setTimezoneOverride` / `setLocaleOverride` + `Accept-Language`, reapplied on each main-frame navigation. | ✅ timezone |
| B4 | SOCKS5 with username/password | Chromium does not support SOCKS5 auth. Use an HTTP(S) proxy for authenticated routes, or a local unauthenticated forwarder. | ⚠️ |
| B5 | Permission prompts differ per account (geolocation, camera, notifications) | Denied by default in every session; only clipboard write, fullscreen and pointer lock are allowed. Location and camera can be turned on per pane: a chosen position, and a test picture or this computer's camera (that one only by the user, never over MCP). The test camera does not reach cross-origin iframes. | ✅ |
| B6 | Canvas/WebGL/audio fingerprints are identical across viewports | Same machine, same GPU. Not spoofed: this is a testing tool, not an anti-detect browser. Use proxies plus distinct accounts for rate-limit separation. | ⚠️ out of scope |

## C. Ports and transports

| # | Risk | Handling | Status |
|---|---|---|---|
| C1 | Port 7801 already in use | Walks forward up to `portSearchRange` ports, writes the real URL to `mcp-endpoint.json` (bridge reads it). | ☑️ |
| C2 | A stale instance deletes the new instance's discovery file on exit | The file records the PID; an exiting instance removes it only if it is still its own. (Found and fixed during testing.) | ✅ |
| C3 | DNS rebinding from a malicious web page to the loopback server | When bound to loopback, only `localhost / 127.0.0.1 / [::1]` (plus configured `allowedHosts`) Host headers are served; browser `Origin` headers from other sites get 403. | ✅ 403 |
| C4 | Unauthenticated access | Bearer token on every route except `/health`; compared with `timingSafeEqual` on SHA-256 digests. "Rotate" issues a new token and drops existing HTTP sessions. | ✅ 401 |
| C5 | Exposing to cloud agents | Keep bind on 127.0.0.1 and put an HTTPS tunnel / reverse proxy in front, adding its hostname to `allowedHosts`. Binding `0.0.0.0` is allowed but plain HTTP. | ⚠️ |
| C6 | stdout pollution breaks stdio framing | In `--mcp-stdio` mode all `console.*` go to stderr. On Windows, packaged GUI apps have no stdout: use `node stdio-bridge.js`. | ✅ Linux / ⚠️ Windows |
| C7 | Abandoned HTTP sessions pile up | Idle Streamable HTTP sessions closed after 30 min; legacy SSE sessions end when the stream closes. | ☑️ |
| C8 | Huge request bodies | 25 MB cap (base64 uploads). | ☑️ |

## D. Memory, CPU and process guardrails

| # | Risk | Handling | Status |
|---|---|---|---|
| D1 | Too many viewports exhaust RAM | Admission control: `maxViewports` (default 16) and `minFreeMemoryMB` (default 768). Clear error tells the agent what to do. | ☑️ |
| D2 | Hidden panes burn CPU | Panes that are hidden and idle for `autoSleepAfterSec` are frozen with the Page Lifecycle API; any action wakes them first. Non-focused panes render at `backgroundFrameRate` (30 fps); background throttling is on. | ☑️ |
| D3 | Log buffers grow without bound | Console and network buffers are ring buffers (500 each by default), with a dropped counter. | ✅ |
| D4 | A crashed renderer | `render-process-gone` marks the pane crashed (red dot + Reload); the next action reloads it. Other panes are separate processes and keep running. | ☑️ |
| D5 | A hung CDP call wedges a pane forever | Every CDP command has a 30 s timeout; every navigation and wait has its own timeout; the per-pane queue moves on after a failure. (Found during testing: synthetic mouse events on touch-emulated pages could stall. Touch presets now use real taps.) | ✅ |
| D6 | Memory visibility | Per-pane working set from `app.getAppMetrics()` shown in each pane header and in `list_viewports`. | ☑️ |

## E. Concurrency and determinism

| # | Risk | Handling | Status |
|---|---|---|---|
| E1 | Two agents act on the same pane at once | Per-viewport FIFO (`KeyedSerialQueue`). Different panes stay parallel. | ✅ |
| E2 | Two lanes of a parallel flow target the same pane | Rejected up front. | ☑️ |
| E3 | A lane fails while another waits at a barrier (deadlock) | The failing lane breaks every barrier it would still reach; waiters fail at once with the reason. | ✅ |
| E4 | Clicking before the element is ready or while covered | Auto-wait for existence, visibility, enabled state and hit-test; error names the covering element. `force=true` overrides. | ✅ |
| E5 | Wrong click position on scaled or panned panes | Page coordinates are converted to visual-viewport space and multiplied by the pane's fit scale. (Found during testing.) | ✅ |
| E6 | `networkidle` never reached because of WebSockets / long polling | Treated as idle after 4× the idle window with no new activity. | ☑️ |
| E7 | Flow timeout | `timeout_ms` (default 120 s) returns an error; steps already queued still finish on their panes. | ⚠️ |

## F. Layout (native views over a React UI)

| # | Risk | Handling | Status |
|---|---|---|---|
| F1 | Native views paint over HTML dialogs | All panes hide while a dialog is open. | ✅ |
| F2 | Partially scrolled panes overlap the toolbar | A pane is shown only if its cell is fully inside the canvas. | ☑️ |
| F3 | Shell zoom (Ctrl +/-) misplaces panes | The preload multiplies rects by the shell zoom factor. | ☑️ |
| F5 | A pane zoomed larger than the canvas could never be shown (see F2) | Auto-fit caps every size at the canvas. Panes that do not fit together scroll. | ✅ |
| F4 | Mobile page wider than the device (overflowing content) | Same as real Chrome on Android: the page zooms out, so `innerWidth` can exceed the device width while `documentElement.clientWidth` stays at the device width. Fix the page, or test with `clientWidth`. | ⚠️ expected behaviour |
| F6 | `<select>` lists open away from their control (macOS) | Chromium places its native list with the emulated pixel ratio instead of the screen's. The preload opens the list through main, which knows the pane's real place. Not covered: selects inside iframes and `showPicker()`. | ✅ `select.mjs` |

## G. File and script safety

| # | Risk | Handling | Status |
|---|---|---|---|
| G1 | Remote agent uploads arbitrary local files (e.g. `~/.ssh`) | `upload_file` only reads from `<userData>/uploads` and `mcp.uploadRoots` (symlinks resolved); remote agents send `content_base64`. | ☑️ |
| G2 | Navigation to `file://`, `chrome://`, `devtools://` | Only `http`, `https` and `about:` are allowed for tools, the UI and in-page navigations. | ✅ |
| G3 | Arbitrary JS via `evaluate_script` | Can be disabled with `mcp.allowEvaluate=false` (also disables the flow `evaluate` step). It runs only inside the target pane's page. | ☑️ |
| G4 | Proxy passwords at rest | Encrypted with `safeStorage` (Keychain / DPAPI / libsecret); masked in the UI and in `list_viewports`. Falls back to base64 where no keychain exists (headless Linux), which is obfuscation only. | ⚠️ on headless Linux |
