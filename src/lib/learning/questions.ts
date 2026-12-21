import { REINSERT_OFFSET_MAX, REINSERT_OFFSET_MIN } from './learning'
import { shuffle } from './shuffle'
import { OPTION_COUNT } from '@/lib/questions/validation'

// Test bank (single-choice ABCD questions): deck building and session state.
// Everything here is pure; the session component keeps the state in React
// and mirrors it to localStorage so a reload on a flaky connection resumes it.

export { OPTION_COUNT }
export const OPTION_LETTERS = ['A', 'B', 'C', 'D'] as const

/** Filter key for questions without a section. */
export const NO_SECTION = '__none__'

export type QuizMode = 'shuffle' | 'learn'
/**
 * fresh: every question in the chosen sections. overall: only those not yet
 * mastered. wrong: a "practise the wrong ones" follow-up built from a summary.
 */
export type QuizScope = 'fresh' | 'overall' | 'wrong'

export type QuizQuestionRef = { id: string; section?: string | null }

export function sectionKey(section: string | null | undefined): string {
  const s = section?.trim()
  return s ? s : NO_SECTION
}

export type SectionStat = { key: string; section: string | null; total: number; mastered: number }

/**
 * Per-section totals in the order sections first appear (questions come
 * sorted by `order`); questions without a section form the last bucket.
 */
export function sectionStats(questions: readonly QuizQuestionRef[], mastered: ReadonlySet<string>): SectionStat[] {
  const map = new Map<string, SectionStat>()
  for (const q of questions) {
    const key = sectionKey(q.section)
    let stat = map.get(key)
    if (!stat) {
      stat = { key, section: key === NO_SECTION ? null : q.section!.trim(), total: 0, mastered: 0 }
      map.set(key, stat)
    }
    stat.total++
    if (mastered.has(q.id)) stat.mastered++
  }
  const out = [...map.values()]
  const none = out.findIndex((s) => s.key === NO_SECTION)
  if (none >= 0) out.push(...out.splice(none, 1))
  return out
}

/** Questions in the chosen sections (empty list = all sections). */
export function inSections<T extends QuizQuestionRef>(questions: readonly T[], sections: readonly string[]): T[] {
  if (sections.length === 0) return [...questions]
  const wanted = new Set(sections)
  return questions.filter((q) => wanted.has(sectionKey(q.section)))
}

/** Ids for a new session: the chosen sections, and for `overall` only the questions not yet mastered. */
export function selectSessionIds(
  questions: readonly QuizQuestionRef[],
  opts: { sections: readonly string[]; scope: QuizScope; mastered: ReadonlySet<string> },
): string[] {
  const pool = inSections(questions, opts.sections)
  return pool.filter((q) => opts.scope !== 'overall' || !opts.mastered.has(q.id)).map((q) => q.id)
}

/** Mastered = the last answer was correct; a wrong answer clears it. Applies answers in the given order. */
export function applyMastery(
  mastered: ReadonlySet<string>,
  answers: ReadonlyArray<{ questionId: string; correct: boolean }>,
): Set<string> {
  const next = new Set(mastered)
  for (const a of answers) {
    if (a.correct) next.add(a.questionId)
    else next.delete(a.questionId)
  }
  return next
}

/** A random display order of the options: `order[displayIndex] = originalIndex`. */
export function shuffleOptions(rand: () => number = Math.random): number[] {
  return shuffle(
    Array.from({ length: OPTION_COUNT }, (_, i) => i),
    rand,
  )
}

// ─── Session state ──────────────────────────────────────────────────────────

export type QuizAnswer = { choice: number; correct: boolean }

export type QuizState = Readonly<{
  version: 1
  mode: QuizMode
  /** Every question of the session, in the original shuffled order. */
  questionIds: readonly string[]
  /** Questions still to show; `queue[0]` is the current one. Ids are unique. */
  queue: readonly string[]
  /** Option display order for the current showing. */
  optionOrder: readonly number[]
  /** Set once the current question is answered, cleared by `advanceQuiz`. */
  answered: QuizAnswer | null
  answeredCount: number
  correctCount: number
  /** Questions answered wrong at least once, in the order it happened. */
  wrongIds: readonly string[]
}>

export function createQuiz(mode: QuizMode, ids: readonly string[], rand: () => number = Math.random): QuizState {
  const unique = [...new Set(ids)]
  const order = shuffle(unique, rand)
  return {
    version: 1,
    mode,
    questionIds: order,
    queue: order,
    optionOrder: shuffleOptions(rand),
    answered: null,
    answeredCount: 0,
    correctCount: 0,
    wrongIds: [],
  }
}

/** Same questions, fresh order and counters. */
export function restartQuiz(state: QuizState, rand: () => number = Math.random): QuizState {
  return createQuiz(state.mode, state.questionIds, rand)
}

export function currentQuestionId(state: QuizState): string | null {
  return state.queue[0] ?? null
}

export function isQuizDone(state: QuizState): boolean {
  return state.queue.length === 0
}

/**
 * Record the answer to the current question. `choice` and `correctIndex` are
 * original option indexes (map the clicked position through `optionOrder`).
 */
export function answerQuiz(state: QuizState, choice: number, correctIndex: number): QuizState {
  const id = currentQuestionId(state)
  if (!id || state.answered) return state
  const correct = choice === correctIndex
  return {
    ...state,
    answered: { choice, correct },
    answeredCount: state.answeredCount + 1,
    correctCount: state.correctCount + (correct ? 1 : 0),
    wrongIds: correct || state.wrongIds.includes(id) ? state.wrongIds : [...state.wrongIds, id],
  }
}

/**
 * Move on after an answer. Shuffle: the question leaves the deck either way.
 * Learn: a correct answer removes it, a wrong one re-inserts it 2–5 places
 * later (clamped to the deck), mirroring `markUnknown` for cards.
 */
export function advanceQuiz(state: QuizState, rand: () => number = Math.random): QuizState {
  const id = currentQuestionId(state)
  if (!id || !state.answered) return state
  const rest = state.queue.slice(1)
  let queue: string[] = rest
  if (state.mode === 'learn' && !state.answered.correct) {
    const span = REINSERT_OFFSET_MAX - REINSERT_OFFSET_MIN + 1
    const desired = REINSERT_OFFSET_MIN + Math.floor(rand() * span)
    const at = Math.min(desired, rest.length)
    queue = [...rest.slice(0, at), id, ...rest.slice(at)]
  }
  return { ...state, queue, answered: null, optionOrder: shuffleOptions(rand) }
}

export type QuizProgress = {
  total: number
  /** Shuffle: 1-based number of the current question. Learn: questions solved so far. */
  position: number
  remaining: number
  correct: number
  answered: number
}

export function quizProgress(state: QuizState): QuizProgress {
  const total = state.questionIds.length
  const remaining = state.queue.length
  const done = total - remaining
  return {
    total,
    position: state.mode === 'shuffle' ? Math.min(total, done + 1) : done,
    remaining,
    correct: state.correctCount,
    answered: state.answeredCount,
  }
}

/**
 * Validates a session read back from storage and drops questions that no
 * longer exist. Returns null when the data is unusable.
 */
export function restoreQuiz(raw: unknown, existingIds: ReadonlySet<string>, rand: () => number = Math.random): QuizState | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const isIds = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')
  const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
  if (r.version !== 1 || (r.mode !== 'shuffle' && r.mode !== 'learn')) return null
  if (!isIds(r.questionIds) || !isIds(r.queue) || !isIds(r.wrongIds)) return null
  if (!isCount(r.answeredCount) || !isCount(r.correctCount)) return null

  const keep = (ids: string[]) => [...new Set(ids)].filter((id) => existingIds.has(id))
  const questionIds = keep(r.questionIds)
  const inSession = new Set(questionIds)
  const queue = keep(r.queue).filter((id) => inSession.has(id))
  const wrongIds = keep(r.wrongIds).filter((id) => inSession.has(id))
  if (questionIds.length === 0) return null

  const currentKept = r.queue[0] !== undefined && r.queue[0] === queue[0]
  const order = r.optionOrder
  const validOrder =
    Array.isArray(order) &&
    order.length === OPTION_COUNT &&
    [...order].sort().every((v, i) => v === i)
  const a = r.answered as Record<string, unknown> | null | undefined
  const validAnswer =
    a && typeof a === 'object' && Number.isInteger(a.choice) && (a.choice as number) >= 0 && (a.choice as number) < OPTION_COUNT && typeof a.correct === 'boolean'

  return {
    version: 1,
    mode: r.mode,
    questionIds,
    queue,
    optionOrder: currentKept && validOrder ? (order as number[]) : shuffleOptions(rand),
    answered: currentKept && validAnswer ? { choice: a!.choice as number, correct: a!.correct as boolean } : null,
    answeredCount: r.answeredCount,
    correctCount: Math.min(r.correctCount, r.answeredCount),
    wrongIds,
  }
}
