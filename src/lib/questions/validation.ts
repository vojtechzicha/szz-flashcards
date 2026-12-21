// Shape rules for test-bank questions, shared by the Payload collection and the
// MCP tools. No Payload imports here, so it stays unit-testable.

export const OPTION_COUNT = 4

export const QUESTION_LIMITS = {
  stem: 5000,
  optionText: 2000,
  explanation: 5000,
  section: 200,
  source: 500,
  note: 5000,
} as const

export type QuestionOption = { text: string; explanation: string }

export type QuestionContent = {
  stem: string
  options: QuestionOption[]
  correct: number
  section?: string | null
  source?: string | null
  note?: string | null
}

const isText = (v: unknown): v is string => typeof v === 'string'

/** Problems with a question's content; empty when it is valid. `label` prefixes each message. */
export function questionProblems(q: Partial<Record<keyof QuestionContent, unknown>>, label = 'question'): string[] {
  const problems: string[] = []
  const tooLong = (field: string, value: string, max: number) => {
    if (value.length > max) problems.push(`${label}.${field}: longer than ${max} characters.`)
  }

  if (!isText(q.stem) || q.stem.trim() === '') problems.push(`${label}.stem: required.`)
  else tooLong('stem', q.stem, QUESTION_LIMITS.stem)

  if (!Array.isArray(q.options)) {
    problems.push(`${label}.options: required, exactly ${OPTION_COUNT} options.`)
  } else {
    if (q.options.length !== OPTION_COUNT) {
      problems.push(`${label}.options: exactly ${OPTION_COUNT} options required, got ${q.options.length}.`)
    }
    q.options.forEach((opt, i) => {
      const o = (opt ?? {}) as Record<string, unknown>
      if (!isText(o.text) || o.text.trim() === '') problems.push(`${label}.options[${i}].text: required.`)
      else tooLong(`options[${i}].text`, o.text, QUESTION_LIMITS.optionText)
      if (!isText(o.explanation) || o.explanation.trim() === '') problems.push(`${label}.options[${i}].explanation: required.`)
      else tooLong(`options[${i}].explanation`, o.explanation, QUESTION_LIMITS.explanation)
    })
  }

  if (typeof q.correct !== 'number' || !Number.isInteger(q.correct) || q.correct < 0 || q.correct >= OPTION_COUNT) {
    problems.push(`${label}.correct: must be the index of the correct option, 0–${OPTION_COUNT - 1} (0 = A).`)
  }

  for (const field of ['section', 'source', 'note'] as const) {
    const v = q[field]
    if (v === undefined || v === null) continue
    if (!isText(v)) problems.push(`${label}.${field}: must be text.`)
    else tooLong(field, v, QUESTION_LIMITS[field])
  }
  return problems
}

/** Trims and blanks-to-null the optional text fields; keeps the rest verbatim. */
export function normalizeQuestion<T extends QuestionContent>(q: T): T {
  const clean = (v: string | null | undefined) => (v === undefined ? undefined : v === null || v.trim() === '' ? null : v.trim())
  return {
    ...q,
    stem: q.stem.trim(),
    options: q.options.map((o) => ({ text: o.text.trim(), explanation: o.explanation.trim() })),
    section: clean(q.section),
    source: clean(q.source),
    note: q.note === undefined ? undefined : q.note === null || q.note.trim() === '' ? null : q.note,
  }
}

export const letterOf = (index: number) => 'ABCD'[index] ?? '?'

// ─── MCP batch items ────────────────────────────────────────────────────────

export type CreateItem = {
  subject_id?: string
  topic_id?: string | null
  section?: string | null
  stem: string
  options: QuestionOption[]
  correct: number
  source?: string | null
  note?: string | null
  order?: number
  external_id?: string | null
}

export type PlannedCreate = QuestionContent & {
  index: number
  subjectId: string | null
  topicId: string | null
  order?: number
  externalId: string | null
}

export const MAX_EXTERNAL_ID_LENGTH = 200

/**
 * Applies the batch defaults to each item and checks its content. Placement
 * (does the subject exist, is the topic under it) is checked by the caller.
 */
export function prepareCreateItems(
  items: readonly CreateItem[],
  defaults: { subject_id?: string; topic_id?: string | null; section?: string | null } = {},
): { problems: string[]; planned: PlannedCreate[] } {
  const problems: string[] = []
  const planned: PlannedCreate[] = []
  const externalIds = new Map<string, number>()
  items.forEach((item, index) => {
    const label = `questions[${index}]`
    const ownSubject = item.subject_id !== undefined && item.subject_id !== defaults.subject_id
    const subjectId = item.subject_id ?? defaults.subject_id ?? null
    // A default topic only applies to items that stay in the default subject.
    const topicId = item.topic_id !== undefined ? item.topic_id : ownSubject ? null : (defaults.topic_id ?? null)
    if (!subjectId && !topicId) problems.push(`${label}: give subject_id (or topic_id).`)
    const content = {
      stem: item.stem,
      options: item.options,
      correct: item.correct,
      section: item.section !== undefined ? item.section : (defaults.section ?? null),
      source: item.source ?? null,
      note: item.note ?? null,
    }
    const issues = questionProblems(content, label)
    const externalId = item.external_id?.trim() || null
    if (externalId) {
      if (externalId.length > MAX_EXTERNAL_ID_LENGTH) issues.push(`${label}.external_id: longer than ${MAX_EXTERNAL_ID_LENGTH} characters.`)
      const key = `${subjectId ?? topicId}:${externalId}`
      if (externalIds.has(key)) issues.push(`${label}.external_id: "${externalId}" repeats questions[${externalIds.get(key)}].`)
      else externalIds.set(key, index)
    }
    problems.push(...issues)
    if (issues.length === 0) {
      planned.push({ ...normalizeQuestion(content), index, subjectId, topicId, order: item.order, externalId })
    }
  })
  return { problems, planned }
}

export type QuestionPatch = Partial<{
  stem: string
  options: QuestionOption[]
  correct: number
  section: string | null
  source: string | null
  note: string | null
  order: number
}>

/** Merges a partial update into a question and validates the result as a whole. */
export function mergeQuestionPatch(
  before: QuestionContent & { order: number },
  patch: QuestionPatch,
  label = 'question',
): { merged: QuestionContent & { order: number }; changes: Record<string, { from: unknown; to: unknown }>; problems: string[] } {
  const merged = { ...before }
  for (const key of ['stem', 'options', 'correct', 'section', 'source', 'note', 'order'] as const) {
    if (patch[key] !== undefined) (merged as Record<string, unknown>)[key] = patch[key]
  }
  const problems = questionProblems(merged, label)
  if (problems.length) return { merged, changes: {}, problems }
  const normalized = { ...normalizeQuestion(merged), order: merged.order }
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const key of ['stem', 'options', 'correct', 'section', 'source', 'note', 'order'] as const) {
    const from = before[key] ?? null
    const to = normalized[key] ?? null
    if (JSON.stringify(from) !== JSON.stringify(to)) changes[key] = { from, to }
  }
  return { merged: normalized, changes, problems }
}

export type ExternalIdState = { questionId: string; subjectId: string; externalId: string | null }

/**
 * external_id collisions after a batch of updates. `finals` is the end state of
 * every question in the batch (with `label` and whether its subject or
 * external_id changes); `stored` holds persisted questions that may collide.
 * Stored rows of questions in the batch are replaced by their end state, so a
 * question moving its id away frees it. Two questions ending with the same
 * (subject, external_id) is a conflict, reported for the batch items that
 * caused it.
 */
export function externalIdConflicts(
  finals: ReadonlyArray<ExternalIdState & { label: string; changed: boolean }>,
  stored: ReadonlyArray<ExternalIdState>,
): string[] {
  const inBatch = new Set(finals.map((f) => f.questionId))
  const end: Array<ExternalIdState & { label?: string; changed?: boolean }> = [
    ...finals,
    ...stored.filter((s) => !inBatch.has(s.questionId)),
  ]
  const groups = new Map<string, typeof end>()
  for (const q of end) {
    if (!q.externalId) continue
    const key = `${q.subjectId}\u0000${q.externalId}`
    groups.set(key, [...(groups.get(key) ?? []), q])
  }
  const problems: string[] = []
  for (const group of groups.values()) {
    if (group.length < 2) continue
    for (const q of group) {
      if (!q.label || !q.changed) continue
      const others = group.filter((o) => o.questionId !== q.questionId).map((o) => o.questionId)
      problems.push(`${q.label}.external_id: "${q.externalId}" would also be used by question ${others.join(', ')} in subject ${q.subjectId}.`)
    }
  }
  return problems
}

/**
 * Orders updates so that an external_id is released (cleared, renamed or moved
 * to another subject) before another question takes it: writes run one by one
 * and the unique (subject, externalId) index refuses a transfer in the wrong
 * order. `takes` / `releases` are "subject\0id" keys (null when the update
 * doesn't take / release one). A cycle (e.g. two questions swapping ids) can't
 * be executed one write at a time and is returned instead.
 */
export function orderExternalIdTransfers<T extends { takes: string | null; releases: string | null }>(
  items: readonly T[],
): { ordered: T[] } | { cycle: T[] } {
  const releaser = new Map<string, number>()
  items.forEach((item, i) => {
    if (item.releases) releaser.set(item.releases, i)
  })
  const after = new Map<number, number>() // item index → index of the item it must follow
  items.forEach((item, i) => {
    const r = item.takes ? releaser.get(item.takes) : undefined
    if (r !== undefined && r !== i) after.set(i, r)
  })
  const done = new Set<number>()
  const ordered: T[] = []
  let progress = true
  while (ordered.length < items.length && progress) {
    progress = false
    items.forEach((item, i) => {
      if (done.has(i)) return
      const dep = after.get(i)
      if (dep !== undefined && !done.has(dep)) return
      done.add(i)
      ordered.push(item)
      progress = true
    })
  }
  if (ordered.length < items.length) return { cycle: items.filter((_, i) => !done.has(i)) }
  return { ordered }
}
