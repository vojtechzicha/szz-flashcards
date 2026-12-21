import { randomBytes } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

import type { MongooseAdapter } from '@payloadcms/db-mongodb'
import { NextResponse } from 'next/server'

import { getCurrentUser } from '@/lib/auth/session'
import { getStore } from '@/lib/mcp/store'
import { duplicateInsertResult } from '@/lib/questions/indexes'
import { payloadClient } from '@/lib/payload-client'
import {
  importSectionCounts,
  mapImportItems,
  MAX_IMPORT_ITEMS,
  planImport,
  previewOf,
  type ImportMode,
  type ImportProblem,
} from '@/lib/questions/import'

// ~1 900 long questions are ~2 MB: one request, validated as a whole, written
// in bulk. Vercel functions run up to 300 s; bulk inserts finish in seconds.
export const maxDuration = 300

const INSERT_CHUNK = 250
const MAX_REPORTED_ERRORS = 50

type Row = Record<string, any>

const OBJECT_ID = /^[0-9a-f]{24}$/i

/**
 * Admin-only bulk import of test-bank questions into one subject.
 * Body: { subjectId, mode: 'append' | 'replace', dryRun, items, confirm? }.
 * - Every item is validated before anything is written; any error → nothing saved.
 * - append: items whose `id` (stored as externalId) already exists in the
 *   subject are skipped, so retrying an upload after a network drop is safe.
 * - replace: deletes ALL questions of the subject and everyone's progress on
 *   them first; `confirm` must equal the subject title.
 * Writes go through the collections' Mongoose models (bulk), with the same
 * effects as the collection hooks: preview, topic check, progress cleanup.
 * Returns { created, skipped, deleted, errors, sections, ... }.
 */
export async function POST(req: Request) {
  const user = await getCurrentUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (user.role !== 'admin') return NextResponse.json({ error: 'forbidden' }, { status: 403 })

  let body: Row
  try {
    // The import page gzips the body (X-Body-Encoding: gzip) to stay under Vercel's 4.5 MB request limit.
    const bytes = Buffer.from(await req.arrayBuffer())
    const text = req.headers.get('x-body-encoding') === 'gzip' ? gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8') : bytes.toString('utf8')
    body = JSON.parse(text) as Row
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 })
  }
  const subjectId = typeof body?.subjectId === 'string' ? body.subjectId : ''
  const mode: ImportMode | null = body?.mode === 'append' || body?.mode === 'replace' ? body.mode : null
  const dryRun = body?.dryRun === true
  const raw = body?.items
  if (!OBJECT_ID.test(subjectId) || !mode || !Array.isArray(raw)) {
    return NextResponse.json({ error: 'invalid_input', message: 'Expected { subjectId, mode, dryRun, items: [] }.' }, { status: 400 })
  }
  if (raw.length === 0 || raw.length > MAX_IMPORT_ITEMS) {
    return NextResponse.json({ error: 'invalid_input', message: `1–${MAX_IMPORT_ITEMS} items per import.` }, { status: 400 })
  }

  const payload = await payloadClient()
  let subject: Row
  try {
    subject = (await payload.findByID({ collection: 'subjects', id: subjectId, depth: 0, overrideAccess: true })) as Row
  } catch {
    return NextResponse.json({ error: 'not_found', message: 'Subject not found.' }, { status: 404 })
  }

  // ─── Validate everything ────────────────────────────────────────────────
  const { items, problems } = mapImportItems(raw)
  const topicIds = [...new Set(items.map((i) => i.topicId).filter((t): t is string => !!t))]
  if (topicIds.length) {
    const valid = topicIds.filter((t) => OBJECT_ID.test(t))
    const topics = valid.length
      ? ((
          await payload.find({
            collection: 'topics',
            where: { id: { in: valid } },
            select: { subject: true },
            pagination: false,
            depth: 0,
            overrideAccess: true,
          } as any)
        ).docs as Row[])
      : []
    const subjectOfTopic = new Map(topics.map((t) => [String(t.id), String(t.subject?.id ?? t.subject)]))
    for (const item of items) {
      if (!item.topicId) continue
      const owner = subjectOfTopic.get(item.topicId)
      if (!owner) problems.push({ index: item.index, id: item.externalId, message: `topic_id: topic ${item.topicId} not found` })
      else if (owner !== subjectId) {
        problems.push({ index: item.index, id: item.externalId, message: `topic_id: topic ${item.topicId} belongs to another subject` })
      }
    }
  }
  problems.sort((a, b) => a.index - b.index)

  const existing = (await payload.find({
    collection: 'questions',
    where: { subject: { equals: subjectId } },
    select: { externalId: true, order: true },
    pagination: false,
    depth: 0,
    overrideAccess: true,
  } as any)).docs as Row[]
  const existingExternalIds = new Set(existing.map((d) => d.externalId).filter((x): x is string => typeof x === 'string' && !!x))
  const maxOrder = existing.reduce((m, d) => (typeof d.order === 'number' && d.order > m ? d.order : m), 0)
  const plan = planImport(items, {
    mode,
    existingExternalIds,
    startOrder: mode === 'replace' ? 1 : maxOrder + 1,
  })

  const summary = {
    subject: { id: subjectId, title: subject.title as string },
    mode,
    dryRun,
    total: raw.length,
    valid: items.length,
    sections: importSectionCounts(items),
    existing: existing.length,
    errorCount: problems.length,
    errors: problems.slice(0, MAX_REPORTED_ERRORS) as ImportProblem[],
  }

  if (problems.length) {
    return NextResponse.json({ ok: false, ...summary, created: 0, skipped: plan.skipped.length, deleted: 0 }, { status: 422 })
  }
  if (dryRun) {
    return NextResponse.json({
      ok: true,
      ...summary,
      wouldCreate: plan.toCreate.length,
      wouldDelete: mode === 'replace' ? existing.length : 0,
      created: 0,
      skipped: plan.skipped.length,
      deleted: 0,
    })
  }
  if (mode === 'replace' && (typeof body.confirm !== 'string' || body.confirm.trim() !== String(subject.title).trim())) {
    return NextResponse.json({ error: 'confirm_required', message: 'Type the subject name to confirm replacing.' }, { status: 400 })
  }

  // ─── Write ──────────────────────────────────────────────────────────────
  const models = (payload.db as unknown as MongooseAdapter).collections
  const questionModel = models.questions
  const progressModel = models.questionProgress

  let deleted = 0
  let deletedProgress = 0
  const replacedIds = mode === 'replace' ? existing.map((d) => String(d.id)) : []
  if (replacedIds.length) {
    const ids = replacedIds
    // Every questionProgress row of these questions goes: counters, rev and the
    // resetGen bookkeeping of resets. New questions get new ids and start with no row
    // (generation 0), so nothing from the old bank carries over.
    // Same effect as the collection's afterDelete hook: progress goes with the question.
    deletedProgress = (await progressModel.deleteMany({ question: { $in: ids } })).deletedCount ?? 0
    deleted = (await questionModel.deleteMany({ _id: { $in: ids } })).deletedCount ?? 0
  }

  let created = 0
  // Items another request inserted between our check and our insert (overlapping
  // retries): the unique (subject, externalId) index refuses them, we report them as skipped.
  const raced: Array<{ index: number; id: string }> = []
  const now = new Date()
  for (let i = 0; i < plan.toCreate.length; i += INSERT_CHUNK) {
    const docs = plan.toCreate.slice(i, i + INSERT_CHUNK).map((it) => ({
      subject: subjectId,
      topic: it.topicId,
      section: it.section ?? null,
      order: it.order,
      stem: it.stem,
      options: it.options.map((o) => ({ ...o, id: randomBytes(12).toString('hex') })),
      correct: it.correct,
      source: it.source ?? null,
      note: null,
      externalId: it.externalId,
      preview: previewOf(it.stem),
      createdAt: now,
      updatedAt: now,
    }))
    const chunk = plan.toCreate.slice(i, i + INSERT_CHUNK)
    try {
      try {
        created += (await questionModel.insertMany(docs, { ordered: false })).length
      } catch (err) {
        const { inserted, duplicates } = duplicateInsertResult(err, docs.length)
        created += inserted
        for (const d of duplicates) if (chunk[d]) raced.push({ index: chunk[d].index, id: chunk[d].externalId })
      }
    } catch (err) {
      console.error('Question import failed after', created, 'questions:', err)
      return NextResponse.json(
        {
          ok: false,
          ...summary,
          created,
          skipped: plan.skipped.length + raced.length,
          deleted,
          errors: [{ index: plan.toCreate[i]?.index ?? -1, id: null, message: `Write failed after ${created} questions; retry in append mode to finish.` }],
        },
        { status: 500 },
      )
    }
  }

  if (replacedIds.length) {
    // An answer that passed the answers route's "question exists" check just before the
    // delete may have written its row afterwards: sweep once more so no orphan rows remain.
    deletedProgress += (await progressModel.deleteMany({ question: { $in: replacedIds } })).deletedCount ?? 0
  }

  await getStore()
    .insertAudit({
      tool: 'import_questions',
      action: 'create',
      collection: 'questions',
      document_id: subjectId,
      before: mode === 'replace' ? { deleted_questions: deleted, deleted_progress: deletedProgress } : null,
      after: { mode, created, skipped: plan.skipped.length + raced.length, subject: subject.title },
      grant_id: null,
      client_name: 'web import',
      email: user.email,
    })
    .catch((err) => console.error('Import audit failed:', err))

  return NextResponse.json({ ok: true, ...summary, created, skipped: plan.skipped.length + raced.length, deleted, deletedProgress })
}
