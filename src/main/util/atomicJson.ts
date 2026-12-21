import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

/**
 * JSON file store with atomic replace (write temp file + rename) and an in-process
 * write queue. Prevents half-written / interleaved profile files when many
 * viewports change at once or the app is killed mid-write.
 */
export class AtomicJsonFile<T> {
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly path: string,
    private readonly fallback: T,
    private readonly mode = 0o600
  ) {}

  async read(): Promise<T> {
    try {
      return JSON.parse(await fs.readFile(this.path, 'utf8')) as T
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(this.fallback)
      // Corrupt file: keep a copy for inspection, start fresh rather than crash.
      await fs.copyFile(this.path, `${this.path}.corrupt-${Date.now()}`).catch(() => undefined)
      return structuredClone(this.fallback)
    }
  }

  write(data: T): Promise<void> {
    const job = async () => {
      await fs.mkdir(dirname(this.path), { recursive: true })
      const tmp = `${this.path}.${randomUUID()}.tmp`
      await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: this.mode })
      await fs.rename(tmp, this.path)
    }
    this.queue = this.queue.then(job, job)
    return this.queue
  }
}
