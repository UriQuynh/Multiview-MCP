import { readdir, readFile } from 'node:fs/promises'

import { connect, constants, type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * The few calls Multiview needs from the Android Emulator's gRPC service
 * (<sdk>/emulator/lib/emulator_controller.proto). gRPC is HTTP/2 plus a 5-byte length
 * prefix, and these messages are tiny, so this avoids a gRPC runtime and code generation.
 */
export class EmulatorGrpc {
  private session: ClientHttp2Session | null = null

  constructor(
    private readonly port: number,
    private readonly token: string
  ) {}

  /** Raw RGBA pictures, sent whenever the screen changes. Returns a function that stops them. */
  streamScreen(maxWidth: number, maxHeight: number, onImage: (img: { width: number; height: number; data: Buffer }) => void, onEnd: (err: Error) => void): () => void {
    const format = Buffer.concat([varintField(1, 1 /* RGBA8888 */), varintField(3, maxWidth), varintField(4, maxHeight)])
    let stopped = false
    const stream = this.open('streamScreenshot', format)
    readMessages(stream, (msg) => {
      const image = decode(msg)
      const fmt = decode(image.bytes(1) ?? Buffer.alloc(0))
      const data = image.bytes(4)
      const width = fmt.number(3)
      const height = fmt.number(4)
      if (!stopped && data && width && height && data.length === width * height * 4) onImage({ width, height, data })
    }).then(
      () => !stopped && onEnd(new Error('the emulator ended the picture stream')),
      (err: Error) => !stopped && onEnd(err)
    )
    return () => {
      stopped = true
      stream.close(constants.NGHTTP2_CANCEL)
    }
  }

  /** One finger, in pixels of the unrotated screen. pressure 0 lifts it. */
  async touch(x: number, y: number, down: boolean): Promise<void> {
    const finger = Buffer.concat([varintField(1, x), varintField(2, y), varintField(4, down ? 1 : 0)])
    await this.call('sendTouch', bytesField(1, finger))
  }

  /** Types ASCII text as hardware key presses. */
  async typeText(text: string): Promise<void> {
    await this.call('sendKey', bytesField(5, Buffer.from(text, 'utf8')))
  }

  /** A key by its W3C name, e.g. "Enter" or "GoHome". */
  async pressKey(key: string): Promise<void> {
    await this.call('sendKey', Buffer.concat([varintField(2, 2 /* keypress */), bytesField(4, Buffer.from(key))]))
  }

  async setClipboard(text: string): Promise<void> {
    await this.call('setClipboard', bytesField(1, Buffer.from(text, 'utf8')))
  }

  close(): void {
    this.session?.destroy()
    this.session = null
  }

  private call(method: string, body: Buffer): Promise<void> {
    const stream = this.open(method, body)
    stream.setTimeout(5000, () => stream.destroy(new Error(`emulator ${method} timed out`)))
    return readMessages(stream, () => undefined)
  }

  private open(method: string, body: Buffer): ClientHttp2Stream {
    if (!this.session || this.session.closed || this.session.destroyed) {
      // The default 64 KB window would need dozens of round trips for each picture.
      const session = connect(`http://127.0.0.1:${this.port}`, { settings: { initialWindowSize: 8 * 1024 * 1024 } })
      session.on('connect', () => session.setLocalWindowSize(16 * 1024 * 1024))
      session.on('error', () => undefined)
      this.session = session
    }
    const stream = this.session.request({
      ':method': 'POST',
      ':path': `/android.emulation.control.EmulatorController/${method}`,
      'content-type': 'application/grpc',
      te: 'trailers',
      authorization: `Bearer ${this.token}`
    })
    const prefix = Buffer.alloc(5)
    prefix.writeUInt32BE(body.length, 1)
    stream.end(Buffer.concat([prefix, body]))
    return stream
  }
}

/** Calls back for each gRPC message; settles with the call's status. */
function readMessages(stream: ClientHttp2Stream, onMessage: (msg: Buffer) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = []
    let have = 0
    let need = -1
    let status: string | undefined
    let message = ''
    const readStatus = (h: Record<string, unknown>) => {
      if (h['grpc-status'] === undefined) return
      status = String(h['grpc-status'])
      message = decodeURIComponent(String(h['grpc-message'] ?? ''))
    }
    stream.on('response', readStatus)
    stream.on('trailers', readStatus)
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      have += chunk.length
      while (have >= 5) {
        if (need < 0) {
          if (chunks[0]!.length < 5) chunks = [Buffer.concat(chunks)]
          need = 5 + chunks[0]!.readUInt32BE(1)
        }
        if (have < need) return
        const all = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
        onMessage(all.subarray(5, need))
        const rest = all.subarray(need)
        chunks = rest.length ? [rest] : []
        have = rest.length
        need = -1
      }
    })
    stream.on('error', reject)
    stream.on('close', () => (status === '0' ? resolve() : reject(new Error(`emulator: ${message || (status ? `gRPC status ${status}` : 'connection closed')}`))))
  })
}

// ---------------------------------------------------------------- protobuf wire format

function varint(n: number): Buffer {
  const out: number[] = []
  while (n > 127) {
    out.push((n % 128) | 128)
    n = Math.floor(n / 128)
  }
  out.push(n)
  return Buffer.from(out)
}

const varintField = (field: number, value: number) => Buffer.concat([varint(field * 8), varint(value)])
const bytesField = (field: number, value: Buffer) => Buffer.concat([varint(field * 8 + 2), varint(value.length), value])

function decode(b: Buffer): { number(field: number): number | undefined; bytes(field: number): Buffer | undefined } {
  const fields = new Map<number, number | Buffer>()
  let i = 0
  const read = () => {
    let value = 0
    let scale = 1
    for (;;) {
      const byte = b[i++]!
      value += (byte & 127) * scale
      if (byte < 128 || i >= b.length) return value
      scale *= 128
    }
  }
  while (i < b.length) {
    const tag = read()
    const field = Math.floor(tag / 8)
    const wire = tag % 8
    if (wire === 0) fields.set(field, read())
    else if (wire === 2) {
      const length = read()
      fields.set(field, b.subarray(i, i + length))
      i += length
    } else if (wire === 1) i += 8
    else if (wire === 5) i += 4
    else break
  }
  return {
    number: (f) => (typeof fields.get(f) === 'number' ? (fields.get(f) as number) : undefined),
    bytes: (f) => (Buffer.isBuffer(fields.get(f)) ? (fields.get(f) as Buffer) : undefined)
  }
}

/**
 * Running emulators advertise their gRPC port and token in a file only this user can read.
 * Null when the emulator was started without a token (another tool owns its access).
 */
export async function findEmulatorGrpc(serial: string): Promise<EmulatorGrpc | null> {
  const roots = [
    join(homedir(), 'Library/Caches/TemporaryItems'),
    process.env.XDG_RUNTIME_DIR,
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Temp'),
    join(homedir(), '.android')
  ]
  for (const root of roots) {
    if (!root) continue
    const dir = join(root, 'avd/running')
    for (const file of await readdir(dir).catch(() => [])) {
      if (!/^pid_\d+\.ini$/.test(file)) continue
      const ini = await readFile(join(dir, file), 'utf8').catch(() => '')
      const value = (key: string) => new RegExp(`^${key}=(.+)$`, 'm').exec(ini)?.[1]?.trim()
      const port = Number(value('grpc\\.port'))
      const token = value('grpc\\.token')
      if (`emulator-${value('port\\.serial')}` === serial && port && token) return new EmulatorGrpc(port, token)
    }
  }
  return null
}
