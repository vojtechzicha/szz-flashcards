import { notFound, redirect } from 'next/navigation'

import { QuestionImport } from '@/components/QuestionImport'
import { getCurrentUser } from '@/lib/auth/session'
import { payloadClient } from '@/lib/payload-client'

export const dynamic = 'force-dynamic'

type Row = Record<string, any>

/** Admin-only bulk import of test-bank questions from a JSON file. */
export default async function QuestionImportPage({ searchParams }: { searchParams: Promise<{ subject?: string }> }) {
  const user = await getCurrentUser()
  if (!user) redirect('/sign-in')
  if (user.role !== 'admin') notFound()

  const { subject } = await searchParams
  const payload = await payloadClient()
  const [studies, subjects] = await Promise.all([
    payload.find({ collection: 'studies', sort: 'order', pagination: false, depth: 0, overrideAccess: true } as any),
    payload.find({
      collection: 'subjects',
      sort: 'order',
      select: { study: true, title: true },
      pagination: false,
      depth: 0,
      overrideAccess: true,
    } as any),
  ])

  return (
    <QuestionImport
      studies={(studies.docs as Row[]).map((s) => ({ id: String(s.id), title: String(s.title) }))}
      subjects={(subjects.docs as Row[]).map((s) => ({
        id: String(s.id),
        title: String(s.title),
        studyId: String(s.study?.id ?? s.study),
      }))}
      initialSubjectId={subject ?? null}
    />
  )
}
