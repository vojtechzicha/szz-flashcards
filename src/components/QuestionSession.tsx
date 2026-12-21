'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { ConfirmDialog } from '@/components/ConfirmDialog'
import { useI18n } from '@/lib/i18n/context'
import {
  advanceQuiz,
  answerQuiz,
  applyMastery,
  createQuiz,
  currentQuestionId,
  inSections,
  isQuizDone,
  OPTION_LETTERS,
  quizProgress,
  restartQuiz,
  restoreQuiz,
  selectSessionIds,
  type QuizMode,
  type QuizScope,
  type QuizState,
} from '@/lib/learning/questions'
import { browserStorage, getAnswerQueue, newEventId, useOutboxStatus } from '@/lib/questions/client'
import { loadSession, saveSession } from '@/lib/questions/session-store'
import { cn } from '@/lib/utils'

export type SessionQuestion = {
  id: string
  section: string | null
  stem: string
  options: Array<{ text: string; explanation: string }>
  correct: number
  source: string | null
}

type Config = { mode: QuizMode; scope: QuizScope; sections: string[] }

/**
 * One test-bank session. The whole question set arrives with the page; after
 * that nothing waits on the network: answers go to the outbox and the session
 * state is mirrored to localStorage after every step.
 */
export function QuestionSession({
  subject,
  userId,
  questions,
  masteredIds,
  resetGens,
  initial,
  backHref,
}: {
  subject: { id: string; title: string }
  userId: string
  questions: SessionQuestion[]
  masteredIds: string[]
  /** Reset generation per question (missing = 0), sent with every answer. */
  resetGens: Record<string, number>
  initial: Config & { startNew: boolean }
  backHref: string
}) {
  const { t } = useI18n()
  const outbox = useOutboxStatus(userId)
  const byId = useMemo(() => new Map(questions.map((q) => [q.id, q])), [questions])

  const [config, setConfig] = useState<Config>({ mode: initial.mode, scope: initial.scope, sections: initial.sections })
  const [quiz, setQuiz] = useState<QuizState | null>(null)
  const [ready, setReady] = useState(false)
  const [mastered, setMastered] = useState<Set<string>>(() => new Set(masteredIds))
  const [showAll, setShowAll] = useState(false)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const topRef = useRef<HTMLDivElement>(null)

  // Build or resume after mount (random order and localStorage are client-only).
  useEffect(() => {
    const storage = browserStorage()
    const m = applyMastery(new Set(masteredIds), getAnswerQueue(userId).pending())
    setMastered(m)
    const existing = new Set(questions.map((q) => q.id))
    let state: QuizState | null = null
    let sections = initial.sections
    if (!initial.startNew) {
      const saved = loadSession(storage, userId, subject.id, initial.mode, initial.scope)
      if (saved) {
        state = restoreQuiz(saved.state, existing)
        if (state) sections = saved.sections
      }
    }
    if (!state && initial.scope !== 'wrong') {
      state = createQuiz(initial.mode, selectSessionIds(questions, { sections, scope: initial.scope, mastered: m }))
    }
    setConfig({ mode: initial.mode, scope: initial.scope, sections })
    setQuiz(state)
    setReady(true)
    if (initial.startNew) {
      // Drop `new=1` so a reload resumes this session instead of starting another.
      const url = new URL(window.location.href)
      url.searchParams.delete('new')
      window.history.replaceState(window.history.state, '', url.toString())
    }
    // Runs once per page load by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Mirror every step to localStorage (finished sessions too, so a reload shows the result).
  useEffect(() => {
    if (!quiz) return
    saveSession(browserStorage(), userId, subject.id, {
      mode: config.mode,
      scope: config.scope,
      sections: config.sections,
      state: quiz,
      savedAt: new Date().toISOString(),
    })
  }, [quiz, config, subject.id, userId])

  const currentId = quiz ? currentQuestionId(quiz) : null
  const current = currentId ? byId.get(currentId) ?? null : null

  const answer = useCallback(
    (displayIndex: number) => {
      if (!quiz || quiz.answered || !current) return
      const choice = quiz.optionOrder[displayIndex]
      if (choice === undefined) return
      const correct = choice === current.correct
      setQuiz(answerQuiz(quiz, choice, current.correct))
      setShowAll(false)
      setMastered((m) => applyMastery(m, [{ questionId: current.id, correct }]))
      getAnswerQueue(userId).enqueue({
        eventId: newEventId(),
        questionId: current.id,
        subjectId: subject.id,
        correct,
        answeredAt: new Date().toISOString(),
        gen: resetGens[current.id] ?? 0,
      })
      ;(document.activeElement as HTMLElement | null)?.blur?.()
    },
    [quiz, current, subject.id, userId, resetGens],
  )

  const next = useCallback(() => {
    if (!quiz || !quiz.answered) return
    setQuiz(advanceQuiz(quiz))
    setShowAll(false)
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    topRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' as ScrollBehavior })
  }, [quiz])

  const restart = useCallback(() => {
    if (!quiz) return
    setQuiz(restartQuiz(quiz))
    setShowAll(false)
    setConfirmRestart(false)
  }, [quiz])

  const practiceWrong = useCallback(() => {
    if (!quiz || quiz.wrongIds.length === 0) return
    const nextConfig: Config = { mode: 'learn', scope: 'wrong', sections: config.sections }
    setConfig(nextConfig)
    setQuiz(createQuiz('learn', quiz.wrongIds))
    setShowAll(false)
    const url = new URL(window.location.href)
    url.search = new URLSearchParams({ mode: 'learn', scope: 'wrong' }).toString()
    window.history.replaceState(window.history.state, '', url.toString())
  }, [quiz, config.sections])

  // Keyboard: 1–4 / A–D answer, Enter / Space / → next.
  useEffect(() => {
    if (!quiz || confirmRestart) return
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (!quiz.answered) {
        // e.code too: on a Czech keyboard the number row types +ěšč without Shift.
        const k = e.key.toLowerCase()
        const byCode = /^(?:Digit|Numpad)([1-4])$/.exec(e.code)
        const index = byCode
          ? Number(byCode[1]) - 1
          : k.length === 1
            ? '1234'.indexOf(k) >= 0
              ? '1234'.indexOf(k)
              : 'abcd'.indexOf(k)
            : -1
        if (index >= 0) {
          e.preventDefault()
          answer(index)
        }
      } else if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowRight') {
        // preventDefault also stops a focused button from being "clicked" by the same key.
        e.preventDefault()
        next()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [quiz, confirmRestart, answer, next])

  const modeLabel = `${t(config.mode === 'shuffle' ? 'qb.mode.shuffle' : 'qb.mode.learn')} · ${t(
    config.scope === 'fresh' ? 'qb.scope.fresh' : config.scope === 'overall' ? 'qb.scope.overall' : 'qb.scope.wrong',
  )}`

  const overall = useMemo(() => {
    const pool = inSections(questions, config.sections)
    return { total: pool.length, mastered: pool.filter((q) => mastered.has(q.id)).length }
  }, [questions, config.sections, mastered])

  const header = (
    <div ref={topRef} className="flex items-center justify-between gap-3 pt-4 text-sm scroll-mt-20">
      <Link href={backHref} className="text-[color:var(--color-text-dim)] hover:text-[color:var(--color-text)] py-2">
        ← {subject.title}
      </Link>
      {quiz && !isQuizDone(quiz) ? (
        <button
          type="button"
          onClick={() => setConfirmRestart(true)}
          className="px-3 py-2 rounded-lg text-[color:var(--color-text-dim)] hover:bg-[color:var(--color-bg-hover)] hover:text-[color:var(--color-text)]"
        >
          ↻ {t('qb.restart')}
        </button>
      ) : null}
    </div>
  )

  const syncNote =
    outbox.pending > 0 ? (
      <span>
        {outbox.failing ? `${t('qb.offline')} ` : ''}
        {t('qb.pending', { count: outbox.pending })}
      </span>
    ) : null

  const dialog = (
    <ConfirmDialog
      open={confirmRestart}
      title={t('qb.restartTitle')}
      message={t('qb.restartConfirm')}
      confirmLabel={t('qb.restartAction')}
      cancelLabel={t('common.cancel')}
      onConfirm={restart}
      onCancel={() => setConfirmRestart(false)}
    />
  )

  if (!ready) {
    return (
      <section>
        {header}
        <p className="pt-12 text-center text-[color:var(--color-text-dim)]">{t('qb.loading')}</p>
      </section>
    )
  }

  if (!quiz || quiz.questionIds.length === 0) {
    return (
      <section>
        {header}
        <div className="pt-12 text-center">
          <p className="text-[color:var(--color-text-dim)]">
            {config.scope === 'overall' && overall.total > 0 ? t('qb.allMastered') : t('qb.empty')}
          </p>
          <Link
            href={backHref}
            className="inline-flex min-h-12 items-center mt-6 px-5 rounded-xl border border-[color:var(--color-border-hover)] hover:bg-[color:var(--color-bg-hover)]"
          >
            {t('qb.backToSubject')}
          </Link>
        </div>
      </section>
    )
  }

  const progress = quizProgress(quiz)

  if (isQuizDone(quiz)) {
    const total = progress.total
    const wrong = quiz.wrongIds.map((id) => byId.get(id)).filter((q): q is SessionQuestion => !!q)
    const isShuffle = quiz.mode === 'shuffle'
    const pct = total ? Math.round((progress.correct / total) * 100) : 0
    return (
      <section>
        {header}
        <div className="pt-6 text-center">
          <div className="text-xs uppercase tracking-wider text-[color:var(--color-text-dim)]">{modeLabel}</div>
          <h1 className="text-3xl font-semibold tracking-tight mt-1">
            {isShuffle ? t('qb.summary') : t('session.complete')}
          </h1>
          {isShuffle ? (
            <p className="mt-3 text-xl">
              <span className={pct >= 80 ? 'text-[color:var(--color-good)]' : pct >= 50 ? 'text-[color:var(--color-warn)]' : 'text-[color:var(--color-bad)]'}>
                {t('qb.score', { correct: progress.correct, total, pct })}
              </span>
            </p>
          ) : (
            <>
              <p className="mt-2 text-[color:var(--color-text-dim)]">{t('qb.learnDone')}</p>
              <p className="mt-1 text-sm">{t('qb.firstTry', { count: total - wrong.length, total })}</p>
            </>
          )}
          {config.scope === 'overall' ? (
            <p className="mt-1 text-sm text-[color:var(--color-text-dim)]">
              {t('qb.masteredOf', { mastered: overall.mastered, total: overall.total })}
            </p>
          ) : null}
          <div className="text-xs text-[color:var(--color-text-faint)] mt-2">{syncNote}</div>
        </div>

        {isShuffle && wrong.length === 0 ? (
          <p className="mt-6 text-center text-[color:var(--color-good)] font-medium">{t('qb.allCorrect')}</p>
        ) : null}

        <div className="mt-6 grid gap-3 sm:grid-cols-2">
          {isShuffle && wrong.length > 0 ? (
            <button
              type="button"
              onClick={practiceWrong}
              className="min-h-14 rounded-xl bg-[color:var(--color-accent)] text-black font-semibold hover:bg-[color:var(--color-accent-bright)] sm:col-span-2"
            >
              {t('qb.practiceWrong', { count: wrong.length })}
            </button>
          ) : null}
          <button
            type="button"
            onClick={restart}
            className="min-h-12 rounded-xl border border-[color:var(--color-border-hover)] hover:bg-[color:var(--color-bg-hover)]"
          >
            {t('qb.again')}
          </button>
          <Link
            href={backHref}
            className="min-h-12 flex items-center justify-center rounded-xl border border-[color:var(--color-border-hover)] hover:bg-[color:var(--color-bg-hover)]"
          >
            {t('qb.backToSubject')}
          </Link>
        </div>

        {isShuffle && wrong.length > 0 ? (
          <div className="mt-8">
            <h2 className="text-sm uppercase tracking-wider text-[color:var(--color-text-dim)] mb-3">{t('qb.wrongList')}</h2>
            <ol className="grid gap-3">
              {wrong.map((q) => (
                <li key={q.id} className="rounded-xl border border-[color:var(--color-border)] p-4 bg-[color:var(--color-bg-elevated)]/40">
                  {q.section ? <div className="text-xs text-[color:var(--color-text-faint)] mb-1">{q.section}</div> : null}
                  <p className="whitespace-pre-line">{q.stem}</p>
                  <p className="mt-2 text-sm text-[color:var(--color-good)] whitespace-pre-line">
                    ✓ {q.options[q.correct]?.text}
                  </p>
                </li>
              ))}
            </ol>
          </div>
        ) : null}
      </section>
    )
  }

  if (!current) return null
  const answered = quiz.answered
  const correctDisplay = quiz.optionOrder.indexOf(current.correct)
  const chosenDisplay = answered ? quiz.optionOrder.indexOf(answered.choice) : -1
  const pctDone = progress.total ? ((progress.total - progress.remaining) / progress.total) * 100 : 0

  const explanation = (displayIndex: number, kind: 'chosen' | 'correct' | 'other') => {
    const original = quiz.optionOrder[displayIndex]
    const opt = current.options[original]
    if (!opt) return null
    const letter = OPTION_LETTERS[displayIndex]
    const title =
      kind === 'chosen'
        ? t('qb.yourAnswer', { letter })
        : kind === 'correct'
          ? t('qb.correctAnswer', { letter })
          : t('qb.optionLabel', { letter })
    return (
      <div
        key={`${kind}-${displayIndex}`}
        className={cn(
          'rounded-xl border p-3 sm:p-4',
          kind === 'chosen' && 'border-[color:var(--color-bad)]/40 bg-[color:var(--color-bad)]/10',
          kind === 'correct' && 'border-[color:var(--color-good)]/40 bg-[color:var(--color-good)]/10',
          kind === 'other' && 'border-[color:var(--color-border)] bg-[color:var(--color-bg-elevated)]/40',
        )}
      >
        <div
          className={cn(
            'text-xs font-semibold uppercase tracking-wider mb-1',
            kind === 'chosen' && 'text-[color:var(--color-bad)]',
            kind === 'correct' && 'text-[color:var(--color-good)]',
            kind === 'other' && 'text-[color:var(--color-text-dim)]',
          )}
        >
          {title}
        </div>
        {kind === 'other' ? <p className="text-sm mb-1 whitespace-pre-line">{opt.text}</p> : null}
        <p className="text-[15px] leading-relaxed whitespace-pre-line">{opt.explanation}</p>
      </div>
    )
  }

  const others = answered
    ? [0, 1, 2, 3].filter((i) => i !== correctDisplay && i !== chosenDisplay)
    : []

  return (
    <section className="pb-28">
      {header}

      <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-[color:var(--color-text-dim)]">
        <span>{modeLabel}</span>
        <span className="tabular-nums">
          {quiz.mode === 'shuffle'
            ? t('qb.progress', { n: progress.position, total: progress.total })
            : t('qb.remaining', { count: progress.remaining })}
          {' · '}
          {t('qb.correctSoFar', { count: progress.correct })}
          {config.scope === 'overall' ? ` · ${t('qb.masteredOf', { mastered: overall.mastered, total: overall.total })}` : ''}
        </span>
      </div>
      <div
        className="mt-2 h-1.5 rounded-full overflow-hidden bg-[color:var(--color-bg-hover)]"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={progress.total}
        aria-valuenow={progress.total - progress.remaining}
      >
        <div className="h-full bg-[color:var(--color-accent)] transition-all" style={{ width: `${pctDone}%` }} />
      </div>

      <div className="mt-5">
        {current.section ? (
          <div className="text-xs uppercase tracking-wider text-[color:var(--color-text-faint)] mb-2">{current.section}</div>
        ) : null}
        <h1 className="text-lg sm:text-xl font-medium leading-snug whitespace-pre-line">{current.stem}</h1>
      </div>

      <div className="mt-5 grid gap-2.5" role="group" aria-label={current.stem}>
        {quiz.optionOrder.map((original, displayIndex) => {
          const opt = current.options[original]
          const isCorrect = displayIndex === correctDisplay
          const isChosen = displayIndex === chosenDisplay
          const state = !answered ? 'idle' : isCorrect ? 'correct' : isChosen ? 'wrong' : 'dim'
          return (
            <button
              key={`${quiz.answeredCount}-${currentId}-${displayIndex}`}
              type="button"
              onClick={() => answer(displayIndex)}
              disabled={!!answered}
              aria-pressed={isChosen}
              className={cn(
                'group w-full min-h-14 rounded-xl border px-3 py-3 sm:px-4 text-left flex items-start gap-3 transition disabled:cursor-default',
                state === 'idle' &&
                  'border-[color:var(--color-border-hover)] bg-[color:var(--color-bg-elevated)]/60 hover:border-[color:var(--color-accent)] hover:bg-[color:var(--color-bg-hover)] active:scale-[0.99]',
                state === 'correct' && 'border-[color:var(--color-good)] bg-[color:var(--color-good)]/15',
                state === 'wrong' && 'border-[color:var(--color-bad)] bg-[color:var(--color-bad)]/15',
                state === 'dim' && 'border-[color:var(--color-border)] opacity-60',
              )}
            >
              <span
                className={cn(
                  'mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-sm font-semibold',
                  state === 'idle' && 'border-[color:var(--color-border-hover)] text-[color:var(--color-text-dim)] group-hover:border-[color:var(--color-accent)] group-hover:text-[color:var(--color-accent)]',
                  state === 'correct' && 'border-[color:var(--color-good)] bg-[color:var(--color-good)] text-black',
                  state === 'wrong' && 'border-[color:var(--color-bad)] bg-[color:var(--color-bad)] text-white',
                  state === 'dim' && 'border-[color:var(--color-border-hover)] text-[color:var(--color-text-faint)]',
                )}
              >
                {state === 'correct' ? '✓' : state === 'wrong' ? '✕' : OPTION_LETTERS[displayIndex]}
              </span>
              <span className="flex-1 pt-0.5 whitespace-pre-line">{opt?.text}</span>
            </button>
          )
        })}
      </div>

      {answered ? (
        <div className="mt-5 grid gap-2.5" aria-live="polite">
          <div className={cn('text-lg font-semibold', answered.correct ? 'text-[color:var(--color-good)]' : 'text-[color:var(--color-bad)]')}>
            {answered.correct ? t('qb.correct') : t('qb.wrong')}
          </div>
          {!answered.correct ? explanation(chosenDisplay, 'chosen') : null}
          {explanation(correctDisplay, 'correct')}
          {others.length ? (
            <button
              type="button"
              onClick={() => setShowAll((v) => !v)}
              className="justify-self-start text-sm py-2 text-[color:var(--color-text-dim)] hover:text-[color:var(--color-text)] underline underline-offset-4 decoration-dotted"
            >
              {showAll ? t('qb.hideAll') : t('qb.showAll')}
            </button>
          ) : null}
          {showAll ? others.map((i) => explanation(i, 'other')) : null}
        </div>
      ) : null}

      <div className="mt-5 flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs text-[color:var(--color-text-faint)]">
        <span>{current.source ? t('qb.source', { source: current.source }) : null}</span>
        {syncNote}
      </div>
      <p className="hidden sm:block mt-2 text-xs text-[color:var(--color-text-faint)]">{t('qb.keysHint')}</p>

      {answered ? (
        <div className="fixed inset-x-0 bottom-0 z-20 border-t border-[color:var(--color-border)] bg-[color:var(--color-bg-base)]/90 backdrop-blur px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
          <div className="max-w-3xl mx-auto sm:px-2">
            <button
              type="button"
              onClick={next}
              className="w-full min-h-14 rounded-xl bg-[color:var(--color-accent)] text-black font-semibold text-lg hover:bg-[color:var(--color-accent-bright)]"
            >
              {t('qb.next')} →
            </button>
          </div>
        </div>
      ) : null}
      {dialog}
    </section>
  )
}
