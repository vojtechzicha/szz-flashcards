import type { MongooseAdapter } from '@payloadcms/db-mongodb'
import type { Payload } from 'payload'

// A question's externalId is unique within its subject. Payload's index config
// can't express a partial index, and a plain unique (subject, externalId) index
// would treat every question without an externalId as a duplicate (null), so
// this one only covers documents whose externalId is a string. It makes append
// imports atomic: two overlapping imports of the same file can't both insert
// an item (the second gets a duplicate-key error and reports it as skipped).

export const EXTERNAL_ID_INDEX = 'subject_1_externalId_1_unique'

export async function ensureQuestionIndexes(payload: Payload) {
  const model = (payload.db as unknown as MongooseAdapter).collections?.questions
  if (!model) return
  try {
    await model.collection.createIndex(
      { subject: 1, externalId: 1 },
      { name: EXTERNAL_ID_INDEX, unique: true, partialFilterExpression: { externalId: { $type: 'string' } } },
    )
  } catch (err) {
    // E.g. existing duplicates: the app still works, imports just lose the hard guarantee.
    payload.logger.error({ err }, `Could not create the ${EXTERNAL_ID_INDEX} index on questions`)
  }
}

/**
 * Splits the error of an unordered insertMany into inserted and duplicate
 * documents. Rethrows anything that isn't purely duplicate-key errors.
 */
export function duplicateInsertResult(err: unknown, attempted: number): { inserted: number; duplicates: number[] } {
  const e = err as { writeErrors?: Array<{ index?: number; code?: number; err?: { code?: number; index?: number } }>; insertedDocs?: unknown[] }
  const writeErrors = e?.writeErrors
  if (!Array.isArray(writeErrors) || writeErrors.length === 0) throw err
  const codeOf = (w: (typeof writeErrors)[number]) => w.code ?? w.err?.code
  if (!writeErrors.every((w) => codeOf(w) === 11000)) throw err
  const duplicates = writeErrors.map((w) => (w.index ?? w.err?.index ?? -1) as number)
  const inserted = Array.isArray(e.insertedDocs) ? e.insertedDocs.length : attempted - duplicates.length
  return { inserted, duplicates }
}
