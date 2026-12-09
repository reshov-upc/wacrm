/**
 * A small in-process cache whose entries expire after `ttlMs`.
 *
 * /embed/start and the WhatsApp health check repeat the same lookups on
 * every chat the admin app opens, and each one is a round trip to Supabase
 * or Meta (hundreds of ms). Remembering the answer for a few minutes makes
 * repeat opens fast. Per process only: a restart or another instance just
 * looks things up again.
 */
export class TtlCache<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>()
  private readonly inFlight = new Map<string, Promise<T>>()

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 1000,
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key)
      return undefined
    }
    return entry.value
  }

  set(key: string, value: T): void {
    // Map keeps insertion order, so the first key is the oldest.
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs })
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  /**
   * The cached value, or `load()`'s result (then cached). Calls for the same
   * key that arrive while one load is running share it. A failed load is not
   * cached.
   */
  async getOrLoad(key: string, load: () => Promise<T>): Promise<T> {
    const cached = this.get(key)
    if (cached !== undefined) return cached
    const running = this.inFlight.get(key)
    if (running) return running
    const promise = load()
      .then((value) => {
        this.set(key, value)
        return value
      })
      .finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, promise)
    return promise
  }
}
