// Entry point for `node out/main/stdio-bridge.js`. Library code lives in ./bridge.ts so the
// Electron main process can reuse it without triggering this auto-run.
import { discoverEndpoint, runStdioBridge } from './bridge'

runStdioBridge(discoverEndpoint(), () => discoverEndpoint()).catch((err) => {
  console.error('[bridge] cannot reach the multiview app. Is it running?', err instanceof Error ? err.message : err)
  process.exit(1)
})
