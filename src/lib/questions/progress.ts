// Server-side merge of answers into a questionProgress row. Pure (the storage
// is injected), so the retry, ordering and concurrency rules are unit-tested.
//
// - Identity: every answer carries the client's eventId; the row remembers the
//   last RECENT_EVENTS ids, so a batch resent after a lost response is a no-op
//   whatever its timestamps.
// - Order: `mastered` / `lastCorrect` follow the newest answer in time. An
//   older answer that syncs late (another device) still counts as an attempt
//   but doesn't change mastery.
// - Reset: a reset bumps the row's `resetGen`. Every answer carries the
//   generation its session was loaded with; answers from an older generation
//   (a batch in flight during the reset, a session opened before it on another
//   device) are ignored. Generations, not timestamps, so client clock skew
//   can't move answers across the reset.
// - Concurrency: rows are written with compare-and-set on an integer version
//   (`rev`) that every writer, resets included, increments atomically; the
//   merge is retried on conflict.

export type ProgressRow = {
  attempts: number
  correctCount: number
  lastCorrect: boolean
  mastered: boolean
  lastAnsweredAt: string | null
  resetAt: string | null
  resetGen: number
  recentEventIds: string[]
}

export type IncomingAnswer = { eventId?: string; correct: boolean; answeredAt: string; gen?: number }

export const RECENT_EVENTS = 50

export const EMPTY_PROGRESS: ProgressRow = {
  attempts: 0,
  correctCount: 0,
  lastCorrect: false,
  mastered: false,
  lastAnsweredAt: null,
  resetAt: null,
  resetGen: 0,
  recentEventIds: [],
}

export function applyAnswers(row: ProgressRow | null, answers: readonly IncomingAnswer[]): { row: ProgressRow; applied: number } {
  const base = row ?? EMPTY_PROGRESS
  let next: ProgressRow = { ...base, recentEventIds: [...(base.recentEventIds ?? [])] }
  let applied = 0
  const seen = new Set(next.recentEventIds)
  const resetGen = next.resetGen ?? 0
  // Stable sort: equal timestamps keep their batch order.
  const sorted = answers
    .map((a, i) => ({ a, i, at: Date.parse(a.answeredAt) }))
    .sort((x, y) => x.at - y.at || x.i - y.i)
  for (const { a, at } of sorted) {
    if (Number.isNaN(at)) continue
    if (a.eventId && seen.has(a.eventId)) continue
    if ((a.gen ?? 0) < resetGen) continue
    const last = next.lastAnsweredAt ? Date.parse(next.lastAnsweredAt) : null
    // Same millisecond: a distinct event later in the batch order wins.
    const newest = last === null || at > last || (at === last && !!a.eventId)
    // Without an event id an older answer can't be told apart from a replay: skip it.
    if (!newest && !a.eventId) continue
    next = {
      ...next,
      attempts: next.attempts + 1,
      correctCount: next.correctCount + (a.correct ? 1 : 0),
      ...(newest ? { lastCorrect: a.correct, mastered: a.correct, lastAnsweredAt: new Date(at).toISOString() } : {}),
    }
    if (a.eventId) {
      seen.add(a.eventId)
      next.recentEventIds = [...next.recentEventIds, a.eventId].slice(-RECENT_EVENTS)
    }
    applied++
  }
  return { row: next, applied }
}

// ─── Compare-and-set save ───────────────────────────────────────────────────

export type StoredProgress = { row: ProgressRow; version: string }

export interface ProgressStore {
  load(): Promise<StoredProgress | null>
  /** Inserts a new row; 'conflict' when one already exists (unique user+question). */
  insert(row: ProgressRow): Promise<'ok' | 'conflict'>
  /** Replaces the row only if it still has `version`; 'conflict' otherwise. */
  replace(version: string, row: ProgressRow): Promise<'ok' | 'conflict'>
}

export const MAX_SAVE_ATTEMPTS = 8

/** Merges answers into the stored row, re-reading and retrying when another request wrote it first. */
export async function saveAnswers(store: ProgressStore, answers: readonly IncomingAnswer[]): Promise<number> {
  for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
    const current = await store.load()
    const { row, applied } = applyAnswers(current?.row ?? null, answers)
    if (applied === 0) return 0
    const result = current ? await store.replace(current.version, row) : await store.insert(row)
    if (result === 'ok') return applied
  }
  throw new Error('Progress row kept changing; giving up for now (the client will retry).')
}

// ─── Request body ───────────────────────────────────────────────────────────

export type AnswerPayload = { eventId: string; questionId: string; correct: boolean; answeredAt: string; gen: number }

export const MAX_ANSWERS_PER_REQUEST = 200

/** Tolerated clock skew of the client before its timestamps are shifted. */
export const MAX_FUTURE_SKEW_MS = 60_000

/**
 * Validates the body of POST /api/questions/answers: `{ userId, answers }`.
 * A device whose clock runs ahead would store future timestamps and make
 * later answers look stale, so when the newest answer is more than a minute
 * ahead, the whole batch is shifted back by the same offset: order and spacing
 * within the batch are kept (identity is the eventId, not the time).
 */
export function parseAnswerBatch(
  body: unknown,
  now: number = Date.now(),
): { userId: string | null; answers: AnswerPayload[] } | null {
  if (!body || typeof body !== 'object') return null
  const b = body as { answers?: unknown; userId?: unknown }
  const list = b.answers
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_ANSWERS_PER_REQUEST) return null
  const out: AnswerPayload[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') return null
    const a = item as Record<string, unknown>
    if (typeof a.questionId !== 'string' || a.questionId.length === 0 || a.questionId.length > 64) return null
    if (typeof a.correct !== 'boolean') return null
    if (typeof a.answeredAt !== 'string' || Number.isNaN(Date.parse(a.answeredAt))) return null
    if (a.gen !== undefined && !(Number.isInteger(a.gen) && (a.gen as number) >= 0)) return null
    out.push({
      gen: (a.gen as number | undefined) ?? 0,
      eventId: typeof a.eventId === 'string' ? a.eventId.slice(0, 64) : '',
      questionId: a.questionId,
      correct: a.correct,
      answeredAt: new Date(Date.parse(a.answeredAt)).toISOString(),
    })
  }
  const newest = Math.max(...out.map((a) => Date.parse(a.answeredAt)))
  if (newest > now + MAX_FUTURE_SKEW_MS) {
    const offset = newest - now
    for (const a of out) a.answeredAt = new Date(Date.parse(a.answeredAt) - offset).toISOString()
  }
  const userId = typeof b.userId === 'string' && b.userId ? b.userId : null
  return { userId, answers: out }
}
