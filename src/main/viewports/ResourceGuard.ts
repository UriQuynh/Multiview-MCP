import { app } from 'electron'
import type { Viewport } from './Viewport'
import type { AppConfig } from '../config'

/**
 * Memory/CPU guardrails.
 *  - Admission control: refuse new viewports past maxViewports or when free RAM is low.
 *  - Focus-aware frame rate: only the focused pane renders at 60 fps.
 *  - Auto-sleep: panes that are off-screen AND idle are frozen (Page lifecycle "frozen":
 *    timers, rAF and network callbacks pause; memory stays but CPU drops to ~0).
 *    Any MCP/UI action wakes the pane first, so tests never run against a frozen page.
 */
export class ResourceGuard {
  private timer: NodeJS.Timeout | null = null
  private memoryByPid = new Map<number, number>()

  constructor(
    private readonly limits: AppConfig['limits'],
    private readonly all: () => Viewport[],
    private readonly focusedId: () => string | null,
    private readonly flush: () => Promise<void> = async () => undefined
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), 15_000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
  }

  admit(currentCount: number): void {
    if (currentCount >= this.limits.maxViewports) {
      throw new Error(`Viewport limit reached (${this.limits.maxViewports}). Destroy one first or raise limits.maxViewports in config.json.`)
    }
    const freeMB = Math.round(process.getSystemMemoryInfo().free / 1024)
    if (freeMB < this.limits.minFreeMemoryMB) {
      throw new Error(`Only ${freeMB} MB of system memory free (minimum ${this.limits.minFreeMemoryMB} MB). Sleep or destroy viewports first.`)
    }
  }

  memoryMB(vp: Viewport): number | undefined {
    if (vp.wc.isDestroyed()) return undefined
    const kb = this.memoryByPid.get(vp.wc.getOSProcessId())
    return kb === undefined ? undefined : Math.round(kb / 1024)
  }

  applyFrameRates(): void {
    const focused = this.focusedId()
    for (const vp of this.all()) vp.setFrameRate(vp.id === focused || !focused ? 60 : this.limits.backgroundFrameRate)
  }

  private async tick(): Promise<void> {
    this.memoryByPid.clear()
    for (const m of app.getAppMetrics()) this.memoryByPid.set(m.pid, m.memory.workingSetSize)
    // Logins survive a crash / kill -9: persist cookies at least every tick.
    await this.flush()
    if (this.limits.autoSleepAfterSec <= 0) return
    const cutoff = Date.now() - this.limits.autoSleepAfterSec * 1000
    for (const vp of this.all()) {
      if (!vp.visible && vp.status !== 'sleeping' && vp.status !== 'crashed' && vp.lastActivityAt < cutoff) {
        await vp.sleep()
      }
    }
  }
}
