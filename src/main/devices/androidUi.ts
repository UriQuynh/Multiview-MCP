import type { UiNode } from './DeviceDriver'

/** Parses `uiautomator dump` XML into the nodes worth showing: labelled or interactive ones. */
export function parseUiDump(xml: string, scale: number): UiNode[] {
  const out: UiNode[] = []
  for (const m of xml.matchAll(/<node\b([^>]*)>/g)) {
    const attr = (name: string) => decode(new RegExp(`\\s${name}="([^"]*)"`).exec(m[1]!)?.[1] ?? '')
    const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attr('bounds'))
    if (!b) continue
    const [x1, y1, x2, y2] = b.slice(1).map(Number) as [number, number, number, number]
    const label = attr('text') || attr('content-desc') || attr('hint')
    const flags = ['clickable', 'checked', 'focused', 'scrollable', 'password'].filter((f) => attr(f) === 'true')
    if (attr('enabled') === 'false') flags.push('disabled')
    if ((!label && !flags.includes('clickable') && !flags.includes('scrollable')) || x2 <= x1 || y2 <= y1) continue
    const r = (n: number) => Math.round(n / scale)
    out.push({ type: attr('class').split('.').pop() || 'node', label, id: attr('resource-id').split('/').pop() || undefined, x: r(x1), y: r(y1), width: r(x2 - x1), height: r(y2 - y1), flags })
  }
  return out
}

const decode = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')

/** The console takes pointer positions in the unrotated screen. */
export function toNatural(x: number, y: number, d: { width: number; height: number; rotation: number }): [number, number] {
  if (d.rotation === 1) return [d.height - 1 - y, x]
  if (d.rotation === 2) return [d.width - 1 - x, d.height - 1 - y]
  if (d.rotation === 3) return [y, d.width - 1 - x]
  return [x, y]
}
