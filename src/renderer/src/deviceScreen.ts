import type { DeviceFrame } from '../../shared/types'

/** Draws a device's frames on a canvas. The canvas takes the size of the picture. */
export class DeviceScreen {
  private decoder: VideoDecoder | null = null
  private codec = ''
  private waitingForKey = true
  private n = 0
  private stills = 0
  private drawnStill = 0
  private closed = false
  private sized = false

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly onFirstFrame: () => void,
    private readonly onSize: (width: number, height: number) => void
  ) {}

  push(frame: DeviceFrame): void {
    if (this.closed) return
    if (frame.codec === 'rgba') {
      const { width, height, rotation, data } = frame
      const image = new ImageData(new Uint8ClampedArray(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength), width, height)
      if (rotation === 0) {
        this.resize(width, height)
        this.canvas.getContext('2d')!.putImageData(image, 0, 0)
        this.onFirstFrame()
      } else {
        const panel = new OffscreenCanvas(width, height)
        panel.getContext('2d')!.putImageData(image, 0, 0)
        this.draw(panel, width, height, rotation)
      }
      return
    }
    if (frame.codec === 'image') {
      const n = this.n
      const still = ++this.stills
      void createImageBitmap(new Blob([frame.data as Uint8Array<ArrayBuffer>])).then((b) => {
        // Video, or a later still, that arrived while this was decoding is newer.
        if (n === this.n && still > this.drawnStill) {
          this.drawnStill = still
          this.draw(b, b.width, b.height, frame.rotation)
        }
        b.close()
      })
      return
    }
    if (frame.key) {
      const codec = codecOf(frame.data)
      if (codec && (codec !== this.codec || this.decoder?.state !== 'configured')) this.configure(codec)
      this.waitingForKey = false
    }
    if (this.waitingForKey || this.decoder?.state !== 'configured') return
    this.decoder.decode(new EncodedVideoChunk({ type: frame.key ? 'key' : 'delta', timestamp: this.n++ * 1000, data: frame.data as Uint8Array<ArrayBuffer> }))
  }

  private configure(codec: string): void {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
    this.codec = codec
    this.decoder = new VideoDecoder({
      output: (f) => {
        this.draw(f, f.displayWidth, f.displayHeight)
        f.close()
      },
      error: () => (this.waitingForKey = true)
    })
    // No description: the stream is Annex B and carries its own SPS / PPS.
    this.decoder.configure({ codec, optimizeForLatency: true })
  }

  private draw(src: CanvasImageSource, width: number, height: number, rotation = 0): void {
    if (this.closed) return
    if (rotation % 2) this.resize(height, width)
    else this.resize(width, height)
    const ctx = this.canvas.getContext('2d')!
    ctx.save()
    ctx.translate(this.canvas.width / 2, this.canvas.height / 2)
    ctx.rotate((-rotation * Math.PI) / 2)
    ctx.drawImage(src, -width / 2, -height / 2)
    ctx.restore()
    this.onFirstFrame()
  }

  private resize(width: number, height: number): void {
    if (this.sized && this.canvas.width === width && this.canvas.height === height) return
    this.sized = true
    this.canvas.width = width
    this.canvas.height = height
    this.onSize(width, height)
  }

  close(): void {
    this.closed = true
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
  }
}

/** "avc1.PPCCLL" from the SPS in an Annex B key frame. */
function codecOf(b: Uint8Array): string | null {
  for (let i = 0; i + 6 < b.length; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1 && (b[i + 3]! & 0x1f) === 7) {
      return 'avc1.' + [b[i + 4]!, b[i + 5]!, b[i + 6]!].map((n) => n.toString(16).padStart(2, '0')).join('')
    }
  }
  return null
}
