import { NextResponse } from 'next/server'

import { getCurrentUser } from '@/lib/auth/session'
import { inSections } from '@/lib/learning/questions'
import { payloadClient } from '@/lib/payload-client'
import { EMPTY_PROGRESS } from '@/lib/questions/progress'
import { progressModel } from '@/lib/questions/progress-store'

type Row = Record<string, any>

/**
 * Resets the signed-in user's test-bank progress for a subject, or only for the
 * given section keys (`NO_SECTION` for questions without a section). Every
 * question in scope gets a zeroed row with `resetAt` = now (also questions not
 * answered yet), so answers from before the reset that arrive later (a batch
 * already in flight, another device syncing) are ignored instead of bringing
 * the old progress back.
 */
export async function POST(req: Request) {
  const user = await getCurrentUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  let body: { subjectId?: unknown; sections?: unknown }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 })
  }
  const subjectId = typeof body.subjectId === 'string' ? body.subjectId : ''
  const sections = Array.isArray(body.sections) ? body.sections.filter((s): s is string => typeof s === 'string') : []
  if (!subjectId) return NextResponse.json({ error: 'invalid_input' }, { status: 400 })

  const payload = await payloadClient()
  const questions = await payload.find({
    collection: 'questions',
    where: { subject: { equals: subjectId } },
    select: { section: true },
    pagination: false,
    depth: 0,
    overrideAccess: true,
  } as any)
  const ids = inSections(
    (questions.docs as Row[]).map((d) => ({ id: String(d.id), section: d.section ?? null })),
    sections,
  ).map((q) => q.id)
  if (ids.length === 0) return NextResponse.json({ ok: true, reset: 0, questionIds: [] })

  const now = new Date()
  const res = await progressModel(payload).bulkWrite(
    ids.map((question) => ({
      updateOne: {
        filter: { user: String(user.id), question },
        update: {
          $set: { ...EMPTY_PROGRESS, lastAnsweredAt: null, resetAt: now, updatedAt: now },
          $setOnInsert: { createdAt: now },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  )
  return NextResponse.json({ ok: true, reset: res.modifiedCount + res.upsertedCount, questionIds: ids })
}
