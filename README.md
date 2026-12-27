# Multiview MCP Workspace

One desktop window, many isolated browser viewports. Each viewport emulates its own
device (iPhone, Android, iPad, laptop, desktop or a custom size) and keeps its own
cookies, storage, cache and proxy, so you can log 10+ different accounts into the same
site side by side. A built-in MCP server lets AI agents create viewports, drive them and
run multi-account test flows in parallel.

![8 viewports in one window](docs/img/ui-8panes.png)

* Architecture, structure, stack, tool list: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
* Conflict and edge-case checklist: [docs/EDGE_CASES.md](docs/EDGE_CASES.md)

## Run

Requires Node 20+.

```bash
npm install
npm run dev          # hot-reload development
npm run build && npm start
npm run typecheck
```

On first start the app creates `config.json`, `mcp-token.json` and `mcp-endpoint.json`
in its userData folder (`~/.config/multiview-mcp`, `~/Library/Application Support/multiview-mcp`
or `%APPDATA%\multiview-mcp`).

## Use the UI

* **+ Viewport**: name, role (admin / staff / customer…), device, start URL, optional proxy,
  and whether its login is kept. Add as many as you need (default limit 16, see config).
* Change any pane's device from the drop-down in its header; the login stays.
* **Layout**: Auto-fit (default: every pane takes the shape of its device, so there are no empty
  bars), Grid (auto or fixed columns, Fit or fixed-size zoom with scrolling), Focus + strip, or Tabs.
* **Arrange and zoom** (Auto-fit): drag a pane's header to move it. Drag its right or bottom edge, or
  use the % menu next to the URL, to choose its size; the other panes share what is left. Double-click
  an edge, or pick Auto, to go back. **Fit window** shrinks the app window around the panes.
  Layout, order and sizes are remembered.
* **Arrange ▾**: put the selected pane on the left, right, top or bottom half (the others share the other
  half) or show only that pane; lay all panes out in two or three columns, one large + two small, or four
  quarters; make the app window full screen, fill the screen, or move it to another display. Panes that
  do not fit in the chosen places continue below: scroll down.
* **Sync**: mark panes with ⇄, turn Sync on, and scrolls/clicks/navigation in the focused
  pane are replayed on the others.
* ☾ freezes a pane to save CPU, ⚙ opens its DevTools, ✕ closes it (shift-click also wipes its login).
* **Logins are kept**: a closed pane is listed at the top of **+ Viewport** and reopens still signed in, also after a
  restart. A pane an agent opened as temporary shows **Keep login**: click it before closing. Apps on an emulator or
  simulator keep their own logins. Agents use `list_saved_viewports`, `reopen_viewport` and `keep_login`.
* **+ Device**: open a real Android Emulator, an iOS Simulator or an Android phone connected over USB as a pane. Click and
  drag to touch, scroll with the wheel, type with the keyboard (accents work on emulators and simulators), open a
  URL or deep link from the bar (`localhost` reaches this computer's dev server) and rotate with ⟳. No emulator window opens. Closing the pane
  shuts the device down only if Multiview started it. Android needs the Android SDK (Android Studio)
  and at least one virtual device; iOS needs Xcode on a Mac with Apple silicon. iPhones connected
  over USB are not supported.
* **App files**: **+ Device → Open an app file…**, then pick a device: the app is installed and started. On an
  open device use ⇩ or drop the file on its pane (agents: `device_install_app`). Android takes `.apk` (not
  `.aab`, which is only for Google Play). The iOS Simulator takes a simulator build as `.app`, or packed in
  `.zip`, `.tar.gz` (what Expo EAS gives) or `.ipa`. A build for real iPhones cannot run there: Multiview says
  so and how to make one that can.
* **Location and camera** (side panel, per pane, refused by default): give the page a test position, and a
  test picture as its camera (for example a QR code or a portrait) or this computer's own camera. The site
  under test may save them as real data. Agents use `configure_viewport` (`location`, `camera`, `camera_image`).
* The side panel edits timezone, locale, proxy, CPU throttle and extra headers, and shows
  every MCP tool call.

## Connect an agent

HTTP (remote or local):

```json
{ "url": "http://127.0.0.1:7801/mcp", "headers": { "Authorization": "Bearer <Copy token>" } }
```

stdio (local agents):

```json
{ "command": "node", "args": ["/path/to/multiview-mcp/out/main/stdio-bridge.js"] }
```

or let the agent start the app itself: `"command": "/path/to/electron-or-packaged-app", "args": [".", "--mcp-stdio"]`.

## Environment overrides

`MULTIVIEW_USER_DATA`, `MULTIVIEW_MCP_PORT`, `MULTIVIEW_MCP_HOST`, `MULTIVIEW_MCP_TOKEN`,
`MULTIVIEW_HIDDEN=1` (no window or Dock icon, for automated tests), `MULTIVIEW_DEBUG=1` (verbose queue/navigation logs on stderr). `--mcp-port=<n>` also works.

## Packaging

`npm run dist:mac` builds an unsigned `dist/mac-arm64/Multiview MCP.app`.
