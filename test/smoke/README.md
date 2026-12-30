# Smoke test (Streamable HTTP + stdio)

```bash
npm run build
node test/smoke/site.mjs &                         # test site on 127.0.0.1:5055 (cookie login)
MULTIVIEW_USER_DATA=/tmp/mv-data npx electron . &   # Linux CI: xvfb-run -a npx electron . --no-sandbox
MULTIVIEW_USER_DATA=/tmp/mv-data node test/smoke/phase1.mjs   # 4 panes, parallel 3-account login, isolation checks
# restart the app, then:
MULTIVIEW_USER_DATA=/tmp/mv-data node test/smoke/phase2.mjs   # persistence, presets, proxy, auth
node test/smoke/stdio.mjs node out/main/stdio-bridge.js       # stdio bridge
```

Auto-fit layout (sizes, drag, clicks at several zooms), about 5 seconds:

```bash
MULTIVIEW_HIDDEN=1 MULTIVIEW_USER_DATA=/tmp/mv-fit MULTIVIEW_MCP_PORT=7990 npx electron . --remote-debugging-port=9333 --inspect=9334 &
MULTIVIEW_USER_DATA=/tmp/mv-fit node test/smoke/fit.mjs       # SHOT=out.png also saves a picture
MULTIVIEW_USER_DATA=/tmp/mv-fit node test/smoke/media.mjs     # test location and test camera
MULTIVIEW_USER_DATA=/tmp/mv-fit node test/smoke/select.mjs    # <select> lists open over their control (macOS; menus flash on screen)
```
