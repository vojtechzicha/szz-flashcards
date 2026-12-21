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
