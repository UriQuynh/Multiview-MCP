import assert from 'node:assert/strict'
import test from 'node:test'
import { arrange, CHROME_H, fitLayout, GAP, TEMPLATES, type FitPane, type FitResult } from '../../src/renderer/src/fitLayout.ts'

const phone = (id: string, scale?: number): FitPane => ({ id, width: 393, height: 852, scale })
const desktop = (id: string): FitPane => ({ id, width: 1920, height: 1080 })
const canvas = { width: 1330, height: 930 }

function check(r: FitResult, n: number, c = canvas) {
  assert.equal(r.rects.length, n)
  for (const a of r.rects) {
    assert.ok(a.x >= 0 && a.x + a.width <= c.width, `${a.id} is inside the canvas`)
    for (const b of r.rects) {
      if (a === b) continue
      assert.ok(a.x + a.width + GAP <= b.x || b.x + b.width + GAP <= a.x || a.y + a.height + GAP <= b.y || b.y + b.height + GAP <= a.y, `${a.id} and ${b.id} do not overlap`)
    }
  }
}
const hugs = (r: FitResult, id: string, w: number, h: number) => {
  const p = r.rects.find((x) => x.id === id)!
  assert.ok(Math.abs(p.width - 2 - w * p.scale) <= 1 && Math.abs(p.height - CHROME_H - h * p.scale) <= 1, `${id} has the shape of its device`)
}

test('one phone in a wide canvas uses the full height and is no wider than the phone', () => {
  const r = fitLayout([phone('a')], canvas)
  check(r, 1)
  hugs(r, 'a', 393, 852)
  assert.ok(r.height > canvas.height - 3 && r.height <= canvas.height)
})

test('mixed devices all fit without scrolling and without bars', () => {
  const r = fitLayout([phone('a'), desktop('b'), phone('c')], canvas)
  check(r, 3)
  assert.ok(r.height <= canvas.height)
  hugs(r, 'a', 393, 852)
  hugs(r, 'b', 1920, 1080)
})

test('a chosen size is kept, the other panes share what is left', () => {
  const r = fitLayout([phone('a', 0.5), phone('b')], canvas)
  check(r, 2)
  assert.equal(r.rects[0]!.scale, 0.5)
  assert.ok(r.rects[1]!.scale > 0.9)
})

test('a chosen size never exceeds the canvas, or the pane could not be shown', () => {
  const r = fitLayout([phone('a', 3)], canvas)
  check(r, 1)
  assert.ok(r.height <= canvas.height)
})

test('sizes that do not fit together scroll instead of overlapping', () => {
  const r = fitLayout(['a', 'b', 'c', 'd', 'e'].map((id) => phone(id, 1)), canvas)
  check(r, 5)
  assert.ok(r.height > canvas.height)
})

for (const n of [2, 5, 9, 10, 16]) {
  test(`${n} panes keep their order and do not overlap`, () => {
    const panes = Array.from({ length: n }, (_, i) => (i % 3 ? phone(`p${i}`) : desktop(`p${i}`)))
    const t = performance.now()
    const r = fitLayout(panes, canvas)
    assert.ok(performance.now() - t < 500)
    check(r, n)
    assert.deepEqual(r.rects.map((x) => x.id), panes.map((x) => x.id))
  })
}

test('a tiny canvas does not break', () => {
  assert.equal(fitLayout([phone('a'), phone('b')], { width: 300, height: 200 }).rects.length, 2)
  assert.equal(fitLayout([phone('a')], { width: 0, height: 0 }).rects.length, 0)
})

for (const how of TEMPLATES) {
  for (const n of [1, 2, 4, 7]) {
    test(`${how} with ${n} panes: inside their places, in shape, no overlap`, () => {
      const r = arrange(Array.from({ length: n }, (_, i) => (i % 2 ? desktop(`p${i}`) : phone(`p${i}`))), canvas, how)
      check(r, n)
      const first = r.rects[0]!
      assert.ok(first.y + first.height <= canvas.height)
    })
  }
}

for (const side of ['left', 'right', 'top', 'bottom'] as const) {
  test(`one pane on the ${side} half, the others on the other half`, () => {
    const r = arrange([phone('a'), desktop('b'), phone('c')], canvas, { side, id: 'b' })
    check(r, 3)
    const across = side === 'left' || side === 'right'
    for (const x of r.rects) {
      const start = across ? x.x : x.y
      const end = across ? x.x + x.width : x.y + x.height
      const half = (across ? canvas.width : canvas.height) / 2
      if ((x.id === 'b') === (side === 'left' || side === 'top')) assert.ok(end <= half)
      else assert.ok(start >= half)
    }
  })
}

test('the pane that was put on a half is gone: automatic again', () => {
  assert.deepEqual(arrange([phone('a')], canvas, { side: 'left', id: 'x' }), fitLayout([phone('a')], canvas))
})
