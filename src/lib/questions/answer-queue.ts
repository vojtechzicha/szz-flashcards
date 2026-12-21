// Offline-tolerant outbox for test-bank answers. Answers are appended to a
// per-user list in localStorage and sent in FIFO batches, one request at a
// time; a failed send is retried with exponential backoff. The storage is the
// source of truth (not memory), so several tabs share one queue and nothing is
// lost on reload. The transport and timers are injected for tests.

export type PendingAnswer = {
  eventId: string
  questionId: string
  subjectId: string
  correct: boolean
  answeredAt: string
  /** Reset generation of the question when the session was loaded (see progress.ts). */
  gen?: number
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** ok: delivered. drop: the server rejected the batch as malformed, retrying can't help. retry: try again later. */
export type SendResult = 'ok' | 'drop' | 'retry'

export const BATCH_SIZE = 50
export const BACKOFF_BASE_MS = 1000
export const BACKOFF_MAX_MS = 60_000

export function backoffDelay(failures: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1))
}

export function queueKey(userId: string) {
  return `qb:outbox:v1:${userId}`
}

export type AnswerQueueOptions = {
  userId: string
  storage: StorageLike
  send: (batch: PendingAnswer[]) => Promise<SendResult>
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export class AnswerQueue {
  private readonly key: string
  private inFlight: Promise<void> | null = null
  private timer: unknown = null
  private failures = 0
  private paused = 0
  private listeners = new Set<() => void>()
  /** Last send outcome, for the UI ("offline, N waiting"). */
  lastError = false

  constructor(private readonly opts: AnswerQueueOptions) {
    this.key = queueKey(opts.userId)
  }

  pending(): PendingAnswer[] {
    try {
      const raw = this.opts.storage.getItem(this.key)
      const list = raw ? (JSON.parse(raw) as unknown) : []
      return Array.isArray(list) ? (list as PendingAnswer[]).filter((a) => a && typeof a.eventId === 'string') : []
    } catch {
      return []
    }
  }

  private write(list: PendingAnswer[]) {
    try {
      if (list.length) this.opts.storage.setItem(this.key, JSON.stringify(list))
      else this.opts.storage.removeItem(this.key)
    } catch {
      // Storage full or blocked: keep going, the answer is simply not persisted.
    }
    this.emit()
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** Tells subscribers to re-read the queue (also used when another tab changed it). */
  emit() {
    for (const fn of this.listeners) fn()
  }

  enqueue(answer: PendingAnswer) {
    this.write([...this.pending(), answer])
    void this.flush()
  }

  /** Drops queued answers, e.g. after the user reset their progress for those questions. */
  removeWhere(pred: (a: PendingAnswer) => boolean) {
    this.write(this.pending().filter((a) => !pred(a)))
  }

  /**
   * Runs `fn` with sending paused: waits for a batch already in flight, then
   * holds new sends until `fn` settles. Used by the progress reset, so a batch
   * holding answers for the reset questions can't land after the server-side
   * reset (queued answers for them are removed inside `fn`).
   */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.paused++
    try {
      if (this.inFlight) await this.inFlight.catch(() => {})
      return await fn()
    } finally {
      this.paused--
      if (this.paused === 0) void this.flush()
    }
  }

  /** Sends everything queued, batch by batch. Concurrent calls share one run. */
  flush(): Promise<void> {
    if (this.paused > 0) return Promise.resolve()
    if (this.inFlight) return this.inFlight
    if (this.timer !== null) {
      this.opts.clearTimer?.(this.timer)
      this.timer = null
    }
    this.inFlight = this.run().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async run() {
    for (;;) {
      if (this.paused > 0) return
      const batch = this.pending().slice(0, BATCH_SIZE)
      if (batch.length === 0) {
        this.failures = 0
        this.setError(false)
        return
      }
      let result: SendResult
      try {
        result = await this.opts.send(batch)
      } catch {
        result = 'retry'
      }
      if (result === 'retry') {
        this.failures++
        this.setError(true)
        this.scheduleRetry()
        return
      }
      // Delivered (or permanently rejected): remove exactly what was sent.
      const sent = new Set(batch.map((a) => a.eventId))
      this.write(this.pending().filter((a) => !sent.has(a.eventId)))
      this.failures = 0
      this.setError(false)
    }
  }

  private setError(value: boolean) {
    if (this.lastError !== value) {
      this.lastError = value
      this.emit()
    }
  }

  private scheduleRetry() {
    if (!this.opts.setTimer) return
    this.timer = this.opts.setTimer(() => {
      this.timer = null
      void this.flush()
    }, backoffDelay(this.failures))
  }
}
