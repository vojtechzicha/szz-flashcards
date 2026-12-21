import type { QuizMode, QuizScope, QuizState } from '@/lib/learning/questions'
import type { StorageLike } from '@/lib/questions/answer-queue'

// Running test-bank sessions in localStorage, one per user + subject + mode +
// scope, so a reload (or a dropped connection) resumes where it stopped.
// Only ids, order and counters are stored, never question text.

export type SavedSession = {
  mode: QuizMode
  scope: QuizScope
  /** Section filter the session was started with (empty = all). */
  sections: string[]
  state: QuizState
  savedAt: string
}

const PREFIX = 'qb:session:v1'

export function sessionKey(userId: string, subjectId: string, mode: QuizMode, scope: QuizScope) {
  return `${PREFIX}:${userId}:${subjectId}:${mode}:${scope}`
}

export function saveSession(storage: StorageLike, userId: string, subjectId: string, session: SavedSession) {
  try {
    storage.setItem(sessionKey(userId, subjectId, session.mode, session.scope), JSON.stringify(session))
  } catch {
    // Quota exceeded or storage blocked: the session just won't survive a reload.
  }
}

export function loadSession(
  storage: StorageLike,
  userId: string,
  subjectId: string,
  mode: QuizMode,
  scope: QuizScope,
): (Omit<SavedSession, 'state'> & { state: unknown }) | null {
  try {
    const raw = storage.getItem(sessionKey(userId, subjectId, mode, scope))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed.mode !== mode || parsed.scope !== scope) return null
    const sections = Array.isArray(parsed.sections) ? parsed.sections.filter((s): s is string => typeof s === 'string') : []
    return { mode, scope, sections, state: parsed.state, savedAt: String(parsed.savedAt ?? '') }
  } catch {
    return null
  }
}

export function clearSession(storage: StorageLike, userId: string, subjectId: string, mode: QuizMode, scope: QuizScope) {
  try {
    storage.removeItem(sessionKey(userId, subjectId, mode, scope))
  } catch {}
}

const MODES: QuizMode[] = ['shuffle', 'learn']
const SCOPES: QuizScope[] = ['fresh', 'overall', 'wrong']

/** All saved sessions of a subject (raw state; restore it before use). */
export function listSessions(storage: StorageLike, userId: string, subjectId: string) {
  const out: Array<Omit<SavedSession, 'state'> & { state: unknown }> = []
  for (const mode of MODES) {
    for (const scope of SCOPES) {
      const s = loadSession(storage, userId, subjectId, mode, scope)
      if (s) out.push(s)
    }
  }
  return out
}
