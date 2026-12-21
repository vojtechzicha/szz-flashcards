import { payloadClient } from '@/lib/payload-client'

// Server-side reads for the test bank UI. Pages run as the signed-in user but
// query with overrideAccess and an explicit user filter, like the card pages.

type Row = Record<string, any>

export type BankQuestionRef = { id: string; section: string | null }

export type BankQuestion = BankQuestionRef & {
  stem: string
  options: Array<{ text: string; explanation: string }>
  correct: number
  source: string | null
}

const idOf = (v: unknown) => (v && typeof v === 'object' ? String((v as { id: unknown }).id) : String(v))

/** Ids of the given questions the user has mastered. */
export async function masteredIds(userId: string | number, questionIds: string[]): Promise<string[]> {
  if (questionIds.length === 0) return []
  const payload = await payloadClient()
  const res = await payload.find({
    collection: 'questionProgress',
    where: { and: [{ user: { equals: userId } }, { mastered: { equals: true } }, { question: { in: questionIds } }] },
    select: { question: true },
    pagination: false,
    depth: 0,
    overrideAccess: true,
  } as any)
  return (res.docs as Row[]).map((d) => idOf(d.question))
}

/**
 * Reset generation per question for the user (only questions that were reset,
 * i.e. generation > 0). Answers are sent with the generation the session was
 * loaded with, so the server can drop answers made before a later reset.
 */
export async function resetGenerations(userId: string | number, questionIds: string[]): Promise<Record<string, number>> {
  if (questionIds.length === 0) return {}
  const payload = await payloadClient()
  const res = await payload.find({
    collection: 'questionProgress',
    where: { and: [{ user: { equals: userId } }, { resetGen: { greater_than: 0 } }, { question: { in: questionIds } }] },
    select: { question: true, resetGen: true },
    pagination: false,
    depth: 0,
    overrideAccess: true,
  } as any)
  return Object.fromEntries((res.docs as Row[]).map((d) => [idOf(d.question), Number(d.resetGen) || 0]))
}

/** Light view for the subject block: ids and sections only. */
export async function questionRefs(subjectId: string): Promise<BankQuestionRef[]> {
  const payload = await payloadClient()
  const res = await payload.find({
    collection: 'questions',
    where: { subject: { equals: subjectId } },
    select: { section: true, order: true },
    sort: ['order', 'createdAt'],
    pagination: false,
    depth: 0,
    overrideAccess: true,
  } as any)
  return (res.docs as Row[]).map((d) => ({ id: String(d.id), section: d.section ?? null }))
}

/** Everything a session needs, in one query. */
export async function fullQuestions(subjectId: string): Promise<BankQuestion[]> {
  const payload = await payloadClient()
  const res = await payload.find({
    collection: 'questions',
    where: { subject: { equals: subjectId } },
    select: { section: true, stem: true, options: true, correct: true, source: true, order: true },
    sort: ['order', 'createdAt'],
    pagination: false,
    depth: 0,
    overrideAccess: true,
  } as any)
  return (res.docs as Row[]).map((d) => ({
    id: String(d.id),
    section: d.section ?? null,
    stem: String(d.stem ?? ''),
    options: (Array.isArray(d.options) ? d.options : []).map((o: Row) => ({
      text: String(o?.text ?? ''),
      explanation: String(o?.explanation ?? ''),
    })),
    correct: typeof d.correct === 'number' ? d.correct : 0,
    source: d.source ?? null,
  }))
}

/** Question totals and the user's mastered counts per subject (study page). */
export async function questionCountsBySubject(
  userId: string | number,
  subjectIds: string[],
): Promise<Map<string, { total: number; mastered: number }>> {
  const out = new Map<string, { total: number; mastered: number }>()
  if (subjectIds.length === 0) return out
  const payload = await payloadClient()
  const res = await payload.find({
    collection: 'questions',
    where: { subject: { in: subjectIds } },
    select: { subject: true },
    pagination: false,
    depth: 0,
    overrideAccess: true,
  } as any)
  const subjectOf = new Map<string, string>()
  for (const d of res.docs as Row[]) {
    const sid = idOf(d.subject)
    subjectOf.set(String(d.id), sid)
    const c = out.get(sid) ?? { total: 0, mastered: 0 }
    c.total++
    out.set(sid, c)
  }
  for (const qid of await masteredIds(userId, [...subjectOf.keys()])) {
    const c = out.get(subjectOf.get(qid)!)
    if (c) c.mastered++
  }
  return out
}
