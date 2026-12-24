import type { DeviceKey } from '../../shared/types'
import type { UiNode } from './DeviceDriver'
import type { KeyStroke } from './iosHelperProtocol'

const SHIFT = 0xe1
export const COMMAND = 0xe3

export const KEY_USAGE: Partial<Record<DeviceKey, number>> = {
  enter: 0x28,
  escape: 0x29,
  backspace: 0x2a,
  tab: 0x2b,
  right: 0x4f,
  left: 0x50,
  down: 0x51,
  up: 0x52
}

/** US layout, HID usages 0x1e to 0x38: plain and shifted characters. */
const SYMBOLS: [number, string][] = [
  ...[...'1234567890'].map((c, i): [number, string] => [0x1e + i, c + '!@#$%^&*()'[i]]),
  [0x28, '\n'],
  [0x2b, '\t'],
  [0x2c, ' '],
  [0x2d, '-_'],
  [0x2e, '=+'],
  [0x2f, '[{'],
  [0x30, ']}'],
  [0x31, '\\|'],
  [0x33, ';:'],
  [0x34, '\'"'],
  [0x35, '`~'],
  [0x36, ',<'],
  [0x37, '.>'],
  [0x38, '/?']
]
const STROKES = new Map<string, KeyStroke>()
for (let i = 0; i < 26; i++) {
  STROKES.set(String.fromCharCode(97 + i), { usage: 4 + i })
  STROKES.set(String.fromCharCode(65 + i), { usage: 4 + i, modifier: SHIFT })
}
for (const [usage, chars] of SYMBOLS) {
  STROKES.set(chars[0]!, { usage })
  if (chars[1]) STROKES.set(chars[1], { usage, modifier: SHIFT })
}

/** Keystrokes for the text, or null if a US keyboard cannot type it. */
export function strokesFor(text: string): KeyStroke[] | null {
  const out: KeyStroke[] = []
  for (const c of text) {
    const s = STROKES.get(c)
    if (!s) return null
    out.push(s)
  }
  return out
}

/** Quarter turns counterclockwise that put the panel's picture upright. */
export function turnsFor(orientation: string | undefined): number {
  return { portrait_upside_down: 2, landscape_right: 1, landscape_left: 3 }[orientation ?? ''] ?? 0
}

/** A point on the upright picture as a point on the unrotated panel (fractions, 0..1). */
export function toPanel(x: number, y: number, turns: number): [number, number] {
  if (turns === 1) return [1 - y, x]
  if (turns === 2) return [1 - x, 1 - y]
  if (turns === 3) return [y, 1 - x]
  return [x, y]
}

/** Turns a 4-byte-per-pixel picture counterclockwise by quarter turns. */
export function turnBitmap(src: Buffer, width: number, height: number, turns: number): { data: Buffer; width: number; height: number } {
  if (turns === 0) return { data: src, width, height }
  const [w, h] = turns % 2 ? [height, width] : [width, height]
  const from = new Uint32Array(src.buffer.slice(src.byteOffset, src.byteOffset + src.byteLength))
  const to = new Uint32Array(from.length)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [nx, ny] = turns === 1 ? [y, h - 1 - x] : turns === 2 ? [w - 1 - x, h - 1 - y] : [w - 1 - y, x]
      to[ny * w + nx] = from[y * width + x]!
    }
  }
  return { data: Buffer.from(to.buffer), width: w, height: h }
}

interface AxNode {
  AXUniqueId: string | null
  AXLabel: string | null
  AXValue: string | null
  enabled: boolean
  frame: { x: number; y: number; width: number; height: number }
  type: string
  children: AxNode[]
}

const INTERACTIVE = /Button|Field|TextArea|Switch|Slider|Link|Cell|Tab|Picker|Menu|CheckBox/

export function parseAxTree(json: string, screen: { width: number; height: number }): UiNode[] {
  const out: UiNode[] = []
  const visit = (n: AxNode) => {
    const { x, y, width, height } = n.frame
    const cx = x + width / 2
    const cy = y + height / 2
    const visible = width > 0 && height > 0 && cx >= 0 && cy >= 0 && cx < screen.width && cy < screen.height
    const text = n.AXLabel || n.AXValue || ''
    if (visible && n.type !== 'Application' && (text || INTERACTIVE.test(n.type))) {
      const flags: string[] = []
      if (n.enabled === false) flags.push('disabled')
      if (n.AXLabel && n.AXValue && n.AXValue !== n.AXLabel) flags.push(`value=${JSON.stringify(n.AXValue)}`)
      const id = n.AXUniqueId || undefined
      out.push({ type: n.type, label: text, id, x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height), flags })
    }
    n.children.forEach(visit)
  }
  ;(JSON.parse(json) as AxNode[]).forEach(visit)
  return out
}

/**
 * Where to tap "Allow Paste" in iOS's question about text this app put on the clipboard, which
 * iOS attributes to CoreSimulatorBridge. Questions about anything else are left to the user.
 * Found by position, as the labels are translated: the allowing button is the lowest one.
 */
export function ownPasteButton(nodes: UiNode[]): [number, number] | null {
  const question = nodes.find((n) => n.label.includes('CoreSimulatorBridge'))
  if (!question) return null
  const middle = question.x + question.width / 2
  const buttons = nodes.filter((n) => n.type === 'Button' && n.y > question.y && n.x <= middle && n.x + n.width >= middle && n.width > question.width / 2)
  const allow = buttons.sort((a, b) => a.y - b.y)[1]
  return allow ? [Math.round(allow.x + allow.width / 2), Math.round(allow.y + allow.height / 2)] : null
}
