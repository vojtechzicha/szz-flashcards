'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { ConfirmDialog } from '@/components/ConfirmDialog'
import { useI18n } from '@/lib/i18n/context'
import {
  applyMastery,
  inSections,
  isQuizDone,
  quizProgress,
  restoreQuiz,
  sectionStats,
  selectSessionIds,
  type QuizMode,
  type QuizScope,
} from '@/lib/learning/questions'
import { browserStorage, getAnswerQueue, useOutboxStatus } from '@/lib/questions/client'
import { clearSession, listSessions } from '@/lib/questions/session-store'
import { cn } from '@/lib/utils'

type Ref = { id: string; section: string | null }

type Resumable = { mode: QuizMode; scope: QuizScope; done: number; total: number }

const prefsKey = (userId: string, subjectId: string) => `qb:prefs:v1:${userId}:${subjectId}`

export function sessionHref(subjectId: string, mode: QuizMode, scope: QuizScope, sections: readonly string[], fresh: boolean) {
  const params = new URLSearchParams({ mode, scope })
  for (const s of sections) params.append('s', s)
  if (fresh) params.set('new', '1')
  return `/app/questions/${subjectId}?${params.toString()}`
}

/** "Testové otázky" block on the subject page: stats, section filter, mode/scope, resume and reset. */
export function QuestionBankPanel({
  subjectId,
  userId,
  questions,
  masteredIds,
  isAdmin,
}: {
  subjectId: string
  userId: string
  questions: Ref[]
  masteredIds: string[]
  isAdmin?: boolean
}) {
  const { t } = useI18n()
  const router = useRouter()
  const outbox = useOutboxStatus(userId)

  const [mastered, setMastered] = useState<Set<string>>(() => new Set(masteredIds))
  const [selected, setSelected] = useState<string[]>([])
  const [mode, setMode] = useState<QuizMode>('learn')
  const [scope, setScope] = useState<QuizScope>('overall')
  const [resumable, setResumable] = useState<Resumable[]>([])
  const [confirmReset, setConfirmReset] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  const existing = useMemo(() => new Set(questions.map((q) => q.id)), [questions])

  const loadResumable = useCallback(() => {
    const storage = browserStorage()
    const out: Resumable[] = []
    for (const s of listSessions(storage, userId, subjectId)) {
      const state = restoreQuiz(s.state, existing)
      if (!state || isQuizDone(state)) continue
      const p = quizProgress(state)
      out.push({ mode: s.mode, scope: s.scope, done: p.total - p.remaining, total: p.total })
    }
    setResumable(out)
  }, [existing, subjectId, userId])

  // Client-only state: answers still in the outbox count towards mastery, saved prefs and sessions.
  useEffect(() => {
    setMastered(applyMastery(new Set(masteredIds), getAnswerQueue(userId).pending()))
    try {
      const raw = browserStorage().getItem(prefsKey(userId, subjectId))
      if (raw) {
        const p = JSON.parse(raw) as { mode?: QuizMode; scope?: QuizScope; sections?: string[] }
        if (p.mode === 'shuffle' || p.mode === 'learn') setMode(p.mode)
        if (p.scope === 'fresh' || p.scope === 'overall') setScope(p.scope)
        if (Array.isArray(p.sections)) {
          const keys = new Set(sectionStats(questions, new Set()).map((s) => s.key))
          setSelected(p.sections.filter((s) => keys.has(s)))
        }
      }
    } catch {}
    loadResumable()
  }, [masteredIds, questions, subjectId, userId, loadResumable])

  useEffect(() => {
    try {
      browserStorage().setItem(prefsKey(userId, subjectId), JSON.stringify({ mode, scope, sections: selected }))
    } catch {}
  }, [mode, scope, selected, subjectId, userId])

  const stats = useMemo(() => sectionStats(questions, mastered), [questions, mastered])
  const masteredTotal = useMemo(() => questions.filter((q) => mastered.has(q.id)).length, [questions, mastered])
  const startIds = useMemo(
    () => selectSessionIds(questions, { sections: selected, scope, mastered }),
    [questions, selected, scope, mastered],
  )
  const inScope = useMemo(() => inSections(questions, selected), [questions, selected])

  const toggleSection = (key: string) =>
    setSelected((cur) => (cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]))

  const label = (m: QuizMode, s: QuizScope) =>
    `${t(m === 'shuffle' ? 'qb.mode.shuffle' : 'qb.mode.learn')} · ${t(
      s === 'fresh' ? 'qb.scope.fresh' : s === 'overall' ? 'qb.scope.overall' : 'qb.scope.wrong',
    )}`

  const discard = (r: Resumable) => {
    clearSession(browserStorage(), userId, subjectId, r.mode, r.scope)
    loadResumable()
  }

  const doReset = async () => {
    setResetting(true)
    setMessage(null)
    const ids = new Set(inScope.map((q) => q.id))
    try {
      const queue = getAnswerQueue(userId)
      // Pause the outbox (and wait for a batch already in flight) so no answer
      // for these questions lands after the reset; the server also ignores
      // answers older than the reset. Queued ones are dropped on success.
      await queue.exclusive(async () => {
        const res = await fetch('/api/questions/reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ subjectId, sections: selected }),
        })
        if (!res.ok) throw new Error(String(res.status))
        queue.removeWhere((a) => ids.has(a.questionId))
      })
      // An overall-learning session was built from the old mastery; start those afresh.
      for (const m of ['shuffle', 'learn'] as const) clearSession(browserStorage(), userId, subjectId, m, 'overall')
      setMastered((cur) => new Set([...cur].filter((id) => !ids.has(id))))
      loadResumable()
      setMessage(t('qb.resetDone'))
      setConfirmReset(false)
      router.refresh()
    } catch {
      setMessage(t('qb.resetFailed'))
      setConfirmReset(false)
    } finally {
      setResetting(false)
    }
  }

  const masteredInScope = inScope.filter((q) => mastered.has(q.id)).length

  return (
    <section id="questions" className="rounded-xl border border-[color:var(--color-border)] p-4 mt-6 bg-[color:var(--color-bg-elevated)]/40">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-lg font-semibold">{t('qb.title')}</h2>
        <div className="text-sm text-[color:var(--color-text-dim)]">
          {t('qb.total', { total: questions.length })} · {t('qb.masteredOf', { mastered: masteredTotal, total: questions.length })}
        </div>
      </div>
      <Bar value={masteredTotal} total={questions.length} className="mt-2" />
      {outbox.pending > 0 ? (
        <p className="mt-2 text-xs text-[color:var(--color-text-faint)]">
          {outbox.failing ? t('qb.offline') : null} {t('qb.pending', { count: outbox.pending })}
        </p>
      ) : null}

      {resumable.length > 0 ? (
        <div className="mt-4 grid gap-2">
          <div className="text-xs uppercase tracking-wider text-[color:var(--color-text-dim)]">{t('qb.resume')}</div>
          {resumable.map((r) => (
            <div key={`${r.mode}:${r.scope}`} className="flex items-stretch gap-2">
              <Link
                href={sessionHref(subjectId, r.mode, r.scope, [], false)}
                className="flex-1 min-h-12 flex items-center justify-between gap-3 rounded-lg border border-[color:var(--color-border-accent)] bg-[color:var(--color-accent)]/10 hover:bg-[color:var(--color-accent)]/20 px-3 py-2 transition"
              >
                <span className="font-medium">{label(r.mode, r.scope)}</span>
                <span className="text-sm text-[color:var(--color-text-dim)] tabular-nums">
                  {t('qb.progress', { n: r.done, total: r.total })}
                </span>
              </Link>
              <button
                type="button"
                onClick={() => discard(r)}
                className="px-3 rounded-lg border border-[color:var(--color-border)] text-sm text-[color:var(--color-text-dim)] hover:bg-[color:var(--color-bg-hover)]"
              >
                {t('qb.discard')}
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {stats.length > 1 || stats[0]?.section ? (
        <div className="mt-5">
          <div className="flex items-baseline justify-between gap-2 mb-2">
            <div className="text-xs uppercase tracking-wider text-[color:var(--color-text-dim)]">{t('qb.sections')}</div>
            <div className="text-xs text-[color:var(--color-text-faint)]">{t('qb.sectionsHint')}</div>
          </div>
          <div className="grid gap-1.5">
            <SectionRow
              label={t('qb.sectionsAll')}
              active={selected.length === 0}
              mastered={masteredTotal}
              total={questions.length}
              onClick={() => setSelected([])}
            />
            {stats.map((s) => (
              <SectionRow
                key={s.key}
                label={s.section ?? t('qb.noSection')}
                active={selected.includes(s.key)}
                mastered={s.mastered}
                total={s.total}
                onClick={() => toggleSection(s.key)}
                checkbox
              />
            ))}
          </div>
        </div>
      ) : null}

      <div className="mt-5 grid gap-4 sm:grid-cols-2">
        <Choice
          legend={t('qb.mode')}
          value={mode}
          onChange={setMode}
          options={[
            { value: 'shuffle', label: t('qb.mode.shuffle'), desc: t('qb.mode.shuffle.desc') },
            { value: 'learn', label: t('qb.mode.learn'), desc: t('qb.mode.learn.desc') },
          ]}
        />
        <Choice
          legend={t('qb.scope')}
          value={scope}
          onChange={setScope}
          options={[
            { value: 'fresh', label: t('qb.scope.fresh'), desc: t('qb.scope.fresh.desc') },
            {
              value: 'overall',
              label: t('qb.scope.overall'),
              desc: t('qb.scope.overall.desc'),
              extra: t('qb.masteredOf', { mastered: masteredInScope, total: inScope.length }),
            },
          ]}
        />
      </div>

      <div className="mt-5">
        {startIds.length > 0 ? (
          <Link
            href={sessionHref(subjectId, mode, scope, selected, true)}
            className="flex min-h-14 items-center justify-center rounded-xl bg-[color:var(--color-accent)] text-black font-semibold text-lg hover:bg-[color:var(--color-accent-bright)] transition"
          >
            {t('qb.start', { count: startIds.length })}
          </Link>
        ) : (
          <p className="text-sm text-center text-[color:var(--color-text-dim)] py-3">
            {scope === 'overall' && inScope.length > 0 ? t('qb.allMastered') : t('qb.nothingToStart')}
          </p>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        {message ? <span className="text-sm text-[color:var(--color-text-dim)]">{message}</span> : <span />}
        {isAdmin ? (
          <Link
            href={`/app/questions/import?subject=${subjectId}`}
            className="text-sm px-3 py-2 rounded-lg text-[color:var(--color-text-dim)] hover:bg-[color:var(--color-bg-hover)] hover:text-[color:var(--color-text)]"
          >
            {t('qb.importLink')}
          </Link>
        ) : null}
        <button
          type="button"
          onClick={() => setConfirmReset(true)}
          className="text-sm px-3 py-2 rounded-lg text-[color:var(--color-bad)] hover:bg-[color:var(--color-bad)]/10"
        >
          {selected.length ? t('qb.resetSelected') : t('qb.reset')}
        </button>
      </div>

      <ConfirmDialog
        open={confirmReset}
        title={t('qb.resetTitle')}
        message={t(selected.length ? 'qb.resetConfirmSections' : 'qb.resetConfirmAll', { count: inScope.length })}
        confirmLabel={t('qb.resetAction')}
        cancelLabel={t('common.cancel')}
        danger
        busy={resetting}
        onConfirm={doReset}
        onCancel={() => setConfirmReset(false)}
      />
    </section>
  )
}

function Bar({ value, total, className }: { value: number; total: number; className?: string }) {
  const pct = total ? (value / total) * 100 : 0
  return (
    <div
      className={cn('h-1.5 rounded-full overflow-hidden bg-[color:var(--color-bg-hover)]', className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={value}
    >
      <div className="h-full bg-[color:var(--color-good)] transition-all" style={{ width: `${pct}%` }} />
    </div>
  )
}

function SectionRow({
  label,
  active,
  mastered,
  total,
  onClick,
  checkbox,
}: {
  label: string
  active: boolean
  mastered: number
  total: number
  onClick: () => void
  checkbox?: boolean
}) {
  return (
    <button
      type="button"
      role={checkbox ? 'checkbox' : 'radio'}
      aria-checked={active}
      onClick={onClick}
      className={cn(
        'min-h-11 w-full rounded-lg border px-3 py-2 text-left transition',
        active
          ? 'border-[color:var(--color-accent)] bg-[color:var(--color-accent)]/10'
          : 'border-[color:var(--color-border)] hover:bg-[color:var(--color-bg-hover)]',
      )}
    >
      <div className="flex items-center gap-3">
        <span
          aria-hidden
          className={cn(
            'flex h-5 w-5 shrink-0 items-center justify-center border text-[11px] font-bold',
            checkbox ? 'rounded' : 'rounded-full',
            active ? 'border-[color:var(--color-accent)] bg-[color:var(--color-accent)] text-black' : 'border-[color:var(--color-border-hover)]',
          )}
        >
          {active ? '✓' : ''}
        </span>
        <span className="flex-1 min-w-0 truncate">{label}</span>
        <span className="text-xs tabular-nums text-[color:var(--color-text-dim)]">
          {mastered} / {total}
        </span>
      </div>
      <Bar value={mastered} total={total} className="mt-1.5 ml-8 h-1" />
    </button>
  )
}

function Choice<T extends string>({
  legend,
  value,
  onChange,
  options,
}: {
  legend: string
  value: T
  onChange: (v: T) => void
  options: Array<{ value: T; label: string; desc: string; extra?: string }>
}) {
  return (
    <div role="radiogroup" aria-label={legend}>
      <div className="text-xs uppercase tracking-wider text-[color:var(--color-text-dim)] mb-2">{legend}</div>
      <div className="grid gap-2">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={value === o.value}
            onClick={() => onChange(o.value)}
            className={cn(
              'rounded-lg border p-3 text-left transition',
              value === o.value
                ? 'border-[color:var(--color-accent)] bg-[color:var(--color-accent)]/10'
                : 'border-[color:var(--color-border)] hover:bg-[color:var(--color-bg-hover)]',
            )}
          >
            <div className="font-medium">{o.label}</div>
            <div className="text-xs text-[color:var(--color-text-dim)] mt-0.5">{o.desc}</div>
            {o.extra ? <div className="text-xs font-medium text-[color:var(--color-good)] mt-1">{o.extra}</div> : null}
          </button>
        ))}
      </div>
    </div>
  )
}
