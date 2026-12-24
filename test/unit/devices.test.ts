import assert from 'node:assert/strict'
import test from 'node:test'
import { AccessUnitSplitter, type AccessUnit } from '../../src/main/devices/h264.ts'
import { parseUiDump, toNatural } from '../../src/main/devices/androidUi.ts'

const nal = (type: number, first = true, size = 40) => Buffer.from([0, 0, 0, 1, type, first ? 0x88 : 0x08, ...Array(size).fill(0x55)])
const SPS = nal(0x67)
const PPS = nal(0x68)
const IDR = nal(0x65)
const P = nal(0x41)

for (const size of [1, 3, 7, 1000]) {
  test(`splits a stream into pictures, whatever the chunk size (${size})`, () => {
    const units: AccessUnit[] = []
    const s = new AccessUnitSplitter((u) => units.push(u))
    const stream = Buffer.concat([SPS, PPS, IDR, P, P, nal(0x41, false), SPS, PPS, IDR])
    for (let i = 0; i < stream.length; i += size) s.push(stream.subarray(i, i + size))
    s.flush()
    assert.deepEqual(units.map((u) => u.key), [true, false, false, true])
    assert.deepEqual(units[0]!.data, Buffer.concat([SPS, PPS, IDR]))
    assert.deepEqual(units[2]!.data, Buffer.concat([P, nal(0x41, false)]))
    assert.deepEqual(Buffer.concat(units.map((u) => u.data)), stream)
  })
}

test('a still screen: the last picture arrives without a following one', async () => {
  const units: AccessUnit[] = []
  new AccessUnitSplitter((u) => units.push(u), 5).push(Buffer.concat([SPS, PPS, IDR]))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(units.length, 1)
})

test('reads labelled and interactive nodes in device units', () => {
  const xml = `<hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2424]"><node text="Tom &amp; &quot;J&quot;" resource-id="com.x:id/ok" class="android.widget.Button" content-desc="" clickable="true" enabled="false" bounds="[105,210][315,420]" /></node></hierarchy>`
  assert.deepEqual(parseUiDump(xml, 2.625), [{ type: 'Button', label: 'Tom & "J"', id: 'ok', x: 40, y: 80, width: 80, height: 80, flags: ['clickable', 'disabled'] }])
})

test('maps a rotated point back to the unrotated panel', () => {
  assert.deepEqual(toNatural(10, 20, { width: 1080, height: 2424, rotation: 0 }), [10, 20])
  assert.deepEqual(toNatural(0, 0, { width: 2424, height: 1080, rotation: 1 }), [1079, 0])
  assert.deepEqual(toNatural(0, 0, { width: 2424, height: 1080, rotation: 3 }), [0, 2423])
})
