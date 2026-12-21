import type { WebContents } from 'electron'

type Listener = (params: any) => void

/**
 * Thin wrapper over Electron's built-in CDP client (webContents.debugger).
 * No Playwright/puppeteer process or remote-debugging port is needed, so there is
 * no extra TCP port to collide with and no cross-viewport CDP endpoint to leak.
 */
export class Cdp {
  private listeners = new Map<string, Set<Listener>>()
  private attached = false

  constructor(private readonly wc: WebContents) {}

  attach(): void {
    if (this.attached) return
    try {
      this.wc.debugger.attach('1.3')
    } catch (err) {
      // Already attached (e.g. after a renderer swap) is fine; anything else is fatal.
      if (!this.wc.debugger.isAttached()) throw err
    }
    this.attached = true
    this.wc.debugger.on('message', (_e, method, params) => {
      this.listeners.get(method)?.forEach((l) => {
        try {
          l(params)
        } catch {
          /* listener errors must never break the debugger pipe */
        }
      })
    })
    this.wc.debugger.on('detach', () => {
      this.attached = false
    })
  }

  get isAttached(): boolean {
    return this.attached && this.wc.debugger.isAttached()
  }

  /**
   * Every command has a hard timeout: a CDP call that never answers (renderer hung,
   * dialog open, process swapped) must not wedge the viewport's action queue forever.
   */
  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (!this.isAttached) this.attach()
    let timer: NodeJS.Timeout | undefined
    return Promise.race([
      this.wc.debugger.sendCommand(method, params) as Promise<T>,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`CDP ${method} timed out after ${timeoutMs} ms`)), timeoutMs)
      })
    ]).finally(() => clearTimeout(timer))
  }

  on(method: string, l: Listener): () => void {
    let set = this.listeners.get(method)
    if (!set) this.listeners.set(method, (set = new Set()))
    set.add(l)
    return () => set!.delete(l)
  }

  /** Resolves with the first event matching predicate, or rejects on timeout. */
  waitFor<T = any>(method: string, timeoutMs: number, predicate: (p: T) => boolean = () => true): Promise<T> {
    return new Promise((resolve, reject) => {
      const off = this.on(method, (p: T) => {
        if (!predicate(p)) return
        clearTimeout(timer)
        off()
        resolve(p)
      })
      const timer = setTimeout(() => {
        off()
        reject(new Error(`Timed out after ${timeoutMs} ms waiting for ${method}`))
      }, timeoutMs)
    })
  }

  detach(): void {
    this.listeners.clear()
    if (this.wc.isDestroyed()) return
    try {
      if (this.wc.debugger.isAttached()) this.wc.debugger.detach()
    } catch {
      /* ignore */
    }
    this.attached = false
  }
}
