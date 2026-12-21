import { NextResponse } from 'next/server'

import { getCurrentUser } from '@/lib/auth/session'
import { payloadClient } from '@/lib/payload-client'
import { applyAnswers, parseAnswerBatch, type ProgressRow } from '@/lib/questions/progress'

type Row = Record<string, any>

const OBJECT_ID = /^[0-9a-f]{24}$/i

/**
 * Records a batch of test-bank answers for the signed-in user (sent by the
 * client outbox). Replays and stale answers are ignored (see applyAnswers), and
 * answers to questions that no longer exist are skipped, so a batch never
 * fails because of one item: the response is 200 unless the body is malformed.
 */
export async function POST(req: Request) {
  const user = await getCurrentUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 })
  }
  const answers = parseAnswerBatch(body)
  if (!answers) return NextResponse.json({ error: 'invalid_input' }, { status: 400 })

  const payload = await payloadClient()
  // MongoDB ids only: one malformed id would otherwise make the whole `in` query fail.
  const ids = [...new Set(answers.map((a) => a.questionId))].filter((id) => OBJECT_ID.test(id))
  const existingQuestions = ids.length
    ? await payload.find({
        collection: 'questions',
        where: { id: { in: ids } },
        select: { id: true },
        pagination: false,
        depth: 0,
        overrideAccess: true,
      } as any)
    : { docs: [] as Row[] }
  const known = new Set((existingQuestions.docs as Row[]).map((d) => String(d.id)))

  const byQuestion = new Map<string, typeof answers>()
  for (const a of answers) {
    if (!known.has(a.questionId)) continue
    const list = byQuestion.get(a.questionId) ?? []
    list.push(a)
    byQuestion.set(a.questionId, list)
  }

  const progress = byQuestion.size
    ? await payload.find({
        collection: 'questionProgress',
        where: { and: [{ user: { equals: user.id } }, { question: { in: [...byQuestion.keys()] } }] },
        pagination: false,
        depth: 0,
        overrideAccess: true,
      } as any)
    : { docs: [] }
  const rowOf = new Map<string, Row>()
  for (const d of progress.docs as Row[]) {
    rowOf.set(typeof d.question === 'object' ? String(d.question.id) : String(d.question), d)
  }

  let applied = 0
  for (const [questionId, list] of byQuestion) {
    applied += await save(payload, user.id, questionId, rowOf.get(questionId) ?? null, list)
  }

  return NextResponse.json({
    ok: true,
    applied,
    skipped: answers.filter((a) => !known.has(a.questionId)).map((a) => a.eventId || a.questionId),
  })
}

const toRow = (d: Row | null): ProgressRow | null =>
  d
    ? {
        attempts: d.attempts ?? 0,
        correctCount: d.correctCount ?? 0,
        lastCorrect: !!d.lastCorrect,
        mastered: !!d.mastered,
        lastAnsweredAt: d.lastAnsweredAt ?? null,
      }
    : null

async function save(
  payload: Awaited<ReturnType<typeof payloadClient>>,
  userId: string | number,
  questionId: string,
  existing: Row | null,
  list: Array<{ correct: boolean; answeredAt: string }>,
  retried = false,
): Promise<number> {
  const { row, applied } = applyAnswers(toRow(existing), list)
  if (applied === 0) return 0
  if (existing) {
    await payload.update({ collection: 'questionProgress', id: existing.id, data: row, depth: 0, overrideAccess: true } as any)
    return applied
  }
  try {
    await payload.create({
      collection: 'questionProgress',
      data: { user: userId, question: questionId, ...row },
      depth: 0,
      overrideAccess: true,
    } as any)
    return applied
  } catch (err) {
    // A parallel request (another tab, a retry) created the row first and the
    // unique (user, question) index refused ours: merge into that row instead.
    // Payload reports the duplicate as a localized ValidationError, so check for the row.
    if (retried) throw err
    const fresh = await payload.find({
      collection: 'questionProgress',
      where: { and: [{ user: { equals: userId } }, { question: { equals: questionId } }] },
      limit: 1,
      depth: 0,
      overrideAccess: true,
    } as any)
    const row = (fresh.docs[0] as Row | undefined) ?? null
    if (!row) throw err
    return save(payload, userId, questionId, row, list, true)
  }
}
