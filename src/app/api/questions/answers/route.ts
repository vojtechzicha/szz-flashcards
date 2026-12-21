import { NextResponse } from 'next/server'

import { getCurrentUser } from '@/lib/auth/session'
import { payloadClient } from '@/lib/payload-client'
import { parseAnswerBatch, saveAnswers, type AnswerPayload } from '@/lib/questions/progress'
import { mongoProgressStore } from '@/lib/questions/progress-store'

type Row = Record<string, any>

const OBJECT_ID = /^[0-9a-f]{24}$/i

/**
 * Records a batch of test-bank answers (sent by the client outbox) for the
 * queue's owner, who must be the signed-in user: otherwise 409, and the client
 * keeps the batch. Replays, answers from before a reset and stale answers are
 * handled in applyAnswers; rows are written with compare-and-set. Answers to
 * questions that no longer exist are skipped, so one item never fails the
 * batch: the response is 200 unless the body is malformed.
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
  const batch = parseAnswerBatch(body)
  if (!batch) return NextResponse.json({ error: 'invalid_input' }, { status: 400 })
  if (batch.userId !== String(user.id)) {
    return NextResponse.json({ error: 'user_mismatch' }, { status: 409 })
  }
  const { answers } = batch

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

  const byQuestion = new Map<string, AnswerPayload[]>()
  for (const a of answers) {
    if (!known.has(a.questionId)) continue
    const list = byQuestion.get(a.questionId) ?? []
    list.push(a)
    byQuestion.set(a.questionId, list)
  }

  let applied = 0
  for (const [questionId, list] of byQuestion) {
    applied += await saveAnswers(mongoProgressStore(payload, String(user.id), questionId), list)
  }

  return NextResponse.json({
    ok: true,
    applied,
    skipped: answers.filter((a) => !known.has(a.questionId)).map((a) => a.eventId || a.questionId),
  })
}
