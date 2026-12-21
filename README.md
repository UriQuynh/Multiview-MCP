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
  persistent or in-memory session. Add as many as you need (default limit 16, see config).
* Change any pane's device from the drop-down in its header; the login stays.
* **Layout**: Grid (auto or fixed columns, Fit or fixed-size zoom with scrolling),
  Focus + strip, or Tabs.
* **Sync**: mark panes with ⇄, turn Sync on, and scrolls/clicks/navigation in the focused
  pane are replayed on the others.
* ☾ freezes a pane to save CPU, ⚙ opens its DevTools, ✕ closes it (shift-click also wipes its login).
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
`MULTIVIEW_DEBUG=1` (verbose queue/navigation logs on stderr). `--mcp-port=<n>` also works.

## Packaging

Not included yet. `electron-builder` or Electron Forge can package `out/`; keep
`@modelcontextprotocol/sdk` and `zod` as runtime dependencies.
