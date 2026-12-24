/** One decodable unit of an H.264 Annex B stream: a picture plus any SPS/PPS before it. */
export interface AccessUnit {
  key: boolean
  data: Buffer
}

/**
 * Cuts a raw Annex B byte stream (adb screenrecord) into access units for WebCodecs.
 * A NAL's end is only known when the next one starts, and a still screen sends nothing
 * more, so the last picture is flushed after a short pause instead of waiting for it.
 */
export class AccessUnitSplitter {
  private pending: Buffer = Buffer.alloc(0)
  private unit: Buffer[] = []
  private hasPicture = false
  private key = false
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly emit: (u: AccessUnit) => void,
    private readonly flushAfterMs = 20
  ) {}

  push(chunk: Buffer): void {
    if (this.timer) clearTimeout(this.timer)
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk
    let start = findStart(this.pending, 0)
    if (start < 0) return
    for (;;) {
      const next = findStart(this.pending, start + 3)
      if (next < 0) break
      this.nal(this.pending.subarray(start, next))
      start = next
    }
    this.pending = this.pending.subarray(start)
    this.timer = setTimeout(() => this.flush(), this.flushAfterMs)
  }

  /** Treat what is buffered as complete. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.pending.length > 4) {
      this.nal(this.pending)
      this.pending = Buffer.alloc(0)
    }
    if (this.hasPicture) this.finish()
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private nal(nal: Buffer): void {
    const header = nal[2] === 1 ? 3 : 4
    const type = nal[header]! & 0x1f
    const picture = type === 1 || type === 5
    // first_mb_in_slice is ue(v): a leading 1 bit means 0, the first slice of a new picture.
    const startsPicture = picture && (nal[header + 1]! & 0x80) !== 0
    if (this.hasPicture && (startsPicture || !picture)) this.finish()
    this.unit.push(nal)
    if (picture) this.hasPicture = true
    if (type === 5) this.key = true
  }

  private finish(): void {
    const data = Buffer.concat(this.unit)
    const key = this.key
    this.unit = []
    this.hasPicture = false
    this.key = false
    this.emit({ key, data })
  }
}

/** Index of the next start code (00 00 01, or 00 00 00 01 when preceded by a zero). */
function findStart(b: Buffer, from: number): number {
  const i = b.indexOf(START, from)
  return i > from && b[i - 1] === 0 ? i - 1 : i
}
const START = Buffer.from([0, 0, 1])
