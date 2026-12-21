// Server-side merge of answers into a questionProgress row. Pure, so the
// retry/out-of-order rules are unit-tested.
//
// The client queue may resend a batch whose response got lost, and two devices
// may sync out of order. An answer only counts when it is newer than the last
// one stored for that question: replays are ignored, and `mastered` always
// reflects the latest answer in time.

export type ProgressRow = {
  attempts: number
  correctCount: number
  lastCorrect: boolean
  mastered: boolean
  lastAnsweredAt: string | null
}

export type IncomingAnswer = { correct: boolean; answeredAt: string }

export const EMPTY_PROGRESS: ProgressRow = {
  attempts: 0,
  correctCount: 0,
  lastCorrect: false,
  mastered: false,
  lastAnsweredAt: null,
}

export function applyAnswers(row: ProgressRow | null, answers: readonly IncomingAnswer[]): { row: ProgressRow; applied: number } {
  let next: ProgressRow = { ...(row ?? EMPTY_PROGRESS) }
  let applied = 0
  const sorted = [...answers].sort((a, b) => Date.parse(a.answeredAt) - Date.parse(b.answeredAt))
  for (const a of sorted) {
    const at = Date.parse(a.answeredAt)
    if (Number.isNaN(at)) continue
    if (next.lastAnsweredAt && at <= Date.parse(next.lastAnsweredAt)) continue
    next = {
      attempts: next.attempts + 1,
      correctCount: next.correctCount + (a.correct ? 1 : 0),
      lastCorrect: a.correct,
      mastered: a.correct,
      lastAnsweredAt: new Date(at).toISOString(),
    }
    applied++
  }
  return { row: next, applied }
}

export type AnswerPayload = { eventId: string; questionId: string; correct: boolean; answeredAt: string }

export const MAX_ANSWERS_PER_REQUEST = 200

/** Tolerated clock skew of the client; later timestamps are clamped to the server time. */
export const MAX_FUTURE_SKEW_MS = 60_000

/**
 * Validates the body of POST /api/questions/answers. A device whose clock runs
 * ahead would store a future `lastAnsweredAt` and make every later answer look
 * stale, so timestamps beyond `now` (plus a minute) are clamped to `now`.
 */
export function parseAnswerBatch(body: unknown, now: number = Date.now()): AnswerPayload[] | null {
  if (!body || typeof body !== 'object') return null
  const list = (body as { answers?: unknown }).answers
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_ANSWERS_PER_REQUEST) return null
  const out: AnswerPayload[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') return null
    const a = item as Record<string, unknown>
    if (typeof a.questionId !== 'string' || a.questionId.length === 0 || a.questionId.length > 64) return null
    if (typeof a.correct !== 'boolean') return null
    if (typeof a.answeredAt !== 'string' || Number.isNaN(Date.parse(a.answeredAt))) return null
    out.push({
      eventId: typeof a.eventId === 'string' ? a.eventId.slice(0, 64) : '',
      questionId: a.questionId,
      correct: a.correct,
      answeredAt: Date.parse(a.answeredAt) > now + MAX_FUTURE_SKEW_MS ? new Date(now).toISOString() : a.answeredAt,
    })
  }
  return out
}
