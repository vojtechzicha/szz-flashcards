'use client'

import { useSyncExternalStore } from 'react'

import { AnswerQueue, queueKey, type PendingAnswer, type SendResult, type StorageLike } from '@/lib/questions/answer-queue'

// Browser wiring for the test-bank outbox: one queue per user, flushed on
// startup, when the connection comes back and when the tab becomes visible.

const SEND_TIMEOUT_MS = 15_000

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>()
  getItem(k: string) {
    return this.map.get(k) ?? null
  }
  setItem(k: string, v: string) {
    this.map.set(k, v)
  }
  removeItem(k: string) {
    this.map.delete(k)
  }
}

let fallbackStorage: StorageLike | null = null

/** localStorage, or an in-memory stand-in where it is blocked. */
export function browserStorage(): StorageLike {
  try {
    const ls = window.localStorage
    const probe = '__qb_probe__'
    ls.setItem(probe, '1')
    ls.removeItem(probe)
    return ls
  } catch {
    fallbackStorage ??= new MemoryStorage()
    return fallbackStorage
  }
}

async function sendBatch(userId: string, batch: PendingAnswer[]): Promise<SendResult> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), SEND_TIMEOUT_MS)
  try {
    const res = await fetch('/api/questions/answers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      keepalive: true,
      signal: controller.signal,
      // The owner of this queue: the server refuses (409) when the signed-in
      // user differs (e.g. another account signed in in another tab), and the
      // batch stays queued for its owner.
      body: JSON.stringify({
        userId,
        answers: batch.map(({ eventId, questionId, correct, answeredAt, gen }) => ({ eventId, questionId, correct, answeredAt, gen: gen ?? 0 })),
      }),
    })
    if (res.ok) return 'ok'
    // 400 = malformed batch, which a retry can't fix. 401 (session expired), 409 (another user signed in), 5xx: keep it.
    if (res.status === 400) return 'drop'
    return 'retry'
  } catch {
    return 'retry'
  } finally {
    window.clearTimeout(timer)
  }
}

const queues = new Map<string, AnswerQueue>()

export function getAnswerQueue(userId: string): AnswerQueue {
  let queue = queues.get(userId)
  if (queue) return queue
  const q = new AnswerQueue({
    userId,
    storage: browserStorage(),
    send: (batch) => sendBatch(userId, batch),
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (handle) => window.clearTimeout(handle as number),
  })
  queues.set(userId, q)
  window.addEventListener('online', () => void q.flush())
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void q.flush()
  })
  window.addEventListener('storage', (e) => {
    if (e.key === queueKey(userId)) q.emit()
  })
  void q.flush()
  queue = q
  return queue
}

export function newEventId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
}

/** Number of answers waiting to be sent, and whether the last send failed. */
export function useOutboxStatus(userId: string): { pending: number; failing: boolean } {
  const snapshot = useSyncExternalStore(
    (onChange) => getAnswerQueue(userId).subscribe(onChange),
    () => {
      const q = getAnswerQueue(userId)
      return `${q.pending().length}:${q.lastError ? 1 : 0}`
    },
    () => '0:0',
  )
  const [pending, failing] = snapshot.split(':')
  return { pending: Number(pending), failing: failing === '1' }
}
