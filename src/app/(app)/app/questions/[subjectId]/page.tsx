import { notFound, redirect } from 'next/navigation'

import { QuestionSession } from '@/components/QuestionSession'
import { getCurrentUser } from '@/lib/auth/session'
import type { QuizMode, QuizScope } from '@/lib/learning/questions'
import { payloadClient } from '@/lib/payload-client'
import { fullQuestions, masteredIds, resetGenerations } from '@/lib/questions/server'

export const dynamic = 'force-dynamic'

const asList = (v: string | string[] | undefined) => (v === undefined ? [] : Array.isArray(v) ? v : [v])

/** A test-bank session: loads the subject's whole question set and the user's mastery in one request. */
export default async function QuestionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ subjectId: string }>
  searchParams: Promise<{ mode?: string; scope?: string; s?: string | string[]; new?: string }>
}) {
  const { subjectId } = await params
  const sp = await searchParams

  const user = await getCurrentUser()
  if (!user) redirect('/sign-in')

  const payload = await payloadClient()
  let subject: { id: string | number; title: string }
  try {
    subject = (await payload.findByID({ collection: 'subjects', id: subjectId, depth: 0, overrideAccess: true })) as unknown as {
      id: string | number
      title: string
    }
  } catch {
    notFound()
  }

  const questions = await fullQuestions(subjectId)
  const ids = questions.map((q) => q.id)
  const [mastered, resetGens] = await Promise.all([masteredIds(user.id, ids), resetGenerations(user.id, ids)])

  const mode: QuizMode = sp.mode === 'shuffle' ? 'shuffle' : 'learn'
  const scope: QuizScope = sp.scope === 'overall' ? 'overall' : sp.scope === 'wrong' ? 'wrong' : 'fresh'

  return (
    <QuestionSession
      subject={{ id: String(subject.id), title: subject.title }}
      userId={String(user.id)}
      questions={questions}
      masteredIds={mastered}
      resetGens={resetGens}
      initial={{ mode, scope, sections: asList(sp.s), startNew: sp.new === '1' }}
      backHref={`/app/subject/${subjectId}#questions`}
    />
  )
}
