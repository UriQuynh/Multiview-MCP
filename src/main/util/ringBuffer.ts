/** Fixed-size FIFO; old entries are dropped so long test runs cannot exhaust memory. */
export class RingBuffer<T> {
  private items: T[] = []
  private dropped = 0
  constructor(private readonly capacity: number) {}

  push(item: T): void {
    this.items.push(item)
    if (this.items.length > this.capacity) {
      this.items.shift()
      this.dropped++
    }
  }

  /** Returns entries (oldest first), optionally only those after `since` via predicate. */
  list(filter?: (item: T) => boolean, limit = this.capacity): T[] {
    const out = filter ? this.items.filter(filter) : [...this.items]
    return out.slice(-limit)
  }

  clear(): void {
    this.items = []
    this.dropped = 0
  }

  get droppedCount(): number {
    return this.dropped
  }
}
