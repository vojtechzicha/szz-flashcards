import type { MongooseAdapter } from '@payloadcms/db-mongodb'
import type { Payload } from 'payload'

import { EMPTY_PROGRESS, type ProgressRow, type ProgressStore } from '@/lib/questions/progress'

// questionProgress rows read and written through the collection's Mongoose
// model, because the Local API has no conditional (compare-and-set) update.
// The model applies the collection schema (ObjectId casting, dates), and this
// collection has no hooks to bypass.

type Row = Record<string, any>

export function progressModel(payload: Payload) {
  const model = (payload.db as unknown as MongooseAdapter).collections?.questionProgress
  if (!model) throw new Error('questionProgress model not available')
  return model
}

const iso = (v: unknown) => (v ? new Date(v as string | Date).toISOString() : null)

export function toProgressRow(doc: Row): ProgressRow {
  return {
    attempts: doc.attempts ?? 0,
    correctCount: doc.correctCount ?? 0,
    lastCorrect: !!doc.lastCorrect,
    mastered: !!doc.mastered,
    lastAnsweredAt: iso(doc.lastAnsweredAt),
    resetAt: iso(doc.resetAt),
    resetGen: typeof doc.resetGen === 'number' ? doc.resetGen : 0,
    recentEventIds: Array.isArray(doc.recentEventIds) ? doc.recentEventIds.map(String) : [],
  }
}

const toDoc = (row: ProgressRow) => ({
  ...row,
  lastAnsweredAt: row.lastAnsweredAt ? new Date(row.lastAnsweredAt) : null,
  resetAt: row.resetAt ? new Date(row.resetAt) : null,
})

/** Where-clause for a row still at `rev` (rows written before `rev` existed count as 0). */
export function revFilter(rev: number) {
  return rev === 0 ? { $or: [{ rev: 0 }, { rev: { $exists: false } }, { rev: null }] } : { rev }
}

/**
 * Compare-and-set store for one (user, question) row. The version is the
 * integer `rev`, which every writer (answers here, resets in the reset route)
 * increments with $inc, so a write that loaded the row earlier always notices.
 */
export function mongoProgressStore(payload: Payload, userId: string, questionId: string): ProgressStore {
  const model = progressModel(payload)
  const key = { user: userId, question: questionId }
  return {
    async load() {
      const doc = (await model.findOne(key).lean()) as Row | null
      if (!doc) return null
      return { row: toProgressRow(doc), version: String(typeof doc.rev === 'number' ? doc.rev : 0) }
    },
    async insert(row) {
      const now = new Date()
      try {
        await model.create({ ...EMPTY_PROGRESS, ...toDoc(row), ...key, rev: 1, createdAt: now, updatedAt: now })
        return 'ok'
      } catch (err: any) {
        if (err?.code === 11000) return 'conflict'
        throw err
      }
    },
    async replace(version, row) {
      const res = await model.updateOne(
        { ...key, ...revFilter(Number(version) || 0) },
        { $set: { ...toDoc(row), updatedAt: new Date() }, $inc: { rev: 1 } },
      )
      return res.matchedCount === 1 ? 'ok' : 'conflict'
    },
  }
}
