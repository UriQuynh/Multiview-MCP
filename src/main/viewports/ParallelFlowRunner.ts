import type { ViewportManager } from './ViewportManager'
import type { WaitUntil } from './Viewport'
import * as auto from './automation'
import { sleep, withTimeout } from '../util/serial'

export type FlowStep =
  | { action: 'navigate'; url: string; wait_until?: WaitUntil }
  | { action: 'click'; selector?: string; ref?: number; force?: boolean }
  | { action: 'fill'; selector?: string; ref?: number; value: string }
  | { action: 'press_key'; key: string }
  | { action: 'scroll'; selector?: string; delta_y?: number; to?: 'top' | 'bottom' }
  | { action: 'wait_for'; selector?: string; text?: string; url_contains?: string; state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeout_ms?: number }
  | { action: 'assert'; selector?: string; text_contains?: string; url_contains?: string; title_contains?: string; not?: boolean }
  | { action: 'screenshot'; label?: string; full_page?: boolean }
  | { action: 'sleep'; ms: number }
  | { action: 'barrier'; name: string }
  | { action: 'evaluate'; script: string }

export interface FlowLane {
  /** Either an explicit viewport id or a role assigned with create_viewport(role=...). */
  viewport_id?: string
  role?: string
  label?: string
  steps: FlowStep[]
}

export interface StepResult {
  index: number
  action: string
  ok: boolean
  ms: number
  detail?: unknown
  error?: string
}

export interface LaneResult {
  label: string
  viewport_id: string
  ok: boolean
  steps: StepResult[]
  screenshots: { label: string; data: string; mimeType: string }[]
}

/**
 * Named rendezvous point between lanes, e.g. "customer placed order" -> admin continues.
 * If any participant fails, the barrier breaks and every waiter fails fast (no deadlock).
 */
class Barrier {
  private arrived = 0
  private waiters: { resolve: () => void; reject: (e: Error) => void }[] = []
  private broken: Error | null = null
  constructor(
    readonly name: string,
    private readonly parties: number
  ) {}

  arrive(): Promise<void> {
    if (this.broken) return Promise.reject(this.broken)
    this.arrived++
    if (this.arrived >= this.parties) {
      this.waiters.forEach((w) => w.resolve())
      this.waiters = []
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }

  break(reason: string): void {
    if (this.broken || this.arrived >= this.parties) return
    this.broken = new Error(`barrier "${this.name}" broken: ${reason}`)
    this.waiters.forEach((w) => w.reject(this.broken!))
    this.waiters = []
  }
}

export class ParallelFlowRunner {
  constructor(
    private readonly manager: ViewportManager,
    private readonly opts: { allowEvaluate: boolean }
  ) {}

  async run(lanes: FlowLane[], options: { stop_on_failure?: boolean; timeout_ms?: number } = {}): Promise<LaneResult[]> {
    const resolved = lanes.map((l, i) => {
      const vp = l.viewport_id ? this.manager.get(l.viewport_id) : l.role ? this.manager.byRole(l.role) : null
      if (!vp) throw new Error(`Lane ${i}: give viewport_id or role`)
      return { lane: l, vp, label: l.label ?? l.role ?? vp.settings.name }
    })
    const ids = resolved.map((r) => r.vp.id)
    if (new Set(ids).size !== ids.length) throw new Error('Two lanes target the same viewport; each lane needs its own account/viewport.')

    // Barrier participants = lanes that contain that barrier name.
    const barriers = new Map<string, Barrier>()
    const names = new Set(lanes.flatMap((l) => l.steps.filter((s) => s.action === 'barrier').map((s) => (s as { name: string }).name)))
    for (const n of names) {
      const parties = lanes.filter((l) => l.steps.some((s) => s.action === 'barrier' && s.name === n)).length
      barriers.set(n, new Barrier(n, parties))
    }

    const stopOnFailure = options.stop_on_failure !== false
    const timeoutMs = options.timeout_ms ?? 120_000

    const runLane = async ({ lane, vp, label }: (typeof resolved)[number]): Promise<LaneResult> => {
      const result: LaneResult = { label, viewport_id: vp.id, ok: true, steps: [], screenshots: [] }
      for (let i = 0; i < lane.steps.length; i++) {
        const step = lane.steps[i]
        const t0 = Date.now()
        try {
          const detail =
            step.action === 'barrier'
              ? await barriers.get(step.name)!.arrive()
              : step.action === 'sleep'
                ? await sleep(Math.min(step.ms, 60_000))
                : await this.manager.withViewport(vp.id, () => this.exec(vp.id, step, label, result))
          result.steps.push({ index: i, action: step.action, ok: true, ms: Date.now() - t0, detail: detail ?? undefined })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          result.ok = false
          result.steps.push({ index: i, action: step.action, ok: false, ms: Date.now() - t0, error: msg })
          if (stopOnFailure) {
            // Release partners waiting on barriers this lane will now never reach.
            for (const s of lane.steps.slice(i)) if (s.action === 'barrier') barriers.get(s.name)?.break(`${label} failed at step ${i}`)
            break
          }
        }
      }
      return result
    }

    return withTimeout(Promise.all(resolved.map(runLane)), timeoutMs, 'execute_parallel_flow')
  }

  private async exec(id: string, step: FlowStep, label: string, result: LaneResult): Promise<unknown> {
    const vp = this.manager.get(id)
    switch (step.action) {
      case 'navigate':
        return vp.navigate({ url: step.url }, step.wait_until ?? 'load', 30_000)
      case 'click':
        return auto.click(vp, { selector: step.selector, ref: step.ref }, { force: step.force })
      case 'fill':
        return auto.fill(vp, { selector: step.selector, ref: step.ref }, step.value)
      case 'press_key':
        return auto.pressKey(vp, step.key)
      case 'scroll':
        return auto.scroll(vp, { target: step.selector ? { selector: step.selector } : undefined, deltaY: step.delta_y, to: step.to })
      case 'wait_for':
        return auto.waitFor(vp, { selector: step.selector, text: step.text, urlContains: step.url_contains, state: step.state, timeoutMs: step.timeout_ms })
      case 'assert': {
        const checks: string[] = []
        if (step.url_contains !== undefined) checks.push(vp.wc.getURL().includes(step.url_contains) ? '' : `url does not contain "${step.url_contains}" (is ${vp.wc.getURL()})`)
        if (step.title_contains !== undefined) checks.push(vp.wc.getTitle().includes(step.title_contains) ? '' : `title does not contain "${step.title_contains}"`)
        if (step.selector || step.text_contains) {
          const ok = await auto
            .waitFor(vp, { selector: step.selector, text: step.text_contains, state: 'attached', timeoutMs: 2000 })
            .then(() => true)
            .catch(() => false)
          checks.push(ok ? '' : `${step.selector ?? 'page'} ${step.text_contains ? `does not contain "${step.text_contains}"` : 'not found'}`)
        }
        const failures = checks.filter(Boolean)
        if (step.not ? failures.length === 0 : failures.length > 0) throw new Error(step.not ? 'negated assertion matched' : failures.join('; '))
        return 'passed'
      }
      case 'screenshot': {
        const shot = await auto.screenshot(vp, { fullPage: step.full_page, format: 'jpeg', quality: 70 })
        result.screenshots.push({ label: `${label}: ${step.label ?? `step ${result.steps.length}`}`, data: shot.data, mimeType: shot.mimeType })
        return `captured ${shot.width}x${shot.height}`
      }
      case 'evaluate':
        if (!this.opts.allowEvaluate) throw new Error('evaluate is disabled (mcp.allowEvaluate=false)')
        return auto.evaluate(vp, step.script)
      default:
        throw new Error(`Unknown action ${(step as { action: string }).action}`)
    }
  }
}
