import { sectionStats } from '@/lib/learning/questions'
import { MAX_EXTERNAL_ID_LENGTH, normalizeQuestion, OPTION_COUNT, questionProblems, type QuestionContent } from '@/lib/questions/validation'

// Bulk import of test-bank questions from a JSON file (admin page
// /app/questions/import → POST /api/questions/import). Pure, shared by the
// browser (instant feedback) and the server (authoritative check).
//
// File format: a JSON array of
//   { "id": "Q-001", "section": "Part 1", "q": "…", "options": ["…" ×4],
//     "why": ["…" ×4], "correct": 0–3, "src": ["S-01"], "topic_id"?: "…" }
// mapped to stem = q, options[i] = { text: options[i], explanation: why[i] },
// source = src joined with ", ", externalId = id.

export const MAX_IMPORT_ITEMS = 5000
export const MAX_EXTERNAL_ID = MAX_EXTERNAL_ID_LENGTH

export type ImportMode = 'append' | 'replace'

export type ImportProblem = { index: number; id: string | null; message: string }

export type MappedImport = QuestionContent & {
  index: number
  externalId: string
  topicId: string | null
}

const isText = (v: unknown): v is string => typeof v === 'string'

/** Parses the file text; returns the raw array or an error message. */
export function parseImportJson(text: string): { items: unknown[] } | { error: string } {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (err) {
    return { error: `Not valid JSON: ${(err as Error).message}` }
  }
  if (!Array.isArray(data)) return { error: 'The file must contain a JSON array of questions.' }
  if (data.length === 0) return { error: 'The file contains no questions.' }
  if (data.length > MAX_IMPORT_ITEMS) return { error: `At most ${MAX_IMPORT_ITEMS} questions per import (got ${data.length}).` }
  return { items: data }
}

/** Maps and validates every item; returns all problems (not just the first). */
export function mapImportItems(raw: readonly unknown[]): { items: MappedImport[]; problems: ImportProblem[] } {
  const items: MappedImport[] = []
  const problems: ImportProblem[] = []
  const seen = new Map<string, number>()

  raw.forEach((value, index) => {
    const add = (id: string | null, message: string) => problems.push({ index, id, message })
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      add(null, 'not an object')
      return
    }
    const r = value as Record<string, unknown>
    const id = isText(r.id) && r.id.trim() ? r.id.trim() : null
    const before = problems.length

    if (!id) add(null, 'id: required (non-empty string)')
    else if (id.length > MAX_EXTERNAL_ID) add(id, `id: longer than ${MAX_EXTERNAL_ID} characters`)
    else if (seen.has(id)) add(id, `id: duplicate of item ${seen.get(id)}`)
    else seen.set(id, index)

    const texts = Array.isArray(r.options) ? r.options : null
    const whys = Array.isArray(r.why) ? r.why : null
    if (!texts) add(id, `options: required, an array of ${OPTION_COUNT} strings`)
    else if (!texts.every(isText)) add(id, 'options: every option must be a string')
    if (!whys) add(id, `why: required, an array of ${OPTION_COUNT} strings`)
    else if (!whys.every(isText)) add(id, 'why: every explanation must be a string')
    if (texts && whys && texts.length !== whys.length) add(id, `why: ${whys.length} explanations for ${texts.length} options`)

    let source: string | null = null
    if (r.src !== undefined && r.src !== null) {
      if (isText(r.src)) source = r.src
      else if (Array.isArray(r.src) && r.src.every(isText)) source = (r.src as string[]).join(', ')
      else add(id, 'src: must be a string or an array of strings')
    }
    if (r.section !== undefined && r.section !== null && !isText(r.section)) add(id, 'section: must be a string')
    if (r.topic_id !== undefined && r.topic_id !== null && !(isText(r.topic_id) && r.topic_id.trim())) {
      add(id, 'topic_id: must be a non-empty string')
    }

    // With malformed options/why (reported above), check the other fields against placeholders.
    const optionsOk = !!texts && !!whys && texts.every(isText) && whys.every(isText) && texts.length === whys.length
    const placeholder = Array.from({ length: OPTION_COUNT }, () => ({ text: '-', explanation: '-' }))
    const content = {
      stem: r.q,
      options: optionsOk ? (texts as string[]).map((text, i) => ({ text, explanation: (whys as string[])[i] })) : placeholder,
      correct: r.correct,
      section: isText(r.section) ? r.section : null,
      source,
      note: null,
    }
    // Shape rules shared with the collection and MCP (exactly 4 options, correct 0–3, lengths).
    for (const p of questionProblems(content, 'x')) {
      const message = p.replace(/^x\./, '').replace(/^stem:/, 'q:').replace(/^options\[(\d+)\]\.explanation:/, 'why[$1]:').replace(/^options\[(\d+)\]\.text:/, 'options[$1]:')
      add(id, message)
    }
    if (problems.length > before) return

    items.push({
      ...normalizeQuestion(content as QuestionContent),
      index,
      externalId: id!,
      topicId: isText(r.topic_id) ? r.topic_id.trim() : null,
    })
  })
  return { items, problems }
}

/** Question counts per section, in file order (unsectioned last). */
export function importSectionCounts(items: readonly MappedImport[]) {
  return sectionStats(
    items.map((it) => ({ id: it.externalId, section: it.section ?? null })),
    new Set(),
  ).map((s) => ({ section: s.section, count: s.total }))
}

/**
 * Which items to write: in append mode, items whose externalId already exists
 * in the subject are skipped (a retried upload is a no-op). `order` follows the
 * file order, after `startOrder`.
 */
export function planImport(
  items: readonly MappedImport[],
  opts: { mode: ImportMode; existingExternalIds: ReadonlySet<string>; startOrder: number },
): { toCreate: Array<MappedImport & { order: number }>; skipped: Array<{ index: number; id: string }> } {
  const toCreate: Array<MappedImport & { order: number }> = []
  const skipped: Array<{ index: number; id: string }> = []
  let order = opts.startOrder
  for (const item of items) {
    if (opts.mode === 'append' && opts.existingExternalIds.has(item.externalId)) {
      skipped.push({ index: item.index, id: item.externalId })
      continue
    }
    toCreate.push({ ...item, order: order++ })
  }
  return { toCreate, skipped }
}

/** Plain-text start of the stem, like the collection's `preview` hook. */
export function previewOf(stem: string): string {
  const flat = stem.replace(/\s+/g, ' ').trim()
  return flat.length > 100 ? `${flat.slice(0, 99)}…` : flat
}
