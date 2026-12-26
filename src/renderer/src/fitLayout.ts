/**
 * "Auto-fit" layout: every pane takes the shape of its device, so no empty bars are left
 * beside or below the screen. Panes keep their order and fill rows from left to right.
 * Pure geometry, no DOM.
 */

export interface FitPane {
  id: string
  /** Device screen in its own units (CSS px, dp or points). */
  width: number
  height: number
  /** Size chosen by the user (1 = one device unit per px). Missing = as large as fits. */
  scale?: number
}

export interface FitRect {
  id: string
  x: number
  y: number
  width: number
  height: number
  /** Scale the device screen is really shown at. */
  scale: number
  /** Largest scale there is room for in this place. */
  max: number
}

export interface FitResult {
  rects: FitRect[]
  /** Size of the area the panes cover. Taller than the canvas = the canvas scrolls. */
  width: number
  height: number
}

export const GAP = 8
/** Header + URL bar + borders around a device screen. styles.css gives .fit panes the same heights. */
export const CHROME_H = 66
const BORDER_W = 2
/** Below this the header buttons no longer fit. */
const MIN_PANE_W = 200
const MIN_BODY_H = 180
export const MIN_SCALE = 0.1
export const MAX_SCALE = 3
/** Up to this many panes every split into rows is tried (2^(n-1)). */
const EXHAUSTIVE = 9

interface Size {
  width: number
  height: number
}

/** The largest scale at which the whole pane still fits in the canvas. */
export function maxScale(p: Size, canvas: Size): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, (canvas.height - CHROME_H) / p.height, (canvas.width - BORDER_W) / p.width))
}

export function clampScale(scale: number, p: Size, canvas: Size): number {
  return Math.max(MIN_SCALE, Math.min(maxScale(p, canvas), scale))
}

export function fitLayout(panes: FitPane[], canvas: Size): FitResult {
  if (!panes.length || canvas.width < 1 || canvas.height < 1) return { rects: [], width: 0, height: 0 }
  // Native views cannot be clipped, so a pane larger than the canvas could never be shown.
  const limit = panes.map((p) => maxScale(p, canvas))
  /** Scale of pane i when its row offers a screen height of h. */
  const scaleAt = (i: number, h: number) => {
    const p = panes[i]!
    return p.scale ? clampScale(p.scale, p, canvas) : Math.min(limit[i]!, h / p.height)
  }
  // Rounded up: the native view keeps the device's proportions, so a missing px here costs two in height.
  const widthAt = (i: number, h: number) => Math.max(MIN_PANE_W, Math.ceil(panes[i]!.width * scaleAt(i, h) - 0.01) + BORDER_W)
  const bodyAt = (i: number, h: number) => Math.floor(panes[i]!.height * scaleAt(i, h))
  const rowWidth = (row: number[], h: number) => row.reduce((s, i) => s + widthAt(i, h), (row.length - 1) * GAP)
  const rowBody = (row: number[], h: number) => Math.max(...row.map((i) => bodyAt(i, h)))
  const top = Math.max(MIN_BODY_H, canvas.height - CHROME_H)

  interface Candidate {
    rows: number[][]
    heights: number[]
    overflow: number
    area: number
  }
  const evaluate = (rows: number[][]): Candidate | null => {
    const caps: number[] = []
    for (const row of rows) {
      const cap = largest(MIN_BODY_H, top, (h) => rowWidth(row, h) <= canvas.width)
      if (cap === null && row.length > 1) return null
      caps.push(cap ?? MIN_BODY_H)
    }
    const at = (h: number) => caps.map((c) => Math.min(c, h))
    const total = (h: number) => at(h).reduce((s, c, r) => s + rowBody(rows[r]!, c) + CHROME_H, (rows.length - 1) * GAP)
    const h = largest(MIN_BODY_H, top, (x) => total(x) <= canvas.height) ?? MIN_BODY_H
    const heights = at(h)
    const area = rows.reduce((s, row, r) => s + row.reduce((a, i) => a + panes[i]!.width * panes[i]!.height * scaleAt(i, heights[r]!) ** 2, 0), 0)
    return { rows, heights, area, overflow: Math.max(0, total(h) - canvas.height) }
  }

  let best: Candidate | null = null
  for (const rows of rowSplits(panes.length, (row) => rowWidth(row, MIN_BODY_H) <= canvas.width)) {
    const c = evaluate(rows)
    if (c && (!best || c.overflow < best.overflow - 0.5 || (Math.abs(c.overflow - best.overflow) <= 0.5 && c.area > best.area * 1.001))) best = c
  }
  if (!best) best = evaluate(panes.map((_, i) => [i]))!

  const rects: FitRect[] = []
  let y = 0
  let right = 0
  best.rows.forEach((row, r) => {
    const h = best!.heights[r]!
    const w = rowWidth(row, h)
    let x = Math.max(0, Math.floor((canvas.width - w) / 2))
    right = Math.max(right, w)
    for (const i of row) {
      const width = widthAt(i, h)
      rects.push({ id: panes[i]!.id, x, y, width, height: bodyAt(i, h) + CHROME_H, scale: scaleAt(i, h), max: limit[i]! })
      x += width + GAP
    }
    y += rowBody(row, h) + CHROME_H + GAP
  })
  return { rects, width: right, height: y - GAP }
}

export type Side = 'left' | 'right' | 'top' | 'bottom'
export const TEMPLATES = ['cols2', 'cols3', 'main2', 'quad'] as const
export type Template = (typeof TEMPLATES)[number]
/** How auto-fit panes are arranged: freely, one pane on a half of the canvas, or in fixed places. */
export type Arrangement = 'auto' | Template | { side: Side; id: string }

/** x, y, width, height as fractions of the canvas, in pane order. */
const SLOTS: Record<Template, [number, number, number, number][]> = {
  cols2: [[0, 0, 1 / 2, 1], [1 / 2, 0, 1 / 2, 1]],
  cols3: [[0, 0, 1 / 3, 1], [1 / 3, 0, 1 / 3, 1], [2 / 3, 0, 1 / 3, 1]],
  main2: [[0, 0, 1 / 2, 1], [1 / 2, 0, 1 / 2, 1 / 2], [1 / 2, 1 / 2, 1 / 2, 1 / 2]],
  quad: [[0, 0, 1 / 2, 1 / 2], [1 / 2, 0, 1 / 2, 1 / 2], [0, 1 / 2, 1 / 2, 1 / 2], [1 / 2, 1 / 2, 1 / 2, 1 / 2]]
}
const SIDES: Record<Side, [number, number, number, number]> = {
  left: [0, 0, 1 / 2, 1],
  right: [1 / 2, 0, 1 / 2, 1],
  top: [0, 0, 1, 1 / 2],
  bottom: [0, 1 / 2, 1, 1 / 2]
}
const OPPOSITE: Record<Side, Side> = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' }

export function arrange(panes: FitPane[], canvas: Size, how: Arrangement): FitResult {
  if (how === 'auto' || !panes.length || canvas.width < 1 || canvas.height < 1) return fitLayout(panes, canvas)
  /** Auto-fit a group inside one place, with its panes against the middle of the canvas so they stay together. */
  const place = (group: FitPane[], [fx, fy, fw, fh]: [number, number, number, number], page = 0): FitRect[] => {
    const left = fx ? Math.round(fx * (canvas.width + GAP)) : 0
    const top = fy ? Math.round(fy * (canvas.height + GAP)) : 0
    const room = { width: Math.floor(fw * (canvas.width + GAP)) - GAP, height: Math.floor(fh * (canvas.height + GAP)) - GAP }
    const r = fitLayout(group, room)
    const min = Math.min(...r.rects.map((x) => x.x))
    const middle = fx + fw / 2
    const shift = middle < 0.49 ? room.width - r.width - min : middle > 0.51 ? -min : 0
    return r.rects.map((x) => ({ ...x, x: x.x + left + Math.max(-min, shift), y: x.y + top + page * (canvas.height + GAP) }))
  }
  let rects: FitRect[]
  if (typeof how === 'object') {
    const pinned = panes.filter((p) => p.id === how.id)
    const rest = panes.filter((p) => p.id !== how.id)
    if (!pinned.length) return fitLayout(panes, canvas)
    rects = [...place(pinned, SIDES[how.side]), ...(rest.length ? place(rest, SIDES[OPPOSITE[how.side]]) : [])]
  } else {
    // More panes than places: the same places again, one screen further down.
    const slots = SLOTS[how]
    rects = panes.flatMap((p, i) => place([p], slots[i % slots.length]!, Math.floor(i / slots.length)))
  }
  return { rects, width: canvas.width, height: Math.max(...rects.map((r) => r.y + r.height)) }
}

/** Largest value in [lo, hi] that passes, given that smaller values pass more easily. */
function largest(lo: number, hi: number, ok: (v: number) => boolean): number | null {
  if (!ok(lo)) return null
  if (ok(hi)) return hi
  while (hi - lo > 0.5) {
    const mid = (lo + hi) / 2
    if (ok(mid)) lo = mid
    else hi = mid
  }
  return lo
}

/** Ways to cut n panes, in order, into rows. */
function* rowSplits(n: number, fits: (row: number[]) => boolean): Generator<number[][]> {
  if (n <= EXHAUSTIVE) {
    for (let cuts = 0; cuts < 1 << (n - 1); cuts++) {
      const rows: number[][] = [[0]]
      for (let i = 1; i < n; i++) {
        if (cuts & (1 << (i - 1))) rows.push([i])
        else rows[rows.length - 1]!.push(i)
      }
      yield rows
    }
    return
  }
  // Many panes: rows of (almost) equal length, plus "as many as fit" per row.
  for (let k = 1; k <= n; k++) {
    yield Array.from({ length: k }, (_, r) => range(Math.round((r * n) / k), Math.round(((r + 1) * n) / k)))
  }
  const greedy: number[][] = [[]]
  for (let i = 0; i < n; i++) {
    const row = greedy[greedy.length - 1]!
    if (row.length && !fits([...row, i])) greedy.push([i])
    else row.push(i)
  }
  yield greedy
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)
