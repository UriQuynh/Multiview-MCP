import assert from 'node:assert/strict'
import test from 'node:test'
import { appFileKind, installProblem, openAppFile, parseBadging, simulatorProblem } from '../../src/main/devices/appFile.ts'
import { AccessUnitSplitter, type AccessUnit } from '../../src/main/devices/h264.ts'
import { COMMAND, ownPasteButton, parseAxTree, strokesFor, toPanel, turnBitmap } from '../../src/main/devices/iosInput.ts'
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

test('text becomes US keystrokes; anything else goes through the clipboard', () => {
  assert.deepEqual(strokesFor('aB1!/?'), [{ usage: 4 }, { usage: 5, modifier: 0xe1 }, { usage: 0x1e }, { usage: 0x1e, modifier: 0xe1 }, { usage: 0x38 }, { usage: 0x38, modifier: 0xe1 }])
  assert.equal(strokesFor('Tiếng Việt'), null)
  assert.notEqual(COMMAND, 0xe1)
  // Every printable ASCII character, and no two alike.
  const all = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i))
  assert.equal(new Set(all.map((c) => JSON.stringify(strokesFor(c)![0]))).size, 95)
})

test('a point on the upright iPhone picture lands on the unrotated panel', () => {
  assert.deepEqual(toPanel(0.25, 0.75, 0), [0.25, 0.75])
  assert.deepEqual(toPanel(0.25, 0.75, 1), [0.25, 0.25])
  assert.deepEqual(toPanel(0.25, 0.75, 2), [0.75, 0.25])
  assert.deepEqual(toPanel(0.25, 0.75, 3), [0.75, 0.75])
})

test('reads the iOS accessibility tree', () => {
  const node = (type: string, label: string | null, frame: number[], extra = {}) => ({ AXUniqueId: null, AXLabel: label, AXValue: null, enabled: true, type, frame: { x: frame[0], y: frame[1], width: frame[2], height: frame[3] }, children: [], ...extra })
  const tree = [
    node('Application', 'Safari', [0, 0, 402, 874], {
      children: [
        node('Button', 'Press me', [20, 100.4, 100, 60], { enabled: false }),
        node('TextField', 'Name', [20, 200, 200, 30], { AXValue: 'An', AXUniqueId: 'name' }),
        node('GenericElement', null, [0, 0, 402, 874]),
        node('StaticText', 'below the screen', [0, 900, 100, 20])
      ]
    })
  ]
  assert.deepEqual(parseAxTree(JSON.stringify(tree), { width: 402, height: 874 }), [
    { type: 'Button', label: 'Press me', id: undefined, x: 20, y: 100, width: 100, height: 60, flags: ['disabled'] },
    { type: 'TextField', label: 'Name', id: 'name', x: 20, y: 200, width: 200, height: 30, flags: ['value="An"'] }
  ])
})

test('turns a picture the same way as touches are turned back', () => {
  // 2 wide, 3 high: every pixel is its own number.
  const src = Buffer.from(Uint32Array.from([0, 1, 2, 3, 4, 5]).buffer)
  for (const turns of [0, 1, 2, 3]) {
    const t = turnBitmap(src, 2, 3, turns)
    const px = new Uint32Array(t.data.buffer.slice(t.data.byteOffset, t.data.byteOffset + 24))
    for (let y = 0; y < t.height; y++) {
      for (let x = 0; x < t.width; x++) {
        const [fx, fy] = toPanel((x + 0.5) / t.width, (y + 0.5) / t.height, turns)
        assert.equal(px[y * t.width + x], Math.floor(fy * 3) * 2 + Math.floor(fx * 2))
      }
    }
  }
})

test("answers iOS's paste question only for text this app put on the clipboard", () => {
  const n = (type: string, label: string, x: number, y: number, width: number, height: number) => ({ type, label, x, y, width, height, flags: [] })
  const buttons = [n('Button', 'Allow Paste', 57, 500, 286, 48), n('Button', "Don't Allow Paste", 57, 445, 286, 48), n('Button', 'q', 10, 590, 30, 40)]
  assert.deepEqual(ownPasteButton([n('StaticText', '“Safari” would like to paste from “CoreSimulatorBridge”', 72, 350, 256, 50), ...buttons]), [200, 524])
  assert.equal(ownPasteButton([n('StaticText', '“Safari” would like to paste from “Notes”', 72, 350, 256, 50), ...buttons]), null)
})

test('app files: tells the kinds apart and explains the ones no device can take', () => {
  assert.deepEqual(['/a/x.APK', '/a/My App.app', '/a/x.ipa', '/a/x.zip', '/a/x.tar.gz', '/a/x.tgz'].map(appFileKind), ['apk', 'app', 'zip', 'zip', 'tar', 'tar'])
  assert.throws(() => appFileKind('/a/x.aab'), /Google Play.*\.apk/)
  assert.throws(() => appFileKind('/a/x.xapk'), /single \.apk/)
  assert.throws(() => appFileKind('/a/notes.txt'), /Not an app file/)
})

test('app files: a build for real iPhones is refused, a simulator build is not', () => {
  assert.match(simulatorProblem('Shop', ['iPhoneOS'])!, /real iPhones/)
  assert.match(simulatorProblem('Shop', ['MacOSX'])!, /not an iPhone/)
  assert.equal(simulatorProblem('Shop', ['iPhoneSimulator']), null)
  assert.equal(simulatorProblem('Shop', []), null)
})

test('app files: name, id and install errors', async () => {
  assert.deepEqual(parseBadging("package: name='vn.shop.dev' versionCode='1'\napplication-label:'Trạm \\'A\\''\napplication-label-vi:'B'\n"), { appId: 'vn.shop.dev', label: "Trạm \\'A\\'" })
  assert.match(installProblem('adb: failed to install x.apk: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures]'), /another key/)
  assert.equal(installProblem('something new'), 'something new')
  await assert.rejects(openAppFile('x.apk', null), /full path/)
  await assert.rejects(openAppFile('/nope/x.apk', null), /not found/)
})
