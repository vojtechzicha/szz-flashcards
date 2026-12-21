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
    recentEventIds: Array.isArray(doc.recentEventIds) ? doc.recentEventIds.map(String) : [],
  }
}

const toDoc = (row: ProgressRow) => ({
  ...row,
  lastAnsweredAt: row.lastAnsweredAt ? new Date(row.lastAnsweredAt) : null,
  resetAt: row.resetAt ? new Date(row.resetAt) : null,
})

/** Compare-and-set store for one (user, question) row; the version is the stored updatedAt. */
export function mongoProgressStore(payload: Payload, userId: string, questionId: string): ProgressStore {
  const model = progressModel(payload)
  const key = { user: userId, question: questionId }
  return {
    async load() {
      const doc = (await model.findOne(key).lean()) as Row | null
      if (!doc) return null
      return { row: toProgressRow(doc), version: iso(doc.updatedAt) ?? '' }
    },
    async insert(row) {
      const now = new Date()
      try {
        await model.create({ ...EMPTY_PROGRESS, ...toDoc(row), ...key, createdAt: now, updatedAt: now })
        return 'ok'
      } catch (err: any) {
        if (err?.code === 11000) return 'conflict'
        throw err
      }
    },
    async replace(version, row) {
      // A strictly later updatedAt, so the next writer's version check sees the change.
      const prev = version ? Date.parse(version) : 0
      const updatedAt = new Date(Math.max(Date.now(), prev + 1))
      const res = await model.updateOne(
        { ...key, updatedAt: version ? new Date(version) : null },
        { $set: { ...toDoc(row), updatedAt } },
      )
      return res.matchedCount === 1 ? 'ok' : 'conflict'
    },
  }
}
