import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          // Child process that drives an iOS Simulator (src/main/devices/IosDriver.ts).
          'ios-helper': resolve(__dirname, 'src/main/devices/ios-helper.ts'),
          // Stand-alone stdio <-> HTTP bridge for agents that must spawn a process
          // while the desktop app is already running (see docs/ARCHITECTURE.md §5).
          'stdio-bridge': resolve(__dirname, 'src/bridge/stdio-bridge.ts')
        }
      }
    }
  },
  preload: {
    build: {
      rollupOptions: {
        input: {
          shell: resolve(__dirname, 'src/preload/shell.ts'),
          viewport: resolve(__dirname, 'src/preload/viewport.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    build: { rollupOptions: { input: resolve(__dirname, 'src/renderer/index.html') } },
    plugins: [react()]
  }
})
