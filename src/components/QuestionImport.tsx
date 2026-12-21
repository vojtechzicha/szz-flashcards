'use client'

import Link from 'next/link'
import { useMemo, useState } from 'react'

import { ConfirmDialog } from '@/components/ConfirmDialog'
import { useI18n } from '@/lib/i18n/context'
import { importSectionCounts, mapImportItems, parseImportJson, type ImportMode, type ImportProblem } from '@/lib/questions/import'
import { cn } from '@/lib/utils'

type Option = { id: string; title: string }
type SubjectOption = Option & { studyId: string }

type ImportResult = {
  ok: boolean
  dryRun?: boolean
  total?: number
  valid?: number
  created?: number
  skipped?: number
  deleted?: number
  wouldCreate?: number
  wouldDelete?: number
  existing?: number
  errorCount?: number
  errors?: ImportProblem[]
  sections?: Array<{ section: string | null; count: number }>
  message?: string
  error?: string
}

/**
 * The JSON body, gzipped where the browser can (CompressionStream): a bank of
 * ~2 000 long questions is several MB, Vercel accepts at most 4.5 MB per
 * request, and a smaller upload is kinder to a train connection.
 */
async function encodeBody(body: unknown): Promise<{ data: Blob | string; gzip: boolean }> {
  const json = JSON.stringify(body)
  if (typeof CompressionStream === 'undefined') return { data: json, gzip: false }
  const stream = new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'))
  return { data: await new Response(stream).blob(), gzip: true }
}

/** POST with upload progress (fetch can't report it); resolves on any HTTP status, rejects on network failure. */
async function postJson(url: string, body: unknown, onProgress: (pct: number) => void): Promise<{ status: number; data: ImportResult }> {
  const encoded = await encodeBody(body)
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    xhr.setRequestHeader('Content-Type', 'application/json')
    if (encoded.gzip) xhr.setRequestHeader('X-Body-Encoding', 'gzip')
    xhr.withCredentials = true
    xhr.timeout = 310_000
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100))
    }
    xhr.onload = () => {
      let data: ImportResult
      try {
        data = JSON.parse(xhr.responseText) as ImportResult
      } catch {
        data = { ok: false, message: xhr.responseText.slice(0, 300) }
      }
      resolve({ status: xhr.status, data })
    }
    xhr.onerror = () => reject(new Error('network'))
    xhr.ontimeout = () => reject(new Error('timeout'))
    xhr.send(encoded.data)
  })
}

/** Admin page: pick a subject and a JSON file, check it (dry run), then import. */
export function QuestionImport({
  studies,
  subjects,
  initialSubjectId,
}: {
  studies: Option[]
  subjects: SubjectOption[]
  initialSubjectId: string | null
}) {
  const { t } = useI18n()
  const initialSubject = subjects.find((s) => s.id === initialSubjectId) ?? null
  const [studyId, setStudyId] = useState(initialSubject?.studyId ?? studies[0]?.id ?? '')
  const [subjectId, setSubjectId] = useState(initialSubject?.id ?? '')
  const [fileName, setFileName] = useState<string | null>(null)
  const [raw, setRaw] = useState<unknown[] | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [mode, setMode] = useState<ImportMode>('append')
  const [confirmText, setConfirmText] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [busy, setBusy] = useState<null | 'check' | 'import'>(null)
  const [progress, setProgress] = useState(0)
  const [result, setResult] = useState<ImportResult | null>(null)
  const [failed, setFailed] = useState<null | { dryRun: boolean }>(null)

  const studySubjects = subjects.filter((s) => s.studyId === studyId)
  const subject = subjects.find((s) => s.id === subjectId) ?? null
  const local = useMemo(() => (raw ? mapImportItems(raw) : null), [raw])
  const localSections = useMemo(() => (local ? importSectionCounts(local.items) : []), [local])

  const onFile = async (file: File | undefined) => {
    setResult(null)
    setFailed(null)
    setRaw(null)
    setFileError(null)
    setFileName(file?.name ?? null)
    if (!file) return
    const parsed = parseImportJson(await file.text())
    if ('error' in parsed) setFileError(parsed.error)
    else setRaw(parsed.items)
  }

  const run = async (dryRun: boolean) => {
    if (!raw || !subject) return
    setBusy(dryRun ? 'check' : 'import')
    setProgress(0)
    setResult(null)
    setFailed(null)
    try {
      const { data } = await postJson(
        '/api/questions/import',
        { subjectId: subject.id, mode, dryRun, items: raw, confirm: mode === 'replace' ? confirmText : undefined },
        setProgress,
      )
      setResult(data)
    } catch {
      setFailed({ dryRun })
    } finally {
      setBusy(null)
      setConfirmOpen(false)
    }
  }

  const replaceConfirmed = mode === 'append' || (!!subject && confirmText.trim() === subject.title.trim())
  const canSend = !!subject && !!raw && !busy && (local?.problems.length ?? 0) === 0
  const label = 'block text-xs uppercase tracking-wider text-[color:var(--color-text-dim)] mb-1.5'
  const field =
    'w-full min-h-11 rounded-lg border border-[color:var(--color-border-hover)] bg-[color:var(--color-bg-elevated)] px-3 py-2 text-[color:var(--color-text)]'

  return (
    <section className="pt-8 pb-16">
      <Link
        href={subject ? `/app/subject/${subject.id}#questions` : '/app'}
        className="text-sm text-[color:var(--color-text-dim)] hover:text-[color:var(--color-text)]"
      >
        ← {t('common.back')}
      </Link>
      <h1 className="text-3xl font-semibold tracking-tight mt-2">{t('qi.title')}</h1>
      <p className="mt-2 text-sm text-[color:var(--color-text-dim)]">{t('qi.intro')}</p>
      <pre className="mt-3 overflow-x-auto rounded-lg border border-[color:var(--color-border)] bg-[color:var(--color-bg-inset)] p-3 text-xs text-[color:var(--color-text-dim)]">
        {`[{ "id": "Q-001", "section": "Part 1", "q": "…?",
   "options": ["…", "…", "…", "…"], "why": ["…", "…", "…", "…"],
   "correct": 0, "src": ["S-01"], "topic_id": "(optional)" }]`}
      </pre>

      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="qi-study" className={label}>
            {t('qi.study')}
          </label>
          <select
            id="qi-study"
            name="study"
            value={studyId}
            onChange={(e) => {
              setStudyId(e.target.value)
              setSubjectId('')
              setResult(null)
            }}
            className={field}
          >
            {studies.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="qi-subject" className={label}>
            {t('qi.subject')}
          </label>
          <select
            id="qi-subject"
            name="subject"
            value={subjectId}
            onChange={(e) => {
              setSubjectId(e.target.value)
              setResult(null)
              setConfirmText('')
            }}
            className={field}
          >
            <option value="">{t('qi.chooseSubject')}</option>
            {studySubjects.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="mt-4">
        <label htmlFor="qi-file" className={label}>
          {t('qi.file')}
        </label>
        <input
          id="qi-file"
          name="file"
          type="file"
          accept="application/json,.json"
          onChange={(e) => void onFile(e.target.files?.[0])}
          className="block w-full text-sm text-[color:var(--color-text)] file:mr-3 file:min-h-11 file:rounded-lg file:border file:border-[color:var(--color-border-hover)] file:bg-[color:var(--color-bg-elevated)] file:px-4 file:text-[color:var(--color-text)]"
        />
        {fileError ? <p className="mt-2 text-sm text-[color:var(--color-bad)]">{fileError}</p> : null}
        {local ? (
          <p className="mt-2 text-sm text-[color:var(--color-text-dim)]">
            {t('qi.fileSummary', { name: fileName ?? '', total: raw!.length, valid: local.items.length, errors: local.problems.length })}
          </p>
        ) : null}
      </div>

      <fieldset className="mt-5">
        <legend className={label}>{t('qi.mode')}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {(['append', 'replace'] as const).map((m) => (
            <label
              key={m}
              className={cn(
                'flex cursor-pointer gap-3 rounded-lg border p-3 transition',
                mode === m
                  ? m === 'replace'
                    ? 'border-[color:var(--color-bad)] bg-[color:var(--color-bad)]/10'
                    : 'border-[color:var(--color-accent)] bg-[color:var(--color-accent)]/10'
                  : 'border-[color:var(--color-border)] hover:bg-[color:var(--color-bg-hover)]',
              )}
            >
              <input
                type="radio"
                name="mode"
                value={m}
                checked={mode === m}
                onChange={() => {
                  setMode(m)
                  setResult(null)
                }}
                className="mt-1"
              />
              <span>
                <span className="block font-medium">{t(m === 'append' ? 'qi.append' : 'qi.replace')}</span>
                <span className="block text-xs text-[color:var(--color-text-dim)] mt-0.5">
                  {t(m === 'append' ? 'qi.append.desc' : 'qi.replace.desc')}
                </span>
              </span>
            </label>
          ))}
        </div>
        {mode === 'replace' && subject ? (
          <div className="mt-3">
            <label htmlFor="qi-confirm" className="block text-sm mb-1.5">
              {t('qi.replaceConfirm', { name: subject.title })}
            </label>
            <input
              id="qi-confirm"
              name="confirm"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              autoComplete="off"
              className={field}
            />
          </div>
        ) : null}
      </fieldset>

      <div className="mt-6 grid gap-3 sm:grid-cols-2">
        <button
          type="button"
          disabled={!canSend}
          onClick={() => void run(true)}
          className="min-h-12 rounded-xl border border-[color:var(--color-border-hover)] hover:bg-[color:var(--color-bg-hover)] disabled:opacity-40"
        >
          {busy === 'check' ? t('qi.checking') : t('qi.check')}
        </button>
        <button
          type="button"
          disabled={!canSend || !replaceConfirmed}
          onClick={() => (mode === 'replace' ? setConfirmOpen(true) : void run(false))}
          className={cn(
            'min-h-12 rounded-xl font-semibold disabled:opacity-40',
            mode === 'replace' ? 'bg-[color:var(--color-bad)] text-white' : 'bg-[color:var(--color-accent)] text-black',
          )}
        >
          {busy === 'import' ? t('qi.importing') : t('qi.import')}
        </button>
      </div>

      {busy ? (
        <div className="mt-4" aria-live="polite">
          <div className="text-sm text-[color:var(--color-text-dim)]">
            {progress < 100 ? t('qi.uploading', { pct: progress }) : t('qi.processing')}
          </div>
          <div className="mt-2 h-1.5 rounded-full overflow-hidden bg-[color:var(--color-bg-hover)]">
            <div className="h-full bg-[color:var(--color-accent)] transition-all" style={{ width: `${Math.max(progress, 5)}%` }} />
          </div>
        </div>
      ) : null}

      {failed ? (
        <div className="mt-4 rounded-xl border border-[color:var(--color-bad)]/40 bg-[color:var(--color-bad)]/10 p-4" role="alert">
          <p className="text-sm">{t(mode === 'append' ? 'qi.networkErrorAppend' : 'qi.networkError')}</p>
          <button
            type="button"
            onClick={() => (failed.dryRun || mode === 'append' ? void run(failed.dryRun) : setConfirmOpen(true))}
            className="mt-3 min-h-11 px-4 rounded-lg bg-[color:var(--color-accent)] text-black font-medium"
          >
            {t('qi.retry')}
          </button>
        </div>
      ) : null}

      {local && local.problems.length > 0 && !result ? <Problems title={t('qi.localErrors')} problems={local.problems} t={t} /> : null}

      {result ? <Result result={result} t={t} /> : local && local.items.length > 0 ? <Sections sections={localSections} t={t} /> : null}

      <ConfirmDialog
        open={confirmOpen}
        title={t('qi.replaceTitle')}
        message={t('qi.replaceMessage', { name: subject?.title ?? '', count: raw?.length ?? 0 })}
        confirmLabel={t('qi.import')}
        cancelLabel={t('common.cancel')}
        danger
        busy={busy === 'import'}
        onConfirm={() => void run(false)}
        onCancel={() => setConfirmOpen(false)}
      />
    </section>
  )
}

type T = ReturnType<typeof useI18n>['t']

function Problems({ title, problems, t }: { title: string; problems: ImportProblem[]; t: T }) {
  return (
    <div className="mt-6">
      <h2 className="text-sm uppercase tracking-wider text-[color:var(--color-bad)] mb-2">{title}</h2>
      <ul className="grid gap-1 text-sm">
        {problems.slice(0, 50).map((p, i) => (
          <li key={i} className="rounded-lg border border-[color:var(--color-border)] px-3 py-2">
            <span className="text-[color:var(--color-text-dim)] tabular-nums">#{p.index}</span>
            {p.id ? <span className="ml-2 font-medium">{p.id}</span> : null}
            <span className="ml-2">{p.message}</span>
          </li>
        ))}
      </ul>
      {problems.length > 50 ? (
        <p className="mt-2 text-xs text-[color:var(--color-text-faint)]">{t('qi.moreErrors', { count: problems.length - 50 })}</p>
      ) : null}
    </div>
  )
}

function Sections({ sections, t }: { sections: Array<{ section: string | null; count: number }>; t: T }) {
  return (
    <div className="mt-6">
      <h2 className="text-sm uppercase tracking-wider text-[color:var(--color-text-dim)] mb-2">{t('qi.sections')}</h2>
      <ul className="grid gap-1 text-sm">
        {sections.map((s) => (
          <li key={s.section ?? '__none__'} className="flex justify-between rounded-lg border border-[color:var(--color-border)] px-3 py-2">
            <span>{s.section ?? t('qb.noSection')}</span>
            <span className="tabular-nums text-[color:var(--color-text-dim)]">{s.count}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Result({ result, t }: { result: ImportResult; t: T }) {
  const good = result.ok
  return (
    <div className="mt-6" aria-live="polite">
      <div
        className={cn(
          'rounded-xl border p-4',
          good ? 'border-[color:var(--color-good)]/40 bg-[color:var(--color-good)]/10' : 'border-[color:var(--color-bad)]/40 bg-[color:var(--color-bad)]/10',
        )}
      >
        <div className="font-semibold">
          {!good ? t('qi.failed') : result.dryRun ? t('qi.checkOk') : t('qi.done')}
        </div>
        <div className="mt-1 text-sm">
          {result.dryRun
            ? t('qi.wouldResult', { create: result.wouldCreate ?? 0, skip: result.skipped ?? 0, del: result.wouldDelete ?? 0 })
            : t('qi.result', { created: result.created ?? 0, skipped: result.skipped ?? 0, deleted: result.deleted ?? 0 })}
        </div>
        {result.message ? <div className="mt-1 text-sm">{result.message}</div> : null}
      </div>
      {result.errors && result.errors.length > 0 ? (
        <Problems title={t('qi.errors', { count: result.errorCount ?? result.errors.length })} problems={result.errors} t={t} />
      ) : null}
      {result.sections && result.sections.length > 0 ? <Sections sections={result.sections} t={t} /> : null}
    </div>
  )
}
