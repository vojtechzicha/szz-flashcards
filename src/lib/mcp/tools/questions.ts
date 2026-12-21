import { z } from 'zod'
import type { Where } from 'payload'

import { sectionStats } from '@/lib/learning/questions'
import {
  as,
  findAll,
  getById,
  nextOrder,
  PlacementResolver,
  questionOut,
  questionSummary,
  relId,
  runSequential,
} from '@/lib/mcp/content'
import { audit, defineTool, ToolError } from '@/lib/mcp/tool-kit'
import {
  externalIdConflicts,
  MAX_EXTERNAL_ID_LENGTH,
  orderExternalIdTransfers,
  mergeQuestionPatch,
  prepareCreateItems,
  QUESTION_LIMITS,
  type ExternalIdState,
} from '@/lib/questions/validation'

// Test bank: single-choice questions with four options (A–D), each with its
// own explanation. A question belongs to a subject; a topic is optional (also
// for topical subjects) and must then be under that subject.

const id = z.string().trim().min(1).max(64)
const dryRun = z.boolean().optional().describe('Validate and return what would be saved, without saving.')
const MAX_BATCH = 200

// Shapes are deliberately loose here: questionProblems() reports precise,
// per-item errors (exactly 4 options, correct 0–3) before anything is saved.
const option = z.object({
  text: z.string().max(QUESTION_LIMITS.optionText + 100),
  explanation: z.string().max(QUESTION_LIMITS.explanation + 100),
})
const options = z.array(option).min(1).max(10).describe('Exactly 4 options in A–D order, each { text, explanation }.')
const correct = z.number().int().describe('Index of the correct option: 0 = A, 1 = B, 2 = C, 3 = D.')
const optionalText = (max: number, what: string) =>
  z.string().max(max + 100).nullable().optional().describe(`${what} Empty string or null clears it.`)

type Row = Record<string, any>

/** Subject and topic for a question: the topic is optional, but must be under the subject. */
async function resolvePlacement(resolver: PlacementResolver, subjectId: string | null, topicId: string | null) {
  if (topicId) {
    const topic = await resolver.topic(topicId)
    const topicSubject = relId(topic.subject)!
    if (subjectId && subjectId !== topicSubject) {
      throw new ToolError(`Topic ${topicId} belongs to subject ${topicSubject}, not ${subjectId}.`)
    }
    return { subject: await resolver.subject(topicSubject), topic }
  }
  if (!subjectId) throw new ToolError('Give a subject_id.')
  return { subject: await resolver.subject(subjectId), topic: null as Row | null }
}

const contentOf = (q: ReturnType<typeof questionOut>) => ({
  stem: q.stem,
  options: q.options,
  correct: q.correct ?? -1,
  section: q.section,
  source: q.source,
  note: q.note,
  order: q.order,
})

export const questionTools = [
  defineTool({
    name: 'list_questions',
    title: 'List test questions',
    description:
      'Test-bank questions (single choice, options A–D with explanations) of a subject, optionally only one section or topic, or by id; sorted by order. "correct" is the index of the right option (0 = A).',
    access: 'read',
    input: {
      subject_id: id.optional(),
      section: z.string().max(200).optional().describe('Exact section text. Use "" for questions without a section.'),
      topic_id: id.optional(),
      question_ids: z.array(id).max(500).optional(),
      include_content: z.boolean().optional().describe('Default true. false returns ids, placement, section, order and a short preview.'),
      limit: z.number().int().min(1).max(500).optional().describe('Default 100.'),
      page: z.number().int().min(1).optional(),
    },
    handler: async ({ subject_id, section, topic_id, question_ids, include_content, limit, page }, ctx) => {
      const where: Where[] = []
      if (subject_id) where.push({ subject: { equals: subject_id } })
      if (topic_id) where.push({ topic: { equals: topic_id } })
      if (question_ids?.length) where.push({ id: { in: question_ids } })
      if (where.length === 0) throw new ToolError('Pass subject_id, topic_id or question_ids.')
      if (section !== undefined) {
        where.push(
          section.trim() === ''
            ? { or: [{ section: { equals: null } }, { section: { equals: '' } }] }
            : { section: { equals: section.trim() } },
        )
      }
      const { payload, opts } = await as(ctx)
      const result = await payload.find({
        collection: 'questions',
        where: { and: where },
        sort: ['order', 'createdAt'],
        limit: limit ?? 100,
        page: page ?? 1,
        ...opts,
      } as any)
      return {
        total: result.totalDocs,
        page: result.page,
        total_pages: result.totalPages,
        questions: (result.docs as Row[]).map((d) => (include_content === false ? questionSummary(d) : questionOut(d))),
      }
    },
  }),

  defineTool({
    name: 'get_question_stats',
    title: 'Test question stats',
    description:
      'Question counts of a subject per section and per topic, with how many the connected user has mastered (mastered = their last answer was correct).',
    access: 'read',
    input: { subject_id: id },
    handler: async ({ subject_id }, ctx) => {
      const { payload, opts } = await as(ctx)
      const subject = await getById(payload, opts, 'subjects', subject_id, 'Subject')
      const questions = await findAll(
        payload,
        { ...opts, select: { section: true, topic: true, order: true } },
        'questions',
        { subject: { equals: subject_id } },
      )
      const ids = questions.map((q) => String(q.id))
      const progress = ids.length
        ? await findAll(
            payload,
            { ...opts, select: { question: true } },
            'questionProgress',
            // Admins can read everyone's rows: filter to the connector's user explicitly.
            { and: [{ user: { equals: ctx.auth.user.id } }, { mastered: { equals: true } }, { question: { in: ids } }] },
            'createdAt',
          )
        : []
      const mastered = new Set(progress.map((p) => relId(p.question)!))
      const refs = questions.map((q) => ({ id: String(q.id), section: q.section ?? null }))
      const topics = new Map<string, { topic_id: string | null; total: number; mastered: number }>()
      for (const q of questions) {
        const key = relId(q.topic) ?? ''
        const t = topics.get(key) ?? { topic_id: key || null, total: 0, mastered: 0 }
        t.total++
        if (mastered.has(String(q.id))) t.mastered++
        topics.set(key, t)
      }
      return {
        subject: { id: String(subject.id), title: subject.title },
        total: questions.length,
        mastered: refs.filter((q) => mastered.has(q.id)).length,
        sections: sectionStats(refs, mastered).map((s) => ({ section: s.section, total: s.total, mastered: s.mastered })),
        topics: [...topics.values()],
      }
    },
  }),

  defineTool({
    name: 'create_questions',
    title: 'Create test questions',
    description: `Create up to ${MAX_BATCH} test-bank questions in one call. Each has a stem, exactly 4 options { text, explanation } in A–D order and "correct" (0 = A … 3 = D); optional section (free text for filtering, e.g. "Part 3: Basics"), source (e.g. slide ids), note, topic_id. subject_id, topic_id and section can be set once at the top level as defaults. Without "order", questions are appended after the subject's last question. Every item is validated before anything is saved; use dry_run to preview.`,
    access: 'write',
    input: {
      subject_id: id.optional().describe('Default subject for items that don’t name one.'),
      topic_id: id.optional().describe('Default topic (must belong to the default subject).'),
      section: z.string().max(QUESTION_LIMITS.section).optional().describe('Default section for items that don’t set one.'),
      questions: z
        .array(
          z.object({
            subject_id: id.optional(),
            topic_id: id.nullable().optional(),
            section: optionalText(QUESTION_LIMITS.section, 'Section label.'),
            stem: z.string().max(QUESTION_LIMITS.stem + 100),
            options,
            correct,
            source: optionalText(QUESTION_LIMITS.source, 'Where the question comes from.'),
            note: optionalText(QUESTION_LIMITS.note, 'Internal note.'),
            external_id: z
              .string()
              .max(MAX_EXTERNAL_ID_LENGTH + 100)
              .nullable()
              .optional()
              .describe('Stable id from your source (e.g. the import file id); unique within the subject. The web JSON import skips items whose id already exists.'),
            order: z.number().optional(),
          }),
        )
        .min(1)
        .max(MAX_BATCH),
      dry_run: dryRun,
    },
    handler: async ({ subject_id, topic_id, section, questions, dry_run }, ctx) => {
      const { payload, opts } = await as(ctx)
      const { problems, planned } = prepareCreateItems(questions, { subject_id, topic_id, section })
      const resolver = new PlacementResolver(payload, opts)
      const placed: Array<(typeof planned)[number] & { subject: Row; topic: Row | null }> = []
      for (const p of planned) {
        try {
          placed.push({ ...p, ...(await resolvePlacement(resolver, p.subjectId, p.topicId)) })
        } catch (err) {
          problems.push(`questions[${p.index}]: ${(err as Error).message}`)
        }
      }
      // external_id must be unique within the subject (the JSON import relies on it):
      // among the batch, by resolved subject (topics imply their subject), and against stored questions.
      const withExternal = placed.filter((p) => p.externalId)
      const firstInBatch = new Map<string, number>()
      for (const p of withExternal) {
        const key = `${p.subject.id}\u0000${p.externalId}`
        const first = firstInBatch.get(key)
        if (first !== undefined) {
          problems.push(`questions[${p.index}].external_id: "${p.externalId}" repeats questions[${first}] in subject ${p.subject.id}.`)
        } else firstInBatch.set(key, p.index)
      }
      if (withExternal.length) {
        const taken = await findAll(payload, { ...opts, select: { subject: true, externalId: true } }, 'questions', {
          and: [
            { subject: { in: [...new Set(withExternal.map((p) => p.subject.id))] } },
            { externalId: { in: withExternal.map((p) => p.externalId) } },
          ],
        })
        const used = new Set(taken.map((q) => `${relId(q.subject)}:${q.externalId}`))
        for (const p of withExternal) {
          if (used.has(`${p.subject.id}:${p.externalId}`)) {
            problems.push(`questions[${p.index}].external_id: "${p.externalId}" already exists in subject ${p.subject.id}.`)
          }
        }
      }
      if (problems.length) throw new ToolError(`Nothing was saved. Fix these and retry:\n- ${problems.join('\n- ')}`)

      const next = new Map<string, number>()
      for (const p of placed) {
        if (p.order !== undefined) continue
        const key = String(p.subject.id)
        if (!next.has(key)) next.set(key, await nextOrder(payload, opts, 'questions', { subject: { equals: p.subject.id } }))
        p.order = next.get(key)!
        next.set(key, p.order + 1)
      }

      if (dry_run) {
        return {
          dry_run: true,
          would_create: placed.map((p) => ({
            subject_id: String(p.subject.id),
            subject: p.subject.title,
            topic_id: p.topic ? String(p.topic.id) : null,
            section: p.section ?? null,
            order: p.order,
            stem: p.stem,
            correct_letter: 'ABCD'[p.correct],
          })),
        }
      }

      const created = await runSequential(placed, async (p) => {
        const doc = await payload.create({
          collection: 'questions',
          data: {
            subject: p.subject.id,
            topic: p.topic?.id ?? null,
            section: p.section ?? null,
            order: p.order,
            stem: p.stem,
            options: p.options,
            correct: p.correct,
            source: p.source ?? null,
            note: p.note ?? null,
            externalId: p.externalId,
          },
          ...opts,
        } as any)
        const out = questionOut(doc)
        await audit(ctx, { tool: 'create_questions', action: 'create', collection: 'questions', documentId: out.id, after: out })
        return { id: out.id, subject_id: out.subject_id, section: out.section, order: out.order }
      })
      return { created_count: created.length, created }
    },
  }),

  defineTool({
    name: 'update_questions',
    title: 'Update test questions',
    description: `Edit up to ${MAX_BATCH} questions in one call. Only the fields you pass change; "options" replaces all four at once (read the question first with list_questions and edit what you got back). topic_id/section/source/note: null clears. Moving to another subject clears the topic unless you give one under the new subject. The merged question is validated before anything is saved; dry_run shows the diff.`,
    access: 'write',
    input: {
      updates: z
        .array(
          z.object({
            question_id: id,
            subject_id: id.optional(),
            topic_id: id.nullable().optional(),
            section: optionalText(QUESTION_LIMITS.section, 'Section label.'),
            stem: z.string().max(QUESTION_LIMITS.stem + 100).optional(),
            options: options.optional(),
            correct: correct.optional(),
            source: optionalText(QUESTION_LIMITS.source, 'Source.'),
            note: optionalText(QUESTION_LIMITS.note, 'Note.'),
            external_id: z.string().max(MAX_EXTERNAL_ID_LENGTH + 100).nullable().optional().describe('Stable source id; null clears it.'),
            order: z.number().optional(),
          }),
        )
        .min(1)
        .max(MAX_BATCH),
      dry_run: dryRun,
    },
    handler: async ({ updates, dry_run }, ctx) => {
      const { payload, opts } = await as(ctx)
      const ids = [...new Set(updates.map((u) => u.question_id))]
      if (ids.length !== updates.length) throw new ToolError('Each question_id may appear only once per call.')
      const existing = await findAll(payload, opts, 'questions', { id: { in: ids } })
      const byId = new Map(existing.map((q) => [String(q.id), q]))
      const resolver = new PlacementResolver(payload, opts)
      const problems: string[] = []
      const planned: Array<{
        id: string
        before: ReturnType<typeof questionOut>
        data: Row
        changes: Record<string, unknown>
        takes: string | null
        releases: string | null
      }> = []
      const finals: Array<ExternalIdState & { label: string; changed: boolean }> = []

      for (const [i, u] of updates.entries()) {
        const doc = byId.get(u.question_id)
        if (!doc) {
          problems.push(`updates[${i}]: question ${u.question_id} not found.`)
          continue
        }
        const before = questionOut(doc)
        const { merged, changes, problems: issues } = mergeQuestionPatch(
          contentOf(before),
          {
            stem: u.stem,
            options: u.options,
            correct: u.correct,
            section: u.section,
            source: u.source,
            note: u.note,
            order: u.order,
          },
          `updates[${i}]`,
        )
        problems.push(...issues)
        const data: Row = {}
        const allChanges: Record<string, unknown> = { ...changes }
        for (const key of Object.keys(changes)) data[key] = (merged as Row)[key] ?? null

        let finalExternalId = before.external_id
        if (u.external_id !== undefined) {
          const value = u.external_id?.trim() || null
          if (value && value.length > MAX_EXTERNAL_ID_LENGTH) {
            problems.push(`updates[${i}].external_id: longer than ${MAX_EXTERNAL_ID_LENGTH} characters.`)
          } else if (value !== before.external_id) {
            finalExternalId = value
            data.externalId = value
            allChanges.external_id = { from: before.external_id, to: value }
          }
        }

        if (u.subject_id !== undefined || u.topic_id !== undefined) {
          try {
            const subjectChanged = u.subject_id !== undefined && u.subject_id !== before.subject_id
            const targetSubject = u.subject_id ?? before.subject_id
            const targetTopic = u.topic_id !== undefined ? u.topic_id : subjectChanged ? null : before.topic_id
            const placement = await resolvePlacement(resolver, u.topic_id ? (u.subject_id ?? null) : targetSubject, targetTopic)
            const subjectId = String(placement.subject.id)
            const topicId = placement.topic ? String(placement.topic.id) : null
            if (subjectId !== before.subject_id || topicId !== before.topic_id) {
              data.subject = subjectId
              data.topic = topicId
              allChanges.placement = {
                from: { subject_id: before.subject_id, topic_id: before.topic_id },
                to: { subject_id: subjectId, topic_id: topicId },
              }
            }
          } catch (err) {
            problems.push(`updates[${i}]: ${(err as Error).message}`)
          }
        }
        const finalSubject = (data.subject as string | undefined) ?? before.subject_id!
        const idChanged = finalExternalId !== before.external_id || finalSubject !== before.subject_id
        finals.push({
          questionId: u.question_id,
          subjectId: finalSubject,
          externalId: finalExternalId,
          label: `updates[${i}]`,
          changed: idChanged,
        })
        if (Object.keys(allChanges).length) {
          planned.push({
            id: u.question_id,
            before,
            data,
            changes: allChanges,
            takes: idChanged && finalExternalId ? `${finalSubject}\u0000${finalExternalId}` : null,
            releases: idChanged && before.external_id ? `${before.subject_id}\u0000${before.external_id}` : null,
          })
        }
      }

      // external_id stays unique per subject: check the end state of the whole batch
      // (ids set or moved between subjects) against itself and the stored questions.
      const touched = finals.filter((f) => f.changed && f.externalId)
      if (touched.length) {
        const stored = await findAll(payload, { ...opts, select: { subject: true, externalId: true } }, 'questions', {
          and: [
            { subject: { in: [...new Set(touched.map((f) => f.subjectId))] } },
            { externalId: { in: [...new Set(touched.map((f) => f.externalId!))] } },
          ],
        })
        problems.push(
          ...externalIdConflicts(
            finals,
            stored.map((q) => ({ questionId: String(q.id), subjectId: relId(q.subject)!, externalId: q.externalId ?? null })),
          ),
        )
      }
      // Writes run one by one under the unique (subject, externalId) index: release ids before reassigning them.
      const order = orderExternalIdTransfers(planned)
      if ('cycle' in order) {
        problems.push(
          `external_id: questions ${order.cycle.map((p) => p.id).join(', ')} exchange ids in a cycle, which can't be saved one write at a time. Clear one of the ids in a first call, then assign them.`,
        )
      }
      if (problems.length) throw new ToolError(`Nothing was saved. Fix these and retry:\n- ${problems.join('\n- ')}`)
      const writes = 'ordered' in order ? order.ordered : planned

      const unchanged = updates.length - planned.length
      if (dry_run) return { dry_run: true, would_update: writes.map((p) => ({ question_id: p.id, changes: p.changes })), unchanged }

      const updated = await runSequential(writes, async (p) => {
        const doc = await payload.update({ collection: 'questions', id: p.id, data: p.data, ...opts } as any)
        const after = questionOut(doc)
        await audit(ctx, { tool: 'update_questions', action: 'update', collection: 'questions', documentId: p.id, before: p.before, after })
        return { question_id: p.id, changed: Object.keys(p.changes) }
      })
      return { updated_count: updated.length, updated, unchanged }
    },
  }),

  defineTool({
    name: 'delete_questions',
    title: 'Delete test questions',
    description: `Delete up to ${MAX_BATCH} questions, together with everyone’s progress on them. The audit log keeps their content. Use dry_run to confirm the selection first.`,
    access: 'delete',
    input: { question_ids: z.array(id).min(1).max(MAX_BATCH), dry_run: dryRun },
    handler: async ({ question_ids, dry_run }, ctx) => {
      const { payload, opts } = await as(ctx)
      const ids = [...new Set(question_ids)]
      const docs = await findAll(payload, opts, 'questions', { id: { in: ids } })
      const missing = ids.filter((qid) => !docs.some((d) => String(d.id) === qid))
      if (missing.length) throw new ToolError(`Nothing was deleted. Questions not found: ${missing.join(', ')}`)
      const progress = await payload.count({ collection: 'questionProgress', where: { question: { in: ids } }, ...opts } as any)
      const snapshots = docs.map((d) => questionOut(d))
      if (dry_run) {
        return {
          dry_run: true,
          would_delete: snapshots.map((q) => ({ id: q.id, subject_id: q.subject_id, section: q.section, stem: q.stem })),
          progress_records: progress.totalDocs,
        }
      }
      // The collection's afterDelete hook removes the progress rows.
      const deleted = await runSequential(snapshots, async (snap) => {
        await payload.delete({ collection: 'questions', id: snap.id, ...opts } as any)
        await audit(ctx, { tool: 'delete_questions', action: 'delete', collection: 'questions', documentId: snap.id, before: snap })
        return snap.id
      })
      return { deleted_count: deleted.length, deleted, progress_records_deleted: progress.totalDocs }
    },
  }),
]
